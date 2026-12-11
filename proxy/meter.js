/**
 * 付费请求的计量：读出上游回复里的 usage，不改动其余内容。只用 Web 标准 API（handler.js 在哪都能跑）。
 */

/**
 * 把上游的回复原样转给调用方，同时从里面读出 usage（流式：最后的 usage 事件；非流式：整个 JSON）。
 * strip = 调用方没要 usage（我们替它打开的），那就把只有 usage 的那个事件去掉。
 * onEnd({prompt, cached, completion} | null, deltas) 只调一次：流结束、出错或调用方断开时。
 */
export function meterBody(body, { stream, strip, onEnd, drainMs = 0, abort = () => {} }) {
  const reader = body.getReader()
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  let buf = ''
  let usage = null
  let deltas = 0
  let whole = ''
  let ended = false
  let cancelled = false
  const finish = () => {
    if (ended) return
    ended = true
    if (!stream && !usage && whole) usage = pickUsage(whole)
    onEnd(usage, deltas)
  }
  const readEvent = (ev) => {
    if (ev.includes('"usage"')) {
      const m = /^data:\s*(\{[\s\S]*\})\s*$/m.exec(ev)
      if (m) {
        const u = pickUsage(m[1])
        if (u) usage = u
      }
    }
    if (ev.includes('"delta"')) deltas++
    return strip && ev.includes('"choices":[]') && ev.includes('"usage"')
  }
  // 断开后读到的块：只找 usage，不往下游送
  const absorb = (value) => {
    if (!stream) {
      if (whole.length < 64 * 1024 * 1024) whole += dec.decode(value, { stream: true })
      return
    }
    buf += dec.decode(value, { stream: true })
    const parts = buf.split(/\r?\n\r?\n/)
    buf = parts.pop()
    for (const ev of parts) if (ev.includes('"usage"')) readEvent(ev)
  }
  return new ReadableStream({
    async pull(ctl) {
      try {
        // 一块里可能凑不出完整事件：继续读，直到交出东西或流结束（pull 什么都不交的话流会停住）
        for (;;) {
          const { done, value } = await reader.read()
          if (cancelled) {
            if (!done) absorb(value)
            return
          }
          if (done) {
            if (stream && buf) {
              if (!readEvent(buf)) ctl.enqueue(enc.encode(buf))
              buf = ''
            }
            finish()
            ctl.close()
            return
          }
          if (!stream) {
            if (whole.length < 64 * 1024 * 1024) whole += dec.decode(value, { stream: true })
            ctl.enqueue(value)
            return
          }
          buf += dec.decode(value, { stream: true })
          const parts = buf.split(/\r?\n\r?\n/)
          buf = parts.pop()
          let out = ''
          for (const ev of parts) if (!readEvent(ev)) out += `${ev}\n\n`
          if (out) {
            ctl.enqueue(enc.encode(out))
            return
          }
        }
      } catch (err) {
        if (cancelled) return
        finish()
        ctl.error(err)
      }
    },
    cancel(reason) {
      cancelled = true
      if (!drainMs || ended) {
        finish()
        abort()
        return reader.cancel(reason)
      }
      // 调用方断开：上游再读一会儿（最多 drainMs），拿到最后的 usage 再结账；读不到就按已发出的估
      const timer = setTimeout(abort, drainMs)
      ;(async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            absorb(value)
          }
          if (stream && buf.includes('"usage"')) readEvent(buf)
        } catch {
          // 到时间被中止
        } finally {
          clearTimeout(timer)
          finish()
        }
      })()
    },
  })
}

function pickUsage(json) {
  try {
    const u = JSON.parse(json).usage
    if (!u || typeof u.prompt_tokens !== 'number') return null
    return {
      prompt: u.prompt_tokens,
      cached: (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0,
      completion: u.completion_tokens || 0,
    }
  } catch {
    return null
  }
}
