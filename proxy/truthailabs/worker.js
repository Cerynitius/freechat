/**
 * freechat.truthailabs.com（lzw 的 Cloudflare Worker `freechat`）。
 * 静态页面由 assets 直接提供；没命中的路径才进这里：
 *   /v1/*  → Free Chat 的 API，转发到源站（见 relay.js）
 *   其它   → 单页应用，找不到的 HTML 请求退回 index.html（lzw 原来的逻辑）
 * RELAY_SECRET 是 Worker secret，和源站 nginx 的 X-FC-Relay 一致。
 */
import { connect } from 'cloudflare:sockets'
import { relayApi } from './relay.js'

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === '/v1' || url.pathname.startsWith('/v1/')) return relayApi(request, env, connect)
    const response = await env.ASSETS.fetch(request)
    if (response.status === 404 && (request.headers.get('Accept') || '').includes('text/html')) {
      return env.ASSETS.fetch(new Request(new URL('/index.html', request.url), request))
    }
    return response
  },
}
