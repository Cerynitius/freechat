/**
 * freechat.truthailabs.com 上两条转发，都到源站 :1920（源站 IP 在 Worker secret ORIGIN_IP 里，不写进代码）：
 *   /v1/*        → /freechat/api/v1/*（带 API Key 的接口，CORS 全开）
 *   /freechat/*  → /freechat/*（网页聊天；ruixiuzhang.com/freechat 在境外连不上 fcapi.ruixiuzhang.com 时回退到这里，
 *                  Origin 原样带过去，CORS 由源站 nginx 按来源白名单给）
 *
 * 为什么不用 fetch()：Workers 里 fetch 到 IP 会报 1003；源站用域名做 SNI 又会被阿里云重置（没备案）。
 * 所以按 IP 开 TLS socket，自己说 HTTP/1.1。
 *
 * 延迟：Cloudflare 到北京源站一次往返约 0.19 秒，每次新建 TCP + TLS 要多花约 0.4 秒。
 * 连接放在连接池里（Durable Object 里长期持有，见 worker.js），用完的连接留着给下一个请求，
 * 源站 nginx 默认空闲 75 秒才关，这里 60 秒内复用。响应按 chunked / Content-Length 判断结尾，
 * 读到结尾就把连接还回池子；读不准结尾的（源站要关连接、调用方中途断开）就关掉不复用。
 *
 * 访客 IP 放在 X-FC-Client-IP 里，配上共享密钥 X-FC-Relay（Worker secret RELAY_SECRET）源站才信，
 * 认证失败次数、限流都按真实访客 IP 算。调用方的 Authorization（fc-… key）原样带过去，Worker 不存任何 key。
 */
export const ORIGIN_PORT = 1920
/** 发给源站的 Host：让 nginx 选中只含 Free Chat 路径的 fcapi server（按 IP 连、不带 SNI 时默认会落到整台 :1920 的 server） */
const ORIGIN_NAME = 'fcapi.ruixiuzhang.com'
/** 网页聊天这条转发只放行这些路径 */
const SITE_PATHS = [/^\/freechat\/v1\/chat\/completions$/, /^\/freechat\/tools\/[A-Za-z0-9_-]+$/, /^\/freechat\/keys$/, /^\/freechat\/api\/v1\/[A-Za-z0-9/_-]+$/, /^\/freechat\/pay\/(products|order|status|account|notify|bonus|close)$/]
const MAX_BODY = 32 * 1024 * 1024
const IDLE_MS = 60_000
const MAX_IDLE = 8
const PASS_HEADERS = ['authorization', 'content-type', 'accept']
const SITE_PASS_HEADERS = ['authorization', 'origin', 'content-type', 'accept', 'x-fc-token', 'x-fc-paid-key', 'access-control-request-method', 'access-control-request-headers']
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept',
  'Access-Control-Expose-Headers': 'Retry-After, Server-Timing',
  'Access-Control-Max-Age': '86400',
}
const enc = new TextEncoder()
const dec = new TextDecoder()

function concat(a, b) {
  if (!a.length) return b
  const c = new Uint8Array(a.length + b.length)
  c.set(a)
  c.set(b, a.length)
  return c
}

function findCrlf(buf, from = 0) {
  for (let i = from + 1; i < buf.length; i++) if (buf[i] === 10 && buf[i - 1] === 13) return i - 1
  return -1
}

function jsonError(status, message) {
  return new Response(JSON.stringify({ error: { type: 'relay_error', message } }), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  })
}

/** 一条到源站的 TLS 连接，带一个读缓冲 */
class Conn {
  constructor(socket) {
    this.socket = socket
    this.reader = socket.readable.getReader()
    this.writer = socket.writable.getWriter()
    this.buf = new Uint8Array(0)
    this.last = Date.now()
  }
  /** 再读一块进缓冲；对方关了返回 false */
  async fill() {
    const { done, value } = await this.reader.read()
    if (done) return false
    this.buf = concat(this.buf, value)
    return true
  }
  take(n) {
    const out = this.buf.slice(0, n)
    this.buf = this.buf.subarray(n)
    return out
  }
  close() {
    this.reader.cancel().catch(() => {})
    Promise.resolve()
      .then(() => this.socket.close())
      .catch(() => {})
  }
}

/** 连接池。connect 是 cloudflare:sockets 的 connect（测试时换成 Node 的） */
export function makePool(connect, host) {
  const idle = []
  return {
    async get() {
      while (idle.length) {
        const c = idle.pop()
        if (Date.now() - c.last < IDLE_MS) return { conn: c, reused: true }
        c.close()
      }
      const socket = connect({ hostname: host, port: ORIGIN_PORT }, { secureTransport: 'on', allowHalfOpen: false })
      if (socket.opened) await socket.opened
      return { conn: new Conn(socket), reused: false }
    },
    put(conn) {
      conn.last = Date.now()
      if (idle.length < MAX_IDLE) idle.push(conn)
      else conn.close()
    },
    get idleCount() {
      return idle.length
    },
  }
}

class Retryable extends Error {}

/** 在一条连接上发请求、读完响应头。复用来的连接若已被源站关掉，抛 Retryable。 */
async function exchange(conn, reused, head, body) {
  try {
    await conn.writer.write(body.length ? concat(head, body) : head)
  } catch (err) {
    if (reused) throw new Retryable(String(err))
    throw err
  }
  let split = -1
  while (split < 0) {
    const ok = await conn.fill().catch((err) => {
      if (reused && !conn.buf.length) throw new Retryable(String(err))
      throw err
    })
    if (!ok) {
      if (reused && !conn.buf.length) throw new Retryable('closed')
      throw new Error('origin closed before sending headers')
    }
    for (let i = 3; i < conn.buf.length; i++) {
      if (conn.buf[i] === 10 && conn.buf[i - 1] === 13 && conn.buf[i - 2] === 10 && conn.buf[i - 3] === 13) {
        split = i + 1
        break
      }
    }
    if (split < 0 && conn.buf.length > 65536) throw new Error('origin headers too large')
  }
  const text = dec.decode(conn.take(split))
  const [statusLine, ...lines] = text.split('\r\n').filter(Boolean)
  return { status: Number(statusLine.split(' ')[1]) || 502, lines }
}

/** 响应体：按 chunked / Content-Length / 读到关连接 三种方式产出字节，结尾时告诉调用方能不能复用 */
async function* bodyChunks(conn, mode, length, state) {
  if (mode === 'length') {
    let left = length
    while (left > 0) {
      if (!conn.buf.length && !(await conn.fill())) throw new Error('origin closed mid-body')
      const out = conn.take(Math.min(left, conn.buf.length))
      left -= out.length
      yield out
    }
    state.clean = true
    return
  }
  if (mode === 'close') {
    if (conn.buf.length) yield conn.take(conn.buf.length)
    while (await conn.fill()) yield conn.take(conn.buf.length)
    return
  }
  // chunked
  for (;;) {
    let nl = findCrlf(conn.buf)
    while (nl < 0) {
      if (!(await conn.fill())) throw new Error('origin closed mid-body')
      nl = findCrlf(conn.buf)
    }
    const size = parseInt(dec.decode(conn.buf.subarray(0, nl)).split(';')[0].trim(), 16)
    conn.take(nl + 2)
    if (!Number.isFinite(size)) throw new Error('bad chunk header')
    if (size === 0) {
      // trailer 段：读到空行为止
      for (;;) {
        let e = findCrlf(conn.buf)
        while (e < 0) {
          if (!(await conn.fill())) throw new Error('origin closed in trailer')
          e = findCrlf(conn.buf)
        }
        conn.take(e + 2)
        if (e === 0) break
      }
      state.clean = true
      return
    }
    let left = size
    while (left > 0) {
      if (!conn.buf.length && !(await conn.fill())) throw new Error('origin closed mid-chunk')
      const out = conn.take(Math.min(left, conn.buf.length))
      left -= out.length
      yield out
    }
    while (conn.buf.length < 2) if (!(await conn.fill())) throw new Error('origin closed mid-chunk')
    conn.take(2)
  }
}

/**
 * @param {Request} request  调用方的请求（visitorIp 由 worker.js 从 CF-Connecting-IP 取好）
 * @param {{RELAY_SECRET?: string}} env
 * @param pool  makePool() 的结果
 */
export async function relayApi(request, env, pool, visitorIp, site = false) {
  if (!env.ORIGIN_IP) return jsonError(500, 'relay not configured')
  if (!site && request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (request.method !== 'GET' && request.method !== 'POST' && !(site && request.method === 'OPTIONS')) return jsonError(405, 'only GET and POST')
  const url = new URL(request.url)
  // 编码过的斜杠/反斜杠/点、.. 都不收：nginx 会解码再归一化，能借此走出 /freechat/
  if (/%2f|%5c|%2e|\.\.|\\/i.test(request.url.slice(url.origin.length).split('?')[0])) return jsonError(400, 'bad path')
  if (site && !SITE_PATHS.some((re) => re.test(url.pathname))) return jsonError(404, 'not found')
  if (!site && !/^\/v1(\/[A-Za-z0-9/_-]*)?$/.test(url.pathname)) return jsonError(404, 'not found')
  const target = site ? `${url.pathname}${url.search}` : `/freechat/api${url.pathname}${url.search}`

  let body = new Uint8Array(0)
  if (request.method === 'POST') {
    body = new Uint8Array(await request.arrayBuffer())
    if (body.length > MAX_BODY) return jsonError(413, 'request body too large')
  }
  const lines = [`${request.method} ${target} HTTP/1.1`, `Host: ${ORIGIN_NAME}:${ORIGIN_PORT}`]
  for (const name of site ? SITE_PASS_HEADERS : PASS_HEADERS) {
    const v = request.headers.get(name)
    if (v && !/[\r\n]/.test(v)) lines.push(`${name}: ${v}`)
  }
  // 浏览器同源的 GET 不带 Origin（规范如此）：本页自己发的（Sec-Fetch-Site: same-origin）补上本站来源，
  // 源站 nginx 按来源白名单放行 /freechat/pay/* 这类只给页面用的接口
  if (site && !request.headers.get('origin') && request.headers.get('sec-fetch-site') === 'same-origin') {
    lines.push(`origin: ${url.origin}`)
  }
  if (env.RELAY_SECRET && visitorIp && !/[\r\n]/.test(visitorIp)) {
    lines.push(`X-FC-Relay: ${env.RELAY_SECRET}`, `X-FC-Client-IP: ${visitorIp}`)
  }
  lines.push(`Content-Length: ${body.length}`, '', '')
  const head = enc.encode(lines.join('\r\n'))

  const t0 = Date.now()
  let conn, reused, res, tConnected
  let connectFailures = 0
  for (let attempt = 0; ; attempt++) {
    let connected = false
    try {
      ;({ conn, reused } = await pool.get())
      connected = true
      tConnected = Date.now() - t0
      res = await exchange(conn, reused, head, body)
      break
    } catch (err) {
      if (conn) conn.close()
      conn = null
      if (err instanceof Retryable && attempt === 0) continue
      // 建连失败（请求还没发出去）：刚部署完的新实例偶尔连不上，再试两次
      if (!connected && ++connectFailures <= 2) continue
      return jsonError(502, 'upstream unavailable, try again shortly')
    }
  }

  const headers = new Headers(site ? {} : CORS)
  let mode = 'close'
  let length = 0
  let keepAlive = true
  for (const line of res.lines) {
    const i = line.indexOf(':')
    if (i < 0) continue
    const name = line.slice(0, i).trim().toLowerCase()
    const value = line.slice(i + 1).trim()
    if (name === 'transfer-encoding' && /chunked/i.test(value)) mode = 'chunked'
    if (name === 'content-length' && mode !== 'chunked') {
      mode = 'length'
      length = Number(value) || 0
    }
    if (name === 'connection' && /close/i.test(value)) keepAlive = false
    if (['connection', 'content-length', 'transfer-encoding', 'keep-alive', 'server', 'date'].includes(name)) continue
    if (!site && name.startsWith('access-control-')) continue
    if (name === 'location' && value.includes(env.ORIGIN_IP)) continue
    headers.append(name, value)
  }
  if ((headers.get('content-type') || '').includes('text/event-stream')) headers.set('Cache-Control', 'no-cache, no-transform')
  if (!site) headers.set(
    'Server-Timing',
    `origin-connect;dur=${tConnected};desc="${reused ? 'reused' : 'new'}", origin-ttfb;dur=${Date.now() - t0}`,
  )

  const state = { clean: false }
  const gen = bodyChunks(conn, mode, length, state)
  const done = () => {
    if (state.clean && keepAlive) pool.put(conn)
    else conn.close()
  }
  const stream = new ReadableStream({
    async pull(ctl) {
      try {
        const { done: end, value } = await gen.next()
        if (end) {
          ctl.close()
          done()
        } else if (value.length) ctl.enqueue(value)
      } catch (err) {
        conn.close()
        ctl.error(err)
      }
    },
    cancel() {
      // 调用方断开：关掉这条连接（源站那边的生成跟着停、并发名额还回去），不放回池子
      conn.close()
    },
  })
  if (res.status === 204 || res.status === 304) {
    // 没有响应体：直接判断能否复用
    state.clean = mode !== 'close'
    done()
    return new Response(null, { status: res.status, headers })
  }
  return new Response(stream, { status: res.status, headers })
}
