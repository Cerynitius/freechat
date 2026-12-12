import { useEffect, useState } from 'react'

/**
 * 输入框下面那一排开关是横向滚动容器（窄屏放不下时左右滑），往上弹的菜单放在里面会被裁掉。
 * 菜单改用 fixed 定位，按按钮的位置算：底边贴着按钮上沿，左右不出屏幕。
 */
export function useMenuPosition(
  open: boolean,
  anchor: React.RefObject<HTMLElement | null>,
  width: number,
): React.CSSProperties | undefined {
  const [style, setStyle] = useState<React.CSSProperties>()
  useEffect(() => {
    const el = anchor.current
    if (!open || !el) {
      setStyle(undefined)
      return
    }
    const place = (): void => {
      const r = el.getBoundingClientRect()
      const w = Math.min(width, window.innerWidth - 16)
      setStyle({
        position: 'fixed',
        left: Math.max(8, Math.min(r.left, window.innerWidth - w - 8)),
        bottom: window.innerHeight - r.top + 4,
        width: w,
      })
    }
    place()
    // 那一排横向滚动、窗口变化、软键盘弹起：跟着按钮重新摆
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open, anchor, width])
  return style
}
