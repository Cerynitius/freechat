/**
 * 人机校验令牌（服务端见 proxy/guard.js）。
 *
 * 公开站点的聊天入口要带一个短期令牌才放行。令牌靠一次工作量证明换来：
 * 服务端出一道题（找一个数 n，使 SHA-256(salt + n) 等于给定值），页面算出来交回去。
 * 页面打开时先在后台换好；过期或换了网络时，聊天请求会收到 401，再换一次重试。
 *
 * 服务端没开这道闸（本地开发、自建代理）时，出题接口不存在，这里什么也不做，
 * 请求也不带令牌头 —— 不会多一次 CORS 预检要求。
 */
import { endpoint } from './api'

const STORAGE_KEY = 'free-chat.token'
/** 离过期不到这么久就当已经过期，免得发出去的路上正好过期 */
const MARGIN_MS = 30_000

interface Stored {
  token: string
  expiresAt: number
}

interface Challenge {
  algorithm: string
  salt: string
  challenge: string
  maxnumber: number
  signature: string
}

let cached: Stored | null = load()
let inflight: Promise<string | null> | null = null
let renewTimer: number | undefined
/** 离过期还有这么久时，页面在前台就提前在后台换新的 */
const RENEW_BEFORE_MS = 60_000

function load(): Stored | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as Stored
    return typeof v?.token === 'string' && typeof v?.expiresAt === 'number' ? v : null
  } catch {
    return null
  }
}

function save(v: Stored | null): void {
  cached = v
  scheduleRenew()
  try {
    if (v) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(v))
    else sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // 隐私模式等存不了：只放内存里
  }
}

function scheduleRenew(): void {
  window.clearTimeout(renewTimer)
  if (!cached) return
  const wait = Math.max(5_000, cached.expiresAt - RENEW_BEFORE_MS - Date.now())
  renewTimer = window.setTimeout(() => {
    // 页面在后台就不续了：回来发消息时 401 那条路会再换
    if (document.visibilityState === 'visible') void renew()
  }, wait)
}

/** 换一个新令牌，旧的在换到之前照常用。同一时间只跑一次。 */
function renew(): Promise<string | null> {
  inflight ||= obtain()
    .catch(() => null)
    .finally(() => {
      inflight = null
    })
  return inflight
}

/** 现在手里能用的令牌；没有或快过期了就是 undefined */
export function currentToken(): string | undefined {
  if (cached && cached.expiresAt - MARGIN_MS > Date.now()) return cached.token
  return undefined
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function sameBytes(a: ArrayBuffer, b: Uint8Array): boolean {
  const x = new Uint8Array(a)
  if (x.length !== b.length) return false
  for (let i = 0; i < x.length; i++) if (x[i] !== b[i]) return false
  return true
}

/** 解题：一批一批并发算 SHA-256，批与批之间让出主线程。 */
async function solve(c: Challenge, signal?: AbortSignal): Promise<number | null> {
  const target = hexToBytes(c.challenge)
  const enc = new TextEncoder()
  const BATCH = 2000
  for (let start = 0; start <= c.maxnumber; start += BATCH) {
    if (signal?.aborted) return null
    const end = Math.min(start + BATCH, c.maxnumber + 1)
    const jobs: Promise<ArrayBuffer>[] = []
    for (let n = start; n < end; n++) jobs.push(crypto.subtle.digest('SHA-256', enc.encode(c.salt + n)))
    const hashes = await Promise.all(jobs)
    for (let i = 0; i < hashes.length; i++) if (sameBytes(hashes[i], target)) return start + i
  }
  return null
}

async function obtain(signal?: AbortSignal): Promise<string | null> {
  const res = await fetch(`${endpoint()}/tools/challenge`, { cache: 'no-store', signal })
  if (!res.ok) return null
  const c = (await res.json()) as Challenge
  if (c?.algorithm !== 'SHA-256' || typeof c.salt !== 'string') return null
  const number = await solve(c, signal)
  if (number === null) return null
  const r = await fetch(`${endpoint()}/tools/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ salt: c.salt, number, challenge: c.challenge, signature: c.signature }),
    signal,
  })
  if (!r.ok) return null
  const v = (await r.json()) as { token?: string; expiresAt?: number }
  if (typeof v.token !== 'string' || typeof v.expiresAt !== 'number') return null
  save({ token: v.token, expiresAt: v.expiresAt })
  return v.token
}

/**
 * 重新换一个令牌。同一时间只跑一次，几处同时要的话共用结果。
 * 换不到（服务端没开这道闸、网络不通）就是 null。
 */
export function refreshToken(): Promise<string | null> {
  save(null)
  return renew()
}

/** 页面打开时在后台先换好，第一句话不用等。 */
export function prefetchToken(): void {
  if (currentToken()) scheduleRenew()
  else void refreshToken()
}
