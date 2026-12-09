/**
 * 特效预制体的播放：预制体层级 → 粒子模拟（particles.js）+ three.js 渲染（vfxmaterial.js）。
 *
 * 坐标约定：模拟与层级变换都在 Unity 坐标系（左手）里计算，渲染时用 S = diag(-1,1,1) 共轭转换到 three：
 * 位置 (x,y,z) → (-x,y,z)，矩阵 M → S·M·S。FBX 网格在 three 里保持文件原样（Unity 导入时把 X 取反），
 * 所以网格粒子与静态网格不需要额外翻转，画面与 Unity 中一致（而不是镜像）。
 *
 * 粒子按渲染器生成：
 *   Billboard / Stretched / 水平 / 垂直：InstancedBufferGeometry（一个四边形 + 每粒子属性），朝向在顶点着色器中计算；
 *   Mesh：网格实例化，支持 View / World / Local / Facing / Velocity 对齐；
 *   Trails（粒子拖尾）：每帧在 CPU 上生成面向相机的条带。
 * 预制体里的 MeshRenderer 按材质显示（UberParticles 用特效材质，其它用标准材质）。
 * 包内脚本：BillBoardParticles（每帧让物体朝向相机）与 SubEmitterByTime（定时触发子发射器）按原逻辑执行；
 * 其它脚本不执行。
 */

import * as THREE from 'three';
import { buildPrefabTree, activeInHierarchy, nodePath } from './prefabtree.js';
import {
  parseParticleSystem, parseRenderer, ParticleSim, EffectSim, PF, P_STRIDE, seedOf, rand01, evalMinMax, evalMinMaxGradient, FIXED_STEP,
  parseCurve, evalCurve, parseGradient, evalGradient, maxOfMinMax,
} from './particles.js';
import { createVfxMaterial, alignOf, ALIGN, gammaToLinear, isUberMaterial } from './vfxmaterial.js';
import { isNullRef } from './unity.js';

export const BUILTIN_MESH_GUID = '0000000000000000e000000000000000';

const S = new THREE.Matrix4().makeScale(-1, 1, 1);

/** Unity 矩阵（列主序数组或 Matrix4）→ three 矩阵（S·M·S） */
function toThree(m, out = new THREE.Matrix4()) {
  return out.copy(S).multiply(m).multiply(S);
}

/** Unity 内置网格（Cube / Sphere / Capsule / Cylinder / Plane / Quad），尺寸与 Unity 一致，坐标为 three（= Unity 的 X 取反） */
export function builtinMesh(fileID) {
  switch (String(fileID)) {
    case '10202': return new THREE.BoxGeometry(1, 1, 1);
    case '10206': return new THREE.CylinderGeometry(0.5, 0.5, 2, 24);
    case '10207': return new THREE.SphereGeometry(0.5, 32, 16);
    case '10208': return new THREE.CapsuleGeometry(0.5, 1, 8, 24);
    case '10209': return new THREE.PlaneGeometry(10, 10).rotateX(-Math.PI / 2);
    case '10210': return new THREE.PlaneGeometry(1, 1).rotateY(Math.PI);
    default: return null;
  }
}

/** 识别包内的辅助脚本（按脚本文件名与字段） */
function scriptKind(name, data) {
  if (/billboard/i.test(name || '') && 'bTurnOver' in data) return 'billboard';
  if (/subemitterbytime/i.test(name || '') && 'TriggerInterval' in data) return 'subEmitterByTime';
  return null;
}

const tmpV = new THREE.Vector3();
const tmpQ = new THREE.Quaternion();
const tmpS = new THREE.Vector3();

/**
 * 粒子系统视图：模拟 + 渲染对象。
 */
class SystemView {
  constructor(fx, ps, rcomp) {
    this.fx = fx;
    this.ps = ps;
    this.node = ps.node;
    this.rcomp = rcomp;
    this.cfg = parseParticleSystem(ps.data);
    this.rcfg = parseRenderer(rcomp ? rcomp.data : null);
    if (!rcomp) this.rcfg.enabled = false;
    this.sim = new ParticleSim(this.cfg, { seed: seedOf(ps.key), renderer: this.rcfg });
    this.name = this.node.name;
    this.path = nodePath(this.node);
    this.mesh = null; // 粒子渲染对象
    this.trail = null; // 拖尾渲染对象
    this.capacity = 0;
    this.renderMatrix = new THREE.Matrix4(); // Unity 坐标，模拟用
    this.matrix3 = new THREE.Matrix4(); // three 坐标
    this.kind = !this.rcfg.enabled || this.rcfg.renderMode === 5 ? 'none' : this.rcfg.renderMode === 4 ? 'mesh' : 'billboard';
    this.error = null;
  }

  /** 按缩放模式得到模拟 / 渲染用的矩阵（Unity 坐标） */
  updateMatrix() {
    const w = this.node.world;
    const mode = this.cfg.scalingMode;
    if (mode === 0) this.renderMatrix.copy(w);
    else {
      w.decompose(tmpV, tmpQ, tmpS);
      if (mode === 1) tmpS.set(this.node.scale[0], this.node.scale[1], this.node.scale[2]);
      else tmpS.set(1, 1, 1);
      this.renderMatrix.compose(tmpV, tmpQ, tmpS);
    }
    this.sim.world = this.renderMatrix.elements;
    toThree(this.renderMatrix, this.matrix3);
  }
}

export class VfxEffect {
  /**
   * @param {object} ctx
   * @param {(guid:string)=>string|null} ctx.getPrefabText 嵌套预制体文本（同步）
   * @param {(guid:string)=>Promise<object|null>} ctx.matInfo 解析后的材质
   * @param {(guid:string)=>string} ctx.assetName 资源文件名（识别着色器 / 脚本）
   * @param {(guid:string)=>Promise<{bitmap:ImageBitmap}>} ctx.loadTexture 贴图位图（已垂直翻转）
   * @param {(guid:string)=>object|undefined} ctx.textureMeta 贴图 .meta 的导入设置
   * @param {number} [ctx.anisotropy]
   * @param {(ref:object)=>Promise<THREE.BufferGeometry|null>} ctx.loadMesh 网格（返回的几何体归特效所有）
   * @param {(guid:string, info:object)=>{material:THREE.Material, ready:Promise}|null} ctx.litMaterial 非特效材质（标准材质）
   * @param {()=>void} [ctx.onUpdate]
   */
  constructor(text, ctx) {
    this.ctx = ctx;
    this.tree = buildPrefabTree(text, ctx.getPrefabText);
    this.root = new THREE.Group();
    this.root.name = 'vfx-root';
    this.views = [];
    this.statics = [];
    this.scripts = [];
    this.materials = new Set();
    this.geometries = new Set();
    this.warnings = this.tree.warnings.slice();
    this.unsupported = {};
    this.playing = true;
    this.speed = 1;
    this.loop = true;
    this.cycleBase = 0;
    this.textureGuids = new Set();
    this.texCache = new Map();
    this.textures = [];
    this.lastCam = new THREE.Matrix4();
    this.disposed = false;
    this.texturesReady = []; // 各材质的贴图加载 Promise
    this.trailRenderers = [];
    // 移动预览：整个特效沿根物体的 +Z 以 speed 移动（子弹、拖尾类预制体需要移动才看得出效果），每个周期回到起点
    this.motion = { enabled: false, speed: 15, offset: 0 };
    this.wantsMotion = false;
  }

  /** 构建模拟与渲染对象；返回在材质 / 网格创建后 resolve 的 Promise（贴图另有 texturesReady） */
  async init() {
    const tree = this.tree;
    this.updateWorld();
    const psByComp = new Map();
    const jobs = [];
    for (const node of tree.nodes) {
      if (!activeInHierarchy(node)) continue;
      const comps = node.components;
      const ps = comps.find(c => c.classId === 198);
      if (ps) {
        const r = comps.find(c => c.classId === 199);
        const view = new SystemView(this, ps, r);
        this.views.push(view);
        psByComp.set(ps, view);
      }
      const mr = comps.find(c => c.classId === 23);
      const mf = comps.find(c => c.classId === 33);
      if (mr && mf && Number(mr.data.m_Enabled ?? 1) !== 0) this.statics.push({ node, mr, mf, objects: [] });
      for (const c of comps) {
        if (c.classId === 96) { if (Number(c.data.m_Enabled ?? 1) !== 0) this.trailRenderers.push(parseTrailRenderer(node, c)); }
        else if (c.classId === 120) this.unsupported.LineRenderer = (this.unsupported.LineRenderer || 0) + 1;
        else if (c.classId === 108) this.unsupported.Light = (this.unsupported.Light || 0) + 1;
        else if (c.classId === 114) {
          const sg = c.data.m_Script && c.data.m_Script.guid;
          const kind = sg ? scriptKind(this.ctx.assetName(String(sg).toLowerCase()), c.data) : null;
          if (kind) this.scripts.push({ kind, node, comp: c, data: c.data });
        }
      }
    }
    // 子发射器
    for (const v of this.views) {
      for (const s of v.cfg.sub) {
        const target = v.ps.scope.get(s.emitter);
        const tv = target && psByComp.get(target);
        if (!tv || tv === v) continue;
        tv.sim.isSubEmitter = true;
        v.sim.subTargets.push({ sim: tv.sim, type: s.type, properties: s.properties, probability: s.probability });
      }
    }
    // 定时触发子发射器的脚本
    const effectScripts = [];
    for (const sc of this.scripts) {
      if (sc.kind !== 'subEmitterByTime') continue;
      const ref = sc.data.Particle;
      let target = ref && String(ref.fileID) !== '0' ? sc.comp.scope.get(String(ref.fileID)) : null;
      if (!target) target = sc.node.components.find(c => c.classId === 198);
      const tv = target && psByComp.get(target);
      if (tv) effectScripts.push({ sim: tv.sim, interval: Math.max(FIXED_STEP, Number(sc.data.TriggerInterval) || 0.2), timer: 0 });
    }
    this.updateWorld();
    for (const v of this.views) v.updateMatrix();
    this.sim = new EffectSim(this.views.map(v => ({ sim: v.sim, id: v.ps.key })), {
      scripts: effectScripts,
      beforeStep: t => this.stepMotion(t),
      afterStep: t => this.recordTrailRenderers(t + FIXED_STEP),
      onReset: () => this.onSimReset(),
    });
    this.length = this.sim.length;
    // 拖尾渲染器、只按移动距离发射的系统：默认打开移动预览
    this.wantsMotion = this.trailRenderers.length > 0
      || this.views.some(v => !v.sim.isSubEmitter && v.cfg.emission.enabled && maxOfMinMax(v.cfg.emission.rateOverDistance) > 0 && maxOfMinMax(v.cfg.emission.rateOverTime) <= 0 && !v.cfg.emission.bursts.some(b => maxOfMinMax(b.count) > 0));
    if (this.trailRenderers.length) this.length = Math.max(this.length, 1);
    this.motion.enabled = this.wantsMotion;
    // 渲染对象
    for (const v of this.views) if (v.kind !== 'none' || v.cfg.trails) jobs.push(this.createView(v));
    for (const st of this.statics) jobs.push(this.createStatic(st));
    for (const tr of this.trailRenderers) jobs.push(this.createTrailRenderer(tr));
    await Promise.all(jobs);
    return this;
  }

  /** 移动预览：每个固定步长前按时间线位置设定根物体的位移 */
  stepMotion(t) {
    const m = this.motion;
    const off = m.enabled ? m.speed * Math.max(0, t - this.cycleBase) : 0;
    if (off === m.offset) return;
    if (off < m.offset) for (const tr of this.trailRenderers) tr.points = []; // 回到起点：拖尾断开
    m.offset = off;
    this.updateWorld();
    for (const v of this.views) v.updateMatrix();
  }

  onSimReset() {
    for (const tr of this.trailRenderers) tr.points = [];
    if (this.motion.offset !== 0) {
      this.motion.offset = 0;
      this.updateWorld();
      for (const v of this.views) v.updateMatrix();
    }
  }

  /** 移动预览的当前位移（three 坐标）：相机跟随用 */
  motionShift(out = new THREE.Vector3()) {
    const r = this.tree.roots[0];
    if (!r || !this.motion.offset) return out.set(0, 0, 0);
    out.set(0, 0, this.motion.offset).applyQuaternion(new THREE.Quaternion(r.rot[0], r.rot[1], r.rot[2], r.rot[3]).normalize());
    out.x = -out.x;
    return out;
  }

  /** 打开 / 关闭移动预览（从头播放） */
  setMotion(on) {
    this.motion.enabled = !!on;
    this.restart();
  }

  /** TrailRenderer：按物体的世界位置记录顶点（超过最小间距才新增），超过 time 的顶点删除 */
  recordTrailRenderers(now) {
    for (const tr of this.trailRenderers) {
      const w = tr.node.world.elements;
      const p = [w[12], w[13], w[14]];
      const pts = tr.points;
      const last = pts[pts.length - 1];
      if (tr.emitting && (!last || Math.hypot(p[0] - last.p[0], p[1] - last.p[1], p[2] - last.p[2]) >= tr.minVertexDistance)) pts.push({ p, t: now });
      tr.head = p;
      while (pts.length && now - pts[0].t > tr.time) pts.shift();
    }
  }

  async createTrailRenderer(tr) {
    try {
      const { material } = await this.materialFor(tr.material, { kind: 'trail', streams: [0, 1, 3, 4] });
      const g = new THREE.BufferGeometry();
      this.geometries.add(g);
      const mesh = new THREE.Mesh(g, material);
      mesh.name = tr.node.name + ' (TrailRenderer)';
      mesh.frustumCulled = false;
      mesh.matrixAutoUpdate = false;
      const q = material.userData.upvVfx.queue;
      mesh.renderOrder = (q - 3000) * 100 + tr.sortingOrder;
      tr.mesh = mesh;
      tr.ribbon = { geometry: g, cap: 0 };
      this.root.add(mesh);
    } catch (err) {
      this.warnings.push(nodePath(tr.node) + '：' + ((err && err.message) || err));
    }
  }

  /** 层级世界矩阵（Unity 坐标） */
  updateWorld() {
    const off = this.motion ? this.motion.offset : 0;
    const visit = (n, parentWorld) => {
      if (!n.world) n.world = new THREE.Matrix4();
      const q = new THREE.Quaternion(n.rot[0], n.rot[1], n.rot[2], n.rot[3]).normalize();
      const p = new THREE.Vector3(n.pos[0], n.pos[1], n.pos[2]);
      if (!parentWorld && off) p.add(new THREE.Vector3(0, 0, off).applyQuaternion(q)); // 移动预览：沿根物体的 +Z
      n.world.compose(p, q, new THREE.Vector3(n.scale[0], n.scale[1], n.scale[2]));
      if (parentWorld) n.world.premultiply(parentWorld);
      for (const c of n.children) visit(c, n.world);
    };
    for (const r of this.tree.roots) visit(r, null);
  }

  /** 特效自己的 three 贴图（同一张贴图在特效内共用，随特效释放） */
  getTexture(guid) {
    this.textureGuids.add(guid);
    let p = this.texCache.get(guid);
    if (!p) {
      p = this.ctx.loadTexture(guid).then(src => {
        if (this.disposed || !src) return null;
        const t = new THREE.Texture(src.bitmap);
        t.flipY = false; // 位图在解码时已翻转
        const meta = (this.ctx.textureMeta && this.ctx.textureMeta(guid)) || {};
        t.colorSpace = meta.sRGBTexture === 0 ? THREE.NoColorSpace : THREE.SRGBColorSpace;
        const wrapOf = w => (w === 1 ? THREE.ClampToEdgeWrapping : w === 2 ? THREE.MirroredRepeatWrapping : THREE.RepeatWrapping);
        t.wrapS = wrapOf(meta.wrapU);
        t.wrapT = wrapOf(meta.wrapV);
        if (meta.filterMode === 0) { t.magFilter = THREE.NearestFilter; t.minFilter = THREE.NearestMipmapNearestFilter; }
        t.anisotropy = this.ctx.anisotropy || 4;
        t.name = guid;
        t.needsUpdate = true;
        this.textures.push(t);
        return t;
      });
      this.texCache.set(guid, p);
    }
    return p;
  }

  async materialFor(ref, opts) {
    const info = ref && ref.guid ? await this.ctx.matInfo(ref.guid) : null;
    const shaderName = info && info.shader && info.shader.guid ? this.ctx.assetName(info.shader.guid) : '';
    const r = createVfxMaterial(info, { ...opts, shaderName, getTexture: g => this.getTexture(g) });
    this.materials.add(r.material);
    r.material.userData.upvVfx.guid = ref && ref.guid ? ref.guid : null;
    r.material.userData.upvVfx.queue = r.blend.queue;
    r.ready.then(() => this.ctx.onUpdate && this.ctx.onUpdate());
    this.texturesReady.push(r.ready);
    return r;
  }

  async createView(v) {
    try {
      const rcfg = v.rcfg;
      if (v.kind !== 'none') {
        const align = v.kind === 'mesh' ? Math.max(0, Math.min(4, rcfg.alignment | 0)) : alignOf(rcfg);
        let base;
        if (v.kind === 'mesh') {
          const src = rcfg.meshes[0] ? await this.ctx.loadMesh(rcfg.meshes[0]) : null;
          if (!src) { v.error = '网格不在包内'; v.kind = 'none'; }
          else {
            base = new THREE.InstancedBufferGeometry();
            if (src.index) base.setIndex(src.index);
            base.setAttribute('position', src.attributes.position);
            if (src.attributes.normal) base.setAttribute('normal', src.attributes.normal);
            base.setAttribute('uv', src.attributes.uv || new THREE.BufferAttribute(new Float32Array(src.attributes.position.count * 2), 2));
            this.geometries.add(src);
            src.computeBoundingSphere();
            v.meshRadius = src.boundingSphere ? src.boundingSphere.center.length() + src.boundingSphere.radius : 0.5;
          }
        } else {
          base = new THREE.InstancedBufferGeometry();
          base.setIndex([0, 1, 2, 0, 2, 3]);
          base.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
          base.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
        }
        if (v.kind !== 'none') {
          const { material } = await this.materialFor(rcfg.material, { kind: v.kind, align, streams: rcfg.streams });
          const u = material.uniforms;
          u.uLengthScale.value = rcfg.lengthScale;
          u.uVelScale.value = rcfg.velocityScale;
          u.uMaxSize.value = rcfg.maxParticleSize > 0 ? rcfg.maxParticleSize : 100;
          u.uPivot.value.set(rcfg.pivot[0], rcfg.pivot[1], rcfg.pivot[2]);
          base.instanceCount = 0;
          this.geometries.add(base);
          const mesh = new THREE.Mesh(base, material);
          mesh.name = v.name;
          mesh.frustumCulled = false;
          mesh.matrixAutoUpdate = false;
          mesh.userData.upvVfxView = true;
          v.mesh = mesh;
          v.align = align;
          this.ensureCapacity(v, 16);
          this.root.add(mesh);
        }
      }
      if (v.cfg.trails) {
        const ref = rcfg.trailMaterial || rcfg.material;
        const { material } = await this.materialFor(ref, { kind: 'trail', streams: rcfg.trailStreams });
        const g = new THREE.BufferGeometry();
        this.geometries.add(g);
        const mesh = new THREE.Mesh(g, material);
        mesh.name = v.name + ' (Trail)';
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        v.trail = { mesh, geometry: g, verts: 0, cap: 0 };
        this.root.add(mesh);
      }
      this.applyOrder(v);
    } catch (err) {
      v.error = (err && err.message) || String(err);
      this.warnings.push(v.path + '：' + v.error);
    }
  }

  async createStatic(st) {
    try {
      const ref = st.mf.data.m_Mesh;
      if (!ref || isNullRef({ fileID: String(ref.fileID) })) return;
      const geo = await this.ctx.loadMesh(ref);
      if (!geo) { this.warnings.push(nodePath(st.node) + '：网格不在包内'); return; }
      this.geometries.add(geo);
      if (!geo.attributes.aColor) {
        const n = geo.attributes.position.count;
        const src = geo.attributes.color;
        const arr = new Float32Array(n * 4).fill(1);
        if (src) for (let i = 0; i < n; i++) { arr[i * 4] = src.getX(i); arr[i * 4 + 1] = src.getY(i); arr[i * 4 + 2] = src.getZ(i); if (src.itemSize > 3) arr[i * 4 + 3] = src.getW(i); }
        geo.setAttribute('aColor', new THREE.BufferAttribute(arr, 4));
      }
      if (!geo.attributes.uv) geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count * 2), 2));
      if (!geo.attributes.normal) geo.computeVertexNormals();
      const mats = Array.isArray(st.mr.data.m_Materials) ? st.mr.data.m_Materials : [];
      const built = [];
      for (const m of mats.length ? mats : [null]) {
        const info = m && m.guid ? await this.ctx.matInfo(m.guid) : null;
        const shaderName = info && info.shader && info.shader.guid ? this.ctx.assetName(info.shader.guid) : '';
        if (info && isUberMaterial(info, shaderName)) {
          built.push((await this.materialFor(m, { kind: 'static', streams: [0, 1, 3, 4] })).material);
        } else {
          const lit = m && m.guid && info ? this.ctx.litMaterial(m.guid, info) : null;
          const mat = lit ? lit.material : new THREE.MeshStandardMaterial({ color: 0x9a9890, roughness: 0.8 });
          if (lit) this.texturesReady.push(lit.ready.then(() => this.ctx.onUpdate && this.ctx.onUpdate()));
          this.materials.add(mat);
          built.push(mat);
        }
      }
      const material = geo.groups.length > 1 && built.length > 1 ? built : built[0];
      const mesh = new THREE.Mesh(geo, material);
      mesh.name = st.node.name;
      mesh.matrixAutoUpdate = false;
      mesh.castShadow = false;
      const q = Array.isArray(material) ? material[0] : material;
      const queue = q.userData.upvVfx ? q.userData.upvVfx.queue : 2000;
      mesh.renderOrder = queue >= 2500 ? queue - 3000 : 0;
      st.objects.push(mesh);
      st.mesh = mesh;
      this.root.add(mesh);
    } catch (err) {
      this.warnings.push(nodePath(st.node) + '：' + ((err && err.message) || err));
    }
  }

  /** 渲染顺序：渲染队列 → 排序层内顺序（Sorting Order）；同序时按距离 + Sorting Fudge（见 Viewer3D 的透明排序） */
  applyOrder(v) {
    const order = (mesh) => {
      if (!mesh) return;
      const q = mesh.material.userData.upvVfx ? mesh.material.userData.upvVfx.queue : 3000;
      mesh.renderOrder = (q - 3000) * 100 + v.rcfg.sortingOrder;
    };
    order(v.mesh);
    order(v.trail && v.trail.mesh);
  }

  ensureCapacity(v, n) {
    if (n <= v.capacity) return;
    let cap = Math.max(16, v.capacity);
    while (cap < n) cap *= 2;
    cap = Math.min(cap, Math.max(n, v.sim.capacity));
    const g = v.mesh.geometry;
    if (v.capacity) g.dispose(); // 释放旧的 GPU 缓冲区（随后换成更大的属性）
    const mk = (name, size) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(cap * size), size);
      a.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute(name, a);
      return a;
    };
    v.attrs = {
      iPos: mk('iPos', 3), iSize: mk('iSize', 3), iRot: mk('iRot', 3), iColor: mk('iColor', 4), iVel: mk('iVel', 3),
      iUv: mk('iUv', 4), iC1: mk('iC1', 4), iC2: mk('iC2', 4), iExtra: mk('iExtra', 4),
    };
    v.capacity = cap;
  }

  /* ---------------- 每帧 ---------------- */

  /** BillBoardParticles：物体的 forward 设为相机朝向的反方向（bTurnOver 时同向） */
  applyBillboardScripts(camera) {
    const bb = this.scripts.filter(s => s.kind === 'billboard');
    if (!bb.length) return false;
    const f3 = camera.getWorldDirection(new THREE.Vector3());
    const fu = new THREE.Vector3(-f3.x, f3.y, f3.z); // three → Unity
    let changed = false;
    for (const s of bb) {
      const f = s.data.bTurnOver ? fu.clone() : fu.clone().negate();
      // Quaternion.LookRotation(f, up)：Z = f，X = up × f，Y = f × X（Unity 坐标中按普通数值计算）
      const z = f.normalize();
      let x = new THREE.Vector3(0, 1, 0).cross(z);
      if (x.lengthSq() < 1e-8) x = new THREE.Vector3(1, 0, 0);
      x.normalize();
      const y = new THREE.Vector3().crossVectors(z, x);
      const m = new THREE.Matrix4().makeBasis(x, y, z);
      const qWorld = new THREE.Quaternion().setFromRotationMatrix(m);
      const parent = s.node.parent;
      let qLocal = qWorld;
      if (parent && parent.world) {
        parent.world.decompose(tmpV, tmpQ, tmpS);
        qLocal = tmpQ.clone().invert().multiply(qWorld);
      }
      const r = s.node.rot;
      if (Math.abs(r[0] - qLocal.x) + Math.abs(r[1] - qLocal.y) + Math.abs(r[2] - qLocal.z) + Math.abs(r[3] - qLocal.w) > 1e-6) {
        s.node.rot = [qLocal.x, qLocal.y, qLocal.z, qLocal.w];
        changed = true;
      }
    }
    if (changed) {
      this.updateWorld();
      for (const v of this.views) v.updateMatrix();
      for (const st of this.statics) if (st.mesh) toThree(st.node.world, st.mesh.matrix);
    }
    return changed;
  }

  /**
   * 推进时间并更新渲染数据。
   * @param {number} dt 秒（真实时间）
   * @param {THREE.Camera} camera
   * @returns {boolean} 是否需要重绘
   */
  update(dt, camera) {
    if (this.disposed) return false;
    camera.updateMatrixWorld();
    const camMoved = !this.lastCam.equals(camera.matrixWorld);
    if (camMoved) this.lastCam.copy(camera.matrixWorld);
    const scriptsChanged = this.applyBillboardScripts(camera);
    let advanced = false;
    if (this.playing && dt > 0) {
      this.sim.advance(dt * this.speed);
      advanced = true;
      this.handleEnd();
    }
    if (advanced || camMoved || scriptsChanged || this.dirty) {
      this.dirty = false;
      this.upload(camera);
      return true;
    }
    return false;
  }

  /** 到达时间线终点：循环时重新开始（含循环系统时保持它们连续），否则停在终点 */
  handleEnd() {
    const t = this.sim.time - this.cycleBase;
    if (t < this.length) return;
    if (this.loop) {
      if (this.sim.looping) {
        this.cycleBase = this.sim.time;
        for (const s of this.sim.systems) if (!s.sim.isSubEmitter && !s.sim.cfg.looping) s.sim.reset();
      } else {
        this.sim.reset();
        this.cycleBase = 0;
      }
    } else {
      this.playing = false;
      this.atEnd = true;
    }
  }

  /** 把模拟结果写入 GPU 属性 */
  upload(camera) {
    const camPos3 = camera.getWorldPosition(new THREE.Vector3());
    const t = this.sim.time;
    for (const v of this.views) {
      const local = v.cfg.simulationSpace !== 1;
      if (v.mesh) {
        const u = v.mesh.material.uniforms;
        u.uTime.value = t;
        if (local) {
          v.mesh.matrix.copy(v.matrix3);
          u.uSysRot.value.setFromMatrix4(v.matrix3);
          u.uVelMat.value.setFromMatrix4(v.matrix3);
        } else {
          v.mesh.matrix.identity();
          u.uSysRot.value.setFromMatrix4(v.matrix3);
          u.uVelMat.value.identity();
        }
        v.matrix3.decompose(tmpV, tmpQ, tmpS);
        u.uScale.value.set(Math.abs(tmpS.x), Math.abs(tmpS.y), Math.abs(tmpS.z));
        v.mesh.matrixWorldNeedsUpdate = true;
        this.fillInstances(v, camPos3);
        v.mesh.userData.upvSortKey = tmpV.distanceTo(camPos3) + v.rcfg.sortingFudge;
      }
      if (v.trail) {
        const m = v.trail.mesh;
        m.material.uniforms.uTime.value = t;
        if (local) m.matrix.copy(v.matrix3); else m.matrix.identity();
        m.matrixWorldNeedsUpdate = true;
        this.fillTrails(v, camPos3);
        v.matrix3.decompose(tmpV, tmpQ, tmpS);
        m.userData.upvSortKey = tmpV.distanceTo(camPos3) + v.rcfg.sortingFudge;
      }
    }
    for (const tr of this.trailRenderers) {
      if (!tr.mesh) continue;
      tr.mesh.material.uniforms.uTime.value = t;
      tr.mesh.matrix.identity();
      tr.mesh.matrixWorldNeedsUpdate = true;
      this.fillTrailRenderer(tr, camPos3);
      const w = tr.node.world.elements;
      tr.mesh.userData.upvSortKey = tmpV.set(-w[12], w[13], w[14]).distanceTo(camPos3);
    }
    for (const st of this.statics) {
      if (!st.mesh) continue;
      toThree(st.node.world, st.mesh.matrix);
      st.mesh.matrixWorldNeedsUpdate = true;
      const ms = Array.isArray(st.mesh.material) ? st.mesh.material : [st.mesh.material];
      for (const m of ms) if (m.uniforms && m.uniforms.uTime) m.uniforms.uTime.value = t;
    }
  }

  fillInstances(v, camPos3) {
    const sim = v.sim;
    const n = sim.count;
    this.ensureCapacity(v, n);
    const A = v.attrs;
    const d = sim.data;
    const cu = sim.custom;
    const U = sim.cfg.uv;
    const flip = v.rcfg.flip;
    let order = null;
    if (n > 1 && v.rcfg.sortMode) {
      order = new Array(n);
      for (let i = 0; i < n; i++) order[i] = i;
      if (v.rcfg.sortMode === 1) {
        // 由远到近：相机位置换到模拟空间（Unity 坐标）
        const inv = (v.cfg.simulationSpace !== 1 ? v.matrix3.clone() : new THREE.Matrix4()).invert();
        const c = camPos3.clone().applyMatrix4(inv);
        const cx = -c.x, cy = c.y, cz = c.z;
        const dist = new Float32Array(n);
        for (let i = 0; i < n; i++) { const o = i * P_STRIDE; dist[i] = (d[o + PF.px] - cx) ** 2 + (d[o + PF.py] - cy) ** 2 + (d[o + PF.pz] - cz) ** 2; }
        order.sort((a, b) => dist[b] - dist[a]);
      } else if (v.rcfg.sortMode === 2) order.sort((a, b) => d[a * P_STRIDE + PF.age] - d[b * P_STRIDE + PF.age]);
      else if (v.rcfg.sortMode === 3) order.sort((a, b) => d[b * P_STRIDE + PF.age] - d[a * P_STRIDE + PF.age]);
    }
    const size = [0, 0, 0];
    const col = [1, 1, 1, 1];
    const fr = { frame: 0, tilesX: 1, tilesY: 1 };
    const pos = A.iPos.array, sz = A.iSize.array, rot = A.iRot.array, cc = A.iColor.array, vel = A.iVel.array;
    const uvs = A.iUv.array, c1 = A.iC1.array, c2 = A.iC2.array, ex = A.iExtra.array;
    for (let k = 0; k < n; k++) {
      const i = order ? order[k] : k;
      const o = i * P_STRIDE;
      const seed = sim.seeds[i];
      pos[k * 3] = -d[o + PF.px]; pos[k * 3 + 1] = d[o + PF.py]; pos[k * 3 + 2] = d[o + PF.pz];
      sim.particleSize(i, size);
      sz[k * 3] = size[0]; sz[k * 3 + 1] = size[1]; sz[k * 3 + 2] = size[2];
      rot[k * 3] = d[o + PF.rx]; rot[k * 3 + 1] = d[o + PF.ry]; rot[k * 3 + 2] = d[o + PF.rz];
      sim.particleColor(i, col);
      cc[k * 4] = gammaToLinear(Math.max(0, col[0])); cc[k * 4 + 1] = gammaToLinear(Math.max(0, col[1])); cc[k * 4 + 2] = gammaToLinear(Math.max(0, col[2])); cc[k * 4 + 3] = col[3];
      vel[k * 3] = -d[o + PF.tvx]; vel[k * 3 + 1] = d[o + PF.tvy]; vel[k * 3 + 2] = d[o + PF.tvz];
      let u0 = 0, v0 = 0, du = 1, dv = 1;
      if (U && sim.uvFrame(i, fr)) {
        du = 1 / fr.tilesX; dv = 1 / fr.tilesY;
        const cx = fr.frame % fr.tilesX;
        const cy = Math.floor(fr.frame / fr.tilesX);
        u0 = cx * du; v0 = 1 - (cy + 1) * dv;
      }
      const fu = (U && U.flipU && rand01(seed, 131) < U.flipU) || (flip[0] && rand01(seed, 133) < flip[0]);
      const fv = (U && U.flipV && rand01(seed, 132) < U.flipV) || (flip[1] && rand01(seed, 134) < flip[1]);
      if (fu) { u0 += du; du = -du; }
      if (fv) { v0 += dv; dv = -dv; }
      uvs[k * 4] = u0; uvs[k * 4 + 1] = v0; uvs[k * 4 + 2] = du; uvs[k * 4 + 3] = dv;
      for (let j = 0; j < 4; j++) { c1[k * 4 + j] = cu[i * 8 + j]; c2[k * 4 + j] = cu[i * 8 + 4 + j]; }
      ex[k * 4] = 0; ex[k * 4 + 1] = Math.min(1, d[o + PF.age] / d[o + PF.life]); ex[k * 4 + 2] = rand01(seed, 140); ex[k * 4 + 3] = U ? fr.frame : 0;
    }
    if (n) {
      for (const a of Object.values(A)) {
        a.clearUpdateRanges();
        a.addUpdateRange(0, n * a.itemSize);
        a.needsUpdate = true;
      }
    }
    v.mesh.geometry.instanceCount = n;
  }

  /** TrailRenderer 的条带（世界空间，three 坐标） */
  fillTrailRenderer(tr, camPos3) {
    const strips = [];
    const pts = [];
    if (tr.head) pts.push(-tr.head[0], tr.head[1], tr.head[2]);
    for (let j = tr.points.length - 1; j >= 0; j--) {
      const p = tr.points[j].p;
      if (j === tr.points.length - 1 && tr.head && Math.hypot(p[0] - tr.head[0], p[1] - tr.head[1], p[2] - tr.head[2]) < 1e-5) continue;
      pts.push(-p[0], p[1], p[2]);
    }
    const m = pts.length / 3;
    if (m >= 2) {
      const dist = [0];
      for (let j = 1; j < m; j++) dist.push(dist[j - 1] + Math.hypot(pts[j * 3] - pts[j * 3 - 3], pts[j * 3 + 1] - pts[j * 3 - 2], pts[j * 3 + 2] - pts[j * 3 - 1]));
      const total = dist[m - 1] || 1;
      const w = [], c = [], u = [];
      const gc = [1, 1, 1, 1];
      for (let j = 0; j < m; j++) {
        const f = dist[j] / total;
        w.push(tr.widthMultiplier * (tr.widthCurve ? evalCurve(tr.widthCurve, f) : 1) * 0.5);
        evalGradient(tr.gradient, f, gc);
        c.push(gammaToLinear(Math.max(0, gc[0])), gammaToLinear(Math.max(0, gc[1])), gammaToLinear(Math.max(0, gc[2])), gc[3]);
        u.push(tr.textureMode === 1 ? dist[j] * tr.textureScale[0] : f);
      }
      strips.push({ pts, w, c, u });
    }
    writeRibbons(tr.ribbon, strips, camPos3);
  }

  /** 生成粒子拖尾条带（面向相机，渲染空间 = 系统的 three 局部空间或世界空间） */
  fillTrails(v, camPos3) {
    const sim = v.sim;
    const T = sim.cfg.trails;
    const tr = v.trail;
    const local = sim.cfg.simulationSpace !== 1;
    const camL = camPos3.clone();
    if (local) camL.applyMatrix4(v.matrix3.clone().invert());
    const lists = [];
    const d = sim.data;
    const col = [1, 1, 1, 1];
    const size = [0, 0, 0];
    for (let i = 0; i < sim.count; i++) {
      const t = sim.trails[i];
      if (!t || !t.head) continue;
      const o = i * P_STRIDE;
      sim.particleSize(i, size);
      if (T.inheritParticleColor) sim.particleColor(i, col); else col.fill(1);
      lists.push({ pts: t.pts, head: t.head, seed: sim.seeds[i], width: T.sizeAffectsWidth ? size[0] : 1, color: col.slice(), age: Math.min(1, d[o + PF.age] / d[o + PF.life]) });
    }
    for (const t of sim.deadTrails) {
      const c = T.inheritParticleColor ? t.color : [1, 1, 1, 1];
      lists.push({ pts: t.pts, head: null, seed: t.seed, width: T.sizeAffectsWidth ? t.size : 1, color: c, age: 1 });
    }
    const strips = [];
    const gc = [1, 1, 1, 1];
    const lc = [1, 1, 1, 1];
    for (const l of lists) {
      // 头（最新）→ 尾（最老），three 坐标
      const pts = [];
      if (l.head) pts.push(-l.head[0], l.head[1], l.head[2]);
      for (let j = l.pts.length - 3; j >= 0; j -= 3) pts.push(-l.pts[j], l.pts[j + 1], l.pts[j + 2]);
      const m = pts.length / 3;
      if (m < 2) continue;
      const dist = [0];
      for (let j = 1; j < m; j++) dist.push(dist[j - 1] + Math.hypot(pts[j * 3] - pts[j * 3 - 3], pts[j * 3 + 1] - pts[j * 3 - 2], pts[j * 3 + 2] - pts[j * 3 - 1]));
      const total = dist[m - 1] || 1;
      evalMinMaxGradient(T.colorOverLifetime, l.age, rand01(l.seed, 151), lc);
      const w = [], c = [], u = [];
      for (let j = 0; j < m; j++) {
        const f = dist[j] / total;
        w.push(l.width * evalMinMax(T.widthOverTrail, f, rand01(l.seed, 152)) * 0.5);
        evalMinMaxGradient(T.colorOverTrail, f, rand01(l.seed, 153), gc);
        c.push(gammaToLinear(Math.max(0, gc[0] * lc[0] * l.color[0])), gammaToLinear(Math.max(0, gc[1] * lc[1] * l.color[1])),
          gammaToLinear(Math.max(0, gc[2] * lc[2] * l.color[2])), gc[3] * lc[3] * l.color[3]);
        u.push(T.textureMode === 1 ? dist[j] * T.textureScale[0] : f);
      }
      strips.push({ pts, w, c, u });
    }
    writeRibbons(tr, strips, camL);
  }

  /* ---------------- 播放控制 ---------------- */

  play() {
    if (this.atEnd) { this.seek(0); this.atEnd = false; }
    this.playing = true;
  }

  pause() { this.playing = false; }

  /** 跳到时间线上的 t 秒（从头重新模拟） */
  seek(t) {
    t = Math.max(0, Math.min(this.length, t));
    this.cycleBase = 0;
    this.atEnd = false;
    this.sim.seek(t);
    this.dirty = true;
  }

  restart() {
    this.sim.reset();
    this.cycleBase = 0;
    this.atEnd = false;
    this.dirty = true;
  }

  setSpeed(s) { this.speed = s; }
  setLoop(b) { this.loop = !!b; if (b && this.atEnd) this.atEnd = false; }

  timeInfo() {
    return {
      time: Math.min(this.length, Math.max(0, this.sim.time - this.cycleBase)), duration: this.length, playing: this.playing,
      speed: this.speed, loop: this.loop, clip: null, particles: this.sim.particleCount(),
    };
  }

  /**
   * 估算整个时间线上的包围盒（three 世界坐标）：按 0.1 秒采样一遍模拟，然后回到当前时间。
   */
  computeBounds() {
    const box = new THREE.Box3();
    const keep = this.sim.time - this.cycleBase;
    this.sim.reset();
    const p = new THREE.Vector3();
    const size = [0, 0, 0];
    const xs = [], ys = [], zs = [], rs = [];
    const shift = new THREE.Vector3();
    const steps = Math.min(120, Math.ceil(this.length / 0.1));
    for (let s = 0; s <= steps; s++) {
      this.motionShift(shift);
      for (const v of this.views) {
        if ((v.kind === 'none' && !v.trail) || v.shown === false) continue;
        const sim = v.sim;
        const d = sim.data;
        const local = v.cfg.simulationSpace !== 1;
        // 每个系统每次最多取 200 个粒子，避免粒子多的系统主导分位数
        const stride = Math.max(1, Math.floor(sim.count / 200));
        for (let i = 0; i < sim.count; i += stride) {
          const o = i * P_STRIDE;
          p.set(-d[o + PF.px], d[o + PF.py], d[o + PF.pz]);
          if (local) p.applyMatrix4(v.matrix3);
          p.sub(shift); // 移动预览：取相对特效自身的范围（相机会跟随）
          sim.particleSize(i, size);
          // 可见半径：面片取大小的一半，网格粒子乘以网格的包围球半径；很大的光晕 / 背景面片限制在 4 以内
          const s = Math.max(Math.abs(size[0]), Math.abs(size[1]), v.kind === 'mesh' ? Math.abs(size[2]) : 0);
          const r = Math.min(v.kind === 'mesh' ? s * (v.meshRadius || 0.5) : s * 0.5, 4);
          xs.push(p.x - r, p.x + r); ys.push(p.y - r, p.y + r); zs.push(p.z - r, p.z + r);
          rs.push(r);
        }
      }
      for (let k = 0; k < 6; k++) this.sim.tick();
    }
    if (xs.length) {
      // 按 3%～97% 分位数取范围（少数飞得很远的火花不影响取景），再按典型粒子半径外扩
      const q = (arr, f) => { const a = Float32Array.from(arr).sort(); return a[Math.min(a.length - 1, Math.max(0, Math.round((a.length - 1) * f)))]; };
      const pad = Math.min(q(rs, 0.5) * 0.25, 0.5);
      box.min.set(q(xs, 0.03) - pad, q(ys, 0.03) - pad, q(zs, 0.03) - pad);
      box.max.set(q(xs, 0.97) + pad, q(ys, 0.97) + pad, q(zs, 0.97) + pad);
    }
    for (const st of this.statics) {
      if (!st.mesh) continue;
      st.mesh.updateMatrixWorld(true);
      if (!st.mesh.geometry.boundingBox) st.mesh.geometry.computeBoundingBox();
      box.union(st.mesh.geometry.boundingBox.clone().applyMatrix4(st.mesh.matrixWorld));
    }
    this.sim.reset();
    this.cycleBase = 0;
    if (keep > 0) this.sim.seek(keep);
    this.dirty = true;
    if (box.isEmpty()) box.set(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1));
    return box;
  }

  /** 检视面板 / 测试 API 用的摘要 */
  summary() {
    const modules = {};
    const add = (k) => { modules[k] = (modules[k] || 0) + 1; };
    const render = {};
    for (const v of this.views) {
      const c = v.cfg;
      if (c.shape) add('Shape');
      if (c.velocity) add('Velocity over Lifetime');
      if (c.limit) add('Limit Velocity');
      if (c.force) add('Force over Lifetime');
      if (c.color) add('Color over Lifetime');
      if (c.colorBySpeed) add('Color by Speed');
      if (c.size) add('Size over Lifetime');
      if (c.sizeBySpeed) add('Size by Speed');
      if (c.rotation) add('Rotation over Lifetime');
      if (c.rotationBySpeed) add('Rotation by Speed');
      if (c.noise) add('Noise');
      if (c.uv) add('Texture Sheet');
      if (c.customData) add('Custom Data');
      if (c.sub.length) add('Sub Emitters');
      if (c.trails) add('Trails');
      const rk = v.kind === 'none' ? '不渲染' : v.kind === 'mesh' ? 'Mesh' : ['Billboard', 'Stretched', 'Horizontal', 'Vertical'][v.rcfg.renderMode] || 'Billboard';
      render[rk] = (render[rk] || 0) + 1;
    }
    return {
      systems: this.views.length,
      subEmitters: this.views.filter(v => v.sim.isSubEmitter).length,
      looping: this.sim.looping,
      length: this.length,
      modules,
      render,
      statics: this.statics.filter(s => s.mesh).length,
      trailRenderers: this.trailRenderers.length,
      motion: this.motion.enabled,
      wantsMotion: this.wantsMotion,
      scripts: this.scripts.map(s => s.kind),
      unsupported: { ...this.unsupported },
      warnings: this.warnings.slice(),
      errors: this.views.filter(v => v.error).map(v => v.path + '：' + v.error),
      nested: this.tree.instances,
    };
  }

  /** 拖尾渲染器的状态（测试 API） */
  trailRenderersInfo() {
    return this.trailRenderers.map(tr => ({
      name: tr.node.name, points: tr.points.length, head: tr.head ? tr.head.map(v => +v.toFixed(3)) : null, time: tr.time,
      indices: tr.ribbon && tr.ribbon.geometry.drawRange ? tr.ribbon.geometry.drawRange.count : 0, material: tr.mesh ? tr.mesh.material.name : null,
      visible: tr.mesh ? tr.mesh.visible : false,
    }));
  }

  /** 每个粒子系统的状态（测试 API） */
  systemsInfo() {
    return this.views.map(v => ({
      name: v.name, path: v.path, render: v.kind, align: v.align ?? null, particles: v.sim.count, looping: v.cfg.looping,
      duration: v.cfg.duration, subEmitter: v.sim.isSubEmitter, material: v.mesh ? v.mesh.material.name : null,
      uber: v.mesh ? !!v.mesh.material.userData.upvVfx.uber : null, keywords: v.mesh ? v.mesh.material.userData.upvVfx.keywords : [],
      trails: !!v.trail, error: v.error,
    }));
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.root.parent) this.root.parent.remove(this.root);
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) {
      m.userData.disposed = true;
      if (!m.uniforms) for (const k of Object.keys(m)) { const v = m[k]; if (v && v.isTexture) v.dispose(); }
      m.dispose();
    }
    for (const t of this.textures) t.dispose();
    this.geometries.clear();
    this.materials.clear();
    this.textures = [];
  }
}

/** 解析 TrailRenderer 组件 */
function parseTrailRenderer(node, comp) {
  const d = comp.data;
  const P = d.m_Parameters || {};
  const mats = Array.isArray(d.m_Materials) ? d.m_Materials : [];
  return {
    node, comp,
    time: Math.max(0.01, Number(d.m_Time) || 5),
    minVertexDistance: Math.max(1e-4, Number(d.m_MinVertexDistance) || 0.1),
    widthMultiplier: Number.isFinite(P.widthMultiplier) ? P.widthMultiplier : 1,
    widthCurve: parseCurve(P.widthCurve),
    gradient: parseGradient(P.colorGradient),
    textureMode: Number(P.textureMode) || 0,
    textureScale: [Number(P.textureScale && P.textureScale.x) || 1, Number(P.textureScale && P.textureScale.y) || 1],
    material: mats[0] && String(mats[0].fileID) !== '0' ? mats[0] : null,
    sortingOrder: Number(d.m_SortingOrder) || 0,
    emitting: Number(d.m_Emitting ?? 1) !== 0,
    points: [],
    head: null,
    mesh: null,
    ribbon: null,
  };
}

/**
 * 把若干条折线写成面向相机的条带（每个点两侧各一个顶点）。
 * @param {{geometry:THREE.BufferGeometry, cap:number}} holder 几何体与容量（按需扩容）
 * @param {{pts:number[], w:number[], c:number[], u:number[]}[]} strips 点（xyz，头 → 尾）、半宽、线性 RGBA、U 坐标
 * @param {THREE.Vector3} cam 相机位置（与点同一空间）
 */
function writeRibbons(holder, strips, cam) {
  let verts = 0;
  for (const s of strips) verts += (s.pts.length / 3) * 2;
  if (verts > holder.cap) {
    let cap = Math.max(256, holder.cap);
    while (cap < verts) cap *= 2;
    holder.geometry.dispose();
    holder.pos = new THREE.BufferAttribute(new Float32Array(cap * 3), 3).setUsage(THREE.DynamicDrawUsage);
    holder.col = new THREE.BufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    holder.uv = new THREE.BufferAttribute(new Float32Array(cap * 2), 2).setUsage(THREE.DynamicDrawUsage);
    holder.idx = new THREE.BufferAttribute(new Uint32Array(cap * 3), 1).setUsage(THREE.DynamicDrawUsage);
    holder.geometry.setAttribute('position', holder.pos);
    holder.geometry.setAttribute('aColor', holder.col);
    holder.geometry.setAttribute('uv', holder.uv);
    holder.geometry.setIndex(holder.idx);
    holder.cap = cap;
  }
  if (!holder.cap) return;
  const P = holder.pos.array, C = holder.col.array, UV = holder.uv.array, I = holder.idx.array;
  let vi = 0, ii = 0;
  for (const s of strips) {
    const pts = s.pts;
    const m = pts.length / 3;
    if (m < 2) continue;
    const start = vi;
    for (let j = 0; j < m; j++) {
      const a = Math.max(0, j - 1), b = Math.min(m - 1, j + 1);
      const tx = pts[b * 3] - pts[a * 3], ty = pts[b * 3 + 1] - pts[a * 3 + 1], tz = pts[b * 3 + 2] - pts[a * 3 + 2];
      const vx = cam.x - pts[j * 3], vy = cam.y - pts[j * 3 + 1], vz = cam.z - pts[j * 3 + 2];
      let sx = ty * vz - tz * vy, sy = tz * vx - tx * vz, sz = tx * vy - ty * vx;
      const sl = Math.hypot(sx, sy, sz) || 1;
      const w = s.w[j];
      sx = sx / sl * w; sy = sy / sl * w; sz = sz / sl * w;
      for (let k = 0; k < 2; k++) {
        const sign = k ? -1 : 1;
        P[vi * 3] = pts[j * 3] + sx * sign; P[vi * 3 + 1] = pts[j * 3 + 1] + sy * sign; P[vi * 3 + 2] = pts[j * 3 + 2] + sz * sign;
        C[vi * 4] = s.c[j * 4]; C[vi * 4 + 1] = s.c[j * 4 + 1]; C[vi * 4 + 2] = s.c[j * 4 + 2]; C[vi * 4 + 3] = s.c[j * 4 + 3];
        UV[vi * 2] = s.u[j]; UV[vi * 2 + 1] = k;
        vi++;
      }
    }
    for (let j = 0; j < m - 1; j++) {
      const a = start + j * 2;
      I[ii++] = a; I[ii++] = a + 1; I[ii++] = a + 2;
      I[ii++] = a + 1; I[ii++] = a + 3; I[ii++] = a + 2;
    }
  }
  for (const a of [holder.pos, holder.col, holder.uv]) { a.clearUpdateRanges(); a.addUpdateRange(0, Math.max(1, vi) * a.itemSize); a.needsUpdate = true; }
  holder.idx.clearUpdateRanges(); holder.idx.addUpdateRange(0, Math.max(1, ii)); holder.idx.needsUpdate = true;
  holder.geometry.setDrawRange(0, ii);
}

/**
 * 构建特效。
 * @param {string} text 预制体 YAML
 * @param {object} ctx 见 VfxEffect 构造函数
 */
export async function buildEffect(text, ctx) {
  const fx = new VfxEffect(text, ctx);
  await fx.init();
  return fx;
}
