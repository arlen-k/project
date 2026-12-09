/**
 * .unitypackage 读取：流式 gunzip + 增量 tar 解析 + 资源索引。
 *
 * 纯 Web 标准 API（ReadableStream / DecompressionStream / Blob / TextDecoder），
 * 在浏览器和 Node ≥18 中都能运行，方便单元测试。
 *
 * unitypackage 结构（gzip 压缩的 tar）：
 *   <guid>/             目录
 *   <guid>/asset        资源文件本体（文件夹没有）
 *   <guid>/asset.meta   Unity 导入设置（YAML）
 *   <guid>/pathname     第一行为工程内路径（部分导出工具会追加 "00" 等行，或使用 CRLF）
 *   <guid>/preview.png  Unity 生成的缩略图（可选）
 */

import { TarParser, TarError, looksLikeTar } from './tar.js';

export class PackageError extends Error {
  constructor(message, code, cause) {
    super(message);
    this.name = 'PackageError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

const utf8 = new TextDecoder('utf-8');

function chunksToText(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const buf = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.length; }
  let s = utf8.decode(buf);
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return s;
}

/** pathname 文件内容 → 规范化的资源路径（取第一行、去空白、统一斜杠） */
export function normalizePathname(text) {
  const first = String(text).split(/\r\n|\r|\n/)[0] || '';
  return first
    .replace(/\0/g, '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

const KIND_BY_EXT = {
  fbx: 'model', obj: 'model', dae: 'model', '3ds': 'model', blend: 'model', max: 'model', ma: 'model', mb: 'model', dxf: 'model',
  prefab: 'prefab',
  mat: 'material',
  png: 'texture', jpg: 'texture', jpeg: 'texture', tga: 'texture', psd: 'texture', tif: 'texture', tiff: 'texture',
  bmp: 'texture', gif: 'texture', exr: 'texture', hdr: 'texture', webp: 'texture', dds: 'texture', iff: 'texture', pict: 'texture',
  controller: 'controller', overridecontroller: 'controller',
  anim: 'anim',
  unity: 'scene',
  pdf: 'pdf',
  cs: 'script', js: 'script', boo: 'script', dll: 'script', asmdef: 'script',
  shader: 'shader', cginc: 'shader', hlsl: 'shader', shadergraph: 'shader', compute: 'shader', shadersubgraph: 'shader',
  asset: 'asset', physicmaterial: 'asset', physicsmaterial2d: 'asset', mask: 'asset', guiskin: 'asset', flare: 'asset',
  rendertexture: 'asset', cubemap: 'asset', lighting: 'asset', spriteatlas: 'asset', playable: 'asset', signal: 'asset',
  mixer: 'asset', terrainlayer: 'asset', brush: 'asset', fontsettings: 'asset', preset: 'asset',
  txt: 'text', md: 'text', json: 'text', xml: 'text', csv: 'text', yaml: 'text', yml: 'text', html: 'text', htm: 'text', rtf: 'text',
  wav: 'audio', mp3: 'audio', ogg: 'audio', aif: 'audio', aiff: 'audio', flac: 'audio', m4a: 'audio',
  mp4: 'video', mov: 'video', webm: 'video', avi: 'video', m4v: 'video',
  ttf: 'font', otf: 'font',
};

/** 按扩展名分类资源 */
export function classifyAsset(path, hasAsset) {
  const name = path.split('/').pop() || '';
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (!hasAsset) return { ext, kind: 'folder' };
  return { ext, kind: KIND_BY_EXT[ext] || 'other' };
}

/**
 * 资源索引：接收 tar 条目，按 guid 聚合。
 */
export class PackageIndex {
  constructor() {
    /** @type {Map<string, object>} guid → 记录 */
    this.records = new Map();
    this.entryCount = 0;
    this.ignored = 0;
    this.unpackedBytes = 0;
  }

  _rec(guid) {
    let r = this.records.get(guid);
    if (!r) {
      r = { guid, pathnameText: null, meta: null, blob: null, size: 0, preview: null };
      this.records.set(guid, r);
    }
    return r;
  }

  /** TarParser 的回调 */
  addEntry(entry) {
    this.entryCount++;
    this.unpackedBytes += entry.size;
    let name = entry.name.replace(/\\/g, '/');
    while (name.startsWith('./')) name = name.slice(2);
    name = name.replace(/^\/+/, '');
    const slash = name.indexOf('/');
    if (slash <= 0) { this.ignored++; return; } // 顶层文件（如 .icon.png）或异常条目
    const guid = name.slice(0, slash);
    const file = name.slice(slash + 1).replace(/\/+$/, '');
    if (!file) return; // "<guid>/" 目录条目
    if (entry.type !== '0' && entry.type !== '7') { this.ignored++; return; }
    if (file === 'pathname') this._rec(guid).pathnameText = chunksToText(entry.chunks);
    else if (file === 'asset.meta') this._rec(guid).meta = chunksToText(entry.chunks);
    else if (file === 'asset') {
      const r = this._rec(guid);
      r.blob = new Blob(entry.chunks);
      r.size = entry.size;
    } else if (file === 'preview.png') this._rec(guid).preview = new Blob(entry.chunks, { type: 'image/png' });
    else this.ignored++;
  }

  /**
   * 生成最终资源列表（按路径排序）。
   * @returns {object[]} 资源对象：{guid,path,name,dir,ext,kind,blob,size,meta,preview,isAnimFbx}
   */
  finalize() {
    const list = [];
    for (const r of this.records.values()) {
      if (r.pathnameText == null) continue; // 没有 pathname 的条目无法定位，忽略
      const path = normalizePathname(r.pathnameText);
      if (!path) continue;
      const { ext, kind } = classifyAsset(path, !!r.blob);
      const parts = path.split('/');
      const name = parts[parts.length - 1];
      list.push({
        guid: r.guid,
        path,
        name,
        dir: parts.slice(0, -1).join('/'),
        ext,
        kind,
        blob: r.blob,
        size: r.size,
        meta: r.meta,
        preview: r.preview,
        isAnimFbx: kind === 'model' && name.includes('@'),
      });
    }
    list.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return list;
  }
}

async function readAtLeast(reader, n, onBytes) {
  const chunks = [];
  let got = 0;
  let done = false;
  while (got < n) {
    const r = await reader.read();
    if (r.done) { done = true; break; }
    const v = r.value instanceof Uint8Array ? r.value : new Uint8Array(r.value);
    chunks.push(v);
    got += v.length;
    onBytes(v.length);
  }
  const head = new Uint8Array(Math.min(got, n));
  let o = 0;
  for (const c of chunks) {
    if (o >= head.length) break;
    const t = Math.min(c.length, head.length - o);
    head.set(c.subarray(0, t), o);
    o += t;
  }
  return { chunks, head, done };
}

function abortError() {
  const e = new PackageError('已取消', 'aborted');
  e.name = 'AbortError';
  return e;
}

/**
 * 流式读取 unitypackage。
 *
 * @param {ReadableStream<Uint8Array>} stream 原始（压缩）字节流
 * @param {object} [opts]
 * @param {number} [opts.totalBytes] 压缩文件总大小（用于进度百分比）
 * @param {(p:{read:number,total:number,unpacked:number,entries:number})=>void} [opts.onProgress]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{assets:object[], entries:number, unpackedBytes:number, compressed:boolean, warning?:string}>}
 */
export async function readUnityPackage(stream, opts = {}) {
  const { totalBytes = 0, onProgress, signal } = opts;
  if (signal && signal.aborted) throw abortError();
  const reader = stream.getReader();
  let read = 0;
  const index = new PackageIndex();
  const report = () => {
    if (onProgress) onProgress({ read, total: totalBytes, unpacked: index.unpackedBytes, entries: index.entryCount });
  };
  const onAbort = () => { reader.cancel().catch(() => {}); };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  try {
    const first = await readAtLeast(reader, 512, n => { read += n; });
    if (first.head.length === 0) throw new PackageError('文件为空', 'empty');
    const gzip = first.head[0] === 0x1f && first.head[1] === 0x8b;
    if (!gzip && !looksLikeTar(first.head)) {
      throw new PackageError('这不是有效的 Unity 资源包：文件头既不是 gzip 也不是 tar（.unitypackage 应为 gzip 压缩的 tar 归档）', 'format');
    }
    if (gzip && first.head.length >= 3 && first.head[2] !== 8) {
      throw new PackageError('gzip 压缩方式不受支持（仅支持 deflate）', 'format');
    }

    // 把已经读出的头部数据和剩余数据重新拼成一个流
    let queued = first.chunks;
    let srcDone = first.done;
    const replay = new ReadableStream({
      pull(controller) {
        if (queued.length) { controller.enqueue(queued.shift()); return; }
        if (srcDone) { controller.close(); return; }
        return reader.read().then(r => {
          if (r.done) { srcDone = true; controller.close(); return; }
          const v = r.value instanceof Uint8Array ? r.value : new Uint8Array(r.value);
          read += v.length;
          controller.enqueue(v);
        });
      },
      cancel(reason) { return reader.cancel(reason); },
    });

    let data = replay;
    if (gzip) {
      if (typeof DecompressionStream === 'undefined') {
        throw new PackageError('当前浏览器不支持 DecompressionStream，请使用新版 Chrome / Edge / Firefox', 'unsupported');
      }
      data = replay.pipeThrough(new DecompressionStream('gzip'));
    }

    const tar = new TarParser(e => index.addEntry(e));
    const dr = data.getReader();
    let lastReport = 0;
    let warning;
    try {
      for (;;) {
        if (signal && signal.aborted) throw abortError();
        const r = await dr.read();
        if (r.done) break;
        tar.push(r.value instanceof Uint8Array ? r.value : new Uint8Array(r.value));
        const now = Date.now();
        if (now - lastReport > 80) { lastReport = now; report(); }
      }
      tar.end();
      if (!tar.complete) warning = '文件可能不完整：tar 归档缺少结束标记，仅显示已解析的部分';
    } catch (err) {
      if (signal && signal.aborted) throw abortError();
      if (err instanceof TarError) {
        if (err.code === 'truncated' && index.entryCount > 0) {
          warning = '文件不完整：' + err.message + '，仅显示已解析的部分';
        } else if (index.entryCount === 0) {
          throw new PackageError(gzip
            ? '解压成功，但内容不是 tar 归档，这不是有效的 Unity 资源包（' + err.message + '）'
            : '不是有效的 tar 归档（' + err.message + '）', 'tar', err);
        } else {
          warning = '解析中断：' + err.message + '，仅显示已解析的部分';
        }
      } else if (err instanceof PackageError) {
        throw err;
      } else {
        // DecompressionStream 抛出的通常是 TypeError（数据损坏 / 截断 / 尾部垃圾数据）
        if (index.entryCount === 0) {
          throw new PackageError('解压失败：文件不是有效的 gzip 数据或已损坏（' + (err && err.message || err) + '）', 'gzip', err);
        }
        warning = '解压中断：文件可能已损坏或不完整（' + (err && err.message || err) + '），仅显示已解析的部分';
      }
      try { dr.cancel().catch(() => {}); } catch { /* 流已出错 / 已关闭 */ }
    }
    report();
    const assets = index.finalize();
    if (assets.length === 0) {
      throw new PackageError('归档中没有找到 Unity 资源（缺少 <guid>/pathname 条目），这可能不是 .unitypackage 文件', 'nounity');
    }
    return { assets, entries: index.entryCount, unpackedBytes: index.unpackedBytes, compressed: gzip, warning, read };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}
