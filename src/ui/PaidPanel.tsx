import { useCallback, useEffect, useState } from 'react'
import { Copy, Eye, EyeSlash, Gift, X } from '@phosphor-icons/react'
import {
  claimBonus,
  closeOrder,
  createOrder,
  day,
  money,
  getAccount,
  getProducts,
  loadOrder,
  orderStatus,
  ORDER_TTL_MS,
  PAID_MODEL,
  saveOrder,
  type Account,
  type Order,
  type OrderStatus,
  type Products,
} from '@/lib/paid'
import { useApp } from '@/state/store'

const DEFAULT_BASE = 'https://freechat.truthailabs.com/v1'
const DIRECT_BASE = 'https://fcapi.ruixiuzhang.com:1920/freechat/api/v1'

const yuan = (cny: number): string => `¥${cny.toFixed(2)}`
const mask = (key: string): string => `${key.slice(0, 8)}${'•'.repeat(12)}${key.slice(-4)}`
const tokens = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n))

/**
 * 设置 → 去审查版：价目、我的付费 key（余额 / 周卡 / 用量）、微信扫码买周卡或充值、调用方式。
 */
export function PaidPanel(): React.ReactElement {
  const pushToast = useApp((s) => s.pushToast)
  const paidKey = useApp((s) => s.settings.paidKey)
  const uncensored = useApp((s) => s.settings.uncensored)
  const updateSettings = useApp((s) => s.updateSettings)
  const [products, setProducts] = useState<Products | null>(null)
  const [account, setAccount] = useState<Account | 'invalid' | null>(null)
  const [order, setOrder] = useState<Order | null>(loadOrder)
  const [shown, setShown] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [orderError, setOrderError] = useState('')
  const [pasting, setPasting] = useState(false)
  const [claiming, setClaiming] = useState(false)

  const refreshAccount = useCallback(async (key: string) => {
    if (!key) return setAccount(null)
    try {
      setAccount(await getAccount(key))
    } catch {
      // 连不上就先不显示余额
    }
  }, [])

  useEffect(() => {
    getProducts().then(setProducts, () => setProducts(null))
  }, [])
  useEffect(() => {
    void refreshAccount(paidKey)
  }, [paidKey, refreshAccount])

  // 订单付了：新 key 订单收下 key，续费 / 充值刷新余额
  const onPaid = useCallback(
    (o: Order, s: OrderStatus): void => {
      saveOrder(null)
      setOrder(null)
      if (s.key) {
        updateSettings({ paidKey: s.key, uncensored: true, allam: false })
        setShown(true)
        pushToast({ text: '付款成功：去审查版 key 已生成，保存在这个浏览器里，聊天已切到去审查版', tone: 'ok' })
      } else {
        pushToast({ text: o.kind === 'week' ? '付款成功：周卡已加到当前 key' : '付款成功：余额已充到当前 key', tone: 'ok' })
        void refreshAccount(o.forKey)
      }
    },
    [pushToast, refreshAccount, updateSettings],
  )

  // 有没付完的订单：每 2 秒查一次。过期由服务器判断（它过期前会最后问一次微信）
  useEffect(() => {
    if (!order) return
    let stop = false
    const tick = async (): Promise<void> => {
      if (stop) return
      try {
        const s = await orderStatus(order)
        if (stop) return
        if (s.status === 'paid') return onPaid(order, s)
        if (s.status === 'closed' || s.status === 'expired') {
          saveOrder(null)
          setOrder(null)
          pushToast({ text: s.status === 'expired' ? '二维码已过期，重新下单吧' : '订单已关闭', tone: 'warn' })
          return
        }
      } catch {
        // 网络抖动：下一轮再查
      }
      timer = window.setTimeout(() => void tick(), Date.now() - order.at > ORDER_TTL_MS ? 15000 : 2000)
    }
    let timer = window.setTimeout(() => void tick(), 1500)
    return () => {
      stop = true
      window.clearTimeout(timer)
    }
  }, [order, pushToast, onPaid])

  /** 不要这张单了（换档位 / 不付了）：先在微信那边关掉；关的时候发现已经付了就按付款处理，返回 true */
  const dropOrder = useCallback(
    async (o: Order): Promise<boolean> => {
      try {
        const s = await closeOrder(o)
        if (s.status === 'paid') {
          onPaid(o, s)
          return true
        }
      } catch {
        // 关单失败：二维码 2 小时后自己失效；服务器每分钟查一次没结果的单，付了也会入账
      }
      saveOrder(null)
      setOrder((cur) => (cur && cur.order_id === o.order_id ? null : cur))
      return false
    },
    [onPaid],
  )

  const copy = (text: string, what: string): void => {
    void navigator.clipboard.writeText(text).then(
      () => pushToast({ text: `已复制${what}`, tone: 'ok' }),
      () => pushToast({ text: '复制失败，手动选中复制吧', tone: 'error' }),
    )
  }

  // 本地有 key 就一律给它续费 / 充值（查账户失败也不例外，免得生成新 key 把旧的顶掉）；确认作废了才买新的
  const usable = Boolean(paidKey) && account !== 'invalid' && !(account && account.revoked)

  const buy = useCallback(
    async (kind: 'week' | 'topup', usd: number | null): Promise<void> => {
      setBusy(true)
      setOrderError('')
      try {
        // 换档位：旧二维码先在微信那边关掉，免得付了旧的却丢了这张单（新 key 订单的 key 只能凭这张单取）
        if (order && (await dropOrder(order))) return
        const o = await createOrder(kind, usd, usable ? paidKey : '')
        saveOrder(o)
        setOrder(o)
      } catch (e) {
        setOrderError(e instanceof Error ? e.message : '下单失败')
      } finally {
        setBusy(false)
      }
    },
    [paidKey, usable, order, dropOrder],
  )

  // 还没有付费 key：打开就给周卡的二维码（扫码就能买），选别的档位再换
  const [autoOrdered, setAutoOrdered] = useState(false)
  useEffect(() => {
    if (autoOrdered || paidKey || order || !products?.pay_enabled) return
    setAutoOrdered(true)
    void buy('week', null)
  }, [autoOrdered, paidKey, order, products, buy])

  const bonus = async (): Promise<void> => {
    setClaiming(true)
    try {
      const r = await claimBonus(usable ? paidKey : '')
      if (r.key) {
        // 新 key：没付的「新 key」订单作废，不然付了会再发一个 key 把这个顶掉
        if (order && !order.forKey) void dropOrder(order)
        updateSettings({ paidKey: r.key, uncensored: true, allam: false })
        setShown(true)
        pushToast({ text: `已领取 ¥${r.cny} 赠金（${money(r.usd)}）：付费 key 已保存在这个浏览器里，聊天已切到去审查版`, tone: 'ok' })
      } else {
        setAccount(r.account)
        pushToast({ text: `已领取 ¥${r.cny} 赠金（${money(r.usd)}），加到当前 key 上`, tone: 'ok' })
      }
    } catch (e) {
      pushToast({ text: e instanceof Error ? e.message : '领取失败', tone: 'error' })
    } finally {
      setClaiming(false)
    }
  }

  const saveDraft = async (): Promise<void> => {
    const key = draft.trim()
    if (!/^fcp-[0-9a-f]{48}$/i.test(key)) {
      pushToast({ text: '付费 key 的格式是 fcp- 加 48 位字母数字', tone: 'error' })
      return
    }
    const a = await getAccount(key).catch(() => null)
    if (a === 'invalid') {
      pushToast({ text: '这个付费 key 无效或已吊销', tone: 'error' })
      return
    }
    // 粘贴了已有的 key：没付的「新 key」订单作废，免得付了再发一个新 key 把它顶掉
    if (order && !order.forKey) void dropOrder(order)
    updateSettings({ paidKey: key.toLowerCase(), uncensored: true, allam: false })
    setDraft('')
    setPasting(false)
    pushToast({ text: '已保存付费 key，聊天已切到去审查版', tone: 'ok' })
  }

  const acc = account && account !== 'invalid' ? account : null
  const planOn = Boolean(acc?.plan_until)
  const p = products

  const prices = (
    <div className="paid-prices">
      <div className="paid-price">
        <div className="paid-price__name">周卡</div>
        <div className="paid-price__value">{yuan(p?.week.cny ?? 30)} / 7 天</div>
        <div className="paid-price__note">不限量，同时最多 {p?.week.max_concurrent ?? 4} 个请求</div>
      </div>
      <div className="paid-price">
        <div className="paid-price__name">按量（每百万 token）</div>
        <div className="paid-price__value">
          输入 {money(p?.price_per_million.input ?? 0.6)} · 输出 {money(p?.price_per_million.output ?? 3.6)}
        </div>
        <div className="paid-price__note">
          缓存命中的输入 {money(p?.price_per_million.cached ?? 0.03)}
          {p ? `；充值按 1 美元 = ${p.usd_cny.toFixed(4)} 元折算` : ''}
        </div>
      </div>
    </div>
  )

  if (p?.free) {
    return (
      <div className="apikey-panel">
        <section>
          <h3 className="settings-h">去审查版</h3>
          <p className="mb-3 text-[12px] leading-[1.6] text-muted">
            {`去审查版是同一个 Qwen4-35B 去掉拒答后的版本（${PAID_MODEL}），现在免费：不用付费 key，限流和免费版一样。`}
          </p>
          <div className="settings-row">
            <div className="min-w-0">
              <div className="text-[13.5px] text-ink">聊天用去审查版</div>
              <div className="mt-0.5 text-[12px] leading-[1.55] text-muted">关掉就回到有审查的版本；输入框下面也能切换</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={uncensored}
              aria-label="聊天用去审查版"
              className={uncensored ? 'switch is-on' : 'switch'}
              onClick={() => updateSettings({ uncensored: !uncensored, allam: false })}
            >
              <span />
            </button>
          </div>
        </section>
        <section>
          <h3 className="settings-h">API 调用</h3>
          <div className="apikey-row">
            <span className="apikey-label">模型</span>
            <code className="apikey-val">{PAID_MODEL}</code>
          </div>
          <pre className="apikey-example">{`curl ${DEFAULT_BASE}/chat/completions \\
  -H "Authorization: Bearer fc-…" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${PAID_MODEL}","messages":[{"role":"user","content":"你好"}]}'`}</pre>
          <p className="mt-2 text-[12px] leading-[1.6] text-muted">
            用「API Key」页申请的普通 key（fc-…），把 model 设成上面这个就行；并发限制和普通模型一样。
          </p>
        </section>
      </div>
    )
  }

  return (
    <div className="apikey-panel">
      <section>
        <h3 className="settings-h">去审查版</h3>
        <p className="mb-3 text-[12px] leading-[1.6] text-muted">
          {`去审查版是同一个 Qwen4-35B 去掉拒答后的版本（${PAID_MODEL}），网页聊天和 API 都能用，付费使用。两种方式可以叠加：周卡期内不计量，周卡到期后按量从余额里扣。`}
        </p>
        {paidKey ? prices : null}
      </section>

      {paidKey ? (
        <section>
          <h3 className="settings-h">我的付费 Key</h3>
          <div className="apikey-line">
            <code className="apikey-val">{shown ? paidKey : mask(paidKey)}</code>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={() => setShown(!shown)}
              aria-label={shown ? '隐藏' : '显示'}
              title={shown ? '隐藏' : '显示'}
            >
              {shown ? <EyeSlash size={15} /> : <Eye size={15} />}
            </button>
            <button type="button" className="btn btn-ghost settings-btn" onClick={() => copy(paidKey, '付费 key')}>
              <Copy size={14} weight="bold" />
              复制
            </button>
          </div>
          <div className="apikey-meta">
            {account === 'invalid' || acc?.revoked ? (
              <span className="apikey-bad">这个 key 无效或已吊销</span>
            ) : acc ? (
              <>
                <span>{planOn ? `周卡到 ${day(acc.plan_until as string)}` : '没有周卡'}</span>
                <span>余额 {money(acc.balance_usd)}</span>
                <span>已扣 {money(acc.spent_usd)}</span>
                <span>
                  {acc.usage.requests} 次请求 · 输入 {tokens(acc.usage.input_tokens)} · 输出 {tokens(acc.usage.output_tokens)}
                </span>
              </>
            ) : null}
          </div>
          <div className="settings-row mt-2">
            <div className="min-w-0">
              <div className="text-[13.5px] text-ink">聊天用去审查版</div>
              <div className="mt-0.5 text-[12px] leading-[1.55] text-muted">关掉就回到免费的有审查版本；输入框下面也能切换</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={uncensored}
              aria-label="聊天用去审查版"
              className={uncensored ? 'switch is-on' : 'switch'}
              onClick={() => updateSettings({ uncensored: !uncensored, allam: false })}
            >
              <span />
            </button>
          </div>
          <button
            type="button"
            className="btn btn-ghost settings-btn settings-btn--danger mt-1"
            onClick={() => {
              updateSettings({ paidKey: '', uncensored: false })
              setAccount(null)
              pushToast({ text: '已从这个浏览器移除（key 本身仍然有效，先复制保存好）', tone: 'info' })
            }}
          >
            <X size={14} weight="bold" />
            从这个浏览器移除
          </button>
        </section>
      ) : null}

      <section>
        <h3 className="settings-h">{usable ? '续周卡 / 充值' : '扫码购买'}</h3>
        {p && !p.pay_enabled ? (
          <p className="text-[12px] leading-[1.6] text-muted">在线支付暂未开通。</p>
        ) : (
          <>
            <div className="paid-buy" role="radiogroup" aria-label="选择购买的档位">
              <button
                type="button"
                role="radio"
                aria-checked={order?.kind === 'week'}
                className={`btn btn-ghost settings-btn${order?.kind === 'week' ? ' is-on' : ''}`}
                disabled={busy || !p}
                onClick={() => order?.kind !== 'week' && void buy('week', null)}
              >
                周卡 {yuan(p?.week.cny ?? 30)}
              </button>
              {(p?.topups ?? []).map((t) => {
                const on = order?.kind === 'topup' && order.usd === t.usd
                return (
                  <button
                    key={t.usd}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    className={`btn btn-ghost settings-btn${on ? ' is-on' : ''}`}
                    disabled={busy}
                    onClick={() => !on && void buy('topup', t.usd)}
                  >
                    充值 {money(t.usd)}
                    <span className="text-faint">{yuan(t.cny)}</span>
                  </button>
                )
              })}
            </div>
            {order ? (
              <div className="paid-order mt-3">
                <img className="paid-qr" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(order.qr_svg)}`} alt="微信支付二维码" />
                <div className="min-w-0">
                  <div className="text-[13.5px] text-ink">
                    {order.kind === 'week' ? '周卡' : `充值 ${money(order.usd ?? 0)}`} · {yuan(order.cny)}
                  </div>
                  <div className="mt-1 text-[12px] leading-[1.6] text-muted">
                    用微信扫码支付。手机上可以截图，再在微信「扫一扫」里从相册选这张图。付款后这里会自动更新
                    {order.forKey ? '，加到当前 key 上。' : '，并生成付费 key 保存在这个浏览器里（服务器不存明文，记得复制备份）。'}
                  </div>
                  <div className="paid-wait">{busy ? '换二维码中…' : '等待付款…'}</div>
                  {usable ? (
                    <button
                      type="button"
                      className="btn btn-ghost settings-btn mt-2"
                      onClick={() => void dropOrder(order)}
                    >
                      <X size={14} weight="bold" />
                      不付了
                    </button>
                  ) : null}
                </div>
              </div>
            ) : !usable ? (
              <div className="paid-order mt-3">
                <div className="paid-qr paid-qr--empty">{orderError ? '' : '二维码生成中…'}</div>
                {orderError ? (
                  <div className="min-w-0">
                    <div className="text-[12px] leading-[1.6] text-[var(--color-red-ink)]">{orderError}</div>
                    <button type="button" className="btn btn-ghost settings-btn mt-2" disabled={busy} onClick={() => void buy('week', null)}>
                      重新生成二维码
                    </button>
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="mt-2 text-[12px] leading-[1.6] text-muted">选一个档位出二维码；付款后加到当前 key 上，周卡续买会顺延 7 天。</p>
            )}
          </>
        )}
        {p?.bonus && !(usable && acc?.bonus_claimed) ? (
          <div className="paid-bonus">
            <div className="min-w-0">
              <div className="text-[13.5px] text-ink">免费领 ¥{p.bonus.cny} 赠金</div>
              <div className="mt-0.5 text-[12px] leading-[1.55] text-muted">
                {`折合 ${money(p.bonus.usd)} 记进余额，按量使用；${usable ? '加到当前 key 上' : '领取后生成付费 key 保存在这个浏览器里'}。每个 key、每个网络 7 天内限领一次。`}
              </div>
            </div>
            <button type="button" className="btn btn-ghost settings-btn" disabled={claiming || (usable && !acc)} onClick={() => void bonus()}>
              <Gift size={14} weight="bold" />
              {claiming ? '领取中…' : '领取'}
            </button>
          </div>
        ) : null}
        {!paidKey ? (
          pasting ? (
            <div className="apikey-line mt-3">
              <input
                className="paid-input"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void saveDraft()}
                placeholder="粘贴已有的付费 key：fcp-…"
                spellCheck={false}
                autoComplete="off"
                aria-label="付费 key"
                autoFocus
              />
              <button type="button" className="btn btn-ghost settings-btn" disabled={!draft.trim()} onClick={() => void saveDraft()}>
                保存
              </button>
            </div>
          ) : (
            <button type="button" className="paid-link mt-3" onClick={() => setPasting(true)}>
              已经有付费 key？粘贴进来
            </button>
          )
        ) : null}
      </section>

      {paidKey ? null : (
        <section>
          <h3 className="settings-h">价格</h3>
          {prices}
        </section>
      )}

      <section>
        <h3 className="settings-h">API 调用</h3>
        <div className="apikey-row">
          <span className="apikey-label">Base URL</span>
          <code className="apikey-val">{DEFAULT_BASE}</code>
          <button type="button" className="btn btn-ghost settings-btn" onClick={() => copy(DEFAULT_BASE, ' Base URL')}>
            <Copy size={14} weight="bold" />
            复制
          </button>
        </div>
        <div className="apikey-row">
          <span className="apikey-label">国内直连</span>
          <code className="apikey-val">{DIRECT_BASE}</code>
          <button type="button" className="btn btn-ghost settings-btn" onClick={() => copy(DIRECT_BASE, '国内直连地址')}>
            <Copy size={14} weight="bold" />
            复制
          </button>
        </div>
        <div className="apikey-row">
          <span className="apikey-label">模型</span>
          <code className="apikey-val">{PAID_MODEL}</code>
        </div>
        <pre className="apikey-example">{`curl ${DEFAULT_BASE}/chat/completions \\
  -H "Authorization: Bearer fcp-…" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${PAID_MODEL}","messages":[{"role":"user","content":"你好"}]}'`}</pre>
        <p className="mt-2 text-[12px] leading-[1.6] text-muted">
          {`用付费 key（fcp-…）调用时模型固定为 ${PAID_MODEL}，每个 key 同时最多 ${p?.max_concurrent ?? 4} 个请求；余额不足且没有周卡时返回 402。GET /v1/key 查余额和用量。`}
        </p>
      </section>
    </div>
  )
}
