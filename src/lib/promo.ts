/**
 * 去审查版限时免费：/pay/products 回的 free_until 记在这里。
 * 期间网页不带付费 key 也能选去审查版（请求头 X-FC-Paid-Key 放 "promo"），过了截止时间自动失效。
 */
let untilMs = 0
export const setPromoUntil = (iso: string | null | undefined): void => {
  untilMs = (iso && Date.parse(iso)) || 0
}
export const promoActive = (): boolean => Date.now() < untilMs
export const promoUntil = (): number => untilMs
