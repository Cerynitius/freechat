/**
 * 最小的二维码编码器：字节模式、纠错等级 M、版本 1–10（最多 213 字节），输出 SVG。
 * 只用来把微信支付的 code_url（weixin://wxpay/bizpayurl?pr=…，约 40 字节）画成二维码，不依赖任何第三方代码。
 * 按 ISO/IEC 18004 写：Reed–Solomon（GF(256)，本原多项式 0x11D）、分块交织、八种掩码按罚分挑最小的。
 */

// 版本 1–10、纠错 M：[每块纠错码字数, [[块数, 每块数据码字数], …]]
const BLOCKS = [
  null,
  [10, [[1, 16]]],
  [16, [[1, 28]]],
  [26, [[1, 44]]],
  [18, [[2, 32]]],
  [24, [[2, 43]]],
  [16, [[4, 27]]],
  [18, [[4, 31]]],
  [22, [[2, 38], [2, 39]]],
  [22, [[3, 36], [2, 37]]],
  [26, [[4, 43], [1, 44]]],
]
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]]

function gfMul(x, y) {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z
}

function rsDivisor(degree) {
  const d = new Array(degree).fill(0)
  d[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      d[j] = gfMul(d[j], root)
      if (j + 1 < degree) d[j] ^= d[j + 1]
    }
    root = gfMul(root, 0x02)
  }
  return d
}

function rsRemainder(data, divisor) {
  const r = new Array(divisor.length).fill(0)
  for (const b of data) {
    const factor = b ^ r.shift()
    r.push(0)
    for (let i = 0; i < divisor.length; i++) r[i] ^= gfMul(divisor[i], factor)
  }
  return r
}

const dataCapacity = (v) => BLOCKS[v][1].reduce((s, [n, k]) => s + n * k, 0)

/** 字符串 → 模块矩阵（true = 深色） */
export function encodeQr(text) {
  const bytes = [...new TextEncoder().encode(String(text))]
  let version = 0
  for (let v = 1; v <= 10; v++) {
    if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= dataCapacity(v) * 8) {
      version = v
      break
    }
  }
  if (!version) throw new Error('二维码内容太长')

  // 数据位流：模式 0100、长度、内容、终止符、补齐到字节、填充字节 0xEC 0x11
  const bits = []
  const put = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1)
  }
  put(0b0100, 4)
  put(bytes.length, version < 10 ? 8 : 16)
  for (const b of bytes) put(b, 8)
  const capBits = dataCapacity(version) * 8
  put(0, Math.min(4, capBits - bits.length))
  put(0, (8 - (bits.length % 8)) % 8)
  for (let pad = 0xec; bits.length < capBits; pad ^= 0xec ^ 0x11) put(pad, 8)
  const data = []
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0))

  // 分块、算纠错码、交织
  const [ecLen, groups] = BLOCKS[version]
  const divisor = rsDivisor(ecLen)
  const blocks = []
  let k = 0
  for (const [n, len] of groups) {
    for (let i = 0; i < n; i++) {
      const d = data.slice(k, k + len)
      k += len
      blocks.push({ d, e: rsRemainder(d, divisor) })
    }
  }
  const codewords = []
  const maxLen = Math.max(...blocks.map((b) => b.d.length))
  for (let i = 0; i < maxLen; i++) for (const b of blocks) if (i < b.d.length) codewords.push(b.d[i])
  for (let i = 0; i < ecLen; i++) for (const b of blocks) codewords.push(b.e[i])

  // 功能图形
  const size = version * 4 + 17
  const mod = Array.from({ length: size }, () => new Array(size).fill(false))
  const fn = Array.from({ length: size }, () => new Array(size).fill(false))
  const set = (x, y, dark) => {
    mod[y][x] = dark
    fn[y][x] = true
  }
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx
        const y = cy + dy
        if (x < 0 || y < 0 || x >= size || y >= size) continue
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        set(x, y, dist !== 2 && dist !== 4)
      }
    }
  }
  finder(3, 3)
  finder(size - 4, 3)
  finder(3, size - 4)
  const al = ALIGN[version]
  for (let i = 0; i < al.length; i++) {
    for (let j = 0; j < al.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === al.length - 1) || (i === al.length - 1 && j === 0)) continue
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(al[i] + dx, al[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
    }
  }
  const drawFormat = (mask) => {
    const d = (0b00 << 3) | mask // 纠错等级 M = 00
    let rem = d
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const b = ((d << 10) | rem) ^ 0x5412
    const bit = (i) => ((b >>> i) & 1) === 1
    for (let i = 0; i <= 5; i++) set(8, i, bit(i))
    set(8, 7, bit(6))
    set(8, 8, bit(7))
    set(7, 8, bit(8))
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i))
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i))
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i))
    set(8, size - 8, true)
  }
  drawFormat(0) // 先占位，挑完掩码再画真的
  if (version >= 7) {
    let rem = version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const b = (version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const dark = ((b >>> i) & 1) === 1
      const a = size - 11 + (i % 3)
      const c = Math.floor(i / 3)
      set(a, c, dark)
      set(c, a, dark)
    }
  }

  // 放数据：从右下角起，两列一组之字形上下走，跳过第 6 列和功能图形
  let i = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const up = ((right + 1) & 2) === 0
        const y = up ? size - 1 - vert : vert
        if (!fn[y][x] && i < codewords.length * 8) {
          mod[y][x] = ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) === 1
          i++
        }
      }
    }
  }

  const MASKS = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ]
  const applyMask = (m) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y][x] && MASKS[m](x, y)) mod[y][x] = !mod[y][x]
  }
  let best = 0
  let bestScore = Infinity
  for (let m = 0; m < 8; m++) {
    applyMask(m)
    drawFormat(m)
    const s = penalty(mod, size)
    if (s < bestScore) {
      bestScore = s
      best = m
    }
    applyMask(m) // 掩码异或两次复原
  }
  applyMask(best)
  drawFormat(best)
  return mod
}

function penalty(m, size) {
  let score = 0
  // N1：同色连续 ≥ 5；N3：1:1:3:1:1 的类定位图形
  const line = (get) => {
    let run = 1
    for (let i = 1; i <= size; i++) {
      if (i < size && get(i) === get(i - 1)) run++
      else {
        if (run >= 5) score += run - 2
        run = 1
      }
    }
    for (let i = 0; i + 7 <= size; i++) {
      const p = [1, 0, 1, 1, 1, 0, 1].every((v, k) => get(i + k) === (v === 1))
      if (!p) continue
      const lightBefore = [1, 2, 3, 4].every((k) => i - k < 0 || !get(i - k))
      const lightAfter = [0, 1, 2, 3].every((k) => i + 7 + k >= size || !get(i + 7 + k))
      if (lightBefore || lightAfter) score += 40
    }
  }
  for (let y = 0; y < size; y++) line((x) => m[y][x])
  for (let x = 0; x < size; x++) line((y) => m[y][x])
  // N2：2×2 同色块
  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const c = m[y][x]
      if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) score += 3
    }
  }
  // N4：深色比例偏离 50%
  let dark = 0
  for (const row of m) for (const c of row) if (c) dark++
  score += Math.floor(Math.abs((dark * 20) / (size * size) - 10)) * 10
  return score
}

/** 矩阵 → SVG（四周留 4 格空白） */
export function qrSvg(text) {
  const m = encodeQr(text)
  const n = m.length + 8
  let d = ''
  m.forEach((row, y) => row.forEach((c, x) => c && (d += `M${x + 4} ${y + 4}h1v1h-1z`)))
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges"><rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`
}
