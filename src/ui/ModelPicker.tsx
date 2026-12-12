import { useEffect, useRef, useState } from 'react'
import { CaretDown, Check } from '@phosphor-icons/react'
import { useMenuPosition } from './popover'
import { useApp } from '@/state/store'
import { day, getAccount, money, type Account } from '@/lib/paid'

const FREE_MODEL = 'qwen4-35b'
const PAID_MODEL = 'qwen4-35b-uncsr'

/**
 * 输入框下面的模型选择。去审查版一直列出来：有付费 key 才能选，没有就是灰的。
 * 选中的模型就是设置里的 uncensored 开关（请求带不带 X-FC-Paid-Key）。
 */
export function ModelPicker(): React.ReactElement {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement | null>(null)
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const menuStyle = useMenuPosition(open, btnRef, 256)
  const paidKey = useApp((s) => s.settings.paidKey)
  const uncensored = useApp((s) => s.settings.uncensored)
  const updateSettings = useApp((s) => s.updateSettings)
  const paid = Boolean(paidKey)
  const current = paid && uncensored ? PAID_MODEL : FREE_MODEL
  // 有付费 key：打开菜单时查一次周卡和余额，显示在去审查版那一项下面
  const [acc, setAcc] = useState<Account | null>(null)
  useEffect(() => {
    if (!open || !paidKey) return
    let stop = false
    getAccount(paidKey).then(
      (a) => {
        if (!stop) setAcc(a === 'invalid' ? null : a)
      },
      () => {},
    )
    return () => {
      stop = true
    }
  }, [open, paidKey])
  const accLine = acc
    ? `${acc.plan_until ? `周卡到 ${day(acc.plan_until)}` : '没有周卡'} · 余额 ${money(acc.balance_usd)}`
    : '去审查版，付费'

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const options = [
    { value: FREE_MODEL, hint: '免费', disabled: false },
    {
      value: PAID_MODEL,
      hint: paid ? accLine : '去审查版，付费或领取赠金后可选（设置 → 去审查版）',
      disabled: !paid,
    },
  ]

  return (
    <div ref={ref} className="relative">
      <button
        ref={btnRef}
        type="button"
        className={`tag cursor-pointer normal-case ${current === PAID_MODEL ? 'tag--paid' : ''}`}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title="选择模型"
      >
        {current}
        <CaretDown size={11} weight="bold" />
      </button>

      {open && menuStyle && (
        <div
          role="listbox"
          style={menuStyle}
          className="z-30 rounded-md border border-line bg-surface p-1 shadow-[0_2px_8px_rgba(0,0,0,0.04)]"
        >
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              role="option"
              aria-selected={o.value === current}
              aria-disabled={o.disabled}
              disabled={o.disabled}
              onClick={() => {
                if (o.disabled) return
                updateSettings({ uncensored: o.value === PAID_MODEL })
                setOpen(false)
              }}
              className={`flex w-full items-start gap-2 rounded-xs px-2 py-1.5 text-left transition-colors ${
                o.disabled ? 'cursor-not-allowed opacity-45' : 'hover:bg-surface-2'
              }`}
            >
              <span className="mt-0.5 w-3 shrink-0">
                {o.value === current && <Check size={12} weight="bold" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="font-mono text-[12.5px] text-ink">{o.value}</span>
                <span className="block text-[11px] text-muted">{o.hint}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
