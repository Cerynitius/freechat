#!/usr/bin/env node
/**
 * Node 版 runner —— 本地开发与自建部署。
 *
 * 零依赖：只用 node: 内置模块，加上 Node 18+ 自带的全局 fetch/Request/Response。
 * 核心逻辑在 handler.js 里，和 Cloudflare Workers / Deno Deploy / Vercel Edge
 * 共用同一份，避免「本地能跑、线上行为不一样」这种事。
 *
 * 用法：
 *   API_KEY=xxx node server.mjs
 *   node server.mjs --port 9000 --upstream https://example.com
 */
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { DEFAULT_UPSTREAM, handleRequest } from './handler.js'
import { createKeyStore } from './keystore.mjs'
import { createBilling } from './billing.mjs'
import { createWxPay } from './wxpay.mjs'
import { timingSafeEqual } from 'node:crypto'

const argv = process.argv.slice(2)

/** 取 --flag value 或 --flag=value 两种写法里的值。 */
function readArg(name) {
  const withEq = argv.find((arg) => arg.startsWith(`${name}=`))
  if (withEq) return withEq.slice(name.length + 1)
  const index = argv.indexOf(name)
  if (index !== -1 && index + 1 < argv.length) return argv[index + 1]
  return undefined
}

const port = Number(readArg('--port') || process.env.PORT || 8787)
const host = readArg('--host') || process.env.HOST || '127.0.0.1'
const upstream = String(readArg('--upstream') || process.env.UPSTREAM || DEFAULT_UPSTREAM)
  .trim()
  .replace(/\/+$/, '')
if (!upstream) {
  console.error('需要上游地址：设置环境变量 UPSTREAM 或传 --upstream（例如 https://<源站>:1920）')
  process.exit(1)
}
const apiKey = String(process.env.API_KEY || '').trim()
const allowedOrigins = String(process.env.ALLOWED_ORIGINS || '').trim()

// handler.js 收到的 env —— 各平台用不同方式注入同一个对象，这里显式组装
const env = {
  UPSTREAM: upstream,
  API_KEY: apiKey,
  ALLOWED_ORIGINS: allowedOrigins,
  // 工具那一套
  SEARXNG_URL: String(process.env.SEARXNG_URL || '').trim(),
  BRAVE_API_KEY: String(process.env.BRAVE_API_KEY || '').trim(),
  TAVILY_API_KEY: String(process.env.TAVILY_API_KEY || '').trim(),
  DOC_URL: String(process.env.DOC_URL || 'http://127.0.0.1:8788').trim(),
  // 公开入口的两道闸（guard.js）
  FC_REQUIRE_TOKEN: process.env.FC_REQUIRE_TOKEN,
  FC_ENFORCE_POLICY: process.env.FC_ENFORCE_POLICY,
  TRUST_PROXY: process.env.TRUST_PROXY,
  FC_TOKEN_SECRET: process.env.FC_TOKEN_SECRET,
  FC_POW_MAX: process.env.FC_POW_MAX,
  FC_TOKEN_TTL_SEC: process.env.FC_TOKEN_TTL_SEC,
  // API Key（FC_KEYS_FILE 有值才开）：每人一个 key，单 key 并发上限 FC_KEY_CONCURRENCY
  FC_API_BASE: process.env.FC_API_BASE,
}
if (String(process.env.FC_KEYS_FILE || '').trim()) {
  // pepper 从单独的文件读（systemd LoadCredential），不放进环境变量、不和 key 库放一起
  const pepperFile = String(process.env.FC_KEY_PEPPER_FILE || '').trim()
  const pepper = pepperFile ? readFileSync(pepperFile, 'utf8').trim() : ''
  env.FC_KEY_STORE = await createKeyStore(process.env.FC_KEYS_FILE.trim(), {
    pepper,
    maxConcurrent: process.env.FC_KEY_CONCURRENCY || 2,
    perIp: process.env.FC_KEY_PER_IP || 2,
    perIpHours: process.env.FC_KEY_PER_IP_HOURS || 3,
    globalPerDay: process.env.FC_KEY_GLOBAL_DAY || 500,
  })
  process.on('SIGHUP', () => {
    env.FC_KEY_STORE.reload().then(
      () => console.log(`[proxy] API key 库已重新读盘（${env.FC_KEY_STORE.count()} 个）`),
      (err) => console.error('[proxy] API key 库重新读盘失败，继续用内存里的：', err),
    )
  })
  console.log(`[proxy] API key 库：已有 ${env.FC_KEY_STORE.count()} 个，单 key 并发 ${env.FC_KEY_STORE.maxConcurrent}`)
}

// 去审查付费版（FC_PAID_FILE 有值才开）。在线支付另要 FC_PAY_ENABLED=1 和商户 APIv2 key 文件（root 0600，LoadCredential）。
let adminToken = ''
if (String(process.env.FC_PAID_FILE || '').trim()) {
  const read = (name) => {
    const f = String(process.env[name] || '').trim()
    return f ? readFileSync(f, 'utf8').trim() : ''
  }
  let wxpay = null
  if (/^(1|true|yes|on)$/i.test(String(process.env.FC_PAY_ENABLED || ''))) {
    wxpay = createWxPay({
      appid: String(process.env.FC_WXPAY_APPID || '').trim(),
      mchid: String(process.env.FC_WXPAY_MCHID || '').trim(),
      key: read('FC_WXPAY_KEY_FILE'),
      notifyUrl: String(process.env.FC_WXPAY_NOTIFY_URL || '').trim(),
      ip: String(process.env.FC_WXPAY_SERVER_IP || '').trim(),
    })
  }
  env.FC_BILLING = await createBilling(process.env.FC_PAID_FILE.trim(), {
    pepper: read('FC_KEY_PEPPER_FILE'),
    wxpay,
    perKey: process.env.FC_PAID_CONCURRENCY || 4,
    globalMax: process.env.FC_PAID_GLOBAL || 48,
    weekFen: process.env.FC_PAID_WEEK_FEN || 3000,
    usdCny: process.env.FC_USD_CNY || 7.2,
    // 赠金：FC_BONUS_CNY=0 关掉
    bonusCny: process.env.FC_BONUS_CNY ?? 5,
    bonusPerIpDays: process.env.FC_BONUS_PER_IP_DAYS || 7,
    bonusGlobalDay: process.env.FC_BONUS_GLOBAL_DAY || 200,
    bonusPer48: Number(process.env.FC_BONUS_PER_48) || 3,
    // 限时免费：FC_FREE_UNTIL=ISO 时间，之前去审查版不要 key、不计费
    freeUntil: process.env.FC_FREE_UNTIL || '',
    // 永久免费：FC_UNCSR_FREE=1
    freeForever: /^(1|true|yes)$/i.test(process.env.FC_UNCSR_FREE || ''),
  })
  // 站长管理口（keys-admin.mjs paid …）：只收本机直连（没有 nginx 加的 X-Real-IP）+ 管理口令
  adminToken = read('FC_ADMIN_TOKEN_FILE')
  const flush = () => env.FC_BILLING.flush().finally(() => process.exit(0))
  process.on('SIGTERM', flush)
  process.on('SIGINT', flush)
  console.log(`[proxy] 去审查付费版：已开，在线支付${wxpay ? '已开' : '未开'}，管理口${adminToken.length >= 32 ? '已开' : '未开'}`)
}

async function handleAdmin(req, res) {
  const send = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(obj))
  }
  const remote = req.socket.remoteAddress || ''
  const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  const given = Buffer.from(String(req.headers['x-fc-admin'] || ''))
  const want = Buffer.from(adminToken)
  if (!env.FC_BILLING || adminToken.length < 32 || !local || req.headers['x-real-ip'] || req.headers['x-forwarded-for'] ||
      given.length !== want.length || !timingSafeEqual(given, want)) return send(404, { error: 'not found' })
  let body = {}
  if (req.method === 'POST') {
    let raw = ''
    for await (const c of req) if ((raw += c).length > 4096) return send(413, { error: 'too large' })
    try {
      body = JSON.parse(raw || '{}')
    } catch {
      return send(400, { error: 'bad json' })
    }
  }
  const b = env.FC_BILLING
  const amounts = { weeks: Math.max(0, Number(body.weeks) || 0), usd: Math.max(0, Number(body.usd) || 0) }
  const op = req.url.replace(/\?.*$/, '')
  if (op === '/__admin/paid/list') return send(200, b.list())
  if (op === '/__admin/paid/orders') return send(200, b.orders())
  if (op === '/__admin/paid/issue' && req.method === 'POST') return send(200, await b.adminIssue({ ...amounts, note: body.note }))
  if (op === '/__admin/paid/grant' && req.method === 'POST') {
    const r = await b.adminGrant(String(body.id || ''), amounts)
    return r ? send(200, r) : send(404, { error: `no key ${body.id}` })
  }
  if (op === '/__admin/paid/revoke' && req.method === 'POST') {
    return (await b.adminRevoke(String(body.id || ''))) ? send(200, { revoked: body.id }) : send(404, { error: `no key ${body.id}` })
  }
  return send(404, { error: 'not found' })
}

/**
 * 代理不许因为一个没接住的 promise 整个死掉。
 *
 * 这个进程在生产里是全站唯一的入口 —— 它一挂，站点就暗了。
 * 所以这里把没接住的错误记下来，继续跑。
 */
process.on('unhandledRejection', (reason) => {
  console.error('[proxy] 有个 promise 没人接（已忽略，进程继续跑）：', reason)
})
process.on('uncaughtException', (err) => {
  console.error('[proxy] 未捕获的异常（已忽略，进程继续跑）：', err)
})

/** Node 的 IncomingMessage 转成 Web 的 Request。 */
function toWebRequest(req, signal) {
  const hostHeader = req.headers.host || 'localhost'
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item)
    } else {
      headers.set(name, value)
    }
  }

  const init = { method: req.method, headers, signal }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // IncomingMessage 是 Node 流，包成 Web 的 ReadableStream 才能原样接过去
    init.body = Readable.toWeb(req)
    init.duplex = 'half'
  }
  return new Request(`http://${hostHeader}${req.url}`, init)
}

/**
 * Web 的 Response 转回 Node 的 ServerResponse。
 *
 * 头先写出去（flushHeaders），然后逐块 res.write() —— 绝不能 await res.text()
 * 之类把整个响应读完再一次性吐出去，那样 SSE 的流式就没了。
 */
async function sendWebResponse(res, response, abort) {
  const headers = {}
  for (const [name, value] of response.headers) headers[name] = value
  res.writeHead(response.status, headers)
  res.flushHeaders()

  if (!response.body) {
    res.end()
    return
  }
  const reader = response.body.getReader()
  // 访客断开（关页面、点停止）：不再往上游要数据 —— 上游那次生成跟着停，
  // 不然它会在后台继续跑，而 nginx 那边的并发计数已经放掉了
  res.on('close', () => {
    if (res.writableFinished) return
    abort()
    reader.cancel().catch(() => {})
  })
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      res.write(Buffer.from(value))
    }
  } finally {
    res.end()
  }
}

const server = createServer((req, res) => {
  ;(async () => {
    if (String(req.url || '').startsWith('/__admin/')) {
      return handleAdmin(req, res).catch((err) => {
        console.error('[proxy] 管理口出错：', err)
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
    }
    try {
      const controller = new AbortController()
      const abort = () => controller.abort()
      // 请求体还没发完、上游还没回头就断开的情况也要停
      res.on('close', () => {
        if (!res.writableFinished) abort()
      })
      const request = toWebRequest(req, controller.signal)
      const response = await handleRequest(request, env)
      await sendWebResponse(res, response, abort)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      }
      res.end(
        JSON.stringify({ error: { type: 'proxy_error', message } }, null, 2),
      )
    }
  })()
})

server.listen(port, host, () => {
  const keyState = apiKey ? '已配置（浏览器拿不到）' : '未配置（透传客户端 Authorization）'
  const originState = allowedOrigins || '*（放行全部）'
  console.log(
    `[proxy] http://${host}:${port} -> ${upstream}  key=${keyState}  allowedOrigins=${originState}`,
  )
  console.log(`[proxy] 自检：curl http://${host}:${port}/__ping`)
})
