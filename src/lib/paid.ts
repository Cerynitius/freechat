/**
 * 去审查付费版：价目、下单、查单、查账户。接口在代理的 /pay/*（下单要先过人机校验）。
 */
import { fetchEndpoint } from './api'
import { setPromoUntil } from './promo'
import { currentToken, refreshToken } from './guard'

export const PAID_MODEL = 'qwen4-35b-uncsr'

export interface Products {
  model: string
  currency: 'USD'
  price_per_million: { input: number; output: number; cached: number }
  week: { cny: number; days: number; max_concurrent: number }
  topups: { usd: number; cny: number }[]
  usd_cny: number
  max_concurrent: number
  pay_enabled: boolean
  /** 赠金：点一下领 cny 元（折成 usd 美元记进余额）；null = 没有赠金 */
  bonus: { cny: number; usd: number } | null
  /** 限时免费截止时间（ISO）；不在限时免费期间为 null */
  free_until?: string | null
  /** 去审查版永久免费：不用付费 key，限流和免费版一样，不卖周卡和赠金 */
  free?: boolean
}

export interface Account {
  id: string
  created: string
  plan_until: string | null
  balance_usd: number
  usage: { requests: number; input_tokens: number; cached_tokens: number; output_tokens: number }
  spent_usd: number
  revoked: boolean
  bonus_claimed: boolean
  max_concurrent: number
}

export interface Order {
  order_id: string
  order_token: string
  kind: 'week' | 'topup'
  usd: number | null
  cny: number
  qr_svg: string
  /** 下单时间（本地），用来判断二维码是否过期 */
  at: number
  /** 给哪个 key 续费；空 = 付款后发新 key */
  forKey: string
}

export interface OrderStatus {
  order_id: string
  status: 'pending' | 'paid' | 'closed' | 'expired'
  key?: string
  account?: Account
}

/** 没付完的订单存在本地：关掉设置、刷新页面后还能接着查 */
const ORDER_STORE = 'freechat.paidOrder'
/** 二维码 2 小时后失效 */
export const ORDER_TTL_MS = 2 * 3600 * 1000

export function loadOrder(): Order | null {
  try {
    const o = JSON.parse(localStorage.getItem(ORDER_STORE) || 'null') as Order | null
    // 多留一个小时：过了二维码有效期也要再问一次服务器（可能最后一刻付了），由服务器说过期才丢
    return o && o.order_id && Date.now() - o.at < ORDER_TTL_MS + 3_600_000 ? o : null
  } catch {
    return null
  }
}

export function saveOrder(o: Order | null): void {
  if (o) localStorage.setItem(ORDER_STORE, JSON.stringify(o))
  else localStorage.removeItem(ORDER_STORE)
}

async function json<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { error?: { message?: string } }) | null
  if (!res.ok || !body) throw new Error(body?.error?.message || `请求失败（${res.status}）`)
  return body
}

export async function getProducts(): Promise<Products> {
  const p = await json<Products>(await fetchEndpoint('/pay/products', { cache: 'no-store' }))
  setPromoUntil(p.free_until, p.free)
  return p
}

export const money = (usd: number): string => `$${usd.toFixed(usd !== 0 && Math.abs(usd) < 0.01 ? 4 : 2)}`
export const day = (iso: string): string =>
  new Date(iso).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

export async function getAccount(key: string): Promise<Account | 'invalid'> {
  const res = await fetchEndpoint('/pay/account', { headers: { 'X-FC-Paid-Key': key }, cache: 'no-store' })
  if (res.status === 401) return 'invalid'
  return json<Account>(res)
}

export async function createOrder(kind: 'week' | 'topup', usd: number | null, forKey: string): Promise<Order> {
  const post = (token: string | undefined): Promise<Response> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token) headers['X-FC-Token'] = token
    if (forKey) headers['X-FC-Paid-Key'] = forKey
    return fetchEndpoint('/pay/order', { method: 'POST', headers, body: JSON.stringify({ kind, usd }), cache: 'no-store' })
  }
  let res = await post(currentToken() || (await refreshToken()) || undefined)
  if (res.status === 401) {
    const body = await res.clone().text()
    if (body.includes('token_')) res = await post((await refreshToken()) || undefined)
  }
  const o = await json<Omit<Order, 'at' | 'forKey'>>(res)
  return { ...o, at: Date.now(), forKey }
}

export interface BonusResult {
  /** 新发的付费 key（之前没有 key 时）；加到已有 key 上时为 null */
  key: string | null
  usd: number
  cny: number
  account: Account
}

/** 领赠金：forKey 有值就加到这个 key 上，没有就发一个带赠金的新 key */
export async function claimBonus(forKey: string): Promise<BonusResult> {
  const post = (token: string | undefined): Promise<Response> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token) headers['X-FC-Token'] = token
    if (forKey) headers['X-FC-Paid-Key'] = forKey
    return fetchEndpoint('/pay/bonus', { method: 'POST', headers, body: '{}', cache: 'no-store' })
  }
  let res = await post(currentToken() || (await refreshToken()) || undefined)
  if (res.status === 401) {
    const body = await res.clone().text()
    if (body.includes('token_')) res = await post((await refreshToken()) || undefined)
  }
  return json<BonusResult>(res)
}

/** 关单：换档位、不付了时先在微信那边关掉旧二维码；已经付了的话返回 paid（新 key 订单带 key） */
export async function closeOrder(o: Order): Promise<OrderStatus> {
  return json<OrderStatus>(
    await fetchEndpoint('/pay/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: o.order_id, order_token: o.order_token }),
      cache: 'no-store',
    }),
  )
}

export async function orderStatus(o: Order): Promise<OrderStatus> {
  return json<OrderStatus>(
    await fetchEndpoint('/pay/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: o.order_id, order_token: o.order_token }),
      cache: 'no-store',
    }),
  )
}
