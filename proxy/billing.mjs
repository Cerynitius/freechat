/**
 * 去审查付费版（qwen4-35b-uncsr）：付费 key、余额、周卡、订单、计量。
 *
 * 只在 Node 部署里用（server.mjs 建好后放进 env.FC_BILLING 交给 handler.js）。
 *
 * - 付费 key = fcp- + 48 位十六进制。文件里只存 HMAC-SHA256(pepper, key)，和免费 key 同一个 pepper、不同前缀。
 * - 扫码买的新 key 不落盘：下单时随机一个 order_token 交给页面，key = HMAC(pepper, 订单号 + token) 推出来，
 *   付款成功后页面拿 token 来换；服务端只存这个 key 的摘要。token 丢了 key 就找不回（页面会把 token 存在本地）。
 * - 按量：官方价 10 倍，美元计价，余额单位是 1e-9 美元（整数）。周卡：7 天内不计量。
 * - 每个付费 key 同时最多 perKey 个请求（owner 12-11：周卡并发 4），所有付费 key 合计最多 globalMax 个。
 */
import { readFile, rename, mkdir, open as openFile, copyFile } from 'node:fs/promises'
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import path from 'node:path'

export const PAID_MODEL = 'qwen4-35b-uncsr'
const KEY_RE = /^fcp-[0-9a-f]{48}$/
const WEEK = 7 * 86_400_000
const ORDER_TTL = 2 * 3_600_000
const ORDER_KEEP = 90 * 86_400_000
const FAIL_WINDOW = 600_000
const NANO = 1e9

export async function createBilling(file, opts = {}) {
  const pepper = String(opts.pepper || '')
  if (pepper.length < 32) throw new Error('付费 key 库需要至少 32 字符的 pepper')
  const wx = opts.wxpay || null
  // 单价：美元 / 百万 token（官方价 0.06 / 0.36 / 0.003 的 10 倍）
  const price = {
    input: Number(opts.priceInput ?? 0.6),
    output: Number(opts.priceOutput ?? 3.6),
    cached: Number(opts.priceCached ?? 0.03),
  }
  const weekFen = Math.round(Number(opts.weekFen ?? 3000)) // 周卡 30 元
  const topups = (opts.topups || [1, 5, 10, 20, 50]).map(Number).filter((x) => x > 0 && x <= 500)
  const perKey = Math.max(1, Number(opts.perKey) || 4)
  const globalMax = Math.max(perKey, Number(opts.globalMax) || 48)
  const ordersPerIpHour = Math.max(1, Number(opts.ordersPerIpHour) || 20)
  const bonusPer48 = Math.max(1, Number(opts.bonusPer48) || 3)
  // 赠金：点一下领 bonusCny 元（按当天汇率折成美元记进余额）；每个 key 一次，同一网络 bonusPerIpDays 天一次，全站每天最多 bonusGlobalDay 次
  const bonusCny = Math.max(0, Number(opts.bonusCny ?? 5))
  const bonusPerIpDays = Math.max(1, Number(opts.bonusPerIpDays) || 7)
  const bonusGlobalDay = Math.max(1, Number(opts.bonusGlobalDay) || 200)
  const maxFailures = Math.max(1, Number(opts.maxFailures) || 30)
  // 限时免费（owner 12-14）：这个时间之前去审查版不要付费 key、付费 key 也不扣费
  const freeUntilMs = Date.parse(String(opts.freeUntil || '')) || 0
  // 永久免费（owner 12-16 「去审查完全免费 限流和普通同样」）：不要付费 key、不计费、不再卖周卡和赠金
  const freeForever = Boolean(opts.freeForever)
  const freeActive = () => freeForever || Date.now() < freeUntilMs
  const rateUrl = opts.rateUrl === undefined ? 'https://open.er-api.com/v6/latest/USD' : opts.rateUrl
  const doFetch = opts.fetchImpl || fetch
  const log = opts.log || ((...a) => console.log('[billing]', ...a))
  const hmac = (s) => createHmac('sha256', pepper).update(s).digest('hex')
  const digest = (key) => hmac(`paid:${key}`)

  let data = { accounts: {}, orders: {} }
  try {
    data = JSON.parse(await readFile(file, 'utf8'))
    data.accounts ||= {}
    data.orders ||= {}
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  }

  let saving = Promise.resolve()
  let lazyTimer = null
  function save() {
    saving = saving
      .catch(() => {})
      .then(async () => {
        // 先写临时文件并 fsync，留一份上一版 .bak，再原子替换，最后 fsync 目录：断电也不会留下半截账本
        const tmp = `${file}.tmp`
        const fh = await openFile(tmp, 'w', 0o600)
        try {
          await fh.writeFile(JSON.stringify(data))
          await fh.sync()
        } finally {
          await fh.close()
        }
        await copyFile(file, `${file}.bak`).catch(() => {})
        await rename(tmp, file)
        const dh = await openFile(path.dirname(file), 'r').catch(() => null)
        if (dh) await dh.sync().catch(() => {}).finally(() => dh.close())
      })
    return saving
  }
  function saveLater() {
    if (lazyTimer) return
    lazyTimer = setTimeout(() => {
      lazyTimer = null
      save().catch((e) => log('save failed', e.message))
    }, 2000)
  }

  // ---- 汇率：每 12 小时取一次美元兑人民币；取不到用上一次的，从没取到过就用 opts.usdCny ----
  let rate = { value: Number(opts.usdCny) || 7.2, at: 0, source: 'default' }
  if (data.rate && data.rate.value) rate = data.rate
  async function currentRate() {
    if (rateUrl && Date.now() - rate.at > 12 * 3_600_000) {
      try {
        const r = await doFetch(rateUrl, { signal: AbortSignal.timeout(8000) })
        const j = await r.json()
        const v = Number(j && j.rates && j.rates.CNY)
        // 合理范围 6–8，且和上一次的值差不到 3%：汇率源出错或被篡改时不跟着变（继续用旧值，1 小时后再试）
        const last = rate.source === 'open.er-api.com' ? rate.value : 0
        if (v > 6 && v < 8 && (!last || Math.abs(v / last - 1) < 0.03)) {
          rate = { value: v, at: Date.now(), source: 'open.er-api.com' }
          data.rate = rate
          saveLater()
        } else {
          log('exchange rate refused', v, 'last', rate.value)
          rate.at = Date.now() - 11 * 3_600_000 // 1 小时后再试
        }
      } catch {
        rate.at = Date.now() - 11 * 3_600_000
      }
    }
    return rate.value
  }

  // ---- 认证 ----
  const failures = new Map()
  function failCount(ip, add) {
    const now = Date.now()
    const list = (failures.get(ip) || []).filter((t) => now - t < FAIL_WINDOW)
    if (add) list.push(now)
    if (list.length) failures.set(ip, list)
    else failures.delete(ip)
    if (failures.size > 50_000) failures.clear()
    return list.length
  }
  function lookup(key) {
    key = String(key || '').trim().toLowerCase()
    return KEY_RE.test(key) ? data.accounts[digest(key)] || null : null
  }
  const planActive = (acc, at = Date.now()) => Boolean(acc.planUntil && Date.parse(acc.planUntil) > at)

  // ---- 并发 ----
  const active = new Map()
  let activeTotal = 0
  // 按量计费的预留：请求开始时按「输入估算 + 输出上限」从余额里先扣住，结束时按实际用量结算再放掉；
  // 同一个 key 并发几个请求时，后来的只能用剩下没被预留的余额，不会透支
  const reserved = new Map()
  // 正在向微信下单的请求数（按网络 / 全站）
  const ordering = new Map()
  let orderingTotal = 0

  /** 「同一个网络」：IPv4 按地址，IPv6 按 /64（一户人家通常拿到整个 /64，按单个地址算等于没限） */
  function netKey(ip, bits = 64) {
    ip = String(ip || '').trim().toLowerCase()
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip)
    if (mapped) ip = mapped[1]
    if (!ip.includes(':')) return ip
    const [head, tail = ''] = ip.split('::')
    const h = head ? head.split(':') : []
    const t = tail ? tail.split(':') : []
    const full = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h
    return `${full.slice(0, bits / 16).map((x) => x.replace(/^0+(?=.)/, '')).join(':')}::/${bits}`
  }

  function newAccount(h, note) {
    const acc = { id: h.slice(0, 12), created: new Date().toISOString(), balance: 0, planUntil: null, uses: 0, inTok: 0, cachedTok: 0, outTok: 0, spent: 0 }
    if (note) acc.note = String(note).slice(0, 80)
    data.accounts[h] = acc
    return acc
  }
  function credit(acc, { weeks = 0, usd = 0 }) {
    if (weeks > 0) {
      const from = Math.max(Date.now(), acc.planUntil ? Date.parse(acc.planUntil) : 0)
      acc.planUntil = new Date(from + weeks * WEEK).toISOString()
    }
    if (usd > 0) acc.balance += Math.round(usd * NANO)
  }
  function summary(acc) {
    return {
      id: acc.id,
      created: acc.created,
      plan_until: acc.planUntil && planActive(acc) ? acc.planUntil : null,
      balance_usd: Math.round(acc.balance / 1e3) / 1e6, // 精确到 1e-6 美元
      usage: { requests: acc.uses || 0, input_tokens: acc.inTok || 0, cached_tokens: acc.cachedTok || 0, output_tokens: acc.outTok || 0 },
      spent_usd: Math.round((acc.spent || 0) / 1e3) / 1e6,
      revoked: Boolean(acc.revoked),
      bonus_claimed: Boolean(acc.bonusAt),
    }
  }

  // ---- 订单 ----
  const tokenHash = (t) => createHash('sha256').update(String(t)).digest('hex')
  function sameHash(a, b) {
    const x = Buffer.from(String(a))
    const y = Buffer.from(String(b))
    return x.length === y.length && timingSafeEqual(x, y)
  }
  function pruneOrders() {
    const now = Date.now()
    for (const [id, o] of Object.entries(data.orders)) {
      const t = Date.parse(o.created)
      // pending → expired 由 refreshOrder 在最后问过微信之后再标（sweep 每分钟跑），这里不直接标
      if (now - t > ORDER_KEEP && o.status !== 'paid') delete data.orders[id]
    }
  }
  /**
   * 问一次微信这张单的状态（同一张单 5 秒内只问一次）：付了就入账；关了 / 撤了就标 closed；
   * 过了有效期还没付就标 expired（过期前最后再问一次，免得错过最后一刻付的款）。
   */
  async function refreshOrder(o, minGapMs = 5000) {
    if (o.status !== 'pending' || !wx) return
    const age = Date.now() - Date.parse(o.created)
    if (Date.now() - (o.lastQuery || 0) < minGapMs) {
      if (age > ORDER_TTL + 600_000 && o.lastQuery && o.lastQuery - Date.parse(o.created) > ORDER_TTL) o.status = 'expired'
      return
    }
    o.lastQuery = Date.now()
    try {
      const q = await wx.query(o.id)
      if (q.state === 'SUCCESS') {
        if (q.out_trade_no && q.out_trade_no !== o.id) return log('orderquery returned another order', o.id, q.out_trade_no)
        applyPayment(o, q.total_fee, q.transaction_id, 'query')
        await saving
      } else if (q.state === 'CLOSED' || q.state === 'REVOKED' || q.state === 'PAYERROR' || (q.state === 'NOTEXIST' && age > ORDER_TTL + 600_000)) {
        o.status = 'closed'
        saveLater()
      } else if (age > ORDER_TTL + 600_000) {
        o.status = 'expired'
        saveLater()
      }
    } catch (e) {
      log('orderquery failed', o.id, e.message)
    }
  }

  // 收不到微信通知（Worker 被覆盖、网络断）或者付款人关了页面时也要入账：每分钟把还没结果的单问一遍
  async function sweep() {
    const now = Date.now()
    const due = Object.values(data.orders)
      .filter((o) => o.status === 'pending' && now - Date.parse(o.created) > 20_000 && now - (o.lastQuery || 0) > 55_000)
      .slice(0, 30)
    for (const o of due) await refreshOrder(o, 55_000)
  }
  if (wx && opts.sweep !== false) {
    const t = setInterval(() => void sweep().catch((e) => log('sweep failed', e.message)), 60_000)
    if (t.unref) t.unref()
    setTimeout(() => void sweep().catch(() => {}), 5_000).unref?.()
  }

  function orderOut(o, token) {
    const out = { order_id: o.id, status: o.status, kind: o.kind, cny: o.fen / 100, usd: o.usd ?? null }
    if (o.status === 'paid') {
      const acc = data.accounts[o.account]
      if (o.newKey) out.key = `fcp-${hmac(`fcp-key:${o.id}:${token}`).slice(0, 48)}`
      if (acc) out.account = summary(acc)
    }
    return out
  }

  async function placeOrder({ kind, usd, acc, ip, now }) {
    let fen
    if (kind === 'week') fen = weekFen
    else if (kind === 'topup') {
      usd = Number(usd)
      if (!topups.includes(usd)) return { status: 400, error: 'bad_amount', message: '充值金额不在可选范围内' }
      fen = Math.ceil(usd * (await currentRate()) * 100)
    } else return { status: 400, error: 'bad_kind', message: 'kind 只能是 week 或 topup' }

    let id
    do {
      const d = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, '')
      id = `fc${d}${randomBytes(8).toString('hex')}`
    } while (data.orders[id])
    const token = randomBytes(24).toString('hex')
    const account = acc ? Object.keys(data.accounts).find((h) => data.accounts[h] === acc) : digest(`fcp-${hmac(`fcp-key:${id}:${token}`).slice(0, 48)}`)
    const o = { id, created: new Date(now).toISOString(), ip, kind, fen, account, newKey: !acc, tokenHash: tokenHash(token), status: 'pending' }
    if (kind === 'topup') Object.assign(o, { usd, rate: rate.value })
    let r
    try {
      r = await wx.nativeOrder({
        outTradeNo: id,
        totalFen: fen,
        body: kind === 'week' ? 'Free Chat 去审查版 周卡' : `Free Chat 去审查版 充值 $${usd}`,
        productId: kind === 'week' ? 'week' : `topup${usd}`,
        clientIp: ip,
      })
    } catch (e) {
      log('unifiedorder failed', e.message)
      return { status: 502, error: 'pay_unreachable', message: '微信支付暂时连不上，稍后再试' }
    }
    if (r.error) {
      log('unifiedorder refused', r.error, r.message)
      return { status: 502, error: 'pay_refused', message: r.error === 'NOAUTH' ? '在线支付暂未开通' : '微信支付下单失败，稍后再试' }
    }
    o.codeUrl = r.code_url
    data.orders[id] = o
    await save()
    return { order_id: id, order_token: token, code_url: r.code_url, cny: fen / 100, kind, usd: o.usd ?? null, expires_in: ORDER_TTL / 1000 }
  }

  function applyPayment(o, totalFen, txn, via) {
    if (o.status === 'paid') return true
    if (totalFen !== o.fen) {
      // 金额对不上：不入账，留给人工看
      o.mismatch = { totalFen, txn, at: new Date().toISOString() }
      log('order amount mismatch', o.id, totalFen, o.fen)
      save()
      return false
    }
    const acc = data.accounts[o.account] || newAccount(o.account)
    credit(acc, o.kind === 'week' ? { weeks: 1 } : { usd: o.usd })
    o.status = 'paid'
    o.paidAt = new Date().toISOString()
    o.txn = String(txn || '')
    o.via = via
    log('paid', o.id, o.kind, o.kind === 'week' ? `¥${o.fen / 100}` : `$${o.usd} (¥${o.fen / 100})`, 'account', acc.id)
    save()
    return true
  }

  return {
    model: PAID_MODEL,
    perKey,
    price,
    payEnabled: Boolean(wx) && !freeForever,
    freeActive,
    freeForever,

    /** 认证付费 key。key 是裸 key（fcp-…）或 "Bearer fcp-…" */
    authenticate(raw, ip) {
      ip = String(ip || '')
      if (failCount(ip, false) >= maxFailures) return { error: 'too_many_failures' }
      const key = String(raw || '').replace(/^Bearer\s+/i, '')
      const acc = lookup(key)
      if (!acc || acc.revoked) {
        failCount(ip, true)
        return { error: 'invalid' }
      }
      return { acc }
    },
    isPaidKey(raw) {
      return /^(Bearer\s+)?fcp-/i.test(String(raw || '').trim())
    },
    /** 能不能开始一个新请求：周卡有效或余额 > 0 */
    canStart(acc) {
      if (freeActive()) return { ok: true, plan: true }
      if (planActive(acc)) return { ok: true, plan: true }
      if (acc.balance > 0) return { ok: true, plan: false }
      return { ok: false }
    },
    /** 按量计费时余额最多够输出多少 token（用来压低 max_tokens，免得一个请求把余额透支很多） */
    maxOutput(acc) {
      return Math.max(1, Math.floor(acc.balance / (price.output * 1e3)))
    },
    /**
     * 按量请求开始前预留余额：输入按估算的 token 数、输出按上限（调用方要的 max_tokens 和剩余余额够买的取小）。
     * 返回 {cap, amount}（cap = 这次允许的输出上限）或 {error: 'insufficient'}；结束时 unreserve(acc, amount)。
     */
    reserve(acc, promptTokens, wantOut) {
      const outPer = price.output * 1e3
      const inCost = Math.ceil(Math.max(0, promptTokens) * price.input * 1e3)
      const avail = acc.balance - (reserved.get(acc.id) || 0)
      let cap = Math.floor((avail - inCost) / outPer)
      if (wantOut > 0) cap = Math.min(cap, Math.floor(wantOut))
      if (cap < 1) return { error: 'insufficient' }
      const amount = inCost + Math.ceil(cap * outPer)
      reserved.set(acc.id, (reserved.get(acc.id) || 0) + amount)
      return { cap, amount }
    },
    unreserve(acc, amount) {
      const left = (reserved.get(acc.id) || 0) - amount
      if (left > 0) reserved.set(acc.id, left)
      else reserved.delete(acc.id)
    },
    acquire(acc) {
      // 永久免费的网页临时账户：限流和免费版一样，只靠 nginx 的每 IP 并发 1，不占付费总并发
      if (acc.promo && freeForever) return { release() {} }
      if ((active.get(acc.id) || 0) >= perKey) return { error: 'key' }
      if (activeTotal >= globalMax) return { error: 'global' }
      activeTotal++
      active.set(acc.id, (active.get(acc.id) || 0) + 1)
      let done = false
      return {
        release() {
          if (done) return
          done = true
          activeTotal = Math.max(0, activeTotal - 1)
          const left = (active.get(acc.id) || 1) - 1
          if (left <= 0) active.delete(acc.id)
          else active.set(acc.id, left)
        },
      }
    },
    activeCount(acc) {
      return active.get(acc.id) || 0
    },
    /**
     * 记账。onPlan = 请求开始时周卡是否有效（周卡期内开始的请求不计费）。
     * usage = {prompt, cached, completion}；estimated = 没拿到 usage、按流里的片段数估的。
     */
    charge(acc, usage, onPlan, estimated) {
      const prompt = Math.max(0, Math.floor(usage.prompt || 0))
      const cached = Math.min(prompt, Math.max(0, Math.floor(usage.cached || 0)))
      const completion = Math.max(0, Math.floor(usage.completion || 0))
      if (acc.promo) {
        // 限时免费的临时账户：不存盘，只在日志里留一行用量
        log('promo', acc.id.replace(/^promo:/, '').replace(/[.:][0-9a-f]+$/i, '.x'), 'in', prompt, 'out', completion)
        return 0
      }
      acc.uses = (acc.uses || 0) + 1
      acc.inTok = (acc.inTok || 0) + prompt
      acc.cachedTok = (acc.cachedTok || 0) + cached
      acc.outTok = (acc.outTok || 0) + completion
      acc.lastUsed = new Date().toISOString()
      if (estimated) acc.estimated = (acc.estimated || 0) + 1
      let cost = 0
      if (!onPlan) {
        // 价格是 美元/百万 token = 1e3 纳美元/token
        cost = Math.round((prompt - cached) * price.input * 1e3 + cached * price.cached * 1e3 + completion * price.output * 1e3)
        acc.balance -= cost
        acc.spent = (acc.spent || 0) + cost
      }
      saveLater()
      return cost
    },
    summary,

    /** 页面上的价目表 */
    async products() {
      const r = await currentRate()
      return {
        model: PAID_MODEL,
        currency: 'USD',
        price_per_million: { ...price },
        week: { cny: weekFen / 100, days: 7, max_concurrent: perKey },
        topups: topups.map((usd) => ({ usd, cny: Math.ceil(usd * r * 100) / 100 })),
        usd_cny: Math.round(r * 1e4) / 1e4,
        max_concurrent: perKey,
        pay_enabled: Boolean(wx) && !freeForever,
        bonus: bonusCny > 0 && !freeForever ? { cny: bonusCny, usd: Math.floor((bonusCny / r) * 1e4) / 1e4 } : null,
        free_until: !freeForever && freeActive() ? new Date(freeUntilMs).toISOString() : null,
        free: freeForever,
      }
    },

    /**
     * 领赠金。acc 有值 → 加到这个 key 上（每个 key 一次）；没有 → 发一个带赠金的新 key（明文只返回这一次）。
     * 返回 {key, usd, cny, account} 或 {status, error, message}
     */
    async claimBonus({ acc, ip }) {
      if (freeForever) return { status: 409, error: 'free', message: '去审查版现在免费，不用领赠金' }
      if (!(bonusCny > 0)) return { status: 503, error: 'bonus_disabled', message: '赠金活动已结束' }
      ip = String(ip || '')
      if (!ip) return { status: 400, error: 'bad_request', message: '认不出来源网络' }
      // 汇率先取好：下面到 save() 之前都是同步的，同一网络并发点两下也只会领到一次
      const r = await currentRate()
      if (acc && acc.bonusAt) return { status: 409, error: 'bonus_claimed', message: '这个 key 已经领过赠金了' }
      const now = Date.now()
      data.bonus = (data.bonus || []).filter((b) => now - Date.parse(b.at) < bonusPerIpDays * 86_400_000)
      // 赠金的「同一个网络」：IPv4 按 /24（换个相邻地址就能再领），IPv6 按 /64
      const bonusNet = (x) => {
        const k = netKey(x)
        return k.includes(':') ? k : k.replace(/\.\d+$/, '.0/24')
      }
      const net = bonusNet(ip)
      if (data.bonus.some((b) => bonusNet(b.ip) === net)) {
        return { status: 429, error: 'bonus_ip_limit', message: `同一个网络 ${bonusPerIpDays} 天内只能领一次赠金` }
      }
      // IPv6：一个 /48（一个机构 / 一条隧道就能拿到）里最多领几次，免得换 /64 刷
      if (net.includes(':')) {
        const n48 = netKey(ip, 48)
        if (data.bonus.filter((b) => netKey(b.ip, 48) === n48).length >= bonusPer48) {
          return { status: 429, error: 'bonus_ip_limit', message: `同一个网络 ${bonusPerIpDays} 天内只能领一次赠金` }
        }
      }
      if (data.bonus.filter((b) => now - Date.parse(b.at) < 86_400_000).length >= bonusGlobalDay) {
        return { status: 429, error: 'bonus_sold_out', message: '今天的赠金已经领完了，明天再来' }
      }
      const usd = Math.floor((bonusCny / r) * 1e4) / 1e4
      let key = null
      if (!acc) {
        let h
        do {
          key = `fcp-${randomBytes(24).toString('hex')}`
          h = digest(key)
        } while (data.accounts[h])
        acc = newAccount(h, 'bonus')
      }
      credit(acc, { usd })
      acc.bonusAt = new Date(now).toISOString()
      acc.bonusUsd = usd
      data.bonus.push({ ip, at: acc.bonusAt, account: acc.id })
      await save()
      log(`bonus ¥${bonusCny} ($${usd}) -> ${acc.id}${key ? ' (new key)' : ''}`)
      return { key, usd, cny: bonusCny, account: summary(acc) }
    },

    /**
     * 下单。acc 有值 = 给已有的付费 key 续费/充值；没有 = 付款后发一个新 key。
     * 返回 {order_id, order_token, code_url, cny, kind, usd} 或 {status, error, message}
     */
    async createOrder({ kind, usd, acc, ip }) {
      if (freeForever) return { status: 409, error: 'free', message: '去审查版现在免费，不用购买' }
      if (!wx) return { status: 503, error: 'pay_disabled', message: '在线支付暂未开通' }
      pruneOrders()
      const now = Date.now()
      const net = netKey(ip)
      // 下面有 await（汇率、微信下单）：正在下的单也算进限额，同一网络并发发很多单也绕不过去
      const recent = Object.values(data.orders).filter((o) => netKey(o.ip) === net && now - Date.parse(o.created) < 3_600_000)
      if (recent.length + (ordering.get(net) || 0) >= ordersPerIpHour) return { status: 429, error: 'too_many_orders', message: '下单太频繁，稍后再试' }
      const pending = Object.values(data.orders).filter((o) => o.status === 'pending').length
      const pendingNet = recent.filter((o) => o.status === 'pending').length
      if (pending + orderingTotal >= 500) return { status: 503, error: 'busy', message: '下单的人太多，稍后再试' }
      if (pendingNet + (ordering.get(net) || 0) >= 8) return { status: 429, error: 'too_many_orders', message: '没付的订单太多了，先付或者等二维码过期' }
      ordering.set(net, (ordering.get(net) || 0) + 1)
      orderingTotal++
      try {
        return await placeOrder({ kind, usd, acc, ip, now })
      } finally {
        orderingTotal--
        const left = (ordering.get(net) || 1) - 1
        if (left > 0) ordering.set(net, left)
        else ordering.delete(net)
      }
    },

    /**
     * 查订单（页面轮询）。没收到通知时每 5 秒最多主动问一次微信。
     * 付款成功且是新 key：返回 key（由 token 现推，不落盘）。
     */
    async orderStatus(id, token) {
      const o = data.orders[String(id || '')]
      if (!o || !sameHash(o.tokenHash, tokenHash(token))) return { status: 404, error: 'not_found', message: '订单不存在' }
      await refreshOrder(o)
      return orderOut(o, token)
    },

    /**
     * 关单（页面换档位、点「不付了」时）：先在微信那边关掉，旧二维码就付不了了。
     * 微信说已经付了（ORDERPAID）就按付款处理，返回 paid（新 key 订单带 key）。
     */
    async closeOrder(id, token) {
      const o = data.orders[String(id || '')]
      if (!o || !sameHash(o.tokenHash, tokenHash(token))) return { status: 404, error: 'not_found', message: '订单不存在' }
      if (o.status === 'pending' && wx) {
        try {
          const r = await wx.close(o.id)
          if (r.ok) {
            o.status = 'closed'
            await save()
          } else {
            o.lastQuery = 0
            await refreshOrder(o)
          }
        } catch (e) {
          log('closeorder failed', o.id, e.message)
          return { status: 502, error: 'pay_unreachable', message: '微信支付暂时连不上，稍后再试' }
        }
      }
      return orderOut(o, token)
    },

    /** 微信支付结果通知。返回 true = 已处理（回 SUCCESS），false = 让微信稍后重发 */
    async handleNotify(xmlText) {
      if (!wx) return false
      const v = wx.verifyNotify(xmlText)
      if (!v.ok) {
        log('notify rejected', v.reason)
        return Boolean(v.ack)
      }
      const o = data.orders[v.outTradeNo]
      if (!o) {
        log('notify for unknown order', v.outTradeNo)
        return true
      }
      const ok = applyPayment(o, v.totalFen, v.transactionId, 'notify')
      // 回 SUCCESS 之前先落盘：回了之后微信不再重发，这时进程挂掉就丢一笔
      try {
        await saving
      } catch (e) {
        log('save after notify failed', e.message)
        return false
      }
      return ok
    },

    /** 把还没结果的订单问一遍微信（平时每分钟自动跑） */
    sweepOrders: sweep,

    // ---- 站长用（keys-admin.mjs） ----
    async adminIssue({ weeks = 0, usd = 0, note = '' } = {}) {
      let key, h
      do {
        key = `fcp-${randomBytes(24).toString('hex')}`
        h = digest(key)
      } while (data.accounts[h])
      const acc = newAccount(h, note)
      credit(acc, { weeks, usd })
      await save()
      return { key, id: acc.id }
    },
    async adminGrant(id, { weeks = 0, usd = 0 } = {}) {
      const acc = Object.values(data.accounts).find((a) => a.id === id)
      if (!acc) return null
      credit(acc, { weeks, usd })
      await save()
      return summary(acc)
    },
    async adminRevoke(id) {
      const acc = Object.values(data.accounts).find((a) => a.id === id)
      if (!acc) return false
      acc.revoked = new Date().toISOString()
      await save()
      return true
    },
    list() {
      return Object.values(data.accounts).map(summary)
    },
    orders() {
      return Object.values(data.orders).map(({ tokenHash: _t, codeUrl: _c, account: _a, ...o }) => o)
    },
    async flush() {
      if (lazyTimer) {
        clearTimeout(lazyTimer)
        lazyTimer = null
        await save()
      }
      await saving
    },
    async reload() {
      await this.flush()
      const fresh = JSON.parse(await readFile(file, 'utf8'))
      fresh.accounts ||= {}
      fresh.orders ||= {}
      data = fresh
    },
  }
}
