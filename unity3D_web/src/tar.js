/**
 * 增量 tar 解析器（纯 JS，浏览器与 Node 通用，无依赖）。
 *
 * - 可以按任意大小、任意边界切分的数据块喂入（push），内部只缓冲 512 字节头部；
 * - 支持 POSIX ustar（含 prefix 字段）、pax 扩展头（'x' 单条 / 'g' 全局）、
 *   GNU 长文件名（'L'）/ 长链接名（'K'），以及 GNU base-256 大小编码；
 * - 每个头部都会校验 checksum，用于识别“不是 tar”的输入；
 * - 条目数据以 Uint8Array 片段数组（零拷贝 subarray）交给回调，由调用方决定
 *   是转成 Blob、解码成文本，还是丢弃。
 */

export class TarError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'TarError';
    this.code = code || 'tar';
  }
}

const BLOCK = 512;
const utf8 = new TextDecoder('utf-8');

/** 读取以 NUL 结尾的字符串字段 */
function readString(buf, off, len) {
  let end = off;
  const max = off + len;
  while (end < max && buf[end] !== 0) end++;
  return utf8.decode(buf.subarray(off, end));
}

/** 读取八进制数字字段（容忍前后空格 / NUL），或 GNU base-256 二进制编码 */
export function readNumber(buf, off, len) {
  if (buf[off] & 0x80) {
    // base-256：最高位为标志位，其余为大端二进制（第一个字节去掉标志位）
    let v = buf[off] & 0x7f;
    for (let i = 1; i < len; i++) v = v * 256 + buf[off + i];
    return v;
  }
  let v = 0;
  let seen = false;
  for (let i = off; i < off + len; i++) {
    const c = buf[i];
    if (c === 0) break;
    if (c === 0x20) { if (seen) break; else continue; }
    if (c < 0x30 || c > 0x37) return NaN;
    v = v * 8 + (c - 0x30);
    seen = true;
  }
  return seen ? v : 0;
}

function isZeroBlock(buf) {
  for (let i = 0; i < BLOCK; i++) if (buf[i] !== 0) return false;
  return true;
}

/** 校验头部 checksum（无符号和；兼容极老的有符号实现） */
export function verifyChecksum(buf) {
  const stored = readNumber(buf, 148, 8);
  if (!Number.isFinite(stored)) return false;
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < BLOCK; i++) {
    const b = (i >= 148 && i < 156) ? 0x20 : buf[i];
    unsigned += b;
    signed += b > 127 ? b - 256 : b;
  }
  return stored === unsigned || stored === signed;
}

/**
 * 解析单个 512 字节头部。
 * @returns {{name:string,size:number,type:string,mode:number,mtime:number,linkname:string,ustar:boolean}}
 */
export function parseHeader(buf) {
  const magic = readString(buf, 257, 6);
  const version = String.fromCharCode(buf[263], buf[264]);
  // POSIX ustar 魔数为 "ustar\0" + "00"；GNU 为 "ustar " + " \0"，GNU 的 prefix 区存放的是别的字段
  const posix = magic === 'ustar' && version === '00';
  let name = readString(buf, 0, 100);
  if (posix) {
    const prefix = readString(buf, 345, 155);
    if (prefix) name = prefix + '/' + name;
  }
  const typeByte = buf[156];
  return {
    name,
    mode: readNumber(buf, 100, 8),
    size: readNumber(buf, 124, 12),
    mtime: readNumber(buf, 136, 12),
    type: typeByte === 0 ? '0' : String.fromCharCode(typeByte),
    linkname: readString(buf, 157, 100),
    ustar: magic.startsWith('ustar'),
  };
}

/**
 * 解析 pax 扩展头数据："<长度> <键>=<值>\n" 记录序列（长度按字节计）。
 * @param {Uint8Array} data
 * @returns {Record<string,string>}
 */
export function parsePax(data) {
  const out = {};
  let pos = 0;
  while (pos < data.length) {
    // 读取十进制长度
    let sp = pos;
    while (sp < data.length && data[sp] !== 0x20) sp++;
    if (sp >= data.length) break;
    const len = parseInt(utf8.decode(data.subarray(pos, sp)), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > data.length) break;
    const rec = utf8.decode(data.subarray(sp + 1, pos + len - 1)); // 去掉末尾 \n
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    pos += len;
  }
  return out;
}

function concatChunks(chunks, total) {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/**
 * 增量 tar 解析器。
 *
 * 用法：
 *   const p = new TarParser(entry => { ... });
 *   p.push(chunk); ...; p.end();
 *
 * entry 结构：{ name, size, type, mode, mtime, linkname, chunks: Uint8Array[], offset }
 * type 取值同 tar typeflag：'0' 普通文件、'5' 目录、'1'/'2' 链接等。
 */
export class TarParser {
  /**
   * @param {(entry:object)=>void} onEntry
   * @param {{strict?:boolean}} [options] strict=true 时 checksum 不符直接报错（默认 true）
   */
  constructor(onEntry, options = {}) {
    this.onEntry = onEntry;
    this.strict = options.strict !== false;
    this.header = new Uint8Array(BLOCK);
    this.headerFill = 0;
    this.state = 'header'; // header | data | pad | done
    this.remaining = 0; // 当前条目剩余数据字节
    this.padding = 0; // 当前条目数据后的填充字节
    this.current = null; // 当前条目
    this.chunks = [];
    this.pending = {}; // 下一个条目的 pax / GNU 覆盖项
    this.globalPax = {};
    this.zeroBlocks = 0;
    this.offset = 0; // 已消费的字节数（用于错误定位）
    this.entryCount = 0; // 交付的条目数（不含扩展头）
    this.headerCount = 0;
    this.complete = false; // end() 之后：是否看到了归档结束标记
  }

  /** 喂入一块数据（任意长度） */
  push(chunk) {
    if (!(chunk instanceof Uint8Array)) chunk = new Uint8Array(chunk);
    let pos = 0;
    const len = chunk.length;
    while (pos < len) {
      if (this.state === 'done') { this.offset += len - pos; return; }
      if (this.state === 'header') {
        const need = BLOCK - this.headerFill;
        const take = Math.min(need, len - pos);
        this.header.set(chunk.subarray(pos, pos + take), this.headerFill);
        this.headerFill += take;
        pos += take;
        this.offset += take;
        if (this.headerFill === BLOCK) {
          this.headerFill = 0;
          this._onHeaderBlock();
        }
      } else if (this.state === 'data') {
        const take = Math.min(this.remaining, len - pos);
        if (take > 0) this.chunks.push(chunk.subarray(pos, pos + take));
        this.remaining -= take;
        pos += take;
        this.offset += take;
        if (this.remaining === 0) this._finishEntry();
      } else if (this.state === 'pad') {
        const take = Math.min(this.padding, len - pos);
        this.padding -= take;
        pos += take;
        this.offset += take;
        if (this.padding === 0) this.state = 'header';
      }
    }
  }

  /**
   * 输入结束。截断的归档（停在条目数据 / 填充 / 头部中间）会抛出 TarError(code='truncated')。
   * 恰好停在条目边界、但缺少结束标记（两个全零块）时不抛错，只把 this.complete 置为 false。
   */
  end() {
    if (this.state === 'data' || this.state === 'pad' || (this.state === 'header' && this.headerFill > 0)) {
      throw new TarError('tar 归档不完整（在第 ' + this.offset + ' 字节处被截断）', 'truncated');
    }
    if (this.headerCount === 0) throw new TarError('不是 tar 归档（没有任何条目）', 'empty');
    this.complete = this.state === 'done' || this.zeroBlocks > 0;
  }

  _onHeaderBlock() {
    const buf = this.header;
    if (isZeroBlock(buf)) {
      this.zeroBlocks++;
      // 两个连续全零块表示归档结束；之后的内容（通常是填充）全部忽略
      if (this.zeroBlocks >= 2) this.state = 'done';
      return;
    }
    this.zeroBlocks = 0;
    if (!verifyChecksum(buf)) {
      if (this.strict) {
        throw new TarError('tar 头部校验失败（偏移 ' + (this.offset - BLOCK) + '），内容不是有效的 tar 归档', 'checksum');
      }
      return;
    }
    const h = parseHeader(buf);
    if (!Number.isFinite(h.size) || h.size < 0) {
      throw new TarError('tar 头部大小字段无效（偏移 ' + (this.offset - BLOCK) + '）', 'size');
    }
    this.headerCount++;
    const isMeta = h.type === 'x' || h.type === 'g' || h.type === 'L' || h.type === 'K'
      || h.type === 'X'; // 'X' 为 Solaris 旧式 pax
    let size = h.size;
    if (!isMeta) {
      // 应用全局 / 单条 pax 覆盖以及 GNU 长名
      const ov = Object.assign({}, this.globalPax, this.pending);
      if (ov.path !== undefined) h.name = ov.path;
      if (ov.linkpath !== undefined) h.linkname = ov.linkpath;
      if (ov.size !== undefined) {
        const s = Number(ov.size);
        if (Number.isFinite(s) && s >= 0) size = s;
      }
      if (ov.mtime !== undefined) h.mtime = Number(ov.mtime) || h.mtime;
      h.size = size;
      this.pending = {};
    }
    // 目录、链接等类型的数据长度按规范可能非零（极少见），统一按 size 跳过
    this.current = { ...h, meta: isMeta, offset: this.offset };
    this.chunks = [];
    this.remaining = size;
    this.padding = (BLOCK - (size % BLOCK)) % BLOCK;
    if (size === 0) this._finishEntry();
    else this.state = 'data';
  }

  _finishEntry() {
    const e = this.current;
    const chunks = this.chunks;
    this.current = null;
    this.chunks = [];
    this.state = this.padding > 0 ? 'pad' : 'header';
    if (e.meta) {
      const data = concatChunks(chunks, e.size);
      if (e.type === 'x' || e.type === 'X') Object.assign(this.pending, parsePax(data));
      else if (e.type === 'g') Object.assign(this.globalPax, parsePax(data));
      else if (e.type === 'L') this.pending.path = readString(data, 0, data.length);
      else if (e.type === 'K') this.pending.linkpath = readString(data, 0, data.length);
      return;
    }
    this.entryCount++;
    this.onEntry({
      name: e.name,
      size: e.size,
      type: e.type,
      mode: e.mode,
      mtime: e.mtime,
      linkname: e.linkname,
      offset: e.offset,
      chunks,
    });
  }
}

/** 判断一个块是否像 tar 头（校验和正确），用于格式嗅探 */
export function looksLikeTar(first512) {
  if (!first512 || first512.length < BLOCK) return false;
  if (isZeroBlock(first512)) return false;
  return verifyChecksum(first512);
}
