#!/usr/bin/env node
/**
 * API Key 管理：列出 / 吊销。改完文件后让运行中的代理重新读盘：
 *   chown freechat-tools: "$FC_KEYS_FILE" && systemctl kill -s HUP freechat-tools（以 root 跑完文件归属会变成 root）
 *
 * 用法（和服务用同一个 key 库与 pepper）：
 *   FC_KEYS_FILE=… FC_KEY_PEPPER_FILE=… node keys-admin.mjs list
 *   FC_KEYS_FILE=… FC_KEY_PEPPER_FILE=… node keys-admin.mjs revoke <id>
 *   FC_KEYS_FILE=… FC_KEY_PEPPER_FILE=… node keys-admin.mjs issue [备注]   （站长手动发一个，不受每 IP 限额）
 */
import { readFileSync } from 'node:fs'
import { createKeyStore } from './keystore.mjs'

const [cmd, id] = process.argv.slice(2)

// 去审查付费版：通过运行中服务的本机管理口操作（账本在服务内存里，直接改文件会被它覆盖）
//   FC_ADMIN_TOKEN_FILE=… node keys-admin.mjs paid list | orders
//   FC_ADMIN_TOKEN_FILE=… node keys-admin.mjs paid issue <周数> <美元> [备注]
//   FC_ADMIN_TOKEN_FILE=… node keys-admin.mjs paid grant <id> <周数> <美元>
//   FC_ADMIN_TOKEN_FILE=… node keys-admin.mjs paid revoke <id>
if (cmd === 'paid') {
  const [, op, a1, a2, a3, a4] = process.argv.slice(2)
  const base = process.env.FC_ADMIN_URL || 'http://127.0.0.1:8787'
  const headers = { 'X-FC-Admin': readFileSync(process.env.FC_ADMIN_TOKEN_FILE, 'utf8').trim(), 'Content-Type': 'application/json' }
  const call = async (path, body) => {
    const r = await fetch(`${base}/__admin/paid/${path}`, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers })
    const j = await r.json()
    if (!r.ok) {
      console.error(j.error || r.status)
      process.exit(1)
    }
    return j
  }
  if (op === 'list') {
    for (const a of await call('list')) {
      console.log([a.id, a.created, a.plan_until ? `plan→${a.plan_until}` : 'no-plan', `$${a.balance_usd}`, `spent $${a.spent_usd}`, a.usage.requests, a.revoked ? 'revoked' : 'active'].join('\t'))
    }
  } else if (op === 'orders') {
    for (const o of await call('orders')) console.log([o.id, o.created, o.kind, `¥${o.fen / 100}`, o.usd ? `$${o.usd}` : '', o.status, o.paidAt || '', o.mismatch ? 'AMOUNT-MISMATCH' : ''].join('\t'))
  } else if (op === 'issue') {
    const r = await call('issue', { weeks: Number(a1) || 0, usd: Number(a2) || 0, note: a3 || '' })
    console.log(`${r.id}\t${r.key}`)
  } else if (op === 'grant' && a1) {
    console.log(JSON.stringify(await call('grant', { id: a1, weeks: Number(a2) || 0, usd: Number(a3) || 0 })))
  } else if (op === 'revoke' && a1) {
    console.log(JSON.stringify(await call('revoke', { id: a1 })))
  } else {
    console.error('用法：keys-admin.mjs paid list | orders | issue <周数> <美元> [备注] | grant <id> <周数> <美元> | revoke <id>')
    process.exit(2)
  }
  process.exit(0)
}
const store = await createKeyStore(process.env.FC_KEYS_FILE, {
  pepper: readFileSync(process.env.FC_KEY_PEPPER_FILE, 'utf8').trim(),
})
if (cmd === 'list') {
  for (const r of store.list()) {
    console.log([r.id, r.created, r.ip, r.uses || 0, r.lastUsed || '-', r.revoked ? `revoked ${r.revoked}` : 'active'].join('\t'))
  }
} else if (cmd === 'revoke' && id) {
  console.log((await store.revoke(id)) ? `revoked ${id}` : `no key ${id}`)
} else if (cmd === 'issue') {
  const r = await store.issue(`admin:${id || ''}`)
  console.log(r.key ? `${r.id}\t${r.key}` : r.message)
} else {
  console.error('用法：keys-admin.mjs list | revoke <id> | issue [备注]')
  process.exit(2)
}
