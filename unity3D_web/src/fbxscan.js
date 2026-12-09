/**
 * FBX 轻量扫描（纯函数）：不构建场景，只读出对象统计（Definitions）与节点（Model）名字和类型。
 *
 * 加载资源包时用它判断每个 FBX 是“模型”（有网格）还是“骨骼动画”（只有骨骼和动画曲线），
 * 再按骨骼名把动画文件匹配到同一套骨架的模型上（见 analyze.js）。比完整解析快两个数量级：
 * 二进制 FBX 按 latin1 解码后用原生 indexOf 查找固定字节序列，ASCII FBX 用正则。
 *
 *   二进制：节点名前是 1 字节长度，字符串属性是 'S' + uint32 长度 + 内容；
 *           对象名写成 "名字\x00\x01类名"（如 "pelvis\x00\x01Model"），后面紧跟类型属性（"LimbNode" / "Mesh"…）。
 *   ASCII 7.x：Model: 123, "Model::pelvis", "LimbNode" {
 *   ASCII 6.x：Model: "Model::pelvis", "Limb" {      （动画在 Takes 段，没有 AnimationCurve 对象）
 */

const BINARY_MAGIC = 'Kaydara FBX Binary  ';

let latin1 = null;
function decodeLatin1(bytes) {
  // WHATWG 的 latin1 实为 windows-1252，但仍是一字节对应一个 UTF-16 码元，偏移量不变
  if (!latin1) latin1 = new TextDecoder('latin1');
  return latin1.decode(bytes);
}

const utf8 = new TextDecoder('utf-8');

/** 骨骼类节点（参与动画匹配）；Mesh / Camera / Light 等不算 */
const BONE_TYPES = new Set(['LimbNode', 'Limb', 'Root', 'Null', 'Skeleton', '']);

function emptyScan() {
  return { format: 'unknown', version: null, counts: {}, geometry: 0, deformer: 0, animated: false, nodes: [], bones: [] };
}

function isBinary(bytes) {
  if (bytes.length < 27) return false;
  for (let i = 0; i < BINARY_MAGIC.length; i++) if (bytes[i] !== BINARY_MAGIC.charCodeAt(i)) return false;
  return true;
}

/**
 * @param {Uint8Array} bytes 整个 FBX 文件
 * @returns {{format:'binary'|'ascii'|'unknown', version:number|null, counts:Object<string,number>,
 *   geometry:number, deformer:number, animated:boolean, nodes:{name:string,type:string}[], bones:string[]}}
 */
export function scanFbx(bytes) {
  const out = emptyScan();
  if (!bytes || bytes.length < 27) return out;
  if (isBinary(bytes)) scanBinary(bytes, out);
  else scanAsciiText(utf8.decode(bytes), out);
  return finish(out);
}

function finish(out) {
  if (out.format === 'unknown') return out;
  const c = out.counts;
  out.geometry = c.Geometry || 0;
  out.deformer = c.Deformer || 0;
  if (out.version && out.version < 7000) {
    // FBX 6：网格是类型为 Mesh 的 Model（Definitions 里没有 Geometry），动画在 Takes 段（scanAsciiText 已判断）
    out.geometry = Math.max(out.geometry, out.nodes.filter(n => n.type === 'Mesh').length);
  } else {
    out.animated = (c.AnimationCurve || 0) > 0 && (c.AnimationStack || 0) > 0;
  }
  out.bones = out.nodes.filter(n => BONE_TYPES.has(n.type)).map(n => n.name);
  return out;
}

function scanBinary(bytes, out) {
  out.format = 'binary';
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  out.version = dv.getUint32(23, true);
  const s = decodeLatin1(bytes);
  const u32 = (p) => (p >= 0 && p + 4 <= bytes.length ? dv.getUint32(p, true) : -1);

  // Definitions：ObjectType "<类型>" { Count: n }
  const OT = '\x0aObjectTypeS';
  for (let i = s.indexOf(OT); i >= 0; i = s.indexOf(OT, i + 1)) {
    const len = u32(i + OT.length);
    if (len <= 0 || len > 64) continue;
    const type = s.substr(i + OT.length + 4, len);
    const j = s.indexOf('\x05CountI', i + OT.length + 4 + len);
    if (j < 0 || j - i > 256) continue;
    out.counts[type] = (out.counts[type] || 0) + dv.getInt32(j + 7, true);
  }

  // Model 对象："名字\x00\x01Model"，往前找 'S' + 长度
  const MK = '\x00\x01Model';
  for (let i = s.indexOf(MK); i >= 0; i = s.indexOf(MK, i + 1)) {
    let start = -1;
    for (let k = 0; k <= 1024 && i - k - 5 >= 0; k++) {
      const p = i - k - 5;
      if (bytes[p] === 0x53 && u32(p + 1) === k + MK.length) { start = p + 5; break; }
    }
    if (start < 0) continue;
    const name = utf8.decode(bytes.subarray(start, i));
    let type = '';
    const tp = i + MK.length;
    if (bytes[tp] === 0x53) {
      const tl = u32(tp + 1);
      if (tl >= 0 && tl < 64) type = s.substr(tp + 5, tl);
    }
    out.nodes.push({ name, type });
  }
}

/**
 * ASCII FBX：Definitions 与对象（Objects 段，一层缩进的 "Model:" 行）在前；6.x 的动画在 Connections 之后的 Takes 段。
 * @param {string} text 至少包含到 Objects 段结束的文本
 * @param {object} out
 * @param {string} [takesText] 用来判断 6.x 有无动画的文本（默认同 text）
 */
function scanAsciiText(text, out, takesText = text) {
  const vm = /FBXVersion:\s*(\d+)/.exec(text.slice(0, 8192));
  if (!vm && !/FBXHeaderExtension|; FBX \d/.test(text.slice(0, 4096))) return;
  out.format = 'ascii';
  out.version = vm ? Number(vm[1]) : null;
  const objects = text.indexOf('\nObjects:');
  const reDef = /ObjectType:\s*"(\w+)"\s*\{\s*Count:\s*(\d+)/g;
  const defs = objects > 0 ? text.slice(0, objects) : text.slice(0, 65536);
  for (let m; (m = reDef.exec(defs));) out.counts[m[1]] = (out.counts[m[1]] || 0) + Number(m[2]);
  // 6.x：Model: "Model::名字", "类型" {   7.x：Model: 123, "Model::名字", "类型" {
  const reModel = /\tModel:\s*(?:-?\d+,\s*)?"Model::([^"]*)",\s*"([^"]*)"/y;
  for (let i = text.indexOf('\n\tModel: '); i >= 0; i = text.indexOf('\n\tModel: ', i + 1)) {
    reModel.lastIndex = i + 1;
    const m = reModel.exec(text);
    if (m) out.nodes.push({ name: m[1], type: m[2] });
  }
  if (out.version && out.version < 7000) {
    // 动画在 Takes 段：任一通道有 2 个以上关键帧即视为有动画
    const t = takesText.indexOf('\nTakes:');
    if (t >= 0) {
      for (let k = takesText.indexOf('KeyCount:', t); k >= 0; k = takesText.indexOf('KeyCount:', k + 9)) {
        if (parseInt(takesText.slice(k + 9, k + 24).trim(), 10) > 1) { out.animated = true; break; }
      }
    }
  }
}

const HEAD_BYTES = 256 * 1024;
const SIGNATURE_BYTES = 64 * 1024;

/**
 * 扫描 Blob 中的 FBX，尽量少读：
 *  - 二进制：先读开头 256 KB。只含骨骼和动画的文件，Definitions 与全部 Model 对象都在开头（动画曲线在后面），
 *    读开头就够了；含网格（Model 排在几何体之后）或节点没读全时再读整个文件。
 *  - ASCII：读到 Connections 段为止（对象都在它前面），6.x 再往后读 128 KB 看 Takes 段有没有关键帧。
 *    3ds Max 导出的 6.x 动作文件每个节点都带冗长的 Properties60，对象段动辄几百 KB，动作包又常有上千个文件；
 *    传入 shared 时，不含网格的 ASCII 文件先只读开头 64 KB 得到“骨架签名”（版本 + 对象统计 + 前 12 个节点），
 *    同一签名只完整扫描一次，其余文件复用结果。
 * @param {Blob} blob
 * @param {Map<string, object>} [shared] 同一个资源包内共用的签名 → 扫描结果
 */
export async function scanFbxBlob(blob, shared = null) {
  const read = async (a, b) => new Uint8Array(await blob.slice(a, b).arrayBuffer());
  if (blob.size <= HEAD_BYTES) return scanFbx(await read(0, blob.size));
  if (shared) {
    const sig = await read(0, SIGNATURE_BYTES);
    if (!isBinary(sig)) {
      const quick = emptyScan();
      scanAsciiText(new TextDecoder('utf-8').decode(sig), quick, '');
      const c = quick.counts;
      if (quick.format === 'ascii' && !c.Geometry && !c.Deformer && !c.Material && quick.nodes.length) {
        const key = quick.version + '|' + JSON.stringify(c) + '|' + quick.nodes.slice(0, 12).map(x => x.type + ':' + x.name).join('/');
        let p = shared.get(key);
        if (!p) {
          p = scanAsciiBlob(blob, read, await read(0, HEAD_BYTES));
          shared.set(key, p);
        }
        return p;
      }
    }
  }
  const head = await read(0, HEAD_BYTES);
  if (isBinary(head)) {
    const s = scanFbx(head);
    const models = s.counts.Model || 0;
    if (!s.counts.Geometry && models > 0 && s.nodes.length >= models) return s;
    return scanFbx(await read(0, blob.size));
  }
  return scanAsciiBlob(blob, read, head);
}

async function scanAsciiBlob(blob, read, head) {
  // 逐段追加读取（流式解码，多字节字符跨段也不会断开），直到读到 Connections 段
  const dec = new TextDecoder('utf-8');
  let n = HEAD_BYTES;
  let text = dec.decode(head, { stream: true });
  let from = 0;
  while (text.indexOf('\nConnections:', from) < 0 && n < blob.size) {
    from = Math.max(0, text.length - 16);
    const next = Math.min(blob.size, n + 2 * HEAD_BYTES);
    text += dec.decode(await read(n, next), { stream: next < blob.size });
    n = next;
  }
  const out = emptyScan();
  if (n >= blob.size) scanAsciiText(text, out);
  else scanAsciiText(text, out, text.slice(from) + dec.decode(await read(n, Math.min(blob.size, n + HEAD_BYTES / 2))));
  return finish(out);
}

/**
 * FBX 的用途分类。
 * @returns {'mesh'|'anim'|'other'} mesh = 含网格；anim = 只有骨骼与动画（“骨骼动画”文件）；other = 其它 / 无法识别
 */
export function fbxRole(scan) {
  if (!scan || scan.format === 'unknown') return 'other';
  if (scan.geometry > 0) return 'mesh';
  if (scan.animated && scan.bones.length >= 2) return 'anim';
  return 'other';
}

/**
 * 两套骨骼名的匹配程度：共同名字数 / 较小一方的骨骼数（动画文件常多带辅助节点，模型常少几根末端骨骼）。
 * @param {string[]|Set<string>} a
 * @param {string[]|Set<string>} b
 * @returns {{score:number, common:number}}
 */
export function skeletonMatch(a, b) {
  const sa = a instanceof Set ? a : new Set(a);
  const sb = b instanceof Set ? b : new Set(b);
  if (!sa.size || !sb.size) return { score: 0, common: 0 };
  const [small, large] = sa.size <= sb.size ? [sa, sb] : [sb, sa];
  let common = 0;
  for (const n of small) if (large.has(n)) common++;
  return { score: common / small.size, common };
}
