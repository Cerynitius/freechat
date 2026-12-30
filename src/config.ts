import type { ReasoningEffort } from '@/state/types'
// 模型、采样、max_tokens 上限、系统提示词：和服务端（proxy/guard.js）共用这一份，服务端照它改写请求
import policy from '../proxy/freechat-policy.json'

/**
 * 这个应用接的是 qwen4-35b（Qwen4-35B-A3B 标准版；2026-12-07 前是 dsv4-flash） —— 参数全部写死在这里，
 * 界面上不再做通用 API 配置，也没有「连哪个后端」这种选择。
 *
 * 换模型/换服务 = 改这个文件，不是改设置面板。
 */

/** 源站（国内直连入口，域名直接解析到源站）。只能 https —— 它的 1920 端口不接明文。 */
export const BASE_URL = 'https://fcapi.ruixiuzhang.com:1920'

/**
 * 代理地址（可选）。
 *
 * 源站一个 CORS 头都不返，浏览器直连会被同源策略拦掉 —— 所以正式部署时
 * 需要在自己这一侧放一层代理（仓库里的 proxy/ 就是干这个的），把地址填到
 * 构建期的 VITE_PROXY_URL 里，访客打开就是能用的状态。
 *
 * 本地开发默认指向 npm run proxy 起的那个，clone 下来直接就能跑。
 */
/**
 * 正式站点（ruixiuzhang.com/freechat）用的入口：源站 nginx 上的 /freechat 前缀。
 * 那里补 CORS 头、在服务端带上 key、按来源 IP 限并发 1；/freechat/tools/* 是工具代理。
 * 构建时设了 VITE_PROXY_URL 就用那个。
 */
const PUBLIC_PROXY_URL = 'https://fcapi.ruixiuzhang.com:1920/freechat'

/**
 * 境外回退入口。fcapi.ruixiuzhang.com 没有 ICP 备案，境外用这个域名连源站会被阿里云重置连接；
 * 首选入口在网络层连不上时改走这里：freechat.truthailabs.com 的 Cloudflare Worker 把同样的 /freechat/* 转发到源站。
 * 自定义了 VITE_PROXY_URL 或本地开发时不回退。
 */
export const FALLBACK_PROXY_URL =
  import.meta.env.VITE_PROXY_URL || import.meta.env.DEV ? '' : 'https://freechat.truthailabs.com/freechat'

export const PROXY_URL = (
  import.meta.env.VITE_PROXY_URL ||
  (import.meta.env.DEV ? 'http://127.0.0.1:8787' : PUBLIC_PROXY_URL)
).trim()

/** API key。构建期注入（仓库里没有真值）；代理模式下由代理侧覆盖。 */
export const API_KEY = (import.meta.env.VITE_API_KEY ?? '').trim()

export const MODEL = policy.model

/** 可选的 ALLaM-7B（2026-12-30）：窗口 4096，服务端（proxy/guard.js）换成它自己的系统提示词，不带工具和思考 */
export const ALLAM_MODEL = 'allam-7b'
/** 2026-12-30 23:xx 下线（PRO 4000 停了）：选项不显示，已选的人退回默认模型；重新上线改成 true */
export const ALLAM_ENABLED = false
export const ALLAM_MAX_TOKENS = policy.extraModels[ALLAM_MODEL].maxTokens

export const DEFAULT_EFFORT: ReasoningEffort = 'low'

export const TEMPERATURE = policy.temperature
export const TOP_P = policy.topP

/**
 * 思考和正文**共用**这一个预算 —— 上游把思考内容（reasoning）也算进 max_tokens。
 *
 * 4096 在开思考的时候根本不够：实测一次高强度思考就把 4096 吃光，
 * 正文一个 token 都没轮到，流以 finish_reason=length 结束 —— 看着像
 * 「思考到一半断了」。
 *
 * 上游对这个值来者不拒：131072、262144 都照收，连拿它跟上下文长度对照
 * 也不查（15 万字提示词 + 131072 照样 200）。它是天花板，不是目标 ——
 * 同一道题在更大天花板下写出来的文章反而更短，因为模型写多少是它自己定的。
 */
export const MAX_TOKENS = policy.maxTokens

/**
 * 系统提示词。
 *
 * 只讲工具怎么用 —— 语气、格式、身份都不在这儿管，
 * 那些是界面和默认参数的事。
 */
// 身份那两句：这个模型在没有提示时常自称 Claude / Anthropic —— 公开站点上必须说实话
export const SYSTEM_PROMPT = policy.systemPrompt.join('\n')

/** 自定义指令附在系统提示后面时用的小标题 */
export const CUSTOM_HEADER = policy.customHeader
