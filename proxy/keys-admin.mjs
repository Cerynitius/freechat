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
