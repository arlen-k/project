/**
 * PSD / PSB 合成图解码（纯函数，Node 可测）。
 *
 * 只读取文件末尾的 "Image Data" 段（Photoshop 保存的合并后图像，需开启“最大兼容”，
 * Unity 导入 PSD 时用的也是它），不解析图层。
 * 支持：版本 1 (PSD) / 2 (PSB)；位深 8 / 16 / 32；颜色模式 位图(0)、灰度(1)、索引(2)、RGB(3)、CMYK(4)、双色调(8)；
 * 压缩方式 0（原始）/ 1（RLE PackBits，逐行字节数表）。ZIP 压缩（2/3）只出现在图层数据中，合成图不会使用。
 *
 * 透明度：RGB 第 4 个通道（灰度为第 2 个）作为 alpha。Photoshop 在图层数为负时用它保存合成透明度；
 * 若没有图层信息，它是用户的 alpha 通道——Unity 导入时同样会把它当作 alpha。
 *
 * 白色杂边：带合成透明度（图层数为负）的文件里，半透明像素的颜色是“与白色混合后”的结果
 * （存储值 s = c·α + 255·(1 − α)）。Unity 导入时会去掉这层白边，这里同样还原：c = (s − 255·(1 − α)) / α。
 * 用户自建的 alpha 通道（图层数为空或 ≥ 0）不做处理。
 */

/** 去掉 Photoshop 合成图的白色杂边（RGBA8 原地修改，只处理 0 < α < 255 的像素） */
export function removeWhiteMatte(data, grayscale = false) {
  for (let o = 0; o < data.length; o += 4) {
    const a = data[o + 3];
    if (a === 0 || a === 255) continue;
    const k = 255 - a; // 255·(1 − α)
    const n = grayscale ? 1 : 3;
    for (let c = 0; c < n; c++) {
      const v = Math.round(((data[o + c] - k) * 255) / a);
      data[o + c] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    if (grayscale) data[o + 1] = data[o + 2] = data[o];
  }
  return data;
}

export class PsdError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PsdError';
  }
}

const MODE_NAMES = { 0: '位图', 1: '灰度', 2: '索引色', 3: 'RGB', 4: 'CMYK', 7: '多通道', 8: '双色调', 9: 'Lab' };

/**
 * 只读取头部信息（不解码像素）
 * @param {Uint8Array} bytes
 */
export function readPsdHeader(bytes) {
  if (bytes.length < 26) throw new PsdError('PSD 文件太短');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sig = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (sig !== '8BPS') throw new PsdError('不是 PSD 文件（缺少 8BPS 签名）');
  const version = dv.getUint16(4);
  if (version !== 1 && version !== 2) throw new PsdError('不支持的 PSD 版本 ' + version);
  return {
    version,
    channels: dv.getUint16(12),
    height: dv.getUint32(14),
    width: dv.getUint32(18),
    depth: dv.getUint16(22),
    colorMode: dv.getUint16(24),
    colorModeName: MODE_NAMES[dv.getUint16(24)] || ('模式 ' + dv.getUint16(24)),
  };
}

/** PackBits 解码到 out[o..o+len)，返回读取的字节数 */
function unpackBits(src, sp, srcEnd, out, o, len) {
  const end = o + len;
  while (o < end && sp < srcEnd) {
    let n = src[sp++];
    if (n > 127) n -= 256;
    if (n >= 0) {
      const cnt = Math.min(n + 1, end - o, srcEnd - sp);
      out.set(src.subarray(sp, sp + cnt), o);
      o += cnt;
      sp += n + 1;
    } else if (n !== -128) {
      const cnt = Math.min(1 - n, end - o);
      const v = src[sp++];
      out.fill(v, o, o + cnt);
      o += cnt;
    }
  }
  return o;
}

/**
 * 解码 PSD 合成图为 RGBA8。
 * @param {Uint8Array} bytes
 * @param {{maxPixels?:number}} [opts]
 * @returns {{width:number,height:number,channels:number,depth:number,colorMode:number,colorModeName:string,
 *   version:number,compression:number,layerCount:number|null,hasAlpha:boolean,data:Uint8ClampedArray}}
 */
export function decodePsd(bytes, opts = {}) {
  const maxPixels = opts.maxPixels || 8192 * 8192;
  const head = readPsdHeader(bytes);
  const { version, channels, width, height, depth, colorMode } = head;
  if (!width || !height) throw new PsdError('PSD 尺寸为 0');
  if (width * height > maxPixels) throw new PsdError('PSD 太大：' + width + '×' + height);
  if (![1, 8, 16, 32].includes(depth)) throw new PsdError('不支持的位深 ' + depth);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const big = version === 2;
  let p = 26;
  const need = (n) => { if (p + n > bytes.length) throw new PsdError('PSD 数据被截断'); };

  // Color Mode Data（索引色时为 768 字节调色板）
  need(4);
  const cmLen = dv.getUint32(p); p += 4;
  need(cmLen);
  const palette = cmLen >= 768 ? bytes.subarray(p, p + 768) : null;
  p += cmLen;
  // Image Resources
  need(4);
  const irLen = dv.getUint32(p); p += 4;
  need(irLen);
  p += irLen;
  // Layer and Mask Information（PSB 中长度字段为 8 字节）
  let layerCount = null;
  let lmLen;
  if (big) { need(8); lmLen = Number(dv.getBigUint64(p)); p += 8; } else { need(4); lmLen = dv.getUint32(p); p += 4; }
  if (lmLen > 0) {
    const liLenSize = big ? 8 : 4;
    if (p + liLenSize + 2 <= bytes.length) {
      const liLen = big ? Number(dv.getBigUint64(p)) : dv.getUint32(p);
      if (liLen >= 2) layerCount = dv.getInt16(p + liLenSize);
    }
  }
  need(lmLen);
  p += lmLen;
  // Image Data
  need(2);
  const compression = dv.getUint16(p); p += 2;
  if (compression !== 0 && compression !== 1) throw new PsdError('合成图使用了不支持的压缩方式 ' + compression);

  const bpc = depth === 1 ? 0 : depth / 8; // 每通道字节数（位图特殊处理）
  const rowBytes = depth === 1 ? Math.ceil(width / 8) : width * bpc;
  const planeBytes = rowBytes * height;
  // 只需要前若干个通道
  const usedChannels = Math.min(channels, colorMode === 4 ? 5 : colorMode === 3 ? 4 : 2);
  const planes = [];
  if (compression === 0) {
    for (let c = 0; c < usedChannels; c++) {
      const start = p + c * planeBytes;
      if (start + planeBytes > bytes.length) throw new PsdError('PSD 像素数据被截断');
      planes.push(bytes.subarray(start, start + planeBytes));
    }
  } else {
    // RLE：先是 channels*height 个行长度（PSD 2 字节，PSB 4 字节），然后是各行压缩数据
    const cntSize = big ? 4 : 2;
    const tableLen = channels * height * cntSize;
    need(tableLen);
    const counts = new Array(channels * height);
    for (let i = 0; i < counts.length; i++) counts[i] = big ? dv.getUint32(p + i * 4) : dv.getUint16(p + i * 2);
    let sp = p + tableLen;
    for (let c = 0; c < usedChannels; c++) {
      const plane = new Uint8Array(planeBytes);
      for (let y = 0; y < height; y++) {
        const n = counts[c * height + y];
        const end = Math.min(sp + n, bytes.length);
        unpackBits(bytes, sp, end, plane, y * rowBytes, rowBytes);
        sp += n;
      }
      planes.push(plane);
    }
  }

  const N = width * height;
  const out = new Uint8ClampedArray(N * 4);
  // 通道取 8 位值
  const sample = (plane, i) => {
    if (bpc === 1) return plane[i];
    if (bpc === 2) return plane[i * 2]; // 大端高字节
    // 32 位浮点（线性 0..1）→ 简单 gamma 编码
    const o = i * 4;
    const f = new DataView(plane.buffer, plane.byteOffset + o, 4).getFloat32(0);
    return Math.max(0, Math.min(255, Math.round(Math.pow(Math.max(0, f), 1 / 2.2) * 255)));
  };
  let hasAlpha = false;
  if (depth === 1) {
    // 位图：1 = 黑
    const pl = planes[0];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const bit = (pl[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1;
        const v = bit ? 0 : 255;
        const o = (y * width + x) * 4;
        out[o] = out[o + 1] = out[o + 2] = v;
        out[o + 3] = 255;
      }
    }
  } else if (colorMode === 3 && planes.length >= 3) {
    const [r, g, b, a] = planes;
    hasAlpha = !!a;
    for (let i = 0, o = 0; i < N; i++, o += 4) {
      out[o] = sample(r, i);
      out[o + 1] = sample(g, i);
      out[o + 2] = sample(b, i);
      out[o + 3] = a ? sample(a, i) : 255;
    }
  } else if (colorMode === 4 && planes.length >= 4) {
    // CMYK（PSD 中存储为反相值：0 = 满墨）
    const [c, m, y, k, a] = planes;
    hasAlpha = !!a;
    for (let i = 0, o = 0; i < N; i++, o += 4) {
      const kk = sample(k, i) / 255;
      out[o] = Math.round(sample(c, i) * kk);
      out[o + 1] = Math.round(sample(m, i) * kk);
      out[o + 2] = Math.round(sample(y, i) * kk);
      out[o + 3] = a ? sample(a, i) : 255;
    }
  } else if (colorMode === 2 && palette) {
    const idx = planes[0];
    for (let i = 0, o = 0; i < N; i++, o += 4) {
      const v = idx[i];
      out[o] = palette[v];
      out[o + 1] = palette[256 + v];
      out[o + 2] = palette[512 + v];
      out[o + 3] = 255;
    }
  } else {
    // 灰度 / 双色调 / 多通道 / Lab（Lab 只取明度）：按灰度显示
    const [gray, a] = planes;
    hasAlpha = !!a && colorMode !== 7;
    for (let i = 0, o = 0; i < N; i++, o += 4) {
      const v = sample(gray, i);
      out[o] = out[o + 1] = out[o + 2] = v;
      out[o + 3] = hasAlpha ? sample(a, i) : 255;
    }
  }
  // 合成透明度（图层数为负）的 RGB / 灰度图：去掉 Photoshop 的白色杂边（32 位浮点文件不做）
  let matteRemoved = false;
  if (hasAlpha && layerCount != null && layerCount < 0 && depth !== 32 && (colorMode === 3 || colorMode === 1)) {
    removeWhiteMatte(out, colorMode === 1);
    matteRemoved = true;
  }
  return { ...head, compression, layerCount, hasAlpha, matteRemoved, data: out };
}
