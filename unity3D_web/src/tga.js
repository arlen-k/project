/**
 * TGA 解码（纯函数）。Unity 资源包里很常见，浏览器原生不支持。
 * 支持：类型 1/2/3（无压缩：调色板 / 真彩 / 灰度）与 9/10/11（RLE），8/15/16/24/32 位，左下/左上原点。
 */

export class TgaError extends Error {
  constructor(message) { super(message); this.name = 'TgaError'; }
}

/**
 * @param {Uint8Array} bytes
 * @returns {{width:number,height:number,bits:number,type:number,hasAlpha:boolean,data:Uint8ClampedArray}}
 */
export function decodeTga(bytes, opts = {}) {
  if (bytes.length < 18) throw new TgaError('TGA 文件太短');
  const idLen = bytes[0];
  const cmType = bytes[1];
  const type = bytes[2];
  const cmFirst = bytes[3] | (bytes[4] << 8);
  const cmLen = bytes[5] | (bytes[6] << 8);
  const cmBits = bytes[7];
  const width = bytes[12] | (bytes[13] << 8);
  const height = bytes[14] | (bytes[15] << 8);
  const bits = bytes[16];
  const desc = bytes[17];
  if (![1, 2, 3, 9, 10, 11].includes(type)) throw new TgaError('不支持的 TGA 类型 ' + type);
  if (!width || !height) throw new TgaError('TGA 尺寸为 0');
  if (width * height > (opts.maxPixels || 8192 * 8192)) throw new TgaError('TGA 太大');
  const rle = type >= 9;
  const base = type & 7; // 1 调色板 2 真彩 3 灰度
  let p = 18 + idLen;
  let palette = null;
  const cmBytes = Math.ceil(cmBits / 8);
  if (cmType === 1) {
    palette = bytes.subarray(p, p + cmLen * cmBytes);
    p += cmLen * cmBytes;
  }
  const pixBytes = Math.ceil(bits / 8);
  if (![1, 2, 3, 4].includes(pixBytes)) throw new TgaError('不支持的位深 ' + bits);
  const N = width * height;
  // 先解出原始像素流
  const raw = new Uint8Array(N * pixBytes);
  if (!rle) {
    if (p + raw.length > bytes.length) throw new TgaError('TGA 数据被截断');
    raw.set(bytes.subarray(p, p + raw.length));
  } else {
    let o = 0;
    while (o < raw.length && p < bytes.length) {
      const h = bytes[p++];
      const count = (h & 0x7f) + 1;
      if (h & 0x80) {
        const px = bytes.subarray(p, p + pixBytes);
        p += pixBytes;
        for (let i = 0; i < count && o < raw.length; i++) { raw.set(px, o); o += pixBytes; }
      } else {
        const n = Math.min(count * pixBytes, raw.length - o);
        raw.set(bytes.subarray(p, p + n), o);
        p += count * pixBytes;
        o += n;
      }
    }
  }
  const alphaBits = desc & 0x0f;
  const topOrigin = (desc & 0x20) !== 0;
  const rightOrigin = (desc & 0x10) !== 0;
  const out = new Uint8ClampedArray(N * 4);
  const hasAlpha = (base === 2 && bits === 32) || (base === 2 && bits === 16 && alphaBits > 0);
  const readColor = (src, o, nb, dst, d) => {
    if (nb === 4) { dst[d] = src[o + 2]; dst[d + 1] = src[o + 1]; dst[d + 2] = src[o]; dst[d + 3] = src[o + 3]; }
    else if (nb === 3) { dst[d] = src[o + 2]; dst[d + 1] = src[o + 1]; dst[d + 2] = src[o]; dst[d + 3] = 255; }
    else if (nb === 2) {
      const v = src[o] | (src[o + 1] << 8);
      dst[d] = ((v >> 10) & 31) * 255 / 31;
      dst[d + 1] = ((v >> 5) & 31) * 255 / 31;
      dst[d + 2] = (v & 31) * 255 / 31;
      dst[d + 3] = alphaBits > 0 ? ((v & 0x8000) ? 255 : 0) : 255;
    } else { dst[d] = dst[d + 1] = dst[d + 2] = src[o]; dst[d + 3] = 255; }
  };
  for (let i = 0; i < N; i++) {
    const sx = i % width;
    const sy = (i / width) | 0;
    const x = rightOrigin ? width - 1 - sx : sx;
    const y = topOrigin ? sy : height - 1 - sy;
    const d = (y * width + x) * 4;
    const o = i * pixBytes;
    if (base === 1) {
      let idx = raw[o];
      if (pixBytes === 2) idx = raw[o] | (raw[o + 1] << 8);
      idx -= cmFirst;
      if (palette && idx >= 0 && idx < cmLen) readColor(palette, idx * cmBytes, cmBytes, out, d);
      else out[d + 3] = 255;
    } else if (base === 3) {
      out[d] = out[d + 1] = out[d + 2] = raw[o];
      out[d + 3] = pixBytes === 2 ? raw[o + 1] : 255;
    } else {
      readColor(raw, o, pixBytes, out, d);
    }
  }
  return { width, height, bits, type, hasAlpha: hasAlpha || (base === 3 && pixBytes === 2), data: out };
}
