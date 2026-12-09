/**
 * 预制体层级（纯函数，无依赖，Node 可测）：GameObject / Transform 树 + 组件，支持嵌套预制体。
 *
 *   - 嵌套的 PrefabInstance：读取源预制体（调用方同步提供文本），套用 m_Modifications（属性路径覆盖，
 *     包括 Transform 的位置 / 旋转 / 缩放、GameObject 的名字 / 激活状态、任意组件字段与对象引用）和
 *     m_RemovedComponents，再挂到 m_TransformParent 下
 *   - stripped 对象按 (m_PrefabInstance, m_CorrespondingSourceObject) 找到实例中的对应对象，
 *     外层预制体给实例新增的子物体 / 组件因此能挂到正确的位置
 *   - 更深层的实例对象按 Unity 的规则用 (实例 fileID XOR 源 fileID) & 0x7FFFFFFFFFFFFFFF 作为外层 fileID
 * 组件数据（unityyaml 解析的对象树）每次实例化都会复制一份，覆盖不会影响其它实例。
 */

import { parseUnityDocuments, scalar } from './unityyaml.js';

const MASK63 = (1n << 63n) - 1n;

/** 嵌套预制体中对象在外层的 fileID */
export function nestedFileId(instanceId, sourceId) {
  try {
    const a = BigInt.asUintN(64, BigInt(instanceId));
    const b = BigInt.asUintN(64, BigInt(sourceId));
    return ((a ^ b) & MASK63).toString();
  } catch {
    return instanceId + '^' + sourceId;
  }
}

const id = v => (v && v.fileID != null ? String(v.fileID) : '0');
const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/**
 * 按 Unity 的属性路径写入值，例如 "InitialModule.startSize.scalar"、"m_Materials.Array.data[0]"、
 * "EmissionModule.m_Bursts.Array.size"。
 * @param {object} root 组件数据
 * @param {string} path
 * @param {string|number} value 文本值（对象引用时为空）
 * @param {object|null} ref objectReference
 */
export function setPropertyPath(root, path, value, ref) {
  if (!root || !path) return false;
  const parts = String(path).split('.');
  let parent = null;
  let key = null;
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p === 'Array' && i + 1 < parts.length) {
      const nx = parts[++i];
      if (!Array.isArray(cur)) {
        cur = [];
        if (parent) parent[key] = cur;
        else return false;
      }
      if (nx === 'size') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0 || n > 100000) return false;
        const fill = cur.length && cur[0] && typeof cur[0] === 'object' && 'fileID' in cur[0] ? () => ({ fileID: 0 }) : () => null;
        if (n < cur.length) cur.length = n;
        else while (cur.length < n) cur.push(cur.length ? structuredCloneSafe(cur[cur.length - 1]) : fill());
        return true;
      }
      const m = nx.match(/^data\[(\d+)\]$/);
      if (!m) return false;
      parent = cur;
      key = Number(m[1]);
    } else {
      if (cur == null || typeof cur !== 'object') return false;
      parent = cur;
      key = p;
    }
    if (i === parts.length - 1) break;
    let next = parent[key];
    if (next == null || typeof next !== 'object') {
      next = parts[i + 1] === 'Array' ? [] : {};
      parent[key] = next;
    }
    cur = next;
  }
  if (parent == null || key == null) return false;
  const old = parent[key];
  if (ref && id(ref) !== '0') parent[key] = { fileID: ref.fileID, guid: ref.guid, type: ref.type };
  else if (old && typeof old === 'object' && 'fileID' in old) parent[key] = { fileID: 0 };
  else parent[key] = scalar(String(value == null ? '' : value));
  return true;
}

function structuredCloneSafe(v) {
  if (v == null || typeof v !== 'object') return v;
  return JSON.parse(JSON.stringify(v));
}

function cloneData(v) {
  // 解析结果只含普通对象 / 数组 / 数字（含 Infinity）/ 字符串
  if (typeof structuredClone === 'function') return structuredClone(v);
  return structuredCloneSafe(v);
}

/**
 * @typedef {object} PNode
 * @property {string} name
 * @property {boolean} active
 * @property {number[]} pos 局部位置（Unity 坐标）
 * @property {number[]} rot 局部旋转四元数 [x,y,z,w]
 * @property {number[]} scale
 * @property {PNode|null} parent
 * @property {PNode[]} children
 * @property {PComp[]} components
 * @property {string} key 在整个层级中唯一的标识（外层 fileID 路径）
 */
/**
 * @typedef {object} PComp
 * @property {number} classId
 * @property {string} type
 * @property {object} data
 * @property {PNode} node
 * @property {string} key 唯一标识（用于组件之间的引用，如子发射器）
 * @property {Map<string,PComp>} scope 同一个预制体文件内 fileID → 组件（解析引用用）
 */

const docCache = new WeakMap();

/**
 * 构建预制体层级。
 * @param {string} text 预制体 YAML
 * @param {(guid:string)=>string|null} getText 按 guid 取嵌套源预制体的文本（同步；取不到返回 null）
 * @param {{maxDepth?:number}} [opts]
 * @returns {{roots:PNode[], nodes:PNode[], components:PComp[], warnings:string[], instances:number}}
 */
export function buildPrefabTree(text, getText, opts = {}) {
  const warnings = [];
  const maxDepth = opts.maxDepth ?? 8;
  const parsed = new Map(); // guid → docs
  let instances = 0;
  const allNodes = [];
  const allComps = [];

  function docsFor(guid, srcText) {
    if (guid && parsed.has(guid)) return parsed.get(guid);
    const docs = parseUnityDocuments(srcText);
    if (guid) parsed.set(guid, docs);
    return docs;
  }

  /**
   * 实例化一个预制体文件。
   * @returns {{objects:Map<string,object>, roots:PNode[]}} objects：该文件 fileID → 节点或组件
   */
  function instantiate(docs, depth, keyPrefix, stack) {
    const objects = new Map();
    const instanceMaps = new Map(); // PrefabInstance fileId → 源文件的 objects
    const instanceRoots = []; // [{roots, parentTr}]
    // 1) 嵌套实例
    for (const d of docs) {
      if (d.classId !== 1001 || d.stripped) continue;
      const data = d.data;
      const src = data.m_SourcePrefab || data.m_ParentPrefab;
      const guid = src && src.guid ? String(src.guid).toLowerCase() : null;
      if (!guid || id(src) === '0') continue;
      if (depth >= maxDepth || stack.includes(guid)) { warnings.push('嵌套预制体层数过深或循环引用（' + guid + '）'); continue; }
      const srcText = getText(guid);
      if (srcText == null) { warnings.push('嵌套的源预制体不在包内（guid ' + guid + '）'); continue; }
      instances++;
      const inst = instantiate(docsFor(guid, srcText), depth + 1, keyPrefix + d.fileId + '/', stack.concat(guid));
      const mod = data.m_Modification || {};
      // 移除的组件
      for (const r of Array.isArray(mod.m_RemovedComponents) ? mod.m_RemovedComponents : []) {
        const c = inst.objects.get(id(r));
        if (c && c.classId != null) c.removed = true;
      }
      for (const r of Array.isArray(mod.m_RemovedGameObjects) ? mod.m_RemovedGameObjects : []) {
        const n = inst.objects.get(id(r));
        if (n && n.children) n.removed = true;
      }
      // 属性覆盖
      for (const m of Array.isArray(mod.m_Modifications) ? mod.m_Modifications : []) {
        const target = inst.objects.get(id(m.target));
        if (!target) continue;
        applyModification(target, String(m.propertyPath || ''), m.value, m.objectReference);
      }
      instanceMaps.set(d.fileId, inst.objects);
      // 实例对象在外层文件中的 fileID
      for (const [sid, obj] of inst.objects) {
        const outer = nestedFileId(d.fileId, sid);
        if (!objects.has(outer)) objects.set(outer, obj);
      }
      instanceRoots.push({ roots: inst.roots, parentTr: id(mod.m_TransformParent) });
    }
    // 2) stripped 对象 → 实例中的对象
    for (const d of docs) {
      if (!d.stripped) continue;
      const inst = instanceMaps.get(id(d.data.m_PrefabInstance));
      const obj = inst && inst.get(id(d.data.m_CorrespondingSourceObject));
      if (obj) objects.set(d.fileId, obj);
    }
    // 3) 本文件的 GameObject / Transform
    const own = [];
    const fathers = [];
    for (const d of docs) {
      if (d.stripped) continue;
      if (d.classId === 1) {
        let node = objects.get(d.fileId);
        if (!node) {
          node = { name: '', active: true, pos: [0, 0, 0], rot: [0, 0, 0, 1], scale: [1, 1, 1], parent: null, children: [], components: [], key: keyPrefix + d.fileId };
          objects.set(d.fileId, node);
          allNodes.push(node);
        }
        node.name = String(d.data.m_Name ?? '');
        node.active = num(d.data.m_IsActive, 1) !== 0;
      }
    }
    for (const d of docs) {
      if (d.stripped || (d.classId !== 4 && d.classId !== 224)) continue;
      const data = d.data;
      const go = id(data.m_GameObject);
      let node = objects.get(go);
      if (!node) {
        node = { name: '', active: true, pos: [0, 0, 0], rot: [0, 0, 0, 1], scale: [1, 1, 1], parent: null, children: [], components: [], key: keyPrefix + go };
        objects.set(go, node);
        allNodes.push(node);
      }
      const p = data.m_LocalPosition || {};
      const r = data.m_LocalRotation || {};
      const s = data.m_LocalScale || {};
      node.pos = [num(p.x, 0), num(p.y, 0), num(p.z, 0)];
      node.rot = [num(r.x, 0), num(r.y, 0), num(r.z, 0), num(r.w, 1)];
      node.scale = [num(s.x, 1), num(s.y, 1), num(s.z, 1)];
      node.transformId = keyPrefix + d.fileId;
      objects.set(d.fileId, node);
      own.push(node);
      fathers.push([node, id(data.m_Father)]);
    }
    // 4) 组件（含挂在 stripped GameObject 上、由外层新增的组件）
    const scope = new Map();
    for (const d of docs) {
      if (d.stripped || d.classId === 1 || d.classId === 4 || d.classId === 224 || d.classId === 1001) continue;
      const node = objects.get(id(d.data.m_GameObject));
      if (!node) continue;
      const comp = { classId: d.classId, type: d.type, data: cloneData(d.data), node, key: keyPrefix + d.fileId, fileId: d.fileId, scope, removed: false };
      node.components.push(comp);
      objects.set(d.fileId, comp);
      scope.set(d.fileId, comp);
      allComps.push(comp);
    }
    // 组件引用（例如子发射器）在本文件内按 fileID 解析；嵌套实例的组件也加入 scope（按外层 fileID）
    for (const [k, obj] of objects) if (obj && obj.classId != null && !scope.has(k)) scope.set(k, obj);
    // 5) 父子关系
    const link = (child, parent) => {
      if (!parent || parent === child || child.parent === parent) return;
      if (child.parent) child.parent.children = child.parent.children.filter(c => c !== child);
      child.parent = parent;
      parent.children.push(child);
    };
    for (const [node, father] of fathers) {
      if (father === '0') continue;
      const p = objects.get(father);
      if (p && p.children) link(node, p);
    }
    for (const ir of instanceRoots) {
      if (ir.parentTr === '0') continue;
      const p = objects.get(ir.parentTr);
      if (p && p.children) for (const r of ir.roots) link(r, p);
    }
    const roots = [];
    for (const n of own) if (!n.parent && !roots.includes(n)) roots.push(n);
    for (const ir of instanceRoots) for (const r of ir.roots) if (!r.parent && !roots.includes(r)) roots.push(r);
    return { objects, roots };
  }

  function applyModification(target, path, value, ref) {
    if (target.classId != null) {
      // 组件
      if (path === 'm_Enabled') { target.data.m_Enabled = Number(value) || 0; return; }
      setPropertyPath(target.data, path, value, ref);
      return;
    }
    // 节点（GameObject 或 Transform 的属性都落在同一个节点上）
    const n = Number(value);
    const m = path.match(/^m_Local(Position|Rotation|Scale)\.([xyzw])$/);
    if (m) {
      if (!Number.isFinite(n)) return;
      const arr = m[1] === 'Position' ? target.pos : m[1] === 'Rotation' ? target.rot : target.scale;
      const i = 'xyzw'.indexOf(m[2]);
      if (i < arr.length) arr[i] = n;
      return;
    }
    if (path === 'm_Name') target.name = String(value ?? '');
    else if (path === 'm_IsActive') target.active = n !== 0;
  }

  const docs = parseUnityDocuments(text || '');
  const top = instantiate(docs, 0, '', []);
  // 去掉被移除的组件 / 物体
  const removedNodes = new Set(allNodes.filter(n => n.removed));
  for (const n of allNodes) n.components = n.components.filter(c => !c.removed);
  for (const n of allNodes) n.children = n.children.filter(c => !removedNodes.has(c));
  const nodes = allNodes.filter(n => !removedNodes.has(n) && !hasRemovedAncestor(n, removedNodes));
  return {
    roots: top.roots.filter(r => !removedNodes.has(r)),
    nodes,
    components: allComps.filter(c => !c.removed && nodes.includes(c.node)),
    warnings,
    instances,
  };
}

function hasRemovedAncestor(n, removed) {
  for (let p = n.parent; p; p = p.parent) if (removed.has(p)) return true;
  return false;
}

/** 节点在层级中是否激活（自身和所有祖先都激活） */
export function activeInHierarchy(node) {
  for (let n = node; n; n = n.parent) if (!n.active) return false;
  return true;
}

/** 节点路径（根/子/孙），用于显示 */
export function nodePath(node) {
  const parts = [];
  for (let n = node; n; n = n.parent) parts.unshift(n.name || '?');
  return parts.join('/');
}

/** 列出预制体（及其嵌套实例）引用的全部源预制体 guid（用于预先读取文本） */
export function nestedPrefabGuids(text) {
  const out = new Set();
  const re = /m_SourcePrefab:\s*\{fileID:\s*-?\d+,\s*guid:\s*([0-9a-fA-F]{32})/g;
  let m;
  while ((m = re.exec(text || ''))) out.add(m[1].toLowerCase());
  const re2 = /m_ParentPrefab:\s*\{fileID:\s*-?\d+,\s*guid:\s*([0-9a-fA-F]{32})/g;
  while ((m = re2.exec(text || ''))) out.add(m[1].toLowerCase());
  return [...out];
}
