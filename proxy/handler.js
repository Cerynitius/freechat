/**
 * CORS + SSE 反向代理的核心逻辑。
 *
 * 为什么需要它：上游 API 一个 CORS 响应头都没有，而且 OPTIONS 预检会被它的
 * nginx 鉴权层以 401 挡掉。浏览器里的 JS 因此无法直连，只能在中间站一层。
 * 这一层干三件事：补 CORS 头、注入留在服务端的 key、把 SSE 原样流式透传。
 *
 * 零运行时依赖，只用 Web 标准 API —— 同一份代码能在 Cloudflare Workers、
 * Deno Deploy、Vercel Edge 和 Node 上跑，env 的差异全部收敛到 resolveEnv()。
 */

import { TOOL_PATHS, handleToolRequest } from './tools.js'
import { createGuard, enforceChatPolicy, extraModel } from './guard.js'
import { meterBody } from './meter.js'
import { qrSvg } from './qr.mjs'
import policy from './freechat-policy.json' with { type: 'json' }

/** 上游地址不写进代码：用环境变量 UPSTREAM（或 --upstream）给出，形如 https://<源站>:1920；http:// 会被 nginx 用 400 挡掉。 */
export const DEFAULT_UPSTREAM = ''

/**
 * 上游只放行这三条路径。代理保持同样的白名单 —— 不多不少，
 * 免得代理变成一个可以任意探上游的跳板。
 *
 * 工具那几条是代理自己处理的（不往上游走）：搜索、抓页面、认字、读文档。
 */
const ALLOWED_PATHS = [
  '/v1/chat/completions',
  '/v1/models',
  '/health',
  ...TOOL_PATHS,
]

/**
 * 逐跳头：连接级别的信息，只对当前这一跳有意义，转发出去只会让下游出错
 * （尤其是 transfer-encoding：Node 会自己决定分帧方式）。
 */
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/**
 * 把各个运行时的环境变量揉成一个对象。
 *
 * 平台差异：
 *   - Cloudflare Workers: env 由平台注入（fetch 的第二个参数）
 *   - Deno Deploy:        env 也是第二个参数；本地跑则是 Deno.env
 *   - Vercel Edge:        只有 process.env
 *   - Node:               process.env
 *
 * 显式传进来的 env 优先级最高 —— 平台注入的值最权威，最后 put 覆盖前面的。
 */
function resolveEnv(explicit) {
  const merged = {}
  const put = (source) => {
    if (!source || typeof source !== 'object') return
    for (const key of Object.keys(source)) {
      const value = source[key]
      if (value !== undefined && value !== null) merged[key] = value
    }
  }
  put(globalThis.process?.env)
  try {
    put(globalThis.Deno?.env?.toObject?.())
  } catch {
    // Deno 没给 --allow-env 时 toObject() 会抛错，忽略即可
  }
  put(explicit)
  return merged
}

/** 解析配置。ALLOWED_ORIGINS 是逗号分隔的 Origin 白名单，空 = 放行全部。 */
function resolveConfig(env) {
  const source = resolveEnv(env)
  const upstream = String(source.UPSTREAM || DEFAULT_UPSTREAM)
    .trim()
    .replace(/\/+$/, '')
  const apiKey = String(source.API_KEY || '').trim()
  const allowedOrigins = String(source.ALLOWED_ORIGINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  return {
    upstream,
    apiKey,
    allowedOrigins,
    // 工具那一套的配置
    searxngUrl: String(source.SEARXNG_URL || '').trim(),
    braveKey: String(source.BRAVE_API_KEY || '').trim(),
    tavilyKey: String(source.TAVILY_API_KEY || '').trim(),
    docUrl: String(source.DOC_URL || 'http://127.0.0.1:8788').trim(),
    /**
     * 前门模式：这个部署是固定入口（Worker），真正的代理在隧道另一头。
     * 这种情况下工具请求要**转发**过去 —— 认字和读文档要本机的 Python 服务，
     * 只有隧道那台机器上才有。
     */
    frontDoor: Boolean(String(source.UPSTREAM_POINTER || '').trim()),
    /** 聊天要带人机校验令牌（X-FC-Token）才放行；/tools/challenge 和 /tools/token 跟着开 */
    requireToken: isOn(source.FC_REQUIRE_TOKEN),
    /** 聊天请求按 Free Chat 固定参数改写（见 guard.js） */
    enforcePolicy: isOn(source.FC_ENFORCE_POLICY),
    /** 前面是自己的 nginx：信它给的 X-Real-IP，并把访客 IP 转给上游 */
    trustProxy: isOn(source.TRUST_PROXY),
    guardOptions: {
      secret: source.FC_TOKEN_SECRET,
      maxNumber: source.FC_POW_MAX,
      tokenTtlMs: Number(source.FC_TOKEN_TTL_SEC) * 1000 || undefined,
    },
  }
}

function isOn(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim())
}

/** 令牌服务一个进程只建一次：签名密钥和「用过的题」都在它里面。 */
let guardInstance = null
function getGuard(config) {
  guardInstance ||= createGuard(config.guardOptions)
  return guardInstance
}

/** 访客 IP —— 只在前面是自己的 nginx 时才信 X-Real-IP。 */
function clientIp(request, config) {
  return config.trustProxy ? String(request.headers.get('X-Real-IP') || '').trim() : ''
}

/** 请求体上限：6 张图（每张不到 520 KB）加上长对话，32 MB 绰绰有余。 */
const MAX_CHAT_BODY = 32 * 1024 * 1024

/**
 * 上游地址可以来自「指针」—— 一个公开可读的文本文件，里面写着当前隧道地址。
 *
 * 为什么需要：隧道地址每次重启都会变。如果把它写死在构建产物里，
 * 换一次隧道就要重新部署一次。改成运行时去读一个指针文件，
 * 换隧道只要更新那个文件，Worker 自己就跟上（见 UPSTREAM_POINTER）。
 */
let pointerCache = { url: '', at: 0 }
const POINTER_TTL_MS = 30_000

async function resolveUpstream(env, config) {
  const pointer = String(env.UPSTREAM_POINTER || '').trim()
  if (!pointer) return config.upstream

  const now = Date.now()
  if (pointerCache.url && now - pointerCache.at < POINTER_TTL_MS) return pointerCache.url

  try {
    // 带分钟级时间戳，绕开 raw 的 5 分钟缓存
    const bust = Math.floor(now / 60000)
    const sep = pointer.includes('?') ? '&' : '?'
    const res = await fetch(pointer + sep + 't=' + bust, { headers: { 'Cache-Control': 'no-cache' } })
    if (!res.ok) throw new Error('pointer HTTP ' + res.status)
    const text = (await res.text()).trim()
    if (!/^https?:\/\//i.test(text)) throw new Error('pointer does not contain a URL')
    pointerCache = { url: text.replace(/\/+$/, ''), at: now }
    return pointerCache.url
  } catch (err) {
    // 指针读不到就沿用上次的结果，别让整条代理挂掉
    console.warn('[proxy] 读上游指针失败：', err && err.message ? err.message : err)
    return pointerCache.url || config.upstream
  }
}

/**
 * 组装 CORS 头。
 *
 * 白名单为空 = 放行全部，回 '*'。
 * 白名单非空时，只有名单内的 Origin 才回 Access-Control-Allow-Origin；
 * 名单外的一律**不设**这个头 —— 回一个别的值（比如回显但标记失败）只会误导
 * 排查的人，该让浏览器自己去拦。
 */
function buildCorsHeaders(origin, allowedOrigins) {
  const headers = new Headers()
  if (allowedOrigins.length === 0) {
    headers.set('Access-Control-Allow-Origin', '*')
  } else if (origin && allowedOrigins.includes(origin)) {
    headers.set('Access-Control-Allow-Origin', origin)
  }
  headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  headers.set(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Accept, X-Requested-With, X-FC-Token, X-FC-Paid-Key',
  )
  headers.set('Access-Control-Expose-Headers', 'Content-Type')
  headers.set('Access-Control-Max-Age', '86400')
  headers.set('Vary', 'Origin')
  return headers
}

/** 统一的 JSON 响应：CORS 头一个都不能少，前端要靠它读错误信息。 */
function jsonResponse(status, payload, cors) {
  const headers = new Headers(cors)
  headers.set('Content-Type', 'application/json; charset=utf-8')
  return new Response(JSON.stringify(payload, null, 2), { status, headers })
}

/**
 * 把错误摊开成人话。
 *
 * Node 自带的 fetch 失败时 message 只是一句 "fetch failed"，真正的原因
 * （连不上、证书过期、超时）藏在 cause 里 —— 不摊开的话排查的人只能看到一句废话。
 */
function describeError(err) {
  const parts = []
  const seen = new Set()
  let current = err
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const name = current.name || 'Error'
    const message = current.message || String(current)
    parts.push(parts.length === 0 ? `${name}: ${message}` : `(${name}: ${message})`)
    current = current.cause
  }
  return parts.join(' <- ')
}

/** 去掉结尾多余的斜杠，让 /v1/models/ 和 /v1/models 走同一条白名单判断。 */
function normalizePath(pathname) {
  const trimmed = pathname.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

/**
 * 组装发往上游的请求头。
 *
 * Authorization：优先用服务端的 key —— 它必须留在服务端，不能落到浏览器。
 * 代理侧没配 key 时才透传客户端带来的 Authorization，这样「没配 secret」
 * 也不是死路（前端在代理自报 hasKey=false 时会退回自己发 key）。
 */
function buildUpstreamHeaders(request, config) {
  const headers = new Headers()
  const contentType = request.headers.get('Content-Type')
  if (contentType) headers.set('Content-Type', contentType)
  const accept = request.headers.get('Accept')
  if (accept) headers.set('Accept', accept)
  if (config.apiKey) {
    headers.set('Authorization', `Bearer ${config.apiKey}`)
  } else {
    const authorization = request.headers.get('Authorization')
    if (authorization) headers.set('Authorization', authorization)
  }
  // 明确要明文：省掉一整类「解压了两遍 / 长度对不上」的坑（见 buildUpstreamResponse）
  headers.set('Accept-Encoding', 'identity')
  if (config.trustProxy) {
    for (const name of ['X-Real-IP', 'X-Forwarded-For']) {
      const value = request.headers.get(name)
      if (value) headers.set(name, value)
    }
  }
  return headers
}

/**
 * GET /__ping —— 真探针，不是「我在运行」的假探针。
 *
 * 部署完第一件事就该 curl 它。Cloudflare Workers 到非标准端口（1920）的连通性
 * 在不同产品线上表现不一致，必须一眼看出「到底通没通」，而不是等聊天失败才发现。
 */
async function handlePing(request, config, cors) {
  const startedAt = Date.now()
  let reachable = false
  let error = null
  let sample = ''
  let upstreamStatus = null

  // 自己兜住超时：连不上的时候不能让探针一直挂着
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  try {
    const res = await fetch(`${config.upstream}/health`, {
      method: 'GET',
      headers: buildUpstreamHeaders(request, config),
      signal: controller.signal,
    })
    upstreamStatus = res.status
    const text = await res.text()
    sample = text.slice(0, 400)
    reachable = true
    if (!res.ok) {
      error = `upstream responded HTTP ${res.status}: ${text.slice(0, 200)}`
    }
  } catch (err) {
    // 原始错误必须原样带出去 —— 吞掉的话排查的人什么都看不到
    error = describeError(err)
  } finally {
    clearTimeout(timer)
  }

  const ok = reachable && upstreamStatus !== null && upstreamStatus >= 200 && upstreamStatus < 300
  return jsonResponse(
    200,
    {
      ok,
      upstream: config.upstream,
      hasKey: Boolean(config.apiKey),
      reachable,
      latencyMs: Date.now() - startedAt,
      error,
      sample,
      time: new Date().toISOString(),
      upstreamStatus,
    },
    cors,
  )
}

/**
 * 把上游响应原样搬回来，再补上 CORS 头。
 *
 * 关键点：body 直接用 res.body（ReadableStream）透传，**绝不能**读成字符串再吐回去
 * —— 那样 SSE 会被攒成一坨，流式就没了。
 */
function buildUpstreamResponse(res, cors) {
  const headers = new Headers()
  for (const [name, value] of res.headers) {
    if (HOP_BY_HOP_HEADERS.has(name)) continue
    headers.set(name, value)
  }

  // Node 自带的 fetch（undici）收到 gzip/br 会自动解压，但**不会**顺手删掉
  // content-encoding 和 content-length。原样转发的话，下游会去解压一段已经
  // 解压过的字节，而且长度也对不上 —— 这对头必须丢掉。
  if (headers.get('Content-Encoding')) {
    headers.delete('Content-Encoding')
    headers.delete('Content-Length')
  }

  // CORS 头以我们为准：上游一个都没有，就算以后上游加了也不该盖掉白名单逻辑
  for (const [name, value] of cors) headers.set(name, value)

  const contentType = headers.get('Content-Type') || ''
  if (contentType.includes('text/event-stream')) {
    headers.set('Content-Type', 'text/event-stream; charset=utf-8')
    headers.set('Cache-Control', 'no-cache, no-transform')
    // 告诉 nginx 别缓冲这条响应，否则流式会被 nginx 攒成一大坨
    headers.set('X-Accel-Buffering', 'no')
    headers.delete('Content-Length')
  }

  const nullBody = res.status === 204 || res.status === 304
  return new Response(nullBody ? null : res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

/**
 * 往上游发请求。
 *
 * body 用流直接接过去（不缓冲）。部分运行时要求流式 body 必须带 duplex:'half'，
 * 万一某个运行时连这个都拒绝，退化成整体读取再发 —— 请求体只是个几百字节的
 * JSON，兜底不伤性能，但至少不会让代理整个挂掉。
 */
async function fetchUpstream(url, init, request) {
  try {
    return await fetch(url, init)
  } catch (err) {
    const message = String(err?.message ?? err)
    if (!/duplex/i.test(message) || !request?.body) throw err
    try {
      const buffered = await request.arrayBuffer()
      const retryInit = { ...init }
      delete retryInit.duplex
      retryInit.body = buffered
      return await fetch(url, retryInit)
    } catch {
      throw err
    }
  }
}

/**
 * 核心入口。Cloudflare Workers / Deno Deploy / Vercel Edge / Node 都调它。
 *
 * @param {Request} request
 * @param {Record<string, string | undefined>} [env] 平台注入的环境变量
 * @returns {Promise<Response>}
 */
export async function handleRequest(request, env) {
  const config = resolveConfig(env)
  const upstream = await resolveUpstream(env, config)
  const cors = buildCorsHeaders(request.headers.get('Origin'), config.allowedOrigins)
  const url = new URL(request.url)
  const path = normalizePath(url.pathname)

  // 预检必须自己应答：上游的 nginx 鉴权层会把 OPTIONS 用 401 挡掉，
  // 等它应答的话浏览器根本不会发出真正的请求。
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors })
  }

  if (path === '/__ping') {
    return handlePing(request, { ...config, upstream }, cors)
  }

  if (config.requireToken && path === '/tools/challenge' && request.method === 'GET') {
    const res = jsonResponse(200, await getGuard(config).challenge(), cors)
    res.headers.set('Cache-Control', 'no-store')
    return res
  }
  if (config.requireToken && path === '/tools/token' && request.method === 'POST') {
    let body = null
    try {
      body = JSON.parse((await request.text()).slice(0, 4096))
    } catch {
      // 落到下面的 bad_solution
    }
    const result = await getGuard(config).redeem(body, clientIp(request, config))
    return result.ok
      ? jsonResponse(200, result, cors)
      : jsonResponse(400, { error: { type: 'auth_error', code: result.code, message: '人机校验没通过' } }, cors)
  }

  // API Key（只在 Node 部署里有：server.mjs 把 key 库放进 env.FC_KEY_STORE）
  const keyStore = env && env.FC_KEY_STORE
  // 去审查付费版（只在 Node 部署里有：server.mjs 把账本放进 env.FC_BILLING）
  const billing = env && env.FC_BILLING
  if (billing && path.startsWith('/pay/')) {
    return handlePay(request, path, config, billing, cors)
  }
  if (keyStore && path === '/keys') {
    return handleKeyIssue(request, config, keyStore, cors, env)
  }
  if (keyStore && path.startsWith('/api/v1/')) {
    if (billing && billing.isPaidKey(request.headers.get('Authorization'))) {
      return handlePaidApi(request, path, url, config, billing, upstream)
    }
    return handleKeyedApi(request, path, url, config, keyStore, upstream, billing)
  }

  // 工具请求有两种走法：
  //
  //   前门模式（UPSTREAM_POINTER 有值 = 这个部署是固定入口，前面还有隧道）
  //     → 转发给隧道那台机器。认字和读文档要本机的 Python 服务，
  //       只有隧道那台机器上才有 —— 入口这一侧什么也做不了。
  //   其它部署（本地代理、自建服务器、Vercel）
  //     → 就地处理。
  if (TOOL_PATHS.includes(path) && !config.frontDoor) {
    return handleToolRequest(request, path, url, config, cors)
  }
  // 前门模式：落回下面的转发逻辑

  if (!ALLOWED_PATHS.includes(path)) {
    return jsonResponse(
      403,
      {
        error: {
          type: 'forbidden',
          message: `${url.pathname} is not allowed on this endpoint`,
        },
      },
      cors,
    )
  }

  const isChat = path === '/v1/chat/completions'
  if (isChat && config.requireToken) {
    const code = await getGuard(config).check(request.headers.get('X-FC-Token'), clientIp(request, config))
    if (code) {
      return jsonResponse(
        401,
        { error: { type: 'auth_error', code, message: '需要先通过人机校验（刷新页面会自动重做）' } },
        cors,
      )
    }
  }

  const upstreamUrl = upstream + path + url.search
  const init = {
    method: request.method,
    headers: buildUpstreamHeaders(request, config),
    // 访客断开时这个信号会触发（server.mjs），上游那次生成跟着停
    signal: request.signal,
  }
  if (isChat && config.enforcePolicy) {
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: { type: 'invalid_request', message: '只接受 POST' } }, cors)
    }
    const declared = Number(request.headers.get('Content-Length') || 0)
    const raw = declared > MAX_CHAT_BODY ? '' : await request.text()
    if (declared > MAX_CHAT_BODY || raw.length > MAX_CHAT_BODY) {
      return jsonResponse(413, { error: { type: 'invalid_request', message: '请求体太大' } }, cors)
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return jsonResponse(400, { error: { type: 'invalid_request', message: '请求体不是合法的 JSON' } }, cors)
    }
    const out = enforceChatPolicy(parsed)
    if (!out.ok) return jsonResponse(400, { error: { type: 'invalid_request', message: out.message } }, cors)
    // 设置里填了付费 key：同样的固定参数，换成去审查模型，按付费 key 计费
    // 选了 extraModels 里的模型（如 allam-7b）就走普通免费路径：付费 key / promo 头不起作用
    const paidKey = extraModel(out.body.model) ? null : request.headers.get('X-FC-Paid-Key')
    // 限时免费期间网页不带 key 选去审查版：头里放 "promo"，按 IP 当一个临时账户（不存盘、不计费），占付费总并发
    if (paidKey === 'promo' && billing) {
      if (!billing.freeActive()) {
        return jsonResponse(402, { error: { type: 'insufficient_quota', code: 'promo_ended', message: '去审查版限时免费已结束，请在设置里购买周卡或领取赠金' } }, cors)
      }
      init.headers.set('Content-Type', 'application/json')
      return runPaid(request, out.body, { id: 'promo:' + clientIp(request, config), balance: 0, promo: true }, billing, upstreamUrl, init.headers, cors)
    }
    if (paidKey && billing) {
      const auth = billing.authenticate(paidKey, clientIp(request, config))
      if (auth.error) {
        return jsonResponse(auth.error === 'too_many_failures' ? 429 : 401,
          { error: { type: 'authentication_error', code: 'paid_key_invalid', message: auth.error === 'too_many_failures' ? '付费 key 认证失败次数太多，10 分钟后再试' : '付费 key 无效或已吊销，请在设置里检查' } }, cors)
      }
      init.headers.set('Content-Type', 'application/json')
      return runPaid(request, out.body, auth.acc, billing, upstreamUrl, init.headers, cors)
    }
    init.headers.set('Content-Type', 'application/json')
    init.body = JSON.stringify(out.body)
  } else if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
    // body 直接接过去，不缓冲 —— 一旦读成字符串再吐出去，流式就没了
    init.body = request.body
    init.duplex = 'half'
  }

  let res
  try {
    res = await fetchUpstream(upstreamUrl, init, request)
  } catch (err) {
    const message = describeError(err)
    return jsonResponse(
      502,
      {
        error: { type: 'upstream_unreachable', message },
        hint:
          `连不上上游 ${config.upstream}。先核对地址和端口（上游只接受 https，http 会被 nginx 用 400 挡掉）；` +
          '若部署在 Cloudflare Workers，注意 Workers 到非标准端口（1920）的连通性在不同产品线上不一致，' +
          '可以改用 Deno Deploy、Vercel Edge 或自建 Node 代理。',
      },
      cors,
    )
  }

  return buildUpstreamResponse(res, cors)
}

export default { fetch: handleRequest }

// ---------------------------------------------------------------------------
// API Key：页面上申请（要先过人机校验），之后带 key 调 /api/v1/*，所有 key 合计同时最多 maxConcurrent 个请求。
// 上游的服务端 key 由 nginx 放在 X-FC-Upstream-Key 里给过来，不经过调用方。

const API_CORS = new Headers({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept',
  'Access-Control-Expose-Headers': 'Retry-After',
  'Access-Control-Max-Age': '86400',
})

async function handleKeyIssue(request, config, store, cors, env) {
  if (request.method !== 'POST') {
    return jsonResponse(405, { error: { type: 'invalid_request', message: '只接受 POST' } }, cors)
  }
  if (config.requireToken) {
    const code = await getGuard(config).check(request.headers.get('X-FC-Token'), clientIp(request, config))
    if (code) {
      return jsonResponse(401, { error: { type: 'auth_error', code, message: '需要先通过人机校验（刷新页面会自动重做）' } }, cors)
    }
  }
  const issued = await store.issue(clientIp(request, config))
  if (issued.error) {
    return jsonResponse(429, { error: { type: 'rate_limit_error', code: issued.error, message: issued.message } }, cors)
  }
  const { key, id } = issued
  const res = jsonResponse(
    200,
    {
      key,
      id,
      created: new Date().toISOString(),
      base_url: String(env.FC_API_BASE || '').trim() || null,
      model: policy.model,
      max_concurrent: store.maxConcurrent,
    },
    cors,
  )
  res.headers.set('Cache-Control', 'no-store')
  return res
}

// ---------------------------------------------------------------------------
// 去审查付费版：付费 key（fcp-…）调 /api/v1/*，或网页聊天带 X-FC-Paid-Key。模型固定 qwen4-35b-uncsr，
// 周卡期内不计量，否则按 usage 从余额里扣（billing.mjs）。下单 / 查单 / 支付通知走 /pay/*。

async function handlePaidApi(request, path, url, config, billing, upstream) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: API_CORS })
  const fail = (status, type, message, extra) => jsonResponse(status, { error: { type, message, ...(extra || {}) } }, API_CORS)
  const auth = billing.authenticate(request.headers.get('Authorization'), clientIp(request, config))
  if (auth.error === 'too_many_failures') {
    const r = fail(429, 'rate_limit_error', '认证失败次数太多，10 分钟后再试', { code: 'too_many_failures' })
    r.headers.set('Retry-After', '600')
    return r
  }
  if (auth.error) return fail(401, 'authentication_error', '付费 key 无效或已吊销')
  const acc = auth.acc
  if (path === '/api/v1/key') {
    if (request.method !== 'GET') return fail(405, 'invalid_request', '只接受 GET')
    return jsonResponse(200, { ...billing.summary(acc), model: billing.model, active_requests: billing.activeCount(acc), max_concurrent: billing.perKey }, API_CORS)
  }
  if (path === '/api/v1/models') {
    if (request.method !== 'GET') return fail(405, 'invalid_request', '只接受 GET')
    return jsonResponse(200, { object: 'list', data: [{ id: billing.model, object: 'model', owned_by: 'freechat' }] }, API_CORS)
  }
  if (path !== '/api/v1/chat/completions') return fail(404, 'not_found', `${url.pathname} 不存在；可用的是 /v1/chat/completions、/v1/models 和 /v1/key`)
  if (request.method !== 'POST') return fail(405, 'invalid_request', '只接受 POST')
  const raw = await request.text()
  if (raw.length > MAX_CHAT_BODY) return fail(413, 'invalid_request', '请求体太大')
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    return fail(400, 'invalid_request', '请求体不是合法的 JSON')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.messages)) {
    return fail(400, 'invalid_request', '缺少 messages 数组')
  }
  const clean = sanitizeApiBody(body)
  if (clean.error) return fail(400, 'invalid_request', clean.error)
  const headers = new Headers({ 'Content-Type': 'application/json', 'Accept-Encoding': 'identity' })
  const accept = request.headers.get('Accept')
  if (accept) headers.set('Accept', accept)
  const upstreamKey = request.headers.get('X-FC-Upstream-Key') || (config.apiKey ? `Bearer ${config.apiKey}` : '')
  if (upstreamKey) headers.set('Authorization', upstreamKey)
  if (config.trustProxy) {
    const ip = clientIp(request, config)
    if (ip) headers.set('X-Real-IP', ip)
  }
  return runPaid(request, clean.body, acc, billing, `${upstream}/v1/chat/completions`, headers, API_CORS)
}

/** 付费请求的公共部分：余额/周卡检查、并发名额、计量、扣费 */
async function runPaid(request, body, acc, billing, upstreamUrl, headers, cors) {
  const fail = (status, type, code, message) => jsonResponse(status, { error: { type, code, message } }, cors)
  const can = billing.canStart(acc)
  if (!can.ok) return fail(402, 'insufficient_quota', 'insufficient_balance', '付费 key 余额不足、周卡也不在有效期内：请充值或续周卡')
  const slot = billing.acquire(acc)
  if (!slot.error && !can.plan) {
    // 按量：按「输入估算 + 输出上限」预留余额，并发的请求只能用没被预留的部分
    const want = Number(body.max_tokens ?? body.max_completion_tokens) || 0
    // 输入按上限预留：UTF-8 字节数（一个 token 至少一个字节），工具定义也算，图片每张按 16384 token
    const resv = billing.reserve(acc, inputSize(body).upper, want)
    if (resv.error) {
      slot.release()
      return fail(402, 'insufficient_quota', 'insufficient_balance', '付费 key 剩余余额不够这次请求（同时在跑的请求已经预留了一部分）：请充值、续周卡，或者等前面的请求结束')
    }
    const release = slot.release
    let unreserved = false
    slot.release = () => {
      release()
      if (!unreserved) {
        unreserved = true
        billing.unreserve(acc, resv.amount)
      }
    }
    slot.cap = resv.cap
  }
  if (slot.error) {
    const r = slot.error === 'key'
      ? fail(429, 'rate_limit_error', 'concurrency_limit', `每个付费 key 同时最多 ${billing.perKey} 个请求，等前面的跑完`)
      : fail(429, 'rate_limit_error', 'busy', '去审查版现在请求太多，稍后再试')
    r.headers.set('Retry-After', '5')
    return r
  }
  // 上游请求用自己的中止信号：按量计费时调用方断开后还要再读一会儿拿 usage（meterBody 的 drainMs）
  const upstreamAbort = new AbortController()
  let responded = false
  if (request.signal) {
    request.signal.addEventListener('abort', () => {
      if (!responded) upstreamAbort.abort()
    }, { once: true })
  }
  body.model = billing.model
  if (!can.plan) {
    // 按量：输出上限 = 预留时算好的（调用方要的和余额够买的取小）
    const cap = slot.cap
    for (const k of ['max_tokens', 'max_completion_tokens']) if (body[k] != null) body[k] = cap
    if (body.max_tokens == null && body.max_completion_tokens == null) body.max_tokens = cap
  }
  // 计量要 usage：流式请求替调用方打开 include_usage 和每块的累计 usage（断开时按已生成的结账），
  // 它自己没要的再去掉
  const stream = body.stream === true
  const strip = stream && !(body.stream_options && body.stream_options.include_usage)
  const stripLive = stream && !(body.stream_options && body.stream_options.continuous_usage_stats)
  if (stream) body.stream_options = { include_usage: true, continuous_usage_stats: true }
  const estIn = inputSize(body).estimate
  headers.set('Accept-Encoding', 'identity')
  let res
  try {
    res = await fetchUpstream(upstreamUrl, { method: 'POST', headers, body: JSON.stringify(body), signal: upstreamAbort.signal }, request)
  } catch (err) {
    slot.release()
    return fail(502, 'upstream_unreachable', 'upstream_unreachable', describeError(err))
  }
  responded = true
  if (request.signal && request.signal.aborted) {
    upstreamAbort.abort()
    slot.release()
    return fail(499, 'client_closed', 'client_closed', '调用方已断开')
  }
  const out = buildUpstreamResponse(res, cors)
  if (!out.body || out.status < 200 || out.status >= 300) {
    slot.release()
    return out
  }
  const metered = meterBody(out.body, {
    stream,
    strip,
    stripLive,
    drainMs: can.plan ? 0 : 10_000,
    abort: () => upstreamAbort.abort(),
    onEnd(usage, deltas) {
      slot.release()
      // 没拿到 usage（第一块之前就断开 / 非流式中途断开）：输入按字节估，输出按收到的片段数（每段至少 1 token）
      if (usage) billing.charge(acc, usage, can.plan, false)
      else billing.charge(acc, { prompt: estIn, cached: 0, completion: deltas }, can.plan, true)
    },
  })
  return new Response(metered, { status: out.status, statusText: out.statusText, headers: out.headers })
}

/**
 * 请求的输入有多大：消息（含 tool_calls 等字段）和工具定义按 JSON 的 UTF-8 字节数，图片等非文字块另计。
 * upper = 一定不少于真实 token 数（字节级 BPE 每个 token 至少一个字节），预留余额用；
 * estimate = 大致的 token 数（约 3 字节 1 token），拿不到 usage 时结账用。
 */
function inputSize(body) {
  const enc = new TextEncoder()
  let bytes = 0
  let images = 0
  for (const m of body.messages || []) {
    if (!m || typeof m !== 'object') continue
    const { content, ...rest } = m
    bytes += enc.encode(JSON.stringify(rest)).length
    if (typeof content === 'string') bytes += enc.encode(content).length
    else if (Array.isArray(content)) {
      for (const p of content) {
        if (p && p.type === 'text') bytes += enc.encode(String(p.text || '')).length
        else images++
      }
    }
  }
  for (const k of ['tools', 'functions', 'tool_choice', 'response_format']) {
    if (body[k] != null) bytes += enc.encode(JSON.stringify(body[k])).length
  }
  const n = (body.messages || []).length
  return {
    upper: bytes + images * 16384 + 16 * n + 96,
    estimate: Math.ceil(bytes / 3) + images * 1500 + 16 * n + 96,
  }
}

async function handlePay(request, path, config, billing, cors) {
  const res = (status, payload) => {
    const r = jsonResponse(status, payload, cors)
    r.headers.set('Cache-Control', 'no-store')
    return r
  }
  const fail = (status, code, message) => res(status, { error: { type: 'pay_error', code, message } })
  // 微信支付结果通知：服务器对服务器，不看 Origin，只认签名（billing → wxpay.verifyNotify）
  if (path === '/pay/notify') {
    if (request.method !== 'POST') return new Response('', { status: 405 })
    const text = (await request.text()).slice(0, 16 * 1024)
    const ok = await billing.handleNotify(text)
    return new Response(ok ? NOTIFY_OK : NOTIFY_FAIL, { status: 200, headers: { 'Content-Type': 'text/xml; charset=utf-8' } })
  }
  if (path === '/pay/products') {
    if (request.method !== 'GET') return fail(405, 'method', '只接受 GET')
    return res(200, await billing.products())
  }
  const ip = clientIp(request, config)
  const paidKey = request.headers.get('X-FC-Paid-Key')
  if (path === '/pay/account') {
    if (request.method !== 'GET') return fail(405, 'method', '只接受 GET')
    const auth = billing.authenticate(paidKey, ip)
    if (auth.error) return fail(auth.error === 'too_many_failures' ? 429 : 401, 'paid_key_invalid', '付费 key 无效或已吊销')
    return res(200, { ...billing.summary(auth.acc), model: billing.model, max_concurrent: billing.perKey })
  }
  if (request.method !== 'POST') return fail(405, 'method', '只接受 POST')
  let body = null
  try {
    body = JSON.parse((await request.text()).slice(0, 4096))
  } catch {
    // 下面按缺字段处理
  }
  if (!body || typeof body !== 'object') return fail(400, 'bad_request', '请求体不是合法的 JSON')
  if (path === '/pay/order') {
    if (config.requireToken) {
      const code = await getGuard(config).check(request.headers.get('X-FC-Token'), ip)
      if (code) return fail(401, code, '需要先通过人机校验（刷新页面会自动重做）')
    }
    let acc = null
    if (paidKey) {
      const auth = billing.authenticate(paidKey, ip)
      if (auth.error) return fail(401, 'paid_key_invalid', '要续费的付费 key 无效或已吊销')
      acc = auth.acc
    }
    const r = await billing.createOrder({ kind: body.kind, usd: body.usd, acc, ip })
    if (r.error) return fail(r.status || 400, r.error, r.message)
    return res(200, { ...r, qr_svg: qrSvg(r.code_url) })
  }
  if (path === '/pay/bonus') {
    if (config.requireToken) {
      const code = await getGuard(config).check(request.headers.get('X-FC-Token'), ip)
      if (code) return fail(401, code, '需要先通过人机校验（刷新页面会自动重做）')
    }
    let acc = null
    if (paidKey) {
      const auth = billing.authenticate(paidKey, ip)
      if (auth.error) return fail(401, 'paid_key_invalid', '付费 key 无效或已吊销')
      acc = auth.acc
    }
    const r = await billing.claimBonus({ acc, ip })
    if (r.error) return fail(r.status || 400, r.error, r.message)
    return res(200, r)
  }
  if (path === '/pay/close') {
    const r = await billing.closeOrder(body.order_id, body.order_token)
    if (r.error) return fail(r.status || 400, r.error, r.message)
    return res(200, r)
  }
  if (path === '/pay/status') {
    const r = await billing.orderStatus(body.order_id, body.order_token)
    if (r.error) return fail(r.status || 400, r.error, r.message)
    return res(200, r)
  }
  return fail(404, 'not_found', '没有这个地址')
}

const NOTIFY_OK = '<xml><return_code><![CDATA[SUCCESS]]></return_code><return_msg><![CDATA[OK]]></return_msg></xml>'
const NOTIFY_FAIL = '<xml><return_code><![CDATA[FAIL]]></return_code><return_msg><![CDATA[FAIL]]></return_msg></xml>'

// 去审查版永久免费时，普通 API key 也能把 model 设成去审查模型：并发上限和普通版一样，单独计数（另一张卡上跑）
let uncsrActive = 0
function acquireUncsr(max) {
  if (uncsrActive >= max) return null
  uncsrActive++
  let done = false
  return () => {
    if (done) return
    done = true
    uncsrActive = Math.max(0, uncsrActive - 1)
  }
}

async function handleKeyedApi(request, path, url, config, store, upstream, billing) {
  const uncsrModel = billing && billing.freeForever ? billing.model : null
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: API_CORS })
  const fail = (status, type, message, extra) => {
    const r = jsonResponse(status, { error: { type, message, ...(extra || {}) } }, API_CORS)
    return r
  }
  const auth = store.authenticate(request.headers.get('Authorization'), clientIp(request, config))
  if (auth.error === 'too_many_failures') {
    const r = fail(429, 'rate_limit_error', '认证失败次数太多，10 分钟后再试', { code: 'too_many_failures' })
    r.headers.set('Retry-After', '600')
    return r
  }
  if (auth.error) return fail(401, 'authentication_error', 'API key 无效：请求头要带 Authorization: Bearer fc-…（在 Free Chat 设置里申请）')
  const rec = auth.rec

  // 管理自己的 key：查看用量 / 吊销（只能管带来的这一个）
  if (path === '/api/v1/key') {
    if (request.method !== 'GET') return fail(405, 'invalid_request', '只接受 GET')
    return jsonResponse(
      200,
      {
        id: rec.id,
        created: rec.created,
        uses: rec.uses || 0,
        last_used: rec.lastUsed || null,
        active_requests: store.activeCount(rec.id),
        active_total: store.activeTotal(),
        max_concurrent: store.maxConcurrent,
      },
      API_CORS,
    )
  }
  if (path === '/api/v1/key/revoke') {
    if (request.method !== 'POST') return fail(405, 'invalid_request', '只接受 POST')
    await store.revoke(rec.id)
    return jsonResponse(200, { id: rec.id, revoked: true }, API_CORS)
  }
  if (path === '/api/v1/models') {
    if (request.method !== 'GET') return fail(405, 'invalid_request', '只接受 GET')
    const data = [{ id: policy.model, object: 'model', owned_by: 'freechat' }]
    if (uncsrModel) data.push({ id: uncsrModel, object: 'model', owned_by: 'freechat' })
    return jsonResponse(200, { object: 'list', data }, API_CORS)
  }
  if (path !== '/api/v1/chat/completions') return fail(404, 'not_found', `${url.pathname} 不存在；可用的是 /v1/chat/completions 和 /v1/models`)
  if (request.method !== 'POST') return fail(405, 'invalid_request', '只接受 POST')

  const raw = await request.text()
  if (raw.length > MAX_CHAT_BODY) return fail(413, 'invalid_request', '请求体太大')
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    return fail(400, 'invalid_request', '请求体不是合法的 JSON')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.messages)) {
    return fail(400, 'invalid_request', '缺少 messages 数组')
  }
  // 白名单：只把标准参数交给工作站；模型固定，输出上限和 Free Chat 一样
  const wantUncsr = Boolean(uncsrModel) && body.model === uncsrModel
  const clean = sanitizeApiBody(body)
  if (clean.error) return fail(400, 'invalid_request', clean.error)
  body = clean.body
  if (wantUncsr) body.model = uncsrModel

  const release = wantUncsr ? acquireUncsr(store.maxConcurrent) : store.acquire(rec.id)
  if (release) store.touch(rec)
  if (!release) {
    const r = fail(429, 'rate_limit_error', `API 所有 key 合计同时最多 ${store.maxConcurrent} 个请求，现在满了，稍后再试`, { code: 'concurrency_limit' })
    r.headers.set('Retry-After', '5')
    return r
  }
  if (request.signal) request.signal.addEventListener('abort', release, { once: true })

  const headers = new Headers({ 'Content-Type': 'application/json', 'Accept-Encoding': 'identity' })
  const accept = request.headers.get('Accept')
  if (accept) headers.set('Accept', accept)
  const upstreamKey = request.headers.get('X-FC-Upstream-Key') || (config.apiKey ? `Bearer ${config.apiKey}` : '')
  if (upstreamKey) headers.set('Authorization', upstreamKey)
  if (config.trustProxy) {
    const ip = clientIp(request, config)
    if (ip) headers.set('X-Real-IP', ip)
  }
  let res
  try {
    res = await fetchUpstream(`${upstream}/v1/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal: request.signal }, request)
  } catch (err) {
    release()
    return fail(502, 'upstream_unreachable', describeError(err))
  }
  const out = buildUpstreamResponse(res, API_CORS)
  if (!out.body) {
    release()
    return out
  }
  // 流跑完、出错或调用方断开，都把并发名额还回去
  const reader = out.body.getReader()
  const stream = new ReadableStream({
    async pull(ctl) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          release()
          ctl.close()
        } else ctl.enqueue(value)
      } catch (err) {
        release()
        ctl.error(err)
      }
    },
    cancel(reason) {
      release()
      return reader.cancel(reason)
    },
  })
  return new Response(stream, { status: out.status, statusText: out.statusText, headers: out.headers })
}

// ---------------------------------------------------------------------------
// API 请求白名单。请求最终在站长的工作站上执行，所以：
// - 只放行标准 Chat Completions 参数，vLLM 的扩展参数（guided_*、logits_processors、kv_transfer_params、
//   vllm_xargs、priority 之类）一律丢掉；
// - 图片只收 base64 data: URL —— 不收网址，工作站不会替调用方去下载任何东西；视频、音频、文件不收；
// - 工具只收 type=function，不能触发服务端联网搜索（web_search_options / 托管工具），工作站不会替调用方抓网页。
const API_FIELDS = new Set([
  'messages', 'stream', 'stream_options', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p',
  'presence_penalty', 'frequency_penalty', 'stop', 'seed', 'tools', 'tool_choice', 'parallel_tool_calls',
  'reasoning_effort', 'response_format', 'user',
])
const API_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool'])
const MAX_API_IMAGES = 8
const MAX_API_TOOLS = 64

function sanitizeApiBody(input) {
  const out = {}
  for (const k of Object.keys(input)) if (API_FIELDS.has(k)) out[k] = input[k]
  out.model = policy.model
  for (const k of ['max_tokens', 'max_completion_tokens']) {
    if (out[k] != null) out[k] = Math.max(1, Math.min(policy.maxTokens, Math.floor(Number(out[k]) || policy.maxTokens)))
  }
  // 没写输出上限时也套上 Free Chat 的上限，不然后端会一直生成到上下文用完（模型上下文约 100 万 token）
  if (out.max_tokens == null && out.max_completion_tokens == null) out.max_tokens = policy.maxTokens
  if (out.stream_options != null) {
    out.stream_options = { include_usage: Boolean(out.stream_options && out.stream_options.include_usage) }
  }
  if (out.response_format != null) {
    const t = out.response_format && out.response_format.type
    if (t !== 'text' && t !== 'json_object') return { error: 'response_format 只支持 text 和 json_object' }
    out.response_format = { type: t }
  }
  if (out.stop != null && !(typeof out.stop === 'string' || (Array.isArray(out.stop) && out.stop.length <= 8))) {
    return { error: 'stop 最多 8 个字符串' }
  }
  if (out.tools != null) {
    if (!Array.isArray(out.tools) || out.tools.length > MAX_API_TOOLS) return { error: `tools 最多 ${MAX_API_TOOLS} 个` }
    for (const t of out.tools) {
      if (!t || t.type !== 'function' || !t.function || typeof t.function.name !== 'string') {
        return { error: 'tools 只支持 type 为 function 的工具' }
      }
    }
  }
  let images = 0
  for (const m of out.messages) {
    if (!m || typeof m !== 'object' || !API_ROLES.has(m.role)) return { error: 'messages 里有不认识的 role' }
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!part || typeof part !== 'object') return { error: 'content 片段格式不对' }
        if (part.type === 'text') continue
        if (part.type === 'image_url') {
          const u = typeof part.image_url === 'string' ? part.image_url : part.image_url && part.image_url.url
          if (typeof u !== 'string' || !/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(u)) {
            return { error: '图片只收 base64 的 data:image/…;base64, 地址，不收网址' }
          }
          if (++images > MAX_API_IMAGES) return { error: `一次最多 ${MAX_API_IMAGES} 张图片` }
          continue
        }
        return { error: `不支持的 content 类型：${String(part.type).slice(0, 40)}` }
      }
    } else if (m.content != null && typeof m.content !== 'string') {
      return { error: 'content 只能是字符串或片段数组' }
    }
  }
  return { body: out }
}
