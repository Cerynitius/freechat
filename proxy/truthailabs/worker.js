/**
 * freechat.truthailabs.com：静态页面照旧由 assets 提供；/v1/* 是 Free Chat 的 API（转发到源站，见 relay.js）。
 * 部署：wrangler secret put RELAY_SECRET（值找站长要，和源站 nginx 的 X-FC-Relay 一致），然后 wrangler deploy。
 */
import { connect } from 'cloudflare:sockets'
import { relayApi } from './relay.js'

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === '/v1' || url.pathname.startsWith('/v1/')) return relayApi(request, env, connect)
    return env.ASSETS.fetch(request)
  },
}
