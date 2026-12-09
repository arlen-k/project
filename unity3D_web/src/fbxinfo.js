/**
 * FBX 快速信息提取（纯函数）：格式、版本、帧率、单位缩放、时间范围。
 *
 * three.js 的 FBXLoader 不导出 GlobalSettings，而 Unity 的 clipAnimations 用“帧号”描述片段，
 * 需要文件帧率才能换算成秒，所以这里单独做一个只认 Properties70 "P" 记录的小扫描器：
 * 二进制 FBX 中属性记录是 'S'+uint32 长度+名称，后面依次是类型名/标签/标志（都是 'S'）再跟取值。
 */

const KTIME_PER_SECOND = 46186158000;

/** FBX TimeMode 枚举 → 帧率（14 = 自定义，见 CustomFrameRate） */
export const TIME_MODE_FPS = {
  0: 30, 1: 120, 2: 100, 3: 60, 4: 50, 5: 48, 6: 30, 7: 30, 8: 29.97, 9: 29.97,
  10: 25, 11: 24, 12: 1000, 13: 23.976, 15: 96, 16: 72, 17: 59.94, 18: 119.88,
};

const BINARY_MAGIC = 'Kaydara FBX Binary  ';

/** @param {Uint8Array} bytes */
export function isBinaryFbx(bytes) {
  if (bytes.length < 27) return false;
  for (let i = 0; i < BINARY_MAGIC.length; i++) if (bytes[i] !== BINARY_MAGIC.charCodeAt(i)) return false;
  return true;
}

function findBytes(hay, needle, from, to) {
  const n0 = needle[0];
  const last = Math.min(to, hay.length) - needle.length;
  outer: for (let i = from; i <= last; i++) {
    if (hay[i] !== n0) continue;
    for (let j = 1; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** 读取一个二进制属性值；返回 [值, 新位置] */
function readProp(dv, bytes, p) {
  const t = String.fromCharCode(bytes[p]);
  p += 1;
  switch (t) {
    case 'S':
    case 'R': {
      const len = dv.getUint32(p, true);
      const s = new TextDecoder().decode(bytes.subarray(p + 4, p + 4 + len));
      return [s, p + 4 + len];
    }
    case 'I': return [dv.getInt32(p, true), p + 4];
    case 'L': return [Number(dv.getBigInt64(p, true)), p + 8];
    case 'D': return [dv.getFloat64(p, true), p + 8];
    case 'F': return [dv.getFloat32(p, true), p + 4];
    case 'Y': return [dv.getInt16(p, true), p + 2];
    case 'C': return [bytes[p] !== 0, p + 1];
    default: throw new Error('unknown prop type ' + t);
  }
}

/**
 * 在二进制 FBX 中查找名为 name 的 P 记录并返回其第一个取值。
 * @param {Uint8Array} bytes
 * @param {string} name
 * @param {number} [limit] 最多扫描的字节数
 */
export function findBinaryProperty(bytes, name, limit = bytes.length) {
  const enc = new TextEncoder().encode(name);
  const needle = new Uint8Array(5 + enc.length);
  needle[0] = 0x53; // 'S'
  needle[1] = enc.length & 0xff;
  needle[2] = (enc.length >> 8) & 0xff;
  needle[3] = (enc.length >> 16) & 0xff;
  needle[4] = (enc.length >>> 24) & 0xff;
  needle.set(enc, 5);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let from = 27;
  for (let guard = 0; guard < 64; guard++) {
    const i = findBytes(bytes, needle, from, limit);
    if (i < 0) return undefined;
    try {
      let p = i + needle.length;
      let v;
      // 类型名、标签、标志
      for (let k = 0; k < 3; k++) {
        [v, p] = readProp(dv, bytes, p);
        if (typeof v !== 'string') throw new Error('not a P record');
      }
      [v, p] = readProp(dv, bytes, p);
      return v;
    } catch {
      from = i + 1;
    }
  }
  return undefined;
}

/** 7.x：P: "名字", "类型", "类型2", "标志", 值；6.x：Property: "名字", "类型", "标志", 值 */
function asciiProperty(text, name) {
  const re = new RegExp('(?:P|Property):\\s*"' + name + '"(?:\\s*,\\s*"[^"]*"){2,3}\\s*,\\s*([-+0-9.eE]+)');
  const m = text.match(re);
  return m ? Number(m[1]) : undefined;
}

/**
 * 读取 FBX 摘要信息。
 * @param {Uint8Array} bytes
 * @returns {{format:'binary'|'ascii'|'unknown', version:number|null, fps:number, timeMode:number|null,
 *   customFrameRate:number|null, unitScaleFactor:number|null, timeSpan:[number,number]|null}}
 */
export function readFbxInfo(bytes) {
  const out = { format: 'unknown', version: null, fps: 30, timeMode: null, customFrameRate: null, unitScaleFactor: null, timeSpan: null };
  let get;
  if (isBinaryFbx(bytes)) {
    out.format = 'binary';
    out.version = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(23, true);
    // GlobalSettings 位于文件前部，限制扫描范围避免在大文件里做无谓搜索
    const limit = Math.min(bytes.length, 8 * 1024 * 1024);
    get = (n) => findBinaryProperty(bytes, n, limit);
  } else {
    const text = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 4 * 1024 * 1024)));
    if (!/FBXHeaderExtension|; FBX \d/.test(text)) return out;
    out.format = 'ascii';
    const vm = text.match(/FBXVersion:\s*(\d+)/);
    out.version = vm ? Number(vm[1]) : null;
    get = (n) => asciiProperty(text, n);
  }
  const tm = get('TimeMode');
  const cfr = get('CustomFrameRate');
  const usf = get('UnitScaleFactor');
  const t0 = get('TimeSpanStart');
  const t1 = get('TimeSpanStop');
  out.timeMode = typeof tm === 'number' ? tm : null;
  out.customFrameRate = typeof cfr === 'number' ? cfr : null;
  out.unitScaleFactor = typeof usf === 'number' ? usf : null;
  if (typeof t0 === 'number' && typeof t1 === 'number') out.timeSpan = [t0 / KTIME_PER_SECOND, t1 / KTIME_PER_SECOND];
  out.fps = fpsFromTimeMode(out.timeMode, out.customFrameRate);
  return out;
}

const INFO_HEAD_BYTES = 256 * 1024;

/**
 * 只读文件头（6.x 再读文件尾）取 FBX 摘要，不读整个文件：
 * 二进制与 ASCII 7.x 的 GlobalSettings 在文件开头；ASCII 6.x 的 GlobalSettings 排在对象段末尾，
 * 但文件最后的 Version5.Settings 里有 FrameRate 与 TimeLineStartTime / TimeLineStopTime。
 * 开头没读到时间范围的二进制文件（少见）再读整个文件。
 * @param {Blob} blob
 */
export async function readFbxInfoBlob(blob) {
  const read = async (a, b) => new Uint8Array(await blob.slice(a, b).arrayBuffer());
  const head = await read(0, Math.min(blob.size, INFO_HEAD_BYTES));
  let info = readFbxInfo(head);
  if (blob.size <= head.length) return info;
  if (info.format === 'binary' && !info.timeSpan) {
    info = readFbxInfo(await read(0, blob.size));
  } else if (info.format === 'ascii' && info.version && info.version < 7000 && (info.timeMode == null || !info.timeSpan)) {
    const tail = new TextDecoder('utf-8').decode(await read(Math.max(0, blob.size - 16384), blob.size));
    const fr = /FrameRate:\s*"?([\d.]+)/.exec(tail);
    const t0 = /TimeLineStartTime:\s*(-?\d+)/.exec(tail);
    const t1 = /TimeLineStopTime:\s*(-?\d+)/.exec(tail);
    if (info.timeMode == null && fr && Number(fr[1]) > 0) info.fps = Number(fr[1]);
    if (!info.timeSpan && t0 && t1) info.timeSpan = [Number(t0[1]) / KTIME_PER_SECOND, Number(t1[1]) / KTIME_PER_SECOND];
  }
  return info;
}

/** TimeMode + CustomFrameRate → 帧率（未知时 30） */
export function fpsFromTimeMode(timeMode, customFrameRate) {
  if (timeMode === 14 && customFrameRate > 0) return customFrameRate;
  if (timeMode != null && TIME_MODE_FPS[timeMode]) return TIME_MODE_FPS[timeMode];
  if (customFrameRate > 0) return customFrameRate;
  return 30;
}

/**
 * Unity 片段定义 → 时间范围（秒）。
 * clipAnimations 为空时 Unity 使用整个 take。
 *
 * @param {{name:string,takeName:string,firstFrame:number,lastFrame:number,loopTime:boolean}[]} metaClips
 * @param {{name:string,duration:number}[]} takes FBX 里的 take（AnimationStack）
 * @param {number} fps
 * @param {string} fallbackName 无 clipAnimations 时用的名字（通常取文件名 @ 之后的部分）
 * @returns {{name:string, take:string, start:number, end:number, firstFrame:number|null, lastFrame:number|null, loop:boolean, fromMeta:boolean}[]}
 */
export function resolveClipRanges(metaClips, takes, fps, fallbackName) {
  const out = [];
  if (metaClips && metaClips.length) {
    for (const c of metaClips) {
      const take = takes.find(t => t.name === c.takeName) || takes[0];
      if (!take) continue;
      let start = c.firstFrame / fps;
      let end = c.lastFrame / fps;
      if (!(end > start)) end = take.duration;
      out.push({
        name: c.name || fallbackName,
        take: take.name,
        start: Math.max(0, start),
        end,
        firstFrame: c.firstFrame,
        lastFrame: c.lastFrame,
        loop: !!c.loopTime,
        fromMeta: true,
      });
    }
  } else {
    takes.forEach((t, i) => {
      out.push({
        name: takes.length > 1 ? (fallbackName + ' / ' + t.name) : fallbackName,
        take: t.name,
        start: 0,
        end: t.duration,
        firstFrame: null,
        lastFrame: null,
        loop: /idle|walk|run|fly|loop|strafe|hover|swim/i.test(fallbackName),
        fromMeta: false,
      });
    });
  }
  return out;
}
