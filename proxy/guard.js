/**
 * 公开入口的两道闸：人机校验令牌 + 按 Free Chat 固定参数改写聊天请求。
 *
 * 令牌：页面先做一次工作量证明（找一个数 n，使 SHA-256(salt + n) 等于给定值），
 * 做对了换一个短期令牌，聊天请求带着它（X-FC-Token）才放行。令牌绑访客 IP，
 * 签名密钥默认每次启动随机生成 —— 服务重启后旧令牌全部作废，页面会自己重新校验。
 *
 * 改写：模型、采样参数、max_tokens 上限、系统提示词以服务端为准；
 * 客户端发来的 system 内容只当「用户的自定义指令」附在后面，工具只留 Free Chat 自己那几个。
 *
 * 零依赖，只用 Web Crypto —— Node 18+、Workers、Deno 都能跑。
 */

import policy from './freechat-policy.json' with { type: 'json' }

export const SYSTEM_PROMPT = policy.systemPrompt.join('\n')
/** 旧版页面发的系统提示词：缓存着旧页面的访客还会发来，剥掉，不当自定义指令 */
const LEGACY_PROMPTS = policy.legacySystemPrompts || []

/** 网页聊天可选的其它模型（policy.extraModels），名字 → {prompt, maxTokens} */
const EXTRA_MODELS = new Map(
  Object.entries(policy.extraModels || {}).map(([name, m]) => [
    name,
    { prompt: m.systemPrompt.join('\n'), maxTokens: m.maxTokens || policy.maxTokens },
  ]),
)
const EXTRA_PROMPTS = [...EXTRA_MODELS.values()].map((m) => m.prompt)

/** 请求里的 model 是 extraModels 里的一个就返回它的参数，否则 null（照旧用 Free Chat 默认模型） */
export function extraModel(name) {
  return (typeof name === 'string' && EXTRA_MODELS.get(name)) || null
}

const enc = new TextEncoder()

function toHex(buf) {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('')
}

function randomHex(bytes) {
  const a = new Uint8Array(bytes)
  crypto.getRandomValues(a)
  return toHex(a)
}

async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(text)))
}

/** 长度相同时逐字符比较，不提前退出。 */
function sameString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/**
 * 令牌服务。一个进程一个实例。
 *
 * @param {object} opts
 * @param {string} [opts.secret]      签名密钥；不给就随机生成（重启即作废全部令牌）
 * @param {number} [opts.maxNumber]   工作量证明的搜索范围；平均要算 maxNumber/2 次 SHA-256
 * @param {number} [opts.challengeTtlMs]
 * @param {number} [opts.tokenTtlMs]
 */
export function createGuard(opts = {}) {
  const secret = String(opts.secret || '').trim() || randomHex(32)
  const maxNumber = Math.max(1000, Number(opts.maxNumber) || 100_000)
  const challengeTtlMs = Number(opts.challengeTtlMs) || 120_000
  const tokenTtlMs = Number(opts.tokenTtlMs) || 600_000
  let keyPromise = null
  /** 用过的题：challenge → 过期时间。同一道题只能换一次令牌。 */
  const used = new Map()

  function hmacKey() {
    keyPromise ||= crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    )
    return keyPromise
  }

  async function sign(text) {
    return toHex(await crypto.subtle.sign('HMAC', await hmacKey(), enc.encode(text)))
  }

  function purge(now) {
    if (used.size < 1000) return
    for (const [k, exp] of used) if (exp < now) used.delete(k)
  }

  async function ipTag(ip) {
    return (await sign(`ip:${ip || ''}`)).slice(0, 16)
  }

  return {
    maxNumber,
    tokenTtlMs,

    /** 出一道题。 */
    async challenge() {
      const expires = Date.now() + challengeTtlMs
      const salt = `${expires}.${randomHex(12)}.`
      const number = Math.floor(Math.random() * maxNumber)
      const challenge = await sha256Hex(salt + number)
      const signature = await sign(`c:${challenge}`)
      return { algorithm: 'SHA-256', salt, challenge, maxnumber: maxNumber, signature }
    },

    /**
     * 交卷换令牌。
     * @returns {Promise<{ok: true, token: string, expiresAt: number} | {ok: false, code: string}>}
     */
    async redeem(body, ip) {
      const now = Date.now()
      const { salt, number, challenge, signature } = body || {}
      if (typeof salt !== 'string' || typeof challenge !== 'string' || typeof signature !== 'string') {
        return { ok: false, code: 'bad_solution' }
      }
      if (!Number.isInteger(number) || number < 0 || number > maxNumber) return { ok: false, code: 'bad_solution' }
      if (!sameString(await sign(`c:${challenge}`), signature)) return { ok: false, code: 'bad_solution' }
      const expires = Number(salt.split('.')[0])
      if (!Number.isFinite(expires) || expires < now) return { ok: false, code: 'challenge_expired' }
      if (!sameString(await sha256Hex(salt + number), challenge)) return { ok: false, code: 'bad_solution' }
      if (used.has(challenge)) return { ok: false, code: 'challenge_used' }
      used.set(challenge, expires)
      purge(now)

      const expiresAt = now + tokenTtlMs
      const payload = `${expiresAt}.${await ipTag(ip)}`
      const token = `${payload}.${(await sign(`t:${payload}`)).slice(0, 32)}`
      return { ok: true, token, expiresAt }
    },

    /** @returns {Promise<null | string>} null = 通过；否则是错误码 */
    async check(token, ip) {
      if (!token) return 'token_required'
      const parts = String(token).split('.')
      if (parts.length !== 3) return 'token_invalid'
      const [exp, tag, mac] = parts
      if (!sameString((await sign(`t:${exp}.${tag}`)).slice(0, 32), mac)) return 'token_invalid'
      if (!(Number(exp) > Date.now())) return 'token_expired'
      // 换了网络（手机切基站、开关 VPN）IP 会变：当作过期，页面会自己重新校验
      if (!sameString(await ipTag(ip), tag)) return 'token_expired'
      return null
    },
  }
}

const EFFORTS = new Set(policy.efforts)
const TOOL_NAMES = new Set(policy.toolNames)
const ROLES = new Set(['user', 'assistant', 'tool'])

function clampNumber(value, min, max, fallback) {
  const n = Number(value)
  if (value === undefined || value === null || !Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}

/**
 * 按 Free Chat 的固定参数改写一个 /v1/chat/completions 请求体。
 *
 * 页面的聊天请求改写前后内容一样（起标题的请求会多出 Free Chat 的系统提示词）；
 * 别处拿去当通用 API 用的请求，模型、系统提示词、工具清单、max_tokens 上限都以 Free Chat 为准，
 * n、response_format、logprobs 这类参数一律丢掉。
 *
 * @returns {{ok: true, body: object} | {ok: false, message: string}}
 */
export function enforceChatPolicy(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, message: '请求体必须是 JSON 对象' }
  }
  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    return { ok: false, message: 'messages 必须是非空数组' }
  }

  // 客户端的 system 内容：去掉和 Free Chat 系统提示词重复的开头，剩下的当自定义指令
  const custom = []
  const messages = []
  for (const m of input.messages) {
    if (!m || typeof m !== 'object') continue
    if (m.role === 'system' || m.role === 'developer') {
      let text = textOf(m.content)
      const known = [SYSTEM_PROMPT, ...EXTRA_PROMPTS, ...LEGACY_PROMPTS].find((p) => text.startsWith(p))
      if (known) text = text.slice(known.length)
      text = text.trim()
      if (text.startsWith(policy.customHeader.trim())) text = text.slice(policy.customHeader.trim().length).trim()
      if (text) custom.push(text)
      continue
    }
    if (!ROLES.has(m.role)) continue
    messages.push(m)
  }
  if (messages.length === 0) return { ok: false, message: 'messages 里没有 user / assistant / tool 消息' }

  // 网页聊天可选的其它模型（extraModels）：自己的系统提示词和 max_tokens 上限，不带工具和 reasoning_effort
  const extra = extraModel(input.model)
  const basePrompt = extra ? extra.prompt : SYSTEM_PROMPT
  const cap = extra ? extra.maxTokens : policy.maxTokens

  const customText = custom.join('\n\n').slice(0, policy.customMaxChars)
  const system = customText ? `${basePrompt}\n\n${policy.customHeader}${customText}` : basePrompt

  const asked = Number(input.max_tokens)
  const maxTokens = Number.isFinite(asked) && asked >= 1 ? Math.min(Math.floor(asked), cap) : cap

  const body = {
    model: extra ? input.model : policy.model,
    messages: [{ role: 'system', content: system }, ...messages],
    stream: true,
    // 采样参数只限范围：页面起标题时用的是更低的温度
    temperature: clampNumber(input.temperature, 0, 2, policy.temperature),
    top_p: clampNumber(input.top_p, 0.01, 1, policy.topP),
    max_tokens: maxTokens,
  }
  if (extra) return { ok: true, body }
  if (EFFORTS.has(input.reasoning_effort)) body.reasoning_effort = input.reasoning_effort

  if (Array.isArray(input.tools)) {
    const tools = input.tools.filter(
      (t) => t && t.type === 'function' && t.function && TOOL_NAMES.has(t.function.name),
    )
    if (tools.length) body.tools = tools
  }
  return { ok: true, body }
}
