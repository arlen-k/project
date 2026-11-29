// 生成桌面版图标 build/icon.png（512×512），图案与 public/favicon.svg 相同：紫色渐变圆角方块 + 白色四角星。
// electron-builder 打包时会自动把它转换成 Windows 的 .ico。只依赖 Node 自带模块，修改图案后重新运行：
//   node scripts/make-icon.mjs
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const SIZE = 512
const SS = 4 // 每个像素 4×4 超采样，边缘抗锯齿
const U = SIZE / 32 // favicon 的坐标系是 32×32

// favicon.svg 里的星形路径
const STAR = [
  [16, 7], [18.2, 13.3], [24.5, 15.5], [18.2, 17.7],
  [16, 24], [13.8, 17.7], [7.5, 15.5], [13.8, 13.3],
].map(([x, y]) => [x * U, y * U])

function inPolygon(x, y, poly) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function inRoundedRect(x, y, size, r) {
  const cx = Math.min(Math.max(x, r), size - r)
  const cy = Math.min(Math.max(y, r), size - r)
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
}

const FROM = [0x63, 0x66, 0xf1] // #6366f1
const TO = [0x7c, 0x3a, 0xed] // #7c3aed

const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE)
for (let py = 0; py < SIZE; py++) {
  const row = py * (SIZE * 4 + 1)
  raw[row] = 0 // PNG 行过滤类型：None
  for (let px = 0; px < SIZE; px++) {
    let bg = 0
    let star = 0
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const x = px + (sx + 0.5) / SS
        const y = py + (sy + 0.5) / SS
        if (!inRoundedRect(x, y, SIZE, 8 * U)) continue
        bg++
        if (inPolygon(x, y, STAR)) star++
      }
    }
    const n = SS * SS
    const t = (px + py) / (2 * SIZE) // 左上到右下的对角渐变
    const grad = FROM.map((c, i) => c + (TO[i] - c) * t)
    const a = bg / n
    const s = bg ? star / bg : 0
    const o = row + 1 + px * 4
    for (let i = 0; i < 3; i++) raw[o + i] = Math.round(grad[i] * (1 - s) + 255 * s)
    raw[o + 3] = Math.round(a * 255)
  }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8 // 位深
ihdr[9] = 6 // RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
])

const out = path.join(import.meta.dirname, '..', 'build', 'icon.png')
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, png)
console.log(`已生成 ${path.relative(process.cwd(), out)}（${SIZE}×${SIZE}，${(png.length / 1024).toFixed(1)} KB）`)
