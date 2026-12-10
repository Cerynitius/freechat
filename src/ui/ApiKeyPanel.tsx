import { useCallback, useEffect, useState } from 'react'
import { Copy, Eye, EyeSlash, Key, Trash } from '@phosphor-icons/react'
import { fetchEndpoint } from '@/lib/api'
import { currentToken, refreshToken } from '@/lib/guard'
import { useApp } from '@/state/store'

/** 这个浏览器申请过的 key（明文只存在这里；服务器只存摘要） */
const STORE = 'freechat.apiKeys'
const LEGACY_STORE = 'freechat.apiKey'
const DEFAULT_BASE = 'https://freechat.truthailabs.com/v1'
/** 国内直连：域名直接解析到源站（境外连不上，境外用上面那个） */
const DIRECT_BASE = 'https://fcapi.ruixiuzhang.com:1920/freechat/api/v1'

interface SavedKey {
  key: string
  id: string
  created: string
  base_url: string
  model: string
}

interface KeyInfo {
  uses: number
  last_used: string | null
  active_requests: number
  active_total?: number
  max_concurrent: number
  revoked?: boolean
}

function loadKeys(): SavedKey[] {
  try {
    const list = JSON.parse(localStorage.getItem(STORE) || '[]') as SavedKey[]
    const legacy = JSON.parse(localStorage.getItem(LEGACY_STORE) || 'null') as SavedKey | null
    if (legacy?.key && !list.some((k) => k.key === legacy.key)) {
      list.push({ ...legacy, id: legacy.id || legacy.key.slice(3, 15), created: legacy.created || '' })
    }
    localStorage.removeItem(LEGACY_STORE)
    return list.filter((k) => typeof k?.key === 'string')
  } catch {
    return []
  }
}

function saveKeys(list: SavedKey[]): void {
  localStorage.setItem(STORE, JSON.stringify(list))
}

function when(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('zh-CN', { hour12: false })
}

function mask(key: string): string {
  return `${key.slice(0, 7)}${'•'.repeat(12)}${key.slice(-4)}`
}

/**
 * 设置 → API Key：申请、查看用量、复制、吊销。
 * 每人可以有自己的 key（服务端只存 HMAC 摘要），所有 key 合计同时最多 2 个请求。
 */
export function ApiKeyPanel(): React.ReactElement {
  const pushToast = useApp((s) => s.pushToast)
  const [keys, setKeys] = useState<SavedKey[]>(loadKeys)
  const [info, setInfo] = useState<Record<string, KeyInfo>>({})
  const [shown, setShown] = useState<string | null>(null)
  const [armed, setArmed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async (list: SavedKey[]) => {
    const next: Record<string, KeyInfo> = {}
    await Promise.all(
      list.map(async (k) => {
        try {
          const r = await fetchEndpoint('/api/v1/key', { headers: { Authorization: `Bearer ${k.key}` }, cache: 'no-store' })
          if (r.status === 401) next[k.key] = { uses: 0, last_used: null, active_requests: 0, max_concurrent: 2, revoked: true }
          else if (r.ok) next[k.key] = (await r.json()) as KeyInfo
        } catch {
          // 连不上就不显示用量
        }
      }),
    )
    setInfo(next)
  }, [])

  useEffect(() => {
    void refresh(keys)
  }, [keys, refresh])

  useEffect(() => {
    if (!armed) return
    const t = window.setTimeout(() => setArmed(null), 4000)
    return () => window.clearTimeout(t)
  }, [armed])

  const copy = (text: string, what: string): void => {
    void navigator.clipboard.writeText(text).then(
      () => pushToast({ text: `已复制${what}`, tone: 'ok' }),
      () => pushToast({ text: '复制失败，手动选中复制吧', tone: 'error' }),
    )
  }

  const apply = async (): Promise<void> => {
    setBusy(true)
    try {
      const post = (token: string | undefined): Promise<Response> =>
        fetchEndpoint(`/keys`, { method: 'POST', headers: token ? { 'X-FC-Token': token } : {}, cache: 'no-store' })
      let res = await post(currentToken() || (await refreshToken()) || undefined)
      if (res.status === 401) res = await post((await refreshToken()) || undefined)
      const body = (await res.json().catch(() => null)) as
        | (Partial<SavedKey> & { error?: { message?: string } })
        | null
      if (!res.ok || !body?.key) {
        pushToast({ text: body?.error?.message || `申请失败（${res.status}）`, tone: 'error' })
        return
      }
      const k: SavedKey = {
        key: body.key,
        id: body.id || body.key.slice(3, 15),
        created: body.created || new Date().toISOString(),
        base_url: body.base_url || DEFAULT_BASE,
        model: body.model || 'qwen4-35b',
      }
      const list = [k, ...keys]
      saveKeys(list)
      setKeys(list)
      setShown(k.key)
      pushToast({ text: '已申请新的 API Key', tone: 'ok' })
    } catch {
      pushToast({ text: '申请失败：连不上服务器', tone: 'error' })
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (k: SavedKey): Promise<void> => {
    if (armed !== k.key) {
      setArmed(k.key)
      return
    }
    setArmed(null)
    try {
      const r = await fetchEndpoint('/api/v1/key/revoke', { method: 'POST', headers: { Authorization: `Bearer ${k.key}` } })
      if (!r.ok && r.status !== 401) {
        pushToast({ text: `吊销失败（${r.status}）`, tone: 'error' })
        return
      }
    } catch {
      pushToast({ text: '吊销失败：连不上服务器', tone: 'error' })
      return
    }
    const list = keys.filter((x) => x.key !== k.key)
    saveKeys(list)
    setKeys(list)
    pushToast({ text: '已吊销，这个 key 不能再用了', tone: 'ok' })
  }

  const base = keys[0]?.base_url || DEFAULT_BASE

  return (
    <div className="apikey-panel">
      <section>
        <h3 className="settings-h">申请</h3>
        <p className="mb-3 text-[12px] leading-[1.6] text-muted">
          {'用自己的 API Key，在任何 OpenAI 兼容的客户端里调用 Free Chat 的模型。所有人的 API Key 合计同时最多 2 个请求，满了会返回 429，稍后再试；同一个网络 24 小时内最多申请 3 个。Key 只在这个浏览器里保存，服务器不存明文，丢了就吊销再申请一个。'}
        </p>
        <button type="button" className="btn btn-ghost settings-btn" disabled={busy} onClick={() => void apply()}>
          <Key size={14} weight="bold" />
          {busy ? '申请中…' : '申请新的 API Key'}
        </button>
      </section>

      <section>
        <h3 className="settings-h">我的 Key</h3>
        {keys.length === 0 ? (
          <p className="text-[12px] leading-[1.6] text-muted">这个浏览器里还没有 API Key。</p>
        ) : (
          <ul className="apikey-list">
            {keys.map((k) => {
              const i = info[k.key]
              const revoked = i?.revoked
              return (
                <li key={k.key} className="apikey-item">
                  <div className="apikey-line">
                    <code className="apikey-val">{shown === k.key ? k.key : mask(k.key)}</code>
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon"
                      onClick={() => setShown(shown === k.key ? null : k.key)}
                      aria-label={shown === k.key ? '隐藏' : '显示'}
                      title={shown === k.key ? '隐藏' : '显示'}
                    >
                      {shown === k.key ? <EyeSlash size={15} /> : <Eye size={15} />}
                    </button>
                    <button type="button" className="btn btn-ghost settings-btn" onClick={() => copy(k.key, ' API Key')}>
                      <Copy size={14} weight="bold" />
                      复制
                    </button>
                    <button
                      type="button"
                      className={
                        armed === k.key
                          ? 'btn settings-btn settings-btn--danger is-armed'
                          : 'btn btn-ghost settings-btn settings-btn--danger'
                      }
                      onClick={() => void revoke(k)}
                    >
                      <Trash size={14} weight="bold" />
                      {armed === k.key ? '再点一次，确认吊销' : '吊销'}
                    </button>
                  </div>
                  <div className="apikey-meta">
                    <span>申请于 {when(k.created)}</span>
                    {revoked ? (
                      <span className="apikey-bad">已失效</span>
                    ) : i ? (
                      <>
                        <span>调用 {i.uses} 次</span>
                        <span>最近 {when(i.last_used)}</span>
                        <span>进行中 {i.active_requests}</span>
                        <span>
                          全站进行中 {i.active_total ?? 0} / {i.max_concurrent}
                        </span>
                      </>
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <section>
        <h3 className="settings-h">调用方式</h3>
        <div className="apikey-row">
          <span className="apikey-label">Base URL</span>
          <code className="apikey-val">{base}</code>
          <button type="button" className="btn btn-ghost settings-btn" onClick={() => copy(base, ' Base URL')}>
            <Copy size={14} weight="bold" />
            复制
          </button>
        </div>
        <div className="apikey-row">
          <span className="apikey-label">国内直连</span>
          <code className="apikey-val">{DIRECT_BASE}</code>
          <button type="button" className="btn btn-ghost settings-btn" onClick={() => copy(DIRECT_BASE, '国内直连地址')}>
            <Copy size={14} weight="bold" />
            复制
          </button>
        </div>
        <div className="apikey-row">
          <span className="apikey-label">模型</span>
          <code className="apikey-val">qwen4-35b</code>
        </div>
        <pre className="apikey-example">{`curl ${base}/chat/completions \\
  -H "Authorization: Bearer fc-…" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"qwen4-35b","messages":[{"role":"user","content":"你好"}]}'`}</pre>
      </section>
    </div>
  )
}
