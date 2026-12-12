/**
 * 付费请求的计量：读出上游回复里的 usage，不改动其余内容。只用 Web 标准 API（handler.js 在哪都能跑）。
 */

/**
 * 把上游的回复原样转给调用方，同时从里面读出 usage（流式：最后的 usage 事件；非流式：整个 JSON）。
 * strip = 调用方没要 usage（我们替它打开的），那就把只有 usage 的那个事件去掉。
 * onEnd({prompt, cached, completion} | null, deltas) 只调一次：流结束、出错或调用方断开时。
 */
export function meterBody(body, { stream, strip, stripLive = false, onEnd, drainMs = 0, abort = () => {} }) {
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
  // 读一个事件：记下 usage（上游开了 continuous_usage_stats 时每块都带累计 usage，断开时按最后一块结账）。
  // 返回要转给调用方的文本，'' = 不转
  const readEvent = (ev) => {
    if (ev.includes('"delta"')) deltas++
    if (!ev.includes('"usage"')) return ev
    const m = /^data:\s*(\{[\s\S]*\})\s*$/m.exec(ev)
    if (!m) return ev
    let j
    try {
      j = JSON.parse(m[1])
    } catch {
      return ev
    }
    const u = pickUsageObj(j)
    if (u) usage = u
    const usageOnly = Array.isArray(j.choices) && j.choices.length === 0
    if (usageOnly) return strip ? '' : ev
    // 调用方没要每块的 usage（我们替它打开的）：从内容块里去掉
    if (stripLive && j.usage !== undefined) {
      delete j.usage
      return `data: ${JSON.stringify(j)}`
    }
    return ev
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
              const t = readEvent(buf)
              if (t) ctl.enqueue(enc.encode(t))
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
          for (const ev of parts) {
            const t = readEvent(ev)
            if (t) out += `${t}\n\n`
          }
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
      // 流式且已经拿到累计 usage：按它结账，立刻停上游，不用再等
      if (!drainMs || ended || (stream && usage)) {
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
    return pickUsageObj(JSON.parse(json))
  } catch {
    return null
  }
}

function pickUsageObj(j) {
  try {
    const u = j && j.usage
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
