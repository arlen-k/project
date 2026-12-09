/**
 * 贴图解码与缓存（浏览器端）。
 *
 * - PNG / JPEG / GIF / BMP / WebP：createImageBitmap(Blob) 原生解码（不经过 <img>，不会污染 canvas）
 * - PSD：自带的合成图解码器（psd.js）
 * - TGA：自带解码器（tga.js）
 * 给 WebGL 用的版本在解码时就做垂直翻转（imageOrientation:'flipY'），并保持非预乘 alpha，
 * 所以 three.js 贴图需设置 flipY = false。
 *
 * 缓存按字节预算（不是按张数）：2D 用的正向解码结果 128 MB、WebGL 用的翻转位图 192 MB。
 * 生成 WebGL 版本后，正向解码结果只在 2D 视图正显示它时保留；正被材质使用的 WebGL 位图不会被淘汰（关闭）。
 */

import { decodePsd } from './psd.js';
import { decodeTga } from './tga.js';
import { sniffImage, pngInfo } from './imageinfo.js';

const NATIVE = new Set(['png', 'jpeg', 'gif', 'bmp', 'webp']);

export class TextureError extends Error {
  constructor(message) { super(message); this.name = 'TextureError'; }
}

/**
 * 按字节预算的 LRU（Map 保持插入顺序）。值是 Promise，占用字节数在 Promise 完成后才知道；
 * 超出预算时从最久未用的一端淘汰（跳过仍在使用中的项和尚未完成的项）。
 * 淘汰在下一个宏任务中进行，保证拿到结果的微任务（例如创建 three 贴图）先执行完。
 */
export class ByteLru {
  /**
   * @param {number} budget 字节预算
   * @param {{sizeOf:(v:any)=>number, onEvict?:(p:Promise<any>)=>void, isPinned?:(key:string)=>boolean}} opts
   */
  constructor(budget, opts) {
    this.budget = budget;
    this.sizeOf = opts.sizeOf;
    this.onEvict = opts.onEvict;
    this.isPinned = opts.isPinned;
    this.map = new Map(); // key → {value: Promise, bytes}
    this.bytes = 0;
    this._timer = 0;
  }
  get size() { return this.map.size; }
  has(k) { return this.map.has(k); }
  get(k) {
    const e = this.map.get(k);
    if (!e) return undefined;
    this.map.delete(k);
    this.map.set(k, e);
    return e.value;
  }
  set(k, value) {
    this.delete(k);
    const e = { value, bytes: 0 };
    this.map.set(k, e);
    Promise.resolve(value).then(v => {
      if (this.map.get(k) !== e) return; // 已被移除
      e.bytes = Math.max(0, this.sizeOf(v) || 0);
      this.bytes += e.bytes;
      this.scheduleTrim();
    }, () => {}); // 失败的结果保留在缓存里（0 字节），避免反复解码同一个坏文件
  }
  /** 移除一项；evict=true 时交给 onEvict（关闭位图） */
  delete(k, evict = true) {
    const e = this.map.get(k);
    if (!e) return false;
    this.map.delete(k);
    this.bytes -= e.bytes;
    if (evict && this.onEvict) this.onEvict(e.value);
    return true;
  }
  scheduleTrim() {
    if (this._timer || this.bytes <= this.budget) return;
    this._timer = setTimeout(() => { this._timer = 0; this.trim(); }, 0);
  }
  trim() {
    if (this.bytes <= this.budget) return;
    for (const [k, e] of [...this.map]) {
      if (this.bytes <= this.budget) break;
      if (!e.bytes) continue; // 尚未完成（或失败）的项
      if (this.isPinned && this.isPinned(k)) continue;
      this.delete(k);
    }
  }
  clear() {
    if (this._timer) { clearTimeout(this._timer); this._timer = 0; }
    const values = [...this.map.values()];
    this.map.clear();
    this.bytes = 0;
    if (this.onEvict) for (const e of values) this.onEvict(e.value);
  }
}

function closeLater(promise) {
  Promise.resolve(promise).then(v => { if (v && v.bitmap && v.bitmap.close) v.bitmap.close(); }).catch(() => {});
}

/** 2D 显示用解码结果的缓存预算（RGBA8，PSD/TGA 另有一份像素数组） */
export const DECODED_BUDGET = 128 * 1024 * 1024;
/** WebGL 用（已翻转）位图的缓存预算；正在被材质使用的贴图不计入淘汰 */
export const GL_BUDGET = 192 * 1024 * 1024;

export class TextureStore {
  /**
   * @param {(guid:string)=>object|undefined} getAsset
   * @param {{inUse?:(guid:string)=>boolean, decodedBudget?:number, glBudget?:number}} [opts]
   *   inUse：该贴图是否正被当前 3D 视图的材质使用（使用中的 WebGL 位图不会被关闭）
   */
  constructor(getAsset, opts = {}) {
    this.getAsset = getAsset;
    this.inUse = opts.inUse || (() => false);
    this.alphaMode = opts.alphaMode || (() => 1);
    this.shown = null; // 当前 2D 视图正在显示的贴图 guid（它的解码结果不能被关闭）
    // guid → Promise<{bitmap, width, height, hasAlpha, format, info, rgba?}>
    this.decoded = new ByteLru(opts.decodedBudget || DECODED_BUDGET, {
      sizeOf: d => d.width * d.height * 4 * (d.rgba ? 2 : 1),
      onEvict: closeLater,
      isPinned: guid => guid === this.shown,
    });
    // guid → Promise<{bitmap(flipped), width, height, hasAlpha}>
    this.gl = new ByteLru(opts.glBudget || GL_BUDGET, {
      sizeOf: d => d.width * d.height * 4,
      onEvict: closeLater,
      isPinned: guid => this.inUse(guid),
    });
    this.thumbs = new Map(); // guid|size → Promise<string(objectURL)>
  }

  clear() {
    this.shown = null;
    this.decoded.clear();
    this.gl.clear();
    for (const p of this.thumbs.values()) p.then(u => u && URL.revokeObjectURL(u)).catch(() => {});
    this.thumbs.clear();
  }

  /** 释放超出预算的缓存（切换模型后调用：之前被使用的贴图现在可以淘汰了） */
  trim() {
    this.decoded.trim();
    this.gl.trim();
  }

  /** 缓存占用（测试 / 调试用） */
  stats() {
    return { decoded: this.decoded.size, decodedBytes: this.decoded.bytes, gl: this.gl.size, glBytes: this.gl.bytes };
  }

  /** 资源是否是可解码的贴图 */
  canDecode(asset) {
    return !!asset && !!asset.blob && ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'psd', 'tga'].includes(asset.ext);
  }

  /**
   * 解码为“正向”位图（用于 2D 显示）。
   * @returns {Promise<{bitmap:ImageBitmap, width:number, height:number, hasAlpha:boolean, format:string, info:object, rgba:Uint8ClampedArray|null}>}
   */
  decode(guid) {
    let p = this.decoded.get(guid);
    if (!p) {
      p = this._decode(guid);
      p.catch(() => {});
      this.decoded.set(guid, p);
    }
    return p;
  }

  async _decode(guid) {
    const asset = this.getAsset(guid);
    if (!asset || !asset.blob) throw new TextureError('包中没有这张贴图（guid ' + guid + '）');
    const head = new Uint8Array(await asset.blob.slice(0, 65536).arrayBuffer());
    const fmt = sniffImage(head) || (asset.ext === 'tga' ? 'tga' : null);
    if (fmt && NATIVE.has(fmt)) {
      const bitmap = await createImageBitmap(asset.blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      const info = fmt === 'png' ? pngInfo(head) : null;
      return { bitmap, width: bitmap.width, height: bitmap.height, hasAlpha: info ? info.hasAlpha : fmt === 'gif' || fmt === 'webp', format: fmt.toUpperCase(), info, rgba: null };
    }
    if (fmt === 'psd') {
      const bytes = new Uint8Array(await asset.blob.arrayBuffer());
      const r = decodePsd(bytes);
      const bitmap = await createImageBitmap(new ImageData(r.data, r.width, r.height), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      const info = { version: r.version, channels: r.channels, depth: r.depth, colorMode: r.colorModeName, compression: r.compression === 1 ? 'RLE' : '无压缩', layers: r.layerCount, matteRemoved: !!r.matteRemoved };
      return { bitmap, width: r.width, height: r.height, hasAlpha: r.hasAlpha, format: r.version === 2 ? 'PSB' : 'PSD', info, rgba: r.data };
    }
    if (fmt === 'tga') {
      const bytes = new Uint8Array(await asset.blob.arrayBuffer());
      const r = decodeTga(bytes);
      const bitmap = await createImageBitmap(new ImageData(r.data, r.width, r.height), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      return { bitmap, width: r.width, height: r.height, hasAlpha: r.hasAlpha, format: 'TGA', info: { bits: r.bits, type: r.type }, rgba: r.data };
    }
    throw new TextureError('暂不支持预览此贴图格式（' + (fmt ? fmt.toUpperCase() : '.' + asset.ext) + '）');
  }

  /**
   * WebGL 用位图：已垂直翻转、非预乘 alpha。
   * @returns {Promise<{bitmap:ImageBitmap, width:number, height:number, hasAlpha:boolean}>}
   */
  glSource(guid) {
    let p = this.gl.get(guid);
    if (!p) {
      const dp = this.decode(guid);
      p = dp.then(async d => {
        let src = d.rgba ? new ImageData(d.rgba, d.width, d.height) : d.bitmap;
        // Unity 导入设置 Alpha Source：0 = 无（alpha 恒为 1）、2 = 来自灰度（RGB 平均值）
        const am = this.alphaMode(guid);
        let hasAlpha = d.hasAlpha;
        if (am === 0 || am === 2) {
          src = applyAlphaSource(d, am);
          hasAlpha = am === 2;
        }
        const bitmap = await createImageBitmap(src, { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
        // 有了 WebGL 版本后，正向解码结果只在 2D 视图正显示它时才保留，避免每张贴图常驻两份
        if (guid !== this.shown && this.decoded.get(guid) === dp) this.decoded.delete(guid);
        return { bitmap, width: d.width, height: d.height, hasAlpha };
      });
      p.catch(() => {});
      this.gl.set(guid, p);
    }
    return p;
  }

  /** 生成缩略图 objectURL（PNG），用于列表 / 材质面板 */
  thumbUrl(guid, size = 96) {
    const key = guid + '|' + size;
    let p = this.thumbs.get(key);
    if (!p) {
      p = this.decode(guid).then(d => {
        const s = Math.min(1, size / Math.max(d.width, d.height));
        const w = Math.max(1, Math.round(d.width * s));
        const hh = Math.max(1, Math.round(d.height * s));
        const c = document.createElement('canvas');
        c.width = w;
        c.height = hh;
        c.getContext('2d').drawImage(d.bitmap, 0, 0, w, hh);
        return new Promise(res => c.toBlob(b => res(b ? URL.createObjectURL(b) : null), 'image/png'));
      });
      p.catch(() => {});
      this.thumbs.set(key, p);
    }
    return p;
  }
}

/** 读出解码结果的 RGBA 像素（PSD / TGA 直接复制，原生位图经 canvas 读回） */
function readPixels(d) {
  if (d.rgba) return new Uint8ClampedArray(d.rgba);
  const c = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(d.width, d.height) : Object.assign(document.createElement('canvas'), { width: d.width, height: d.height });
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(d.bitmap, 0, 0);
  return ctx.getImageData(0, 0, d.width, d.height).data;
}

/**
 * 按 Unity 的 Alpha Source 生成 alpha 通道。
 * @param {{width:number,height:number,bitmap?:ImageBitmap,rgba?:Uint8ClampedArray}} d
 * @param {number} mode 0：alpha = 255；2：alpha = (R+G+B)/3
 * @returns {ImageData}
 */
export function applyAlphaSource(d, mode) {
  const px = readPixels(d);
  for (let i = 0; i < px.length; i += 4) px[i + 3] = mode === 0 ? 255 : Math.round((px[i] + px[i + 1] + px[i + 2]) / 3);
  return new ImageData(px, d.width, d.height);
}

/**
 * 把解码结果按通道模式画到 canvas。
 * @param {'rgba'|'rgb'|'a'} mode
 */
export function drawChannels(canvas, decoded, mode) {
  const { width, height } = decoded;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, width, height);
  if (mode === 'rgba') {
    ctx.drawImage(decoded.bitmap, 0, 0);
    return;
  }
  let data;
  if (decoded.rgba) {
    data = new Uint8ClampedArray(decoded.rgba);
  } else {
    // 原生解码的位图只能通过 canvas 读回（alpha 为 0 处的颜色可能丢失）
    ctx.drawImage(decoded.bitmap, 0, 0);
    data = ctx.getImageData(0, 0, width, height).data;
  }
  for (let i = 0; i < data.length; i += 4) {
    if (mode === 'a') { const a = data[i + 3]; data[i] = data[i + 1] = data[i + 2] = a; }
    data[i + 3] = 255;
  }
  ctx.putImageData(new ImageData(data, width, height), 0, 0);
}
