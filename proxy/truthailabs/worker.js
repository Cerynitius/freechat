/**
 * freechat.truthailabs.com（lzw 的 Cloudflare Worker `freechat`）。
 * 静态页面由 assets 直接提供；没命中的路径才进这里：
 *   /v1/*  → Free Chat 的 API，交给 OriginPool（Durable Object，放在美西，离 Cloudflare 到北京最快的出口近），
 *            它持有到源站的 TLS 长连接，连续的请求省掉每次约 0.4 秒的握手（见 relay.js）
 *   其它   → 单页应用，找不到的 HTML 请求退回 index.html（lzw 原来的逻辑）
 * RELAY_SECRET 是 Worker secret，和源站 nginx 的 X-FC-Relay 一致。
 */
import { connect } from 'cloudflare:sockets'
import { DurableObject } from 'cloudflare:workers'
import { makePool, relayApi } from './relay.js'

export class OriginPool extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.pool = makePool(connect)
  }
  async fetch(request) {
    return relayApi(request, this.env, this.pool, request.headers.get('X-FC-Visitor') || '')
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === '/v1' || url.pathname.startsWith('/v1/')) {
      const visitor = request.headers.get('CF-Connecting-IP') || ''
      if (!env.POOL) return relayApi(request, env, makePool(connect), visitor)
      const headers = new Headers(request.headers)
      headers.set('X-FC-Visitor', visitor) // 总是由这里覆盖，调用方伪造不了
      const stub = env.POOL.get(env.POOL.idFromName('origin-pool'), { locationHint: 'wnam' })
      return stub.fetch(new Request(request, { headers }))
    }
    const response = await env.ASSETS.fetch(request)
    if (response.status === 404 && (request.headers.get('Accept') || '').includes('text/html')) {
      return env.ASSETS.fetch(new Request(new URL('/index.html', request.url), request))
    }
    return response
  },
}
