/**
 * freechat.truthailabs.com（lzw 的 Cloudflare Worker `freechat`）。
 * 静态页面由 assets 直接提供；没命中的路径才进这里：
 *   /v1/*  → Free Chat 的 API，交给 OriginPool（Durable Object，放在美西，离 Cloudflare 到北京最快的出口近），
 *            它持有到源站的 TLS 长连接，连续的请求省掉每次约 0.4 秒的握手（见 relay.js）
 *   其它   → 单页应用，找不到的 HTML 请求退回 index.html（lzw 原来的逻辑）；HTML 里加一个 <script>，
 *            给设置弹窗补「API Key」分页（apikey-ui.txt，页面本身的代码不动）
 * RELAY_SECRET 是 Worker secret，和源站 nginx 的 X-FC-Relay 一致。
 */
import { connect } from 'cloudflare:sockets'
import { DurableObject } from 'cloudflare:workers'
import { makePool, relayApi } from './relay.js'
import APIKEY_UI from './apikey-ui.txt'

/** 网页聊天的直连入口（域名直接解析到源站；没备案，境外连不上） */
const DIRECT_SITE = 'https://fcapi.ruixiuzhang.com:1920/freechat'
/**
 * 插在 <head> 最前面、先于页面代码执行：发往直连入口的请求在网络层失败（TypeError，不是 HTTP 错误、不是取消）时，
 * 改走同域 /freechat（本 Worker 转发到源站）；之后 10 分钟内直接走同域，过了再试直连。
 */
const FETCH_FALLBACK = `(()=>{const P=${JSON.stringify(DIRECT_SITE)},K='fc.endpoint.fallback',F=location.origin+'/freechat',f=window.fetch.bind(window);
const recent=()=>{try{const t=Number(sessionStorage.getItem(K));return t>0&&Date.now()-t<6e5}catch(e){return false}};
window.fetch=async(i,o)=>{const u=typeof i==='string'?i:i instanceof URL?i.href:'';if(!u.startsWith(P))return f(i,o);
const alt=()=>f(F+u.slice(P.length),o);if(recent())return alt();
try{return await f(i,o)}catch(e){if(!(e instanceof TypeError)||(o&&o.signal&&o.signal.aborted))throw e;try{sessionStorage.setItem(K,String(Date.now()))}catch(x){}return alt()}}})()`

export class OriginPool extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.pool = makePool(connect, env.ORIGIN_IP)
  }
  async fetch(request) {
    const site = new URL(request.url).pathname.startsWith('/freechat/')
    return relayApi(request, this.env, this.pool, request.headers.get('X-FC-Visitor') || '', site)
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    // Mobile browsers often open http://: the page's Origin is then http://, which the origin's CORS/origin check
    // refuses, so chat fails on both the direct and the fallback route. Send every http request to https
    // (301 for GET/HEAD, 308 keeps the method and body for API calls).
    if (url.protocol === 'http:') {
      url.protocol = 'https:'
      return Response.redirect(url.toString(), request.method === 'GET' || request.method === 'HEAD' ? 301 : 308)
    }
    if (url.pathname === '/v1' || url.pathname.startsWith('/v1/') || url.pathname.startsWith('/freechat/')) {
      const visitor = request.headers.get('CF-Connecting-IP') || ''
      if (!env.POOL) return relayApi(request, env, makePool(connect, env.ORIGIN_IP), visitor, url.pathname.startsWith('/freechat/'))
      const headers = new Headers(request.headers)
      headers.set('X-FC-Visitor', visitor) // 总是由这里覆盖，调用方伪造不了
      const stub = env.POOL.get(env.POOL.idFromName(`freechat-origin:${env.DEPLOY_ID || ''}`) /* 每次部署换新实例：旧实例部署后不一定重启，会继续跑旧代码 */, { locationHint: 'wnam' })
      return stub.fetch(new Request(request, { headers }))
    }
    // 设置弹窗里补「API Key」分页的脚本（不改 lzw 的页面代码，只在 HTML 里加一个 <script>）
    if (url.pathname === '/fc-apikey.js') {
      return new Response(APIKEY_UI, {
        headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
      })
    }
    let response = await env.ASSETS.fetch(request)
    // 页面自带的 JS 里写死了源站 IP：换成直连域名（国内照样直连；境外连不上时由 FETCH_FALLBACK 改走同域 /freechat）
    if (url.pathname.startsWith('/assets/') && url.pathname.endsWith('.js') && response.ok && env.ORIGIN_IP) {
      const text = await response.text()
      const bare = `https://${env.ORIGIN_IP}:1920/freechat`
      const headers = new Headers(response.headers)
      headers.delete('Content-Length')
      headers.delete('ETag')
      return new Response(text.split(bare).join(DIRECT_SITE), { status: response.status, headers })
    }
    if (response.status === 404 && (request.headers.get('Accept') || '').includes('text/html')) {
      response = await env.ASSETS.fetch(new Request(new URL('/', request.url), request))
    }
    if ((response.headers.get('Content-Type') || '').includes('text/html')) {
      response = new HTMLRewriter()
        .on('head', {
          element: (e) => {
            e.prepend(`<script>${FETCH_FALLBACK}</script>`, { html: true })
            e.append('<script src="/fc-apikey.js" defer></script>', { html: true })
          },
        })
        .transform(response)
    }
    return response
  },
}
