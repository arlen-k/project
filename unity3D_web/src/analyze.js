/**
 * 资源关系分析（纯函数）：把 FBX、动画 FBX、预制体、材质组织成“模型合集”（例如一个生物的
 * 基础模型 + 颜色变体预制体 + 动画片段 + 特效预制体）。不依赖具体资源包的命名，只依赖 Unity 惯例：
 *   - 动画文件命名为 "<模型名>@<片段名>.fbx"（比较时忽略大小写、空格、连字符、下划线）
 *   - 预制体的 SkinnedMeshRenderer / MeshFilter 引用了基础 FBX 的 guid
 * 名字对不上的动画文件（动作包常见：Idle.fbx、S_Attack1.fbx、"M_Big_Sword@Run.FBX" 但没有 M_Big_Sword 模型）
 * 按骨骼名匹配到同一套骨架的模型上（需要 fbxscan.js 的扫描结果）。
 */

import { meshRenderers, effectRenderers } from './unity.js';
import { fbxRole, skeletonMatch } from './fbxscan.js';

/** 规范化名称用于比较 */
export function normName(s) {
  return String(s || '').toLowerCase().replace(/[\s_\-.]+/g, '');
}

/** 去掉扩展名的文件名 */
export function stem(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(0, i) : name;
}

/** 动画 FBX 的模型前缀与片段名："Forest Bunny@Idle.FBX" → ["Forest Bunny", "Idle"] */
export function splitAnimName(name) {
  const s = stem(name);
  const i = s.indexOf('@');
  if (i < 0) return [s, ''];
  return [s.slice(0, i), s.slice(i + 1)];
}

const MODEL_DIRS = new Set(['fbx', 'fbxs', 'model', 'models', 'mesh', 'meshes', 'animation', 'animations', 'anim', 'anims', 'character', 'characters']);

/** 资源所属的“合集文件夹”：若父文件夹叫 FBX / Models 之类，则取上一级 */
export function groupFolderOf(asset) {
  const parts = asset.dir ? asset.dir.split('/') : [];
  if (parts.length && MODEL_DIRS.has(parts[parts.length - 1].toLowerCase())) parts.pop();
  return parts.join('/');
}

function commonPrefixLen(a, b) {
  const pa = a.split('/');
  const pb = b.split('/');
  let n = 0;
  while (n < pa.length && n < pb.length && pa[n] === pb[n]) n++;
  return n;
}

/** 变体按钮的短标签："Forest Wolf - Grey" + 合集 "Forest Wolf" → "Grey" */
export function variantLabel(prefabName, groupName, baseName) {
  const s = stem(prefabName);
  for (const prefix of [groupName, baseName]) {
    if (!prefix) continue;
    const np = normName(prefix);
    // 逐字符匹配规范化前缀
    let acc = '';
    for (let i = 0; i < s.length; i++) {
      acc = normName(s.slice(0, i + 1));
      if (acc === np) {
        const rest = s.slice(i + 1).replace(/^[\s_\-.]+/, '');
        if (rest) return rest;
        break;
      }
      if (acc.length > np.length) break;
    }
  }
  return s;
}

/** 名字以 "<模型名>@" 开头、且包内有同名模型的动画 FBX（按名字就能归入合集，不需要扫描骨骼） */
function nameMatchedAnims(fbx) {
  const keys = new Set(fbx.filter(a => !a.isAnimFbx).map(a => normName(stem(a.name))));
  return new Set(fbx.filter(a => a.isAnimFbx && keys.has(normName(splitAnimName(a.name)[0]))).map(a => a.guid));
}

/**
 * 需要做骨骼扫描（fbxscan.scanFbxBlob）的 FBX：除了能按 "<模型名>@<片段名>" 归入合集的动画以外的全部 FBX。
 * Forest Creatures 这类按命名惯例组织的包只需扫描少数基础模型。
 */
export function fbxToScan(assets) {
  const fbx = assets.filter(a => a.kind === 'model' && a.ext === 'fbx');
  const named = nameMatchedAnims(fbx);
  return fbx.filter(a => !named.has(a.guid));
}

/** 动画匹配骨架时，至少要有这么多共同骨骼、且占较小一方骨骼数的这个比例 */
const MIN_COMMON_BONES = 3;
const MIN_SKELETON_SCORE = 0.6;

/**
 * 构建模型合集。
 * @param {object[]} assets PackageIndex.finalize() 的结果
 * @param {Map<string, object>} prefabInfos guid → parsePrefab() 结果
 * @param {Map<string, object>} [scans] guid → fbxscan.scanFbx() 结果；没有时只按名字归类动画
 * @returns {object[]} 合集列表：{id, name, folder, base, variants[], clips[], vfx[], clipSource: Map<guid,'name'|'skeleton'>}
 */
export function buildModelGroups(assets, prefabInfos, scans = null) {
  const fbx = assets.filter(a => a.kind === 'model' && a.ext === 'fbx');
  const scanOf = a => (scans && scans.get(a.guid)) || null;
  // 只有骨骼和动画、没有网格的 FBX 一律视为动画文件（即使没有 @）
  const isAnim = a => a.isAnimFbx || fbxRole(scanOf(a)) === 'anim';
  const bases = fbx.filter(a => !isAnim(a));
  const anims = fbx.filter(a => isAnim(a));
  const groups = new Map(); // base guid → group

  for (const b of bases) {
    const folder = groupFolderOf(b);
    const parentDir = b.dir.split('/').pop() || '';
    const name = MODEL_DIRS.has(parentDir.toLowerCase()) && folder ? folder.split('/').pop() : stem(b.name);
    groups.set(b.guid, { id: b.guid, name, folder, base: b, variants: [], clips: [], vfx: [], key: normName(stem(b.name)), clipSource: new Map() });
  }

  // 动画 → 基础模型（名称匹配，路径最接近者优先）
  const unmatched = [];
  for (const a of anims) {
    let best = null;
    if (a.isAnimFbx) {
      const key = normName(splitAnimName(a.name)[0]);
      let bestScore = -1;
      for (const g of groups.values()) {
        if (g.key !== key) continue;
        const score = commonPrefixLen(g.base.path, a.path);
        if (score > bestScore) { best = g; bestScore = score; }
      }
    }
    if (best) {
      best.clips.push(a);
      best.clipSource.set(a.guid, 'name');
    } else {
      unmatched.push(a);
    }
  }

  // 预制体 → 基础模型（渲染器网格 / Animator Avatar 引用）
  const prefabs = assets.filter(a => a.kind === 'prefab');
  const referenced = new Map(); // FBX guid → 引用它的预制体数
  for (const p of prefabs) {
    const info = prefabInfos.get(p.guid);
    if (!info) continue;
    const meshGuids = meshRenderers(info).map(r => r.mesh.guid);
    for (const inst of info.instances) if (inst.source && inst.source.guid) meshGuids.push(inst.source.guid);
    for (const g of new Set(meshGuids)) referenced.set(g, (referenced.get(g) || 0) + 1);
    for (const an of info.animators) if (an.avatar && an.avatar.guid) meshGuids.push(an.avatar.guid);
    // 统计最常引用的 FBX
    const counts = new Map();
    for (const g of meshGuids) counts.set(g, (counts.get(g) || 0) + 1);
    let target = null;
    let max = 0;
    for (const [g, n] of counts) if (groups.has(g) && n > max) { target = g; max = n; }
    if (target) {
      groups.get(target).variants.push(p);
    } else if (effectRenderers(info).length || info.particleSystems) {
      // 纯特效预制体：归入同文件夹的合集
      let best = null;
      let bestScore = -1;
      for (const g of groups.values()) {
        if (!g.folder || !(p.path.startsWith(g.folder + '/'))) continue;
        const score = g.folder.length;
        if (score > bestScore) { best = g; bestScore = score; }
      }
      if (best) best.vfx.push(p);
    }
  }

  if (scans) attachBySkeleton(groups, bases, unmatched, referenced, scanOf);

  const list = [...groups.values()].filter(g => g.variants.length || g.clips.length);
  for (const g of list) {
    g.variants.sort((x, y) => x.name.localeCompare(y.name));
    g.clips.sort((x, y) => x.name.localeCompare(y.name));
    g.vfx.sort((x, y) => x.name.localeCompare(y.name));
    g.variantLabels = g.variants.map(v => variantLabel(v.name, g.name, stem(g.base.name)));
  }
  list.sort((x, y) => x.name.localeCompare(y.name));
  return list;
}

/**
 * 按骨骼名把动画文件挂到同骨架的模型（宿主）上。
 *  - 宿主：含网格、骨骼不少于 3 根，且网格有蒙皮或被预制体使用的基础 FBX；
 *  - 动画：名字匹配不上的动画 FBX；另外，自带动画、没被任何预制体使用的“模型”也可能是动作文件——
 *    网格不蒙皮的（动作文件里顺带导出的武器等）按普通动画匹配，蒙皮的（“带蒙皮导出”的动作）
 *    只挂到被预制体使用、骨架几乎一致（≥95%）的模型上。
 *  多个宿主都匹配时依次比较：共同骨骼数 > 匹配度（都是相差 2% 以内视为相同）> 被预制体使用的次数 > 路径接近程度 > 骨骼数 > 路径。
 */
function attachBySkeleton(groups, bases, unmatched, referenced, scanOf) {
  const hostOf = (b) => {
    const s = scanOf(b);
    if (!s || !s.geometry || s.bones.length < MIN_COMMON_BONES) return null;
    if (!s.deformer && !referenced.has(b.guid)) return null;
    return { group: groups.get(b.guid), bones: new Set(s.bones), refs: referenced.get(b.guid) || 0, path: b.path };
  };
  const pick = (a, hosts, minScore, needRefs) => {
    const s = scanOf(a);
    if (!s || !s.bones.length) return null;
    const bones = new Set(s.bones);
    let best = null;
    for (const h of hosts) {
      if (h.group.base === a || (needRefs && !h.refs)) continue;
      const m = skeletonMatch(bones, h.bones);
      if (m.common < MIN_COMMON_BONES || m.score < minScore) continue;
      const cand = { h, score: m.score, common: m.common, near: commonPrefixLen(h.path, a.path) };
      if (!best || betterHost(cand, best)) best = cand;
    }
    return best && best.h.group;
  };
  const attach = (g, a) => { g.clips.push(a); g.clipSource.set(a.guid, 'skeleton'); };

  // 第一轮：自带动画、没被预制体使用的“模型”是不是别的模型的动作文件
  const asClip = new Set();
  const loose = bases.filter(b => {
    const s = scanOf(b);
    const g = groups.get(b.guid);
    return s && s.animated && s.geometry && !referenced.has(b.guid) && !g.clips.length && !g.variants.length;
  });
  const looseSet = new Set(loose);
  const firm = bases.filter(b => !looseSet.has(b)).map(hostOf).filter(Boolean);
  for (const b of loose) {
    const skinned = scanOf(b).deformer > 0;
    const g = pick(b, firm, skinned ? 0.95 : MIN_SKELETON_SCORE, skinned);
    if (g) { attach(g, b); asClip.add(b); }
  }
  // 第二轮：名字匹配不上的动画文件
  const hosts = bases.filter(b => !asClip.has(b)).map(hostOf).filter(Boolean);
  for (const a of unmatched) {
    const g = pick(a, hosts, MIN_SKELETON_SCORE, false);
    if (g) attach(g, a);
  }
}

function betterHost(x, y) {
  // 能绑定的骨骼多者优先（只按比例会偏向骨骼少的部件模型），相差 2% 以内再看比例
  if (Math.abs(x.common - y.common) > Math.max(1, 0.02 * Math.max(x.common, y.common))) return x.common > y.common;
  if (Math.abs(x.score - y.score) > 0.02) return x.score > y.score;
  if (x.h.refs !== y.h.refs) return x.h.refs > y.h.refs;
  if (x.near !== y.near) return x.near > y.near;
  if (x.h.bones.size !== y.h.bones.size) return x.h.bones.size > y.h.bones.size;
  return x.h.path < y.h.path;
}

/**
 * Unity .anim 对应的 FBX 动画：同名（忽略大小写和分隔符）且路径末尾的文件夹最相近的动画 FBX。
 * 动作包常同时提供 FBX 和从中导出的 Humanoid .anim（例如 Animation/FBX/01_Idle/Idle.fbx 与 Animation/Humanoid/01_Idle/Idle.anim）。
 * @param {object} anim .anim 资源
 * @param {object[]} candidates 动画 FBX 资源
 */
export function animCounterpart(anim, candidates) {
  const key = normName(stem(anim.name));
  const dirs = anim.dir.split('/');
  let best = null;
  let bestScore = -1;
  for (const c of candidates) {
    if (normName(splitAnimName(c.name)[1] || stem(c.name)) !== key && normName(stem(c.name)) !== key) continue;
    const cd = c.dir.split('/');
    let tail = 0;
    while (tail < dirs.length && tail < cd.length && dirs[dirs.length - 1 - tail] === cd[cd.length - 1 - tail]) tail++;
    const score = tail * 100 + commonPrefixLen(anim.path, c.path);
    if (score > bestScore) { best = c; bestScore = score; }
  }
  return best;
}

/** 根据资源找到它所属的合集（基础 FBX、动画 FBX、变体或特效预制体） */
export function findGroupFor(groups, asset) {
  for (const g of groups) {
    if (g.base.guid === asset.guid) return g;
    if (g.variants.some(v => v.guid === asset.guid)) return g;
    if (g.clips.some(c => c.guid === asset.guid)) return g;
    if (g.vfx.some(v => v.guid === asset.guid)) return g;
  }
  return null;
}
