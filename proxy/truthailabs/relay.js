/**
 * freechat.truthailabs.com 的 /v1/* → 源站 https://182.92.245.176:1920/freechat/api/v1/*（带 API Key 的接口）。
 *
 * 为什么不用 fetch()：Workers 里 fetch 到 IP 会报 1003；源站用域名做 SNI 又会被阿里云重置（没备案）。
 * 所以按 IP 开一条 TLS socket，自己发 HTTP/1.1（Connection: close）。响应按 chunked / Content-Length 判断结尾，
 * 读到结尾就主动收尾 —— 不靠等源站断开（socket 的关闭不一定及时传到 Worker，客户端会一直挂着）。
 *
 * 访客 IP 放在 X-FC-Client-IP 里，配上共享密钥 X-FC-Relay（Worker secret RELAY_SECRET）源站才信，
 * 认证失败次数、限流都按真实访客 IP 算。调用方的 Authorization（fc-… key）原样带过去，Worker 不存任何 key。
 */
const ORIGIN_HOST = '182.92.245.176'
const ORIGIN_PORT = 1920
const MAX_BODY = 32 * 1024 * 1024
const PASS_HEADERS = ['authorization', 'content-type', 'accept']
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept',
  'Access-Control-Expose-Headers': 'Retry-After',
  'Access-Control-Max-Age': '86400',
}
const enc = new TextEncoder()

function jsonError(status, message) {
  return new Response(JSON.stringify({ error: { type: 'relay_error', message } }), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
  })
}

function indexOfCrlfCrlf(buf) {
  for (let i = 3; i < buf.length; i++) {
    if (buf[i] === 10 && buf[i - 1] === 13 && buf[i - 2] === 10 && buf[i - 3] === 13) return i + 1
  }
  return -1
}

export async function relayApi(request, env, connect) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
  if (request.method !== 'GET' && request.method !== 'POST') return jsonError(405, 'only GET and POST')
  const url = new URL(request.url)
  const target = `/freechat/api${url.pathname}${url.search}`

  let body = new Uint8Array(0)
  if (request.method === 'POST') {
    body = new Uint8Array(await request.arrayBuffer())
    if (body.length > MAX_BODY) return jsonError(413, 'request body too large')
  }
  const lines = [`${request.method} ${target} HTTP/1.1`, `Host: ${ORIGIN_HOST}:${ORIGIN_PORT}`]
  for (const name of PASS_HEADERS) {
    const v = request.headers.get(name)
    if (v && !/[\r\n]/.test(v)) lines.push(`${name}: ${v}`)
  }
  const ip = request.headers.get('CF-Connecting-IP') || ''
  if (env.RELAY_SECRET && ip) {
    lines.push(`X-FC-Relay: ${env.RELAY_SECRET}`, `X-FC-Client-IP: ${ip}`)
  }
  lines.push(`Content-Length: ${body.length}`, 'Connection: close', '', '')

  let socket
  try {
    socket = connect({ hostname: ORIGIN_HOST, port: ORIGIN_PORT }, { secureTransport: 'on', allowHalfOpen: false })
    const w = socket.writable.getWriter()
    await w.write(enc.encode(lines.join('\r\n')))
    if (body.length) await w.write(body)
    w.releaseLock()
  } catch (err) {
    return jsonError(502, `cannot reach origin: ${err && err.message}`)
  }

  const reader = socket.readable.getReader()
  let head = new Uint8Array(0)
  let split = -1
  while (split < 0) {
    const { done, value } = await reader.read().catch(() => ({ done: true }))
    if (done) return jsonError(502, 'origin closed before sending headers')
    const next = new Uint8Array(head.length + value.length)
    next.set(head)
    next.set(value, head.length)
    head = next
    split = indexOfCrlfCrlf(head)
    if (split < 0 && head.length > 65536) return jsonError(502, 'origin headers too large')
  }
  const headerText = new TextDecoder().decode(head.subarray(0, split))
  const rest = head.subarray(split)
  const [statusLine, ...headerLines] = headerText.split('\r\n').filter(Boolean)
  const status = Number(statusLine.split(' ')[1]) || 502
  const headers = new Headers(CORS)
  let chunked = false
  let length = -1
  for (const line of headerLines) {
    const i = line.indexOf(':')
    if (i < 0) continue
    const name = line.slice(0, i).trim().toLowerCase()
    const value = line.slice(i + 1).trim()
    if (name === 'transfer-encoding') chunked = /chunked/i.test(value)
    if (name === 'content-length') length = Number(value)
    if (['connection', 'content-length', 'transfer-encoding', 'keep-alive', 'server', 'date'].includes(name)) continue
    if (name.startsWith('access-control-')) continue
    headers.append(name, value)
  }
  if ((headers.get('content-type') || '').includes('text/event-stream')) headers.set('Cache-Control', 'no-cache, no-transform')

  const finish = () => {
    reader.cancel().catch(() => {})
    socket.close().catch(() => {})
  }
  // 源站来的原始字节：先是头后面剩下的那段，再从 socket 读
  let pending = rest
  const more = async () => {
    if (pending.length) {
      const b = pending
      pending = new Uint8Array(0)
      return b
    }
    const { done, value } = await reader.read()
    return done ? null : value
  }
  // chunked 解码状态
  let buf = new Uint8Array(0)
  let need = -1 // 当前块还差多少字节；-1 = 在读块头
  let sent = 0
  const append = (a, b) => {
    const c = new Uint8Array(a.length + b.length)
    c.set(a)
    c.set(b, a.length)
    return c
  }

  const stream = new ReadableStream({
    async pull(ctl) {
      try {
        for (;;) {
          if (!chunked) {
            if (length >= 0 && sent >= length) {
              ctl.close()
              finish()
              return
            }
            const v = await more()
            if (!v) {
              ctl.close()
              return
            }
            sent += v.length
            ctl.enqueue(v)
            return
          }
          // chunked：块头 "<hex>\r\n"，块体，"\r\n"；0 长度块 = 结束
          if (need < 0) {
            let nl = -1
            for (let i = 1; i < buf.length; i++) if (buf[i] === 10 && buf[i - 1] === 13) { nl = i; break }
            if (nl < 0) {
              const v = await more()
              if (!v) { ctl.close(); return }
              buf = append(buf, v)
              continue
            }
            const size = parseInt(new TextDecoder().decode(buf.subarray(0, nl - 1)).split(';')[0].trim(), 16)
            buf = buf.subarray(nl + 1)
            if (!size) {
              ctl.close()
              finish()
              return
            }
            need = size
          }
          if (buf.length >= need + 2) {
            const out = buf.slice(0, need)
            buf = buf.subarray(need + 2)
            need = -1
            ctl.enqueue(out)
            return
          }
          if (buf.length > 0 && buf.length <= need) {
            // 块还没到齐：先把已到的部分发出去，流式不等整块
            const out = buf.slice()
            need -= out.length
            buf = new Uint8Array(0)
            ctl.enqueue(out)
            return
          }
          const v = await more()
          if (!v) { ctl.close(); return }
          buf = append(buf, v)
        }
      } catch (err) {
        ctl.error(err)
      }
    },
    cancel() {
      // 调用方断开：关掉到源站的连接，源站那边的生成跟着停、并发名额还回去
      finish()
    },
  })
  const nullBody = status === 204 || status === 304 || request.method === 'HEAD'
  return new Response(nullBody ? null : stream, { status, headers })
}
