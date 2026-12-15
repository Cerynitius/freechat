/**
 * 去审查版免费：/pay/products 回的 free（永久免费）或 free_until（限时免费截止时间）记在这里。
 * 免费期间网页不带付费 key 也能选去审查版（请求头 X-FC-Paid-Key 放 "promo"），限时免费过了截止时间自动失效。
 */
let untilMs = 0
let forever = false
export const setPromoUntil = (iso: string | null | undefined, free?: boolean): void => {
  untilMs = (iso && Date.parse(iso)) || 0
  forever = Boolean(free)
}
export const promoActive = (): boolean => forever || Date.now() < untilMs
export const promoUntil = (): number => untilMs
export const promoForever = (): boolean => forever
