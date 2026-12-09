/**
 * FBX 解析与动画片段处理（依赖 three.js）。
 *
 * - 解析时绝不发起网络请求：FBX 里记录的贴图路径（常是作者电脑上的绝对路径）一律交给一个
 *   “什么都不加载”的占位处理器；真实材质由 Unity 的 .mat 决定。
 * - 构建时给 FBXLoader 打了三个小补丁（见 build.mjs 的 patchFbxLoader）：
 *     1) 生成动画之前调用 FBXLoader.beforeAnimations(sceneGraph)，在这里给重名节点加后缀；
 *     2) 动画轨道使用场景节点的（去重后）名字，而不是 FBX 原始名字；
 *     3) 在 geometry.userData.fbxControlPoints 记录 FBX 控制点数（模型信息的“顶点”）。
 *   前两个让同名节点（例如本包中骨骼 RigPelvis 与辅助物体 RigPelvis 同名）的轨道不会互相覆盖。
 * - 动画文件与模型文件之间按“节点路径 + 子节点签名”重新绑定轨道（retarget）。
 */

import * as THREE from 'three';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { fbx6ToTree } from './fbx6.js';

/* ------------------------------------------------------------------ */
/* 节点去重与结构签名                                                  */
/* ------------------------------------------------------------------ */

/**
 * 给场景图中的重名节点加后缀（"__2" "__3" …），并记录原名、路径与子节点签名。
 * 由补丁后的 FBXLoader 在生成动画轨道前调用。
 */
export function uniquifyNodeNames(root) {
  const all = [];
  root.traverse(o => {
    o.userData.upvOrigName = o.name;
    all.push(o);
  });
  // 路径与签名基于原始名字，先全部算好再改名
  for (const o of all) {
    const path = [];
    let p = o;
    while (p && p !== root) { path.unshift(p.userData.upvOrigName); p = p.parent; }
    o.userData.upvPath = path.join('/');
    o.userData.upvSig = o.children.map(c => c.userData.upvOrigName).sort().join(',');
  }
  const byName = new Map();
  for (const o of all) {
    if (o === root || !o.name) continue;
    if (!byName.has(o.name)) byName.set(o.name, []);
    byName.get(o.name).push(o);
  }
  const used = new Set(all.map(o => o.name));
  for (const [name, nodes] of byName) {
    if (nodes.length < 2) continue;
    // 骨骼优先保留原名（蒙皮真正使用的节点），其余按遍历顺序加后缀
    nodes.sort((a, b) => (b.isBone ? 1 : 0) - (a.isBone ? 1 : 0));
    for (let i = 1; i < nodes.length; i++) {
      let k = i + 1;
      let nn = name + '__' + k;
      while (used.has(nn)) nn = name + '__' + (++k);
      used.add(nn);
      nodes[i].name = nn;
    }
  }
}

FBXLoader.beforeAnimations = uniquifyNodeNames;
// ASCII FBX 6.x（3ds Max 等导出的旧格式动作包）先转换成 FBXTree，见 fbx6.js 与构建补丁 4
FBXLoader.parseLegacyText = (text) => {
  const tree = fbx6ToTree(text);
  for (const w of tree.upvLegacy.warnings.slice(0, 20)) console.warn(w);
  return tree;
};

function nodeKey(o) {
  return o.userData.upvPath + '|' + o.userData.upvSig;
}

/** 为模型建立 结构键 → 节点 的查找表（用于动画重新绑定） */
export function buildBindingIndex(root) {
  const byKey = new Map();
  const byPath = new Map();
  const byOrig = new Map();
  root.traverse(o => {
    if (o === root || o.userData.upvPath === undefined) return;
    const k = nodeKey(o);
    if (!byKey.has(k)) byKey.set(k, o);
    const p = o.userData.upvPath;
    if (!byPath.has(p)) byPath.set(p, []);
    byPath.get(p).push(o);
    const n = o.userData.upvOrigName;
    if (!byOrig.has(n)) byOrig.set(n, []);
    byOrig.get(n).push(o);
  });
  return { byKey, byPath, byOrig };
}

/* ------------------------------------------------------------------ */
/* 解析                                                                */
/* ------------------------------------------------------------------ */

/** 不加载任何东西的贴图处理器：FBX 内的外部贴图路径一律忽略 */
const nullTextureLoader = {
  path: '',
  setPath(p) { this.path = p; return this; },
  setCrossOrigin() { return this; },
  load() { return new THREE.Texture(); },
};

function makeManager() {
  const manager = new THREE.LoadingManager();
  manager.addHandler(/.*/, nullTextureLoader);
  // 双保险：即使有地方绕过了 handler，也把 URL 改成内存中的空图，绝不访问网络/磁盘
  manager.setURLModifier(() => 'data:image/gif;base64,R0lGODlhAQABAAAAACw=');
  return manager;
}

/**
 * 解析 FBX。
 * @param {ArrayBuffer} buffer
 * @returns {THREE.Group}
 */
export function parseFbx(buffer) {
  const loader = new FBXLoader(makeManager());
  const origWarn = console.warn;
  const warnings = [];
  console.warn = (...a) => { warnings.push(a.join(' ')); };
  let group;
  try {
    group = loader.parse(buffer, '');
  } finally {
    console.warn = origWarn;
  }
  group.userData.upvWarnings = warnings;
  // 丢掉 FBXLoader 生成的占位材质与贴图（实际材质来自 Unity .mat）
  group.traverse(o => {
    if (o.isMesh) {
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      o.userData.fbxMaterialNames = mats.map(m => (m && m.name) || '');
    }
  });
  return group;
}

/** 释放对象树中的几何体、材质与贴图 */
export function disposeObject(root, { keepMaterials = false } = {}) {
  if (!root) return;
  root.traverse(o => {
    if (o.geometry) o.geometry.dispose();
    if (!keepMaterials && o.material) {
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) disposeMaterial(m);
    }
    if (o.skeleton && o.skeleton.boneTexture) o.skeleton.dispose();
  });
}

export function disposeMaterial(m) {
  if (!m) return;
  m.userData.disposed = true;
  for (const k of Object.keys(m)) {
    const v = m[k];
    if (v && v.isTexture) v.dispose();
  }
  m.dispose();
}

/**
 * 几何体顶点计数（结果缓存在 geometry.userData 上）：
 * count = 顶点缓冲区长度；positions = 不同位置数；welded = 全部属性都相同才算同一个顶点的去重数；
 * vertices = FBX 控制点数（构建补丁记录在 userData.fbxControlPoints，没有时用 positions）。
 */
export function geometryCounts(g) {
  const cached = g.userData && g.userData.upvCounts;
  if (cached) return cached;
  const pos = g.attributes.position;
  const count = pos ? pos.count : 0;
  const triangles = Math.floor((g.index ? g.index.count : count) / 3);
  const others = Object.keys(g.attributes).filter(k => k !== 'position').map(k => g.attributes[k]).filter(a => a && a.count === count);
  const posKeys = new Set();
  const allKeys = new Set();
  for (let i = 0; i < count; i++) {
    const pk = pos.getX(i) + ',' + pos.getY(i) + ',' + pos.getZ(i);
    posKeys.add(pk);
    let k = pk;
    for (const a of others) for (let j = 0; j < a.itemSize; j++) k += ',' + a.getComponent(i, j);
    allKeys.add(k);
  }
  const cp = g.userData && g.userData.fbxControlPoints;
  const res = { count, triangles, positions: posKeys.size, welded: allKeys.size, vertices: cp > 0 ? cp : posKeys.size };
  if (g.userData) g.userData.upvCounts = res;
  return res;
}

/* ------------------------------------------------------------------ */
/* 骨架小人                                                            */
/* ------------------------------------------------------------------ */

/** 不画的辅助节点：IK 目标、Biped 脚步、骨骼末端标记以外的控制器 */
const HELPER_NODE = /(^|[_\s])ik([_\s]|$)|^ik[A-Z_]|footsteps/i;

/**
 * 为只有骨骼、没有网格的模型（“骨骼动画”文件）生成可见的骨架：每根骨骼一个菱形锥（父关节 → 子关节）
 * 加关节小块，作为蒙皮网格绑定到原骨骼上，随动画运动；取景、包围盒、阴影都按普通蒙皮网格处理。
 * 网格加到 root 下，userData.upvFigure = true（统计信息与材质分配会跳过它）。
 * @param {THREE.Object3D} root FBX 场景根
 * @returns {THREE.SkinnedMesh|null} 节点少于 2 个时返回 null
 */
export function buildSkeletonFigure(root) {
  root.updateWorldMatrix(true, true);
  let nodes = [];
  root.traverse(o => { if (o.isBone) nodes.push(o); });
  if (nodes.length < 2) {
    // 骨架由普通节点（Null）组成：用全部变换节点
    nodes = [];
    root.traverse(o => { if (o !== root && !o.isMesh && !o.isCamera && !o.isLight) nodes.push(o); });
  }
  if (nodes.length < 2) return null;
  const index = new Map(nodes.map((b, i) => [b, i]));
  const toRoot = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const pos = nodes.map(b => new THREE.Vector3().setFromMatrixPosition(b.matrixWorld).applyMatrix4(toRoot));
  const box = new THREE.Box3().setFromPoints(pos);
  const size = box.getSize(new THREE.Vector3()).length() || 1;
  const helper = b => HELPER_NODE.test(b.userData.upvOrigName || b.name);

  const P = [];
  const N = [];
  const SI = [];
  const SW = [];
  const tri = (a, b, c, bone) => {
    const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).normalize();
    for (const v of [a, b, c]) {
      P.push(v.x, v.y, v.z);
      N.push(n.x, n.y, n.z);
      SI.push(bone, 0, 0, 0);
      SW.push(1, 0, 0, 0);
    }
  };
  // 菱形锥：从 a 到 b，最宽处在 15% 位置
  const spike = (a, b, width, bone) => {
    const dir = new THREE.Vector3().subVectors(b, a);
    const len = dir.length();
    dir.normalize();
    const up = Math.abs(dir.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const u = new THREE.Vector3().crossVectors(dir, up).normalize().multiplyScalar(width);
    const v = new THREE.Vector3().crossVectors(dir, u).normalize().multiplyScalar(width);
    const c = a.clone().addScaledVector(dir, len * 0.15);
    const ring = [c.clone().add(u), c.clone().add(v), c.clone().sub(u), c.clone().sub(v)];
    for (let i = 0; i < 4; i++) {
      const r0 = ring[i];
      const r1 = ring[(i + 1) % 4];
      tri(a, r1, r0, bone);
      tri(r0, r1, b, bone);
    }
  };
  // 关节：小八面体
  const joint = (c, r, bone) => {
    const ax = [new THREE.Vector3(r, 0, 0), new THREE.Vector3(0, r, 0), new THREE.Vector3(0, 0, r)];
    for (let sx = -1; sx <= 1; sx += 2) for (let sy = -1; sy <= 1; sy += 2) for (let sz = -1; sz <= 1; sz += 2) {
      const a = c.clone().addScaledVector(ax[0], sx);
      const b = c.clone().addScaledVector(ax[1], sy);
      const d = c.clone().addScaledVector(ax[2], sz);
      if (sx * sy * sz > 0) tri(a, b, d, bone);
      else tri(a, d, b, bone);
    }
  };

  const jointR = size * 0.006;
  const drawn = new Set();
  nodes.forEach((b, i) => {
    const pi = index.get(b.parent);
    if (pi === undefined || helper(b) || helper(b.parent)) return;
    const len = pos[i].distanceTo(pos[pi]);
    if (len < size * 1e-3) return;
    // 顶层骨骼（如 UE 骨架的 root，在脚下）到骨盆的连线不是解剖结构，太长时不画
    if (index.get(b.parent.parent) === undefined && len > size * 0.3) return;
    spike(pos[pi], pos[i], Math.min(len * 0.1, size * 0.015), pi);
    drawn.add(pi);
    drawn.add(i);
  });
  for (const i of drawn) joint(pos[i], jointR, i);
  if (!P.length) return null;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(SI, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(SW, 4));
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  const mat = new THREE.MeshStandardMaterial({ color: 0xb9c6d3, roughness: 0.55, metalness: 0.05, flatShading: true });
  mat.name = 'upv-skeleton-figure';
  const mesh = new THREE.SkinnedMesh(geo, mat);
  mesh.name = 'upv-skeleton-figure';
  mesh.userData.upvFigure = true;
  root.add(mesh); // 网格局部空间 = root 局部空间（顶点就是按 root 空间算的）
  root.updateWorldMatrix(true, true);
  mesh.bind(new THREE.Skeleton(nodes), mesh.matrixWorld);
  return mesh;
}

/* ------------------------------------------------------------------ */
/* 动画片段                                                            */
/* ------------------------------------------------------------------ */

/**
 * 从动画 FBX 中提取原始 take，并记录每条轨道的结构键（之后可绑定到任意同骨架模型）。
 * @returns {{name:string, duration:number, clip:THREE.AnimationClip, keys:string[], paths:string[], origNames:string[]}[]}
 */
export function extractTakes(group) {
  const byName = new Map();
  group.traverse(o => { byName.set(o.name, o); });
  const takes = [];
  for (const clip of group.animations || []) {
    const keys = [];
    const paths = [];
    const origNames = [];
    for (const t of clip.tracks) {
      const parsed = THREE.PropertyBinding.parseTrackName(t.name);
      const node = byName.get(parsed.nodeName);
      keys.push(node ? nodeKey(node) : '');
      paths.push(node ? node.userData.upvPath : '');
      origNames.push(node ? node.userData.upvOrigName : parsed.nodeName);
    }
    takes.push({ name: clip.name, duration: clip.duration, clip, keys, paths, origNames });
  }
  return takes;
}

/**
 * 把 take 的轨道重新命名为目标模型中对应节点的名字。
 * @returns {{clip:THREE.AnimationClip, bound:number, total:number}}
 */
export function retargetTake(take, index) {
  const tracks = [];
  let bound = 0;
  take.clip.tracks.forEach((t, i) => {
    const parsed = THREE.PropertyBinding.parseTrackName(t.name);
    let target = index.byKey.get(take.keys[i]);
    if (!target) {
      const cands = index.byPath.get(take.paths[i]);
      if (cands && cands.length === 1) target = cands[0];
    }
    if (!target) {
      const cands = index.byOrig.get(take.origNames[i]);
      if (cands && cands.length === 1) target = cands[0];
    }
    if (!target) return; // 目标模型中不存在的节点：丢弃该轨道
    bound++;
    const nt = t.clone();
    nt.name = target.name + '.' + parsed.propertyName + (parsed.propertyIndex !== undefined ? '[' + parsed.propertyIndex + ']' : '');
    tracks.push(nt);
  });
  return { clip: new THREE.AnimationClip(take.name, take.duration, tracks), bound, total: take.clip.tracks.length };
}

/**
 * 截取 [t0, t1] 区间（秒）为新片段，并把起点移到 0。
 * 与 AnimationUtils.subclip 不同：包含终点帧，且在区间端点插值采样，适配关键帧不对齐的情况。
 */
export function subclip(clip, name, t0, t1) {
  const eps = 1e-4;
  const tracks = [];
  for (const track of clip.tracks) {
    const vs = track.getValueSize();
    const interp = track.createInterpolant();
    const times = [];
    const values = [];
    const sample = (t) => {
      const v = interp.evaluate(t);
      times.push(t - t0);
      for (let k = 0; k < vs; k++) values.push(v[k]);
    };
    sample(t0);
    const tt = track.times;
    for (let i = 0; i < tt.length; i++) {
      const t = tt[i];
      if (t > t0 + eps && t < t1 - eps) {
        times.push(t - t0);
        for (let k = 0; k < vs; k++) values.push(track.values[i * vs + k]);
      }
    }
    if (t1 > t0 + eps) sample(t1);
    const Ctor = track.constructor;
    const nt = new Ctor(track.name, times, values);
    if (track.getInterpolation() !== nt.getInterpolation()) nt.setInterpolation(track.getInterpolation());
    tracks.push(nt);
  }
  return new THREE.AnimationClip(name, Math.max(t1 - t0, 1e-3), tracks);
}

/**
 * 找出根运动所在的位置轨道：骨架链上层级最浅、且首尾帧之间水平净位移明显的 position 轨道。
 * 只看净位移（而不是摆动幅度），原地动作里的左右摇摆、攻击前冲后收回都不会被误判。
 * 本包中最小的根运动（巨龙横移）约为模型对角线的 6%，原地循环片段的净位移接近 0，阈值取 2%。
 * @param {THREE.AnimationClip} clip 已绑定到 model 的片段
 * @param {THREE.Object3D} model 动画根（mixer root）
 * @param {number} [threshold] 净位移至少为模型对角线长度（模型空间）的多少倍
 * @returns {{trackIndex:number, node:THREE.Object3D, net:number, ratio:number}|null}
 */
export function findRootMotionTrack(clip, model, threshold = 0.02) {
  let best = null;
  let bestDepth = Infinity;
  // 包围盒是世界坐标（含 Unity 导入缩放，如 0.01），轨道位移是模型空间（FBX 原始单位），
  // 所以要除以模型自身的世界缩放，两者才可比
  model.updateWorldMatrix(true, true);
  const ws = new THREE.Vector3().setFromMatrixScale(model.matrixWorld);
  const worldScale = Math.max(ws.x, ws.y, ws.z) || 1;
  const size = (new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3()).length() / worldScale) || 1;
  // 只在“骨架链”上找：蒙皮骨骼及其祖先（避免误把辅助物体 / Gizmo 的位移当成根运动）
  const skeletal = new Set();
  model.traverse(o => {
    if (o.isSkinnedMesh && o.skeleton) {
      for (const b of o.skeleton.bones) for (let p = b; p && p !== model; p = p.parent) skeletal.add(p);
    }
  });
  clip.tracks.forEach((t, i) => {
    const parsed = THREE.PropertyBinding.parseTrackName(t.name);
    if (parsed.propertyName !== 'position' || t.times.length < 2) return;
    const node = THREE.PropertyBinding.findNode(model, parsed.nodeName);
    if (!node) return;
    if (skeletal.size && !skeletal.has(node)) return;
    // 在模型空间中计算首尾帧的水平净位移
    const m = parentToModel(node, model);
    const a = new THREE.Vector3().fromArray(t.values, 0).applyMatrix4(m);
    const b = new THREE.Vector3().fromArray(t.values, (t.times.length - 1) * 3).applyMatrix4(m);
    const net = Math.hypot(b.x - a.x, b.z - a.z);
    if (net < size * threshold) return;
    let depth = 0;
    for (let p = node; p && p !== model; p = p.parent) depth++;
    if (depth < bestDepth) { bestDepth = depth; best = { trackIndex: i, node, net, ratio: net / size }; }
  });
  return best;
}

/** 节点父空间 → 模型（mixer root）空间的矩阵（按当前姿态计算） */
function parentToModel(node, model) {
  model.updateWorldMatrix(true, true);
  const inv = new THREE.Matrix4().copy(model.matrixWorld).invert();
  const parentWorld = node.parent ? node.parent.matrixWorld : new THREE.Matrix4();
  return inv.multiply(parentWorld);
}

/**
 * 生成“原地播放”版本：在模型空间中去掉根骨骼 X/Z 方向的线性漂移（首帧→末帧的净位移按时间均匀扣除），
 * 保留上下起伏和原地摆动，循环衔接处也不会跳变。
 * @returns {{clip:THREE.AnimationClip, stripped:boolean, node?:string, net?:number, ratio?:number}}
 */
export function makeInPlace(clip, model) {
  const found = findRootMotionTrack(clip, model);
  if (!found) return { clip, stripped: false };
  const tracks = clip.tracks.slice();
  const src = tracks[found.trackIndex];
  const m = parentToModel(found.node, model);
  const mi = m.clone().invert();
  const values = src.values.slice();
  const times = src.times;
  const n = times.length;
  const v = new THREE.Vector3();
  const first = new THREE.Vector3().fromArray(values, 0).applyMatrix4(m);
  const last = new THREE.Vector3().fromArray(values, (n - 1) * 3).applyMatrix4(m);
  const t0 = times[0];
  const span = Math.max(times[n - 1] - t0, 1e-6);
  for (let k = 0; k < n; k++) {
    const f = (times[k] - t0) / span;
    v.fromArray(values, k * 3).applyMatrix4(m);
    v.x -= (last.x - first.x) * f;
    v.z -= (last.z - first.z) * f;
    v.applyMatrix4(mi).toArray(values, k * 3);
  }
  tracks[found.trackIndex] = new THREE.VectorKeyframeTrack(src.name, times.slice(), values);
  return { clip: new THREE.AnimationClip(clip.name, clip.duration, tracks), stripped: true, node: found.node.name, net: found.net, ratio: found.ratio };
}
