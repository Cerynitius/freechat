import { useState } from 'react'
import { Copy, Key } from '@phosphor-icons/react'
import { endpoint } from '@/lib/api'
import { currentToken, refreshToken } from '@/lib/guard'
import { useApp } from '@/state/store'

const STORE = 'freechat.apiKey'

interface Issued {
  key: string
  base_url: string | null
  model: string
  max_concurrent: number
}

function loadIssued(): Issued | null {
  try {
    const v = JSON.parse(localStorage.getItem(STORE) || 'null') as Issued | null
    return v && typeof v.key === 'string' ? v : null
  } catch {
    return null
  }
}

/**
 * 设置里的「API」：申请一个自己的 API Key（每人一个，服务端只存它的 HMAC，
 * 明文只在这里出现一次，存在这个浏览器里方便再看）。同一个 key 同时最多 2 个请求。
 */
export function ApiKeySection(): React.ReactElement {
  const pushToast = useApp((s) => s.pushToast)
  const [issued, setIssued] = useState<Issued | null>(loadIssued)
  const [busy, setBusy] = useState(false)

  const apply = async (): Promise<void> => {
    setBusy(true)
    try {
      const post = (token: string | undefined): Promise<Response> =>
        fetch(`${endpoint()}/keys`, {
          method: 'POST',
          headers: token ? { 'X-FC-Token': token } : {},
          cache: 'no-store',
        })
      let res = await post(currentToken() || (await refreshToken()) || undefined)
      if (res.status === 401) res = await post((await refreshToken()) || undefined)
      const body = (await res.json().catch(() => null)) as (Issued & { error?: { message?: string } }) | null
      if (!res.ok || !body?.key) {
        pushToast({ text: body?.error?.message || `申请失败（${res.status}）`, tone: 'error' })
        return
      }
      const v: Issued = {
        key: body.key,
        base_url: body.base_url || `${endpoint()}/api/v1`,
        model: body.model,
        max_concurrent: body.max_concurrent,
      }
      localStorage.setItem(STORE, JSON.stringify(v))
      setIssued(v)
    } catch {
      pushToast({ text: '申请失败：连不上服务器', tone: 'error' })
    } finally {
      setBusy(false)
    }
  }

  const copy = (text: string, what: string): void => {
    void navigator.clipboard.writeText(text).then(
      () => pushToast({ text: `已复制${what}`, tone: 'ok' }),
      () => pushToast({ text: '复制失败，手动选中复制吧', tone: 'error' }),
    )
  }

  return (
    <section>
      <h3 className="settings-h">API</h3>
      <p className="mb-2 text-[12px] leading-[1.6] text-muted">
        申请一个自己的 API Key，用任何 OpenAI 兼容的客户端调用 Free Chat 的模型。每个 key 同时最多{' '}
        {issued?.max_concurrent ?? 2} 个请求。Key 只发给你这一次，服务器不存明文，请自己保管好。
      </p>
      {issued ? (
        <div className="apikey">
          <div className="apikey-row">
            <span className="apikey-label">Key</span>
            <code className="apikey-val">{issued.key}</code>
            <button type="button" className="btn btn-ghost settings-btn" onClick={() => copy(issued.key, ' API Key')}>
              <Copy size={14} weight="bold" />
              复制
            </button>
          </div>
          <div className="apikey-row">
            <span className="apikey-label">Base URL</span>
            <code className="apikey-val">{issued.base_url}</code>
            <button type="button" className="btn btn-ghost settings-btn" onClick={() => copy(issued.base_url || '', ' Base URL')}>
              <Copy size={14} weight="bold" />
              复制
            </button>
          </div>
          <div className="apikey-row">
            <span className="apikey-label">模型</span>
            <code className="apikey-val">{issued.model}</code>
          </div>
        </div>
      ) : (
        <button type="button" className="btn btn-ghost settings-btn" disabled={busy} onClick={() => void apply()}>
          <Key size={14} weight="bold" />
          {busy ? '申请中…' : '申请 API Key'}
        </button>
      )}
    </section>
  )
}
