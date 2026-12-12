import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { LockOpen, X } from '@phosphor-icons/react'
import { useApp } from '@/state/store'
import { getProducts, type Products } from '@/lib/paid'

const SEEN = 'freechat.notice.uncsr'

/**
 * 打开页面时弹一次「去审查版上线了」：点「去试用」打开设置 → 去审查版，点「知道了」或关掉就不再弹。
 * 已经有付费 key、或在线支付没开的时候不弹。
 */
export function Announce(): React.ReactElement | null {
  const paidKey = useApp((s) => s.settings.paidKey)
  const openSettings = useApp((s) => s.openSettings)
  const [products, setProducts] = useState<Products | null>(null)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (paidKey || localStorage.getItem(SEEN)) return
    let stop = false
    getProducts().then(
      (p) => {
        if (stop || !p.pay_enabled) return
        setProducts(p)
        setOpen(true)
      },
      () => {},
    )
    return () => {
      stop = true
    }
    // 只在页面打开时判断一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  if (!open || !products) return null
  function close(): void {
    localStorage.setItem(SEEN, '1')
    setOpen(false)
  }
  const bonus = products.bonus

  return createPortal(
    <div className="dialog-layer" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dialog dialog--notice" role="dialog" aria-modal="true" aria-label="去审查版上线">
        <div className="dialog__head">
          <h2 className="flex items-center gap-2 font-serif text-[18px] tracking-[-0.01em] text-ink">
            <LockOpen size={18} weight="bold" />
            去审查版上线了
          </h2>
          <button type="button" className="btn btn-ghost btn-icon" onClick={close} aria-label="关闭">
            <X size={16} weight="bold" />
          </button>
        </div>
        <div className="dialog__body">
          <section>
            <p className="text-[13.5px] leading-[1.7] text-ink-2">
              <span className="font-mono text-[12.5px]">{products.model}</span>
              ：同一个 Qwen4-35B 去掉拒答后的版本，网页聊天和 API 都能用。周卡 ¥{products.week.cny} / {products.week.days} 天不限量，也可以按量充值。
              {bonus ? `新用户可以免费领 ¥${bonus.cny} 赠金，` : ''}欢迎试用。
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="btn btn-ghost settings-btn" onClick={close}>
                知道了
              </button>
              <button
                type="button"
                className="btn btn-primary settings-btn"
                onClick={() => {
                  close()
                  openSettings('paid')
                }}
              >
                去试用
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>,
    document.body,
  )
}
