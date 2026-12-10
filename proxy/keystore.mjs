/**
 * Free Chat 的 API Key：每人申请一个、互不相同；所有 key 合计同时最多 maxConcurrent 个请求在跑。
 *
 * 只在 Node 部署里用（server.mjs 建好后放进 env.FC_KEY_STORE 交给 handler.js）。
 *
 * 安全：
 * - key = fc- + 192 位随机数，明文只在申请那一刻返回一次，服务端不留。
 * - 文件里只存 HMAC-SHA256(pepper, key)。pepper 不和 key 库放在一起（systemd credential），
 *   key 库文件单独泄露也拿不出、验不了任何 key。查找用定长摘要查表，不按字符逐个比。
 * - 申请：每个 IP 每 perIpHours 小时最多 perIp 个，全站 24 小时最多 globalPerDay 个。
 * - 猜 key：每个 IP 10 分钟内认证失败到 maxFailures 次，之后的请求直接 429。
 * - 吊销：revoke(id)；被吊销的 key 立刻失效。
 */
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { createHmac, randomBytes } from 'node:crypto'
import path from 'node:path'

const KEY_RE = /^Bearer\s+(fc-[0-9a-f]{48})\s*$/i
const DAY = 86_400_000
const FAIL_WINDOW = 600_000

export async function createKeyStore(file, opts = {}) {
  const pepper = String(opts.pepper || '')
  if (pepper.length < 32) throw new Error('API key 库需要至少 32 字符的 pepper（FC_KEY_PEPPER_FILE）')
  // 并发上限是所有 key 合计（owner 12-10：「不是每个 key 同时最多 2 个请求 是总共2」）
  const maxConcurrent = Math.max(1, Number(opts.maxConcurrent) || 2)
  let activeTotal = 0
  const perIp = Math.max(1, Number(opts.perIp) || 2)
  const perIpHours = Math.max(0.1, Number(opts.perIpHours) || 3)
  const globalPerDay = Math.max(1, Number(opts.globalPerDay) || 500)
  const maxFailures = Math.max(1, Number(opts.maxFailures) || 30)
  const digest = (key) => createHmac('sha256', pepper).update(key).digest('hex')

  let data = { keys: {} }
  try {
    data = JSON.parse(await readFile(file, 'utf8'))
    if (!data || typeof data.keys !== 'object') data = { keys: {} }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  }
  const active = new Map() // key id -> 正在跑的请求数
  const failures = new Map() // ip -> [时间戳]
  let saving = Promise.resolve()
  let touchTimer = null

  function save() {
    saving = saving
      .catch(() => {})
      .then(async () => {
        const tmp = `${file}.tmp`
        await writeFile(tmp, JSON.stringify(data), { mode: 0o600 })
        await rename(tmp, file)
      })
    return saving
  }

  function recent(ip) {
    const now = Date.now()
    const since = now - DAY
    const ipSince = now - perIpHours * 3_600_000
    let byIp = 0
    let all = 0
    for (const rec of Object.values(data.keys)) {
      const t = Date.parse(rec.created)
      if (t < since) continue
      all++
      if (rec.ip === ip && t >= ipSince) byIp++
    }
    return { byIp, all }
  }

  function failCount(ip, add) {
    const now = Date.now()
    const list = (failures.get(ip) || []).filter((t) => now - t < FAIL_WINDOW)
    if (add) list.push(now)
    if (list.length) failures.set(ip, list)
    else failures.delete(ip)
    if (failures.size > 50_000) failures.clear()
    return list.length
  }

  return {
    maxConcurrent,
    /** 发一个新 key（明文只在这里出现一次）。超出申请上限返回 {error, message}。 */
    async issue(ip) {
      ip = String(ip || '')
      const { byIp, all } = recent(ip)
      if (all >= globalPerDay) return { error: 'global_limit', message: '今天发出的 API Key 已经到上限，明天再来' }
      if (byIp >= perIp) {
        return { error: 'ip_limit', message: `同一个网络每 ${perIpHours} 小时最多申请 ${perIp} 个 API Key，稍后再来` }
      }
      let key, h
      do {
        key = `fc-${randomBytes(24).toString('hex')}`
        h = digest(key)
      } while (data.keys[h])
      const id = h.slice(0, 12)
      data.keys[h] = { id, created: new Date().toISOString(), ip }
      await save()
      return { key, id }
    },
    /**
     * 认证。返回 {rec} 或 {error: 'invalid' | 'too_many_failures'}。
     * 失败次数按 IP 记；到上限后连正确的 key 也先挡住，等窗口过去。
     */
    authenticate(authorization, ip) {
      ip = String(ip || '')
      if (failCount(ip, false) >= maxFailures) return { error: 'too_many_failures' }
      const m = KEY_RE.exec(String(authorization || ''))
      const rec = m ? data.keys[digest(m[1].toLowerCase())] : null
      if (!rec || rec.revoked) {
        failCount(ip, true)
        return { error: 'invalid' }
      }
      return { rec }
    },
    /** 占一个并发名额（所有 key 合计）；满了返回 null，否则返回只生效一次的 release() */
    acquire(id) {
      if (activeTotal >= maxConcurrent) return null
      activeTotal++
      active.set(id, (active.get(id) || 0) + 1)
      let done = false
      return () => {
        if (done) return
        done = true
        activeTotal = Math.max(0, activeTotal - 1)
        const left = (active.get(id) || 1) - 1
        if (left <= 0) active.delete(id)
        else active.set(id, left)
      }
    },
    activeTotal() {
      return activeTotal
    },
    activeCount(id) {
      return active.get(id) || 0
    },
    /** 记一次使用（只记时间和次数，不记内容），攒 5 秒写一次盘 */
    touch(rec) {
      rec.lastUsed = new Date().toISOString()
      rec.uses = (rec.uses || 0) + 1
      if (!touchTimer) {
        touchTimer = setTimeout(() => {
          touchTimer = null
          save().catch(() => {})
        }, 5000)
      }
    },
    async revoke(id) {
      const rec = Object.values(data.keys).find((r) => r.id === id)
      if (!rec) return false
      rec.revoked = new Date().toISOString()
      await save()
      return true
    },
    list() {
      return Object.values(data.keys)
    },
    count() {
      return Object.keys(data.keys).length
    },
    /** 重新读盘（吊销脚本改完文件后发 SIGHUP 触发）；保留本进程的使用记录 */
    async reload() {
      await saving.catch(() => {})
      const fresh = JSON.parse(await readFile(file, 'utf8'))
      if (!fresh || typeof fresh.keys !== 'object') throw new Error('key 库文件格式不对')
      for (const [h, rec] of Object.entries(fresh.keys)) {
        const old = data.keys[h]
        if (old && !rec.revoked) Object.assign(rec, { lastUsed: old.lastUsed, uses: old.uses })
      }
      data = fresh
    },
  }
}
