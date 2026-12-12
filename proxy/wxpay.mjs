/**
 * 微信支付 APIv2（MD5 签名）的最小客户端：统一下单（NATIVE）、查单、关单、校验支付结果通知。
 *
 * 只在 Node 部署里用。商户 APIv2 key 从文件读（FC_WXPAY_KEY_FILE，root 0600，systemd LoadCredential 交给服务），
 * 不进环境变量、不进仓库、不写日志。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const API = 'https://api.mch.weixin.qq.com'
const MAX_XML = 16 * 1024

/** APIv2 签名：非空参数按键名 ASCII 升序拼 k=v&…&key=KEY，MD5 后转大写 */
export function sign(params, key) {
  const s = Object.keys(params)
    .filter((k) => k !== 'sign' && params[k] !== '' && params[k] != null)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&')
  return createHash('md5').update(`${s}&key=${key}`, 'utf8').digest('hex').toUpperCase()
}

export function toXml(params) {
  // CDATA 里不能出现 ]]>；我们自己的参数都不含，但保险起见拆开
  const cdata = (v) => `<![CDATA[${String(v).replace(/]]>/g, ']]]]><![CDATA[>')}]]>`
  return `<xml>${Object.entries(params)
    .filter(([k]) => /^[a-z_0-9]+$/i.test(k))
    .map(([k, v]) => `<${k}>${cdata(v)}</${k}>`)
    .join('')}</xml>`
}

/** 只认一层 <xml><k>v</k>…</xml>；不解析 DTD/实体（没有 XXE），超长直接拒 */
export function parseXml(text) {
  text = String(text || '')
  if (text.length > MAX_XML) throw new Error('xml too large')
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error('xml with DTD refused')
  const body = /^\s*<xml>([\s\S]*)<\/xml>\s*$/.exec(text)
  if (!body) throw new Error('not an xml document')
  const out = {}
  const re = /<([a-z_0-9]+)>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))<\/\1>/gi
  let m
  while ((m = re.exec(body[1]))) {
    // 同名字段出现两次就整条不认（签名按哪一个算会有歧义）
    if (Object.hasOwn(out, m[1])) throw new Error(`duplicate field ${m[1]}`)
    out[m[1]] = m[2] !== undefined ? m[2] : m[3]
  }
  return out
}

function signOk(params, key) {
  const want = Buffer.from(sign(params, key))
  const got = Buffer.from(String(params.sign || ''))
  return want.length === got.length && timingSafeEqual(want, got)
}

/**
 * @param {{appid: string, mchid: string, key: string, notifyUrl: string, ip?: string, api?: string, fetchImpl?: Function}} cfg
 */
export function createWxPay(cfg) {
  const { appid, mchid, key, notifyUrl } = cfg
  if (!appid || !mchid || !key || key.length !== 32 || !notifyUrl) throw new Error('微信支付配置不全（appid / mchid / 32 位 APIv2 key / notify_url）')
  const api = cfg.api || API
  const doFetch = cfg.fetchImpl || fetch
  const nonce = () => randomBytes(16).toString('hex')

  async function call(path, params) {
    const p = { appid, mch_id: mchid, nonce_str: nonce(), ...params }
    p.sign = sign(p, key)
    const res = await doFetch(`${api}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8' },
      body: toXml(p),
      signal: AbortSignal.timeout(10_000),
    })
    const r = parseXml(await res.text())
    if (r.return_code !== 'SUCCESS') throw new Error(`微信支付通信失败：${r.return_msg || res.status}`)
    // 应答也要验签：防止中间人伪造「已支付」
    if (!signOk(r, key)) throw new Error('微信支付应答签名不对')
    return r
  }

  return {
    appid,
    mchid,
    /** NATIVE 下单，返回 {code_url} 或 {error, message} */
    async nativeOrder({ outTradeNo, totalFen, body, productId, clientIp }) {
      const r = await call('/pay/unifiedorder', {
        body: String(body).slice(0, 120),
        out_trade_no: outTradeNo,
        total_fee: String(totalFen),
        spbill_create_ip: /^[0-9.]{7,15}$/.test(clientIp || '') ? clientIp : cfg.ip || '127.0.0.1',
        notify_url: notifyUrl,
        trade_type: 'NATIVE',
        product_id: productId,
        time_expire: timeExpire(Date.now() + 2 * 3_600_000),
      })
      if (r.result_code !== 'SUCCESS') return { error: r.err_code || 'FAIL', message: r.err_code_des || '下单失败' }
      return { code_url: r.code_url }
    },
    /** 查单：返回 {state: 'SUCCESS'|'NOTPAY'|'CLOSED'|..., total_fee, transaction_id} */
    async query(outTradeNo) {
      const r = await call('/pay/orderquery', { out_trade_no: outTradeNo })
      if (r.result_code !== 'SUCCESS') return { state: r.err_code === 'ORDERNOTEXIST' ? 'NOTEXIST' : 'ERROR', message: r.err_code_des }
      return { state: r.trade_state, total_fee: Number(r.total_fee), transaction_id: r.transaction_id, out_trade_no: r.out_trade_no }
    },
    /** 关单：{ok: true} 或 {ok: false, code}（code = ORDERPAID 表示已经付了，关不掉） */
    async close(outTradeNo) {
      const r = await call('/pay/closeorder', { out_trade_no: outTradeNo })
      return r.result_code === 'SUCCESS' ? { ok: true } : { ok: false, code: r.err_code || 'FAIL' }
    },
    /**
     * 校验一条支付结果通知（微信 POST 过来的 XML）。
     * 返回 {ok: true, outTradeNo, totalFen, transactionId} 或 {ok: false, reason}。金额由调用方再和订单比对。
     */
    verifyNotify(xmlText) {
      let p
      try {
        p = parseXml(xmlText)
      } catch (e) {
        return { ok: false, reason: e.message }
      }
      if (!signOk(p, key)) return { ok: false, reason: 'bad sign' }
      if (p.appid !== appid || p.mch_id !== mchid) return { ok: false, reason: 'wrong merchant' }
      if (p.return_code !== 'SUCCESS' || p.result_code !== 'SUCCESS') return { ok: false, reason: 'not paid', ack: true }
      if (p.fee_type && p.fee_type !== 'CNY') return { ok: false, reason: `fee_type ${p.fee_type}` }
      return { ok: true, outTradeNo: p.out_trade_no, totalFen: Number(p.total_fee), transactionId: p.transaction_id }
    },
  }
}

export const NOTIFY_OK = '<xml><return_code><![CDATA[SUCCESS]]></return_code><return_msg><![CDATA[OK]]></return_msg></xml>'
export const NOTIFY_FAIL = '<xml><return_code><![CDATA[FAIL]]></return_code><return_msg><![CDATA[FAIL]]></return_msg></xml>'

/** yyyyMMddHHmmss，北京时间 */
function timeExpire(ms) {
  const d = new Date(ms + 8 * 3_600_000)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`
}
