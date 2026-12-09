/**
 * ASCII FBX 6.x → three.js FBXLoader 的 FBXTree（纯函数，不依赖 three）。
 *
 * three.js 的 FBXLoader 只支持 FBX 7.x；很多动作包（3ds Max 导出的 FBX 6.1）都是旧格式。两者的数据大体相同，差别在组织方式：
 *   - 对象用名字（"Model::pelvis"）而不是数字 id 标识，连接（Connect）也用名字；
 *   - 网格数据直接写在类型为 Mesh 的 Model 里（7.x 是单独的 Geometry 对象），蒙皮（Skin）连在 Model 上；
 *   - 属性在 Properties60 里（Property: 名字, 类型, 标志, 值…），7.x 是 Properties70（P: 名字, 类型, 类型2, 标志, 值…）；
 *   - 动画在文件末尾的 Takes 段：Take → Model → Channel "Transform" → Channel "T"/"R"/"S" → Channel "X"/"Y"/"Z" → Key 列表，
 *     7.x 是 AnimationStack → AnimationLayer → AnimationCurveNode → AnimationCurve 对象加连接。
 * 这里把 6.x 文本解析成通用节点树，再按 FBXLoader 的 TextParser 对 7.x 文件产生的结构重建 FBXTree，交给 FBXLoader 的后续流程。
 * 只转换几何、蒙皮、绑定姿态、材质槽与变换动画；贴图、摄像机、灯光、形变（Shape）忽略。
 */

/* ------------------------------------------------------------------ */
/* 通用 ASCII 节点树                                                   */
/* ------------------------------------------------------------------ */

const NUM = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

function toValue(s) {
  if (s === '') return '';
  if (NUM.test(s)) return Number(s);
  // 3ds Max 偶尔写出 1.#INF / -1.#IND 之类的值
  if (/^[-+]?\d+\.#/.test(s)) return 0;
  return s;
}

/** 把属性值文本切成值数组：带引号的是字符串，数字转成 number，其余（如 U、a、n）保留为字符串 */
export function tokenize(raw) {
  const out = [];
  const s = raw.trim();
  if (!s) return out;
  if (s.indexOf('"') < 0) {
    for (const part of s.split(',')) out.push(toValue(part.trim()));
    return out;
  }
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && (s[i] === ' ' || s[i] === '\t')) i++;
    if (s[i] === '"') {
      const j = s.indexOf('"', i + 1);
      const end = j < 0 ? n : j;
      out.push(s.slice(i + 1, end));
      i = end + 1;
      while (i < n && s[i] !== ',') i++;
    } else {
      let j = s.indexOf(',', i);
      if (j < 0) j = n;
      out.push(toValue(s.slice(i, j).trim()));
      i = j;
    }
    i++; // 跳过逗号
  }
  return out;
}

/**
 * 解析 FBX ASCII 文本为节点树：{name, raw, children}。属性值保留原始文本（raw），用到时再 tokenize，
 * 大数组（顶点、关键帧）只解析一次。长数组跨行时，续行以逗号开头。
 */
export function parseAsciiNodes(text) {
  const root = { name: '', raw: '', children: [] };
  const stack = [root];
  let pending = null; // 可能还有续行的叶子节点
  const lines = text.split(/\r\n|\n|\r/);
  for (const line of lines) {
    const t = line.trim();
    if (!t || t[0] === ';') continue;
    if (t[0] === ',') {
      if (pending) pending.raw += t;
      continue;
    }
    if (t === '}') {
      pending = null;
      if (stack.length > 1) stack.pop();
      continue;
    }
    const m = /^([A-Za-z_][\w|.]*)\s*:\s?(.*)$/.exec(t);
    if (!m) {
      // 上一行以逗号结尾的续行
      if (pending && pending.raw.endsWith(',')) pending.raw += t;
      continue;
    }
    let rest = m[2];
    const opens = rest.endsWith('{');
    if (opens) rest = rest.slice(0, -1).trim();
    const node = { name: m[1], raw: rest, children: [] };
    stack[stack.length - 1].children.push(node);
    if (opens) {
      stack.push(node);
      pending = null;
    } else {
      pending = node;
    }
  }
  return root;
}

const child = (node, name) => node.children.find(c => c.name === name);
const childrenNamed = (node, name) => node.children.filter(c => c.name === name);
const tokensOf = (node) => (node ? (node._tok || (node._tok = tokenize(node.raw))) : []);
const numbersOf = (node) => tokensOf(node).map(v => (typeof v === 'number' ? v : Number(v) || 0));
const afterColons = (s) => String(s).replace(/^\w+::/, '');

/** FBX 版本号（FBXHeaderExtension.FBXVersion） */
export function asciiFbxVersion(text) {
  const m = /FBXVersion:\s*(\d+)/.exec(text);
  return m ? Number(m[1]) : null;
}

/* ------------------------------------------------------------------ */
/* 转换                                                                */
/* ------------------------------------------------------------------ */

/** Properties60 → FBXLoader 的属性对象：名字与类型中的第一个空白换成 "_"（与 TextParser 一致） */
function props60(node) {
  const out = {};
  const p60 = node && child(node, 'Properties60');
  if (!p60) return out;
  for (const p of childrenNamed(p60, 'Property')) {
    const t = tokensOf(p);
    if (!t.length) continue;
    const vals = t.slice(3);
    out[String(t[0]).replace(/\s/, '_')] = {
      type: String(t[1] ?? '').replace(/\s/, '_'),
      type2: '',
      flag: t[2] ?? '',
      value: vals.length > 1 ? vals : vals[0],
    };
  }
  return out;
}

const ARRAY_FIELDS = new Set(['Normals', 'NormalsIndex', 'NormalIndex', 'Binormals', 'Tangents', 'UV', 'UVIndex', 'Colors', 'ColorIndex', 'Materials', 'Smoothing', 'TextureId', 'Visibility']);

function layerElement(node) {
  const out = {};
  for (const c of node.children) {
    if (ARRAY_FIELDS.has(c.name)) out[c.name] = { a: numbersOf(c) };
    else {
      const v = tokensOf(c)[0];
      out[c.name] = v === undefined ? '' : v;
    }
  }
  // 6.x 的 "Index" 即 7.x 的 "IndexToDirect"
  if (out.ReferenceInformationType === 'Index') out.ReferenceInformationType = 'IndexToDirect';
  return out;
}

const MODEL_TYPES = { Limb: 'LimbNode', LimbNode: 'LimbNode', Root: 'Root', Mesh: 'Mesh', Null: 'Null' };

/**
 * 解析 6.x 的关键帧列表。每个关键帧：时间, 值, 插值类型, …附加项：
 *   L（线性）无附加；C（常量）后跟一个字母；U（三次）后跟切线模式字母（s/b/u 带 2 个斜率、t 带 3 个 TCB 参数、a 自动不带），
 *   再跟权重 / 速度标记（n 无；a、v 带 2 个数；l、r 带 1 个数）。
 * 解析出的数目与 KeyCount 不符时，退回“前一项是字母、且时间不减的整数视为新关键帧”的宽松规则。
 * @returns {{times:number[], values:number[]}}
 */
export function parseKeys(tokens, keyCount) {
  const isNum = x => typeof x === 'number';
  const isTag = x => typeof x === 'string' && x !== '';
  const times = [];
  const values = [];
  let i = 0;
  while (i < tokens.length) {
    if (!isNum(tokens[i]) || !isNum(tokens[i + 1])) { i++; continue; }
    times.push(tokens[i]);
    values.push(tokens[i + 1]);
    i += 2;
    if (!isTag(tokens[i])) continue;
    const interp = tokens[i++];
    if (interp === 'C') {
      if (isTag(tokens[i])) i++;
    } else if (interp === 'U') {
      if (isTag(tokens[i])) {
        const mode = tokens[i++];
        const n = mode === 's' || mode === 'b' || mode === 'u' ? 2 : mode === 't' ? 3 : 0;
        for (let k = 0; k < n && isNum(tokens[i]); k++) i++;
      }
      while (isTag(tokens[i])) {
        const f = tokens[i++];
        const n = f === 'a' || f === 'v' ? 2 : f === 'l' || f === 'r' ? 1 : 0;
        for (let k = 0; k < n && isNum(tokens[i]); k++) i++;
      }
    }
  }
  if (keyCount == null || times.length === keyCount) return { times, values };
  // 宽松规则
  const t2 = [];
  const v2 = [];
  let last = -Infinity;
  for (let j = 0; j + 1 < tokens.length; j++) {
    const t = tokens[j];
    if (!isNum(t) || !isNum(tokens[j + 1]) || !Number.isInteger(t) || t < last) continue;
    if (j > 0 && !isTag(tokens[j - 1])) continue;
    t2.push(t);
    v2.push(tokens[j + 1]);
    last = t;
    j++;
  }
  return Math.abs(t2.length - keyCount) < Math.abs(times.length - keyCount) ? { times: t2, values: v2 } : { times, values };
}

/**
 * ASCII FBX 6.x 文本 → FBXTree（结构与 FBXLoader 的 TextParser 解析 7.x 文件的结果相同）。
 * @param {string} text
 * @returns {{Objects:object, Connections:{connections:Array}, GlobalSettings?:object, upvLegacy:{version:number|null, fps:number|null, warnings:string[]}}}
 */
export function fbx6ToTree(text) {
  const root = parseAsciiNodes(text);
  const objectsNode = child(root, 'Objects');
  if (!objectsNode) throw new Error('FBX 6 文件缺少 Objects 段');
  const warnings = [];
  let nextId = 100000;
  const ids = new Map([['Model::Scene', 0]]);
  const idFor = (name) => {
    if (!ids.has(name)) ids.set(name, nextId++);
    return ids.get(name);
  };
  const Objects = { Model: {}, Geometry: {}, Material: {}, Deformer: {}, Pose: {} };
  const connections = [];
  const tree = { Objects, Connections: { connections } };
  const meshGeometry = new Map(); // Model 名字 → Geometry id

  // 第一遍：给所有对象分配 id（Pose 可能排在 Model 前面）
  for (const n of objectsNode.children) {
    if (n.name === 'Model' || n.name === 'Material' || n.name === 'Deformer' || n.name === 'Pose') idFor(tokensOf(n)[0]);
  }

  for (const n of objectsNode.children) {
    const t = tokensOf(n);
    const fullName = t[0];
    switch (n.name) {
      case 'Model': {
        const id = idFor(fullName);
        const type = String(t[1] || '');
        const model = { id, attrName: afterColons(fullName), attrType: MODEL_TYPES[type] || 'Null', ...props60(n) };
        if (type === 'Mesh') {
          const verts = child(n, 'Vertices');
          const index = child(n, 'PolygonVertexIndex');
          if (verts && index) {
            const gid = nextId++;
            const geo = { id: gid, attrName: model.attrName, attrType: 'Mesh', Vertices: { a: numbersOf(verts) }, PolygonVertexIndex: { a: numbersOf(index) } };
            for (const c of n.children) {
              if (!c.name.startsWith('LayerElement')) continue;
              const k = Number(tokensOf(c)[0]) || 0;
              if (!geo[c.name]) geo[c.name] = {};
              geo[c.name][k] = layerElement(c);
            }
            Objects.Geometry[gid] = geo;
            connections.push([gid, id]);
            meshGeometry.set(fullName, gid);
          } else {
            model.attrType = 'Null';
          }
        }
        Objects.Model[id] = model;
        break;
      }
      case 'Material': {
        const id = idFor(fullName);
        const sm = tokensOf(child(n, 'ShadingModel'))[0];
        Objects.Material[id] = { id, attrName: afterColons(fullName), attrType: '', ...props60(n), ShadingModel: typeof sm === 'string' && sm ? sm : 'phong' };
        break;
      }
      case 'Deformer': {
        const type = String(t[1] || '');
        if (type !== 'Skin' && type !== 'Cluster') break;
        const id = idFor(fullName);
        const d = { id, attrName: afterColons(fullName), attrType: type };
        for (const f of ['Indexes', 'Weights', 'Transform', 'TransformLink']) {
          const c = child(n, f);
          if (c) d[f] = { a: numbersOf(c) };
        }
        if (type === 'Cluster' && !d.TransformLink) d.TransformLink = { a: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] };
        Objects.Deformer[id] = d;
        break;
      }
      case 'Pose': {
        if (String(t[1]) !== 'BindPose') break;
        const id = idFor(fullName);
        const nodes = [];
        for (const pn of childrenNamed(n, 'PoseNode')) {
          const nodeName = tokensOf(child(pn, 'Node'))[0];
          const m = child(pn, 'Matrix');
          if (nodeName == null || !m || !ids.has(nodeName)) continue;
          nodes.push({ Node: ids.get(nodeName), Matrix: { a: numbersOf(m) } });
        }
        Objects.Pose[id] = { id, attrName: afterColons(fullName), attrType: 'BindPose', NbPoseNodes: nodes.length, PoseNode: nodes };
        break;
      }
      case 'GlobalSettings':
        tree.GlobalSettings = props60(n);
        break;
      default:
        break;
    }
  }

  // 连接：名字 → id；Skin 改连到网格的 Geometry；与未转换对象（贴图等）的连接丢弃
  const conns = child(root, 'Connections');
  if (conns) {
    for (const c of childrenNamed(conns, 'Connect')) {
      const [kind, from, to, prop] = tokensOf(c);
      if (!ids.has(from) || !ids.has(to)) continue;
      let toId = ids.get(to);
      if (meshGeometry.has(to) && String(from).startsWith('Deformer::')) toId = meshGeometry.get(to);
      const fromId = ids.get(from);
      if (!(fromId in Objects.Model || fromId in Objects.Material || fromId in Objects.Deformer)) continue;
      connections.push(kind === 'OP' && prop ? [fromId, toId, prop] : [fromId, toId]);
    }
  }

  convertTakes(root, ids, tree, () => nextId++, warnings);

  // 帧率：GlobalSettings.TimeMode / CustomFrameRate，或 Version5.Settings.FrameRate
  let fps = null;
  const v5 = child(root, 'Version5');
  const settings = v5 && child(v5, 'Settings');
  const fr = settings && tokensOf(child(settings, 'FrameRate'))[0];
  if (fr != null && Number(fr) > 0) fps = Number(fr);
  tree.upvLegacy = { version: asciiFbxVersion(text), fps, warnings };
  return tree;
}

const CHANNEL_PROP = { T: 'Lcl Translation', R: 'Lcl Rotation', S: 'Lcl Scaling' };

function convertTakes(root, ids, tree, newId, warnings) {
  const takes = child(root, 'Takes');
  if (!takes) return;
  const O = tree.Objects;
  const conns = tree.Connections.connections;
  for (const take of childrenNamed(takes, 'Take')) {
    const takeName = String(tokensOf(take)[0] ?? 'Take');
    let layerId = null;
    const ensureLayer = () => {
      if (layerId != null) return layerId;
      if (!O.AnimationStack) { O.AnimationStack = {}; O.AnimationLayer = {}; O.AnimationCurveNode = {}; O.AnimationCurve = {}; }
      const stackId = newId();
      layerId = newId();
      O.AnimationStack[stackId] = { id: stackId, attrName: takeName };
      O.AnimationLayer[layerId] = { id: layerId, attrName: 'BaseLayer' };
      conns.push([layerId, stackId]);
      return layerId;
    };
    for (const m of childrenNamed(take, 'Model')) {
      const modelName = tokensOf(m)[0];
      if (!ids.has(modelName) || ids.get(modelName) === 0) continue;
      const modelId = ids.get(modelName);
      if (!(modelId in O.Model)) continue;
      const transform = childrenNamed(m, 'Channel').find(c => tokensOf(c)[0] === 'Transform');
      if (!transform) continue;
      for (const ch of childrenNamed(transform, 'Channel')) {
        const attr = tokensOf(ch)[0];
        if (!CHANNEL_PROP[attr]) continue;
        const curves = [];
        for (const ax of childrenNamed(ch, 'Channel')) {
          const axis = tokensOf(ax)[0];
          if (axis !== 'X' && axis !== 'Y' && axis !== 'Z') continue;
          const keyNode = child(ax, 'Key');
          if (!keyNode) continue;
          const count = tokensOf(child(ax, 'KeyCount'))[0];
          const keys = parseKeys(tokensOf(keyNode), typeof count === 'number' ? count : null);
          if (typeof count === 'number' && keys.times.length !== count) {
            warnings.push('关键帧数与 KeyCount 不一致：' + afterColons(modelName) + ' ' + attr + axis + '（' + keys.times.length + ' / ' + count + '）');
          }
          if (keys.times.length) curves.push([axis, keys]);
        }
        if (!curves.length) continue;
        const layer = ensureLayer();
        const cnId = newId();
        O.AnimationCurveNode[cnId] = { id: cnId, attrName: attr };
        conns.push([cnId, layer]);
        conns.push([cnId, modelId, CHANNEL_PROP[attr]]);
        for (const [axis, keys] of curves) {
          const cid = newId();
          O.AnimationCurve[cid] = { id: cid, KeyTime: { a: keys.times }, KeyValueFloat: { a: keys.values } };
          conns.push([cid, cnId, 'd|' + axis]);
        }
      }
    }
  }
}
