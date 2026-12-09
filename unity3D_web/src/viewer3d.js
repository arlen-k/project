/**
 * 3D 视图：渲染器、相机、灯光、地面网格、自动取景、动画播放。
 * 只在需要时渲染（交互 / 播放动画 / 贴图到位），空闲时不占 CPU。
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { disposeObject, geometryCounts } from './fbx.js';

/**
 * 阴影用的深度材质（所有网格共用，作为 customDepthMaterial）。
 *
 * three 的 WebGLShadowMap 渲染每个投影物体前都会执行 depthMaterial.map = material.map，而共享深度材质的着色器
 * 一旦带了 map，之后遇到没有贴图的物体（例如新模型加载期间的中性材质）时 map uniform 不会被清空，仍指向上一个
 * 模型的贴图；那张贴图若已释放，就会被重新上传，而且再也没有人释放它（显存泄漏）。
 * 不透明物体的深度用不到贴图：只有 alphaTest 需要，而那种情况 three 会为每个材质单独克隆一份深度材质，
 * 并随该材质一起释放。所以这里把 map / alphaMap / displacementMap 固定为 null，深度着色器从不引用任何贴图。
 */
export function makeShadowDepthMaterial() {
  const m = new THREE.MeshDepthMaterial();
  for (const k of ['map', 'alphaMap', 'displacementMap']) {
    Object.defineProperty(m, k, { configurable: true, enumerable: true, get: () => null, set: () => {} });
  }
  m.name = 'upv-shadow-depth';
  return m;
}

/**
 * 透明物体排序：渲染顺序（renderOrder）相同时，特效对象按 userData.upvSortKey（到相机的距离 + Unity 的 Sorting Fudge）
 * 由远到近绘制；其它物体与 three 默认规则一致。
 */
export function transparentSort(a, b) {
  if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
  if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
  const ka = a.object.userData.upvSortKey;
  const kb = b.object.userData.upvSortKey;
  if (ka !== undefined && kb !== undefined && ka !== kb) return kb - ka;
  if (a.z !== b.z) return b.z - a.z;
  return a.id - b.id;
}

/** 特效视图的背景色（不透明背景：加色粒子与泛光在 HDR 缓冲区里按线性空间混合） */
export const VFX_BACKGROUND = 0x141a17;

/** 特效的默认观察方向：侧前上方（沿 Z 发射的激光、子弹从侧面看得清，地面光圈也不会太扁） */
export const VFX_VIEW_DIR = new THREE.Vector3(0.95, 0.5, 0.55);

export class Viewer3D {
  /**
   * @param {HTMLElement} host
   * @param {{onFrame?:(v:Viewer3D)=>void, onFinished?:()=>void, onError?:(e:Error)=>void}} [hooks]
   */
  constructor(host, hooks = {}) {
    this.host = host;
    this.hooks = hooks;
    this.ok = false;
    try {
      this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    } catch (err) {
      this.error = err;
      return;
    }
    this.ok = true;
    const r = this.renderer;
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.NeutralToneMapping;
    r.toneMappingExposure = 1.0;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.setClearColor(0x000000, 0);
    r.setTransparentSort(transparentSort);
    r.domElement.classList.add('gl');
    host.appendChild(r.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
    this.camera.position.set(1.5, 1, 2.5);

    // 环境光照（程序生成的房间环境，无外部文件）
    const pmrem = new THREE.PMREMGenerator(r);
    const env = new RoomEnvironment();
    this.envMap = pmrem.fromScene(env, 0.04).texture;
    env.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
    pmrem.dispose();
    this.scene.environment = this.envMap;
    this.scene.environmentIntensity = 0.45;

    this.hemi = new THREE.HemisphereLight(0xeaf2ff, 0x3b3328, 1.1);
    this.scene.add(this.hemi);
    this.key = new THREE.DirectionalLight(0xfff4e5, 2.4);
    this.key.castShadow = true;
    this.key.shadow.mapSize.set(2048, 2048);
    this.key.shadow.bias = -0.0005;
    this.key.shadow.normalBias = 0.02;
    this.scene.add(this.key, this.key.target);
    this.fill = new THREE.DirectionalLight(0xbcd2ff, 0.7);
    this.scene.add(this.fill, this.fill.target);
    this.shadowDepth = makeShadowDepthMaterial();

    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.28 }));
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.receiveShadow = true;
    this.scene.add(this.ground);
    this.grid = null;
    this.showGrid = true;

    this.content = new THREE.Group();
    this.scene.add(this.content);
    this.object = null;
    this.skeletonHelper = null;
    this.wireframe = false;

    this.controls = new OrbitControls(this.camera, r.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener('change', () => this.invalidate());
    // 用户动过相机后，播放动画时不再自动调整取景
    this.userCamera = false;
    this.controls.addEventListener('start', () => { this.userCamera = true; });

    this.timer = new THREE.Timer();
    this.timer.connect(document);
    this.mixer = null;
    this.action = null;
    this.playing = false;
    this.speed = 1;
    this.needsRender = true;
    this.active = true;
    this.restPose = null;
    this.effect = null; // 正在显示的特效（vfx.js 的 VfxEffect）
    this.post = null; // 特效用的后处理（HDR 缓冲区 + 泛光 + 输出），第一次显示特效时创建
    this.bloomOn = true;

    this._resize = () => {
      const w = Math.max(1, host.clientWidth);
      const hh = Math.max(1, host.clientHeight);
      r.setSize(w, hh, false);
      if (this.post) { this.post.composer.setSize(w, hh); this.post.bloom.resolution.set(w, hh); }
      this.camera.aspect = w / hh;
      this.camera.updateProjectionMatrix();
      this.invalidate();
    };
    this._ro = new ResizeObserver(this._resize);
    this._ro.observe(host);
    this._resize();
    r.setAnimationLoop(t => this._tick(t));
  }

  invalidate() { this.needsRender = true; }

  /**
   * 3D 视图被 2D 视图遮住时设为 false：不推进动画、不渲染（播放状态保留，恢复后继续）。
   * @param {boolean} on
   */
  setActive(on) {
    on = !!on;
    if (this.active === on) return;
    this.active = on;
    if (on) this.invalidate();
  }

  _tick(timestamp) {
    this.timer.update(timestamp); // 隐藏期间也更新计时器，恢复时第一帧的 dt 不会突增
    if (!this.active) return;
    const dt = Math.min(this.timer.getDelta(), 0.1);
    const moved = this.controls.update();
    if (this.effect) {
      const wasPlaying = this.effect.playing;
      if (this.effect.update(dt, this.camera)) this.needsRender = true;
      this.followEffect();
      if (wasPlaying && this.hooks.onFrame) this.hooks.onFrame(this);
      if (wasPlaying && !this.effect.playing && this.hooks.onFinished) this.hooks.onFinished();
    }
    if (this.mixer && this.playing && this.action) {
      this.mixer.update(dt);
      this.needsRender = true;
      if (this.hooks.onFrame) this.hooks.onFrame(this);
    }
    if (this.needsRender || moved) {
      this.needsRender = false;
      try {
        this.renderFrame();
      } catch (err) {
        if (this.hooks.onError) this.hooks.onError(err);
      }
    }
  }

  renderFrame() {
    if (this.effect && this.post) this.post.composer.render();
    else this.renderer.render(this.scene, this.camera);
  }

  /** 截图（同步渲染一帧后读出） */
  snapshot() {
    if (this.effect) { this.effect.update(0, this.camera); this.followEffect(); }
    this.renderFrame();
    return this.renderer.domElement.toDataURL('image/png');
  }

  /** 特效后处理：HalfFloat 缓冲区（4× MSAA）→ 泛光 → 色调映射与 sRGB 输出 */
  ensurePost() {
    if (this.post) return this.post;
    const r = this.renderer;
    const size = r.getSize(new THREE.Vector2());
    const rt = new THREE.WebGLRenderTarget(size.x * r.getPixelRatio(), size.y * r.getPixelRatio(), { type: THREE.HalfFloatType, samples: 4 });
    const composer = new EffectComposer(r, rt);
    composer.setPixelRatio(r.getPixelRatio());
    composer.setSize(size.x, size.y);
    composer.addPass(new RenderPass(this.scene, this.camera));
    // 近似演示场景的后处理（Bloom：强度 3、阈值 0.6 gamma）
    const bloom = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), 0.8, 0.45, 0.42);
    bloom.enabled = this.bloomOn;
    composer.addPass(bloom);
    composer.addPass(new OutputPass());
    this.post = { composer, bloom };
    return this.post;
  }

  /**
   * 显示 / 移除特效。特效对象（effect.root）由调用方通过 setObject 放进场景；这里切换渲染管线与播放控制。
   * @param {object|null} fx
   */
  setEffect(fx) {
    this.effect = fx;
    // 特效模式不做色调映射，灯光调暗（特效里的角色替身等受光网格不至于过曝、被泛光放大）
    const lights = [this.hemi, this.key, this.fill];
    if (!this._lightBase) this._lightBase = { i: lights.map(l => l.intensity), env: this.scene.environmentIntensity };
    const k = fx ? 0.4 : 1;
    lights.forEach((l, i) => { l.intensity = this._lightBase.i[i] * k; });
    this.scene.environmentIntensity = this._lightBase.env * k;
    if (fx) {
      this.ensurePost();
      this.scene.background = new THREE.Color(VFX_BACKGROUND);
      this.renderer.toneMapping = THREE.NoToneMapping; // 演示场景的色调映射为 None
      this.ground.visible = false;
      this.stopAnimation();
    } else {
      this.scene.background = null;
      this.renderer.toneMapping = THREE.NeutralToneMapping;
      this.ground.visible = this.showGrid;
    }
    this.invalidate();
  }

  /** 移动预览时相机与旋转中心跟随特效平移 */
  followEffect() {
    if (!this.effect || !this.effect.motionShift) return;
    const s = this.effect.motionShift(this._followTmp || (this._followTmp = new THREE.Vector3()));
    if (!this._followLast) this._followLast = new THREE.Vector3();
    const dx = s.x - this._followLast.x, dy = s.y - this._followLast.y, dz = s.z - this._followLast.z;
    if (dx || dy || dz) {
      this.camera.position.x += dx; this.camera.position.y += dy; this.camera.position.z += dz;
      this.controls.target.x += dx; this.controls.target.y += dy; this.controls.target.z += dz;
      this._followLast.copy(s);
      this.needsRender = true;
    }
  }

  /** 以特效当前位移为基准重新开始跟随（取景后调用） */
  syncFollow() {
    if (!this._followLast) this._followLast = new THREE.Vector3();
    if (this.effect && this.effect.motionShift) this.effect.motionShift(this._followLast); else this._followLast.set(0, 0, 0);
  }

  setBloom(on) {
    this.bloomOn = !!on;
    if (this.post) this.post.bloom.enabled = this.bloomOn;
    this.invalidate();
  }

  /**
   * 显示一个新对象（替换旧对象）。
   * @param {THREE.Object3D|null} obj
   * @param {{dispose?:boolean, frame?:boolean}} [opts] dispose=false 时不释放旧对象（由调用方负责）
   */
  setObject(obj, opts = {}) {
    this.stopAnimation();
    if (this.mixer) { this.mixer.uncacheRoot(this.mixer.getRoot()); this.mixer = null; }
    if (this.skeletonHelper) { this.scene.remove(this.skeletonHelper); this.skeletonHelper.dispose(); this.skeletonHelper = null; }
    if (this.object) {
      this.content.remove(this.object);
      if (opts.dispose !== false) disposeObject(this.object);
    }
    this.object = obj;
    this.restPose = null;
    this.lastBounds = null;
    this.autoBox = null;
    if (obj) {
      obj.traverse(o => {
        if (o.isMesh && obj.userData.upvVfx) {
          o.castShadow = false; // 特效对象不投影（实例化粒子的位置在着色器里计算，深度材质画不对）
          o.receiveShadow = false;
        } else if (o.isMesh) {
          o.castShadow = true;
          o.receiveShadow = false;
          o.customDepthMaterial = this.shadowDepth; // 见 makeShadowDepthMaterial：避免阴影通道引用已释放的贴图
          if (o.isSkinnedMesh) o.frustumCulled = false; // 动画可能让网格超出初始包围盒
        }
      });
      this.content.add(obj);
      this.applyWireframe();
      if (this._skeletonOn) this.setSkeleton(true);
      if (opts.frame !== false) this.frame();
      this.modelBounds = this.lastBounds; // 绑定姿态下的尺寸（信息面板用）
    } else {
      this.modelBounds = null;
    }
    this.invalidate();
  }

  /** 计算可见网格的包围盒（世界坐标） */
  bounds() {
    const box = new THREE.Box3();
    if (!this.object) return box;
    // 必须用 updateMatrixWorld：SkinnedMesh 在其中同步 bindMatrixInverse（updateWorldMatrix 不会）
    this.scene.updateMatrixWorld(true);
    this.object.traverseVisible(o => {
      if (!o.isMesh || !o.geometry) return;
      const b = new THREE.Box3();
      if (o.isSkinnedMesh) {
        o.skeleton.update();
        b.expandByObject(o, true);
      } else {
        if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
        b.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld);
      }
      box.union(b);
    });
    return box;
  }

  /**
   * 自动取景：相机对准包围盒，并调整地面、网格与阴影范围。
   * @param {THREE.Box3} [boxOverride] 指定包围盒（默认取当前姿态下可见网格的包围盒）
   * @param {THREE.Vector3} [viewDir] 相机相对目标的方向（默认右前上方）
   */
  frame(boxOverride, viewDir) {
    const box = boxOverride ? boxOverride.clone() : this.bounds();
    if (box.isEmpty()) return;
    this.autoBox = box.clone();
    // 按当前姿态（通常是绑定姿态）取景时记为“新鲜”：第一次播放片段时改按片段的实际动作范围取景
    this.autoBoxFresh = !boxOverride;
    this.userCamera = false;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(size.length() / 2, 1e-3);
    // 按包围盒 8 个角点精确求取景距离（比外接球更紧凑，扁平 / 细长模型不会显得太小）
    const dir = (viewDir ? viewDir.clone() : new THREE.Vector3(0.55, 0.32, 1)).normalize();
    const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), dir).normalize();
    const camUp = new THREE.Vector3().crossVectors(dir, right).normalize();
    const tanV = Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2);
    const tanH = tanV * this.camera.aspect;
    let dist = 0;
    const v = new THREE.Vector3();
    for (let i = 0; i < 8; i++) {
      v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(center);
      const z = v.dot(dir);
      dist = Math.max(dist, z + Math.abs(v.dot(right)) / tanH, z + Math.abs(v.dot(camUp)) / tanV);
    }
    dist = Math.max(dist * 1.18, radius * 0.6);
    this.camera.position.copy(center).addScaledVector(dir, dist);
    this.camera.near = Math.max(dist / 200, 1e-4);
    this.camera.far = dist * 50 + radius * 10;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(center);
    this.controls.maxDistance = dist * 20;
    this.controls.minDistance = radius * 0.05;
    this.controls.update();

    // 地面放在 y=0（Unity 原点）或模型最低点，取较低者
    const groundY = Math.min(0, box.min.y);
    const maxDim = Math.max(size.x, size.y, size.z);
    const step = Math.pow(10, Math.floor(Math.log10(maxDim || 1)));
    const extent = Math.max(step * 20, maxDim * 4, this.gridMin || 0);
    if (this.grid) { this.scene.remove(this.grid); this.grid.geometry.dispose(); this.grid.material.dispose(); }
    const divisions = Math.round(extent / (step / 2));
    this.grid = new THREE.GridHelper(extent, Math.min(divisions, 400), 0x7c8a80, 0x3a433d);
    this.grid.material.transparent = true;
    this.grid.material.opacity = 0.45;
    this.grid.material.depthWrite = false;
    this.grid.position.y = groundY;
    this.grid.visible = this.showGrid;
    this.scene.add(this.grid);
    this.ground.scale.set(extent, extent, 1);
    this.ground.position.set(center.x, groundY - radius * 0.001, center.z);
    this.ground.visible = this.showGrid;

    const keyDir = new THREE.Vector3(0.6, 1.2, 0.8).normalize();
    this.key.position.copy(center).addScaledVector(keyDir, radius * 4);
    this.key.target.position.copy(center);
    const sc = this.key.shadow.camera;
    const s = radius * 2.2;
    sc.left = -s; sc.right = s; sc.top = s; sc.bottom = -s;
    sc.near = radius * 0.5; sc.far = radius * 10;
    sc.updateProjectionMatrix();
    this.fill.position.copy(center).addScaledVector(new THREE.Vector3(-0.8, 0.4, -0.6).normalize(), radius * 4);
    this.fill.target.position.copy(center);
    this.lastBounds = { box, size, center, radius };
    this.invalidate();
  }

  /**
   * 播放新片段后调用（用户没有手动调整过相机时才生效）：在片段的若干时间点采样包围盒，
   *  - 模型刚加载后的第一个片段：按片段的动作范围重新取景（绑定姿态常是 T 形，比实际动作大或小）；
   *  - 之后的片段：动作超出当前取景（飞行、跳跃、倒地）时扩大取景，只扩大不缩小，避免来回跳动。
   * @returns {boolean} 是否重新取景
   */
  fitAction(samples = 8) {
    const a = this.action;
    if (!this.mixer || !a || this.userCamera || !this.autoBox || !this.object) return false;
    const d = a.getClip().duration;
    const keepTime = a.time;
    const keepPaused = a.paused;
    const keepEnabled = a.enabled;
    const fresh = this.autoBoxFresh;
    const union = fresh ? new THREE.Box3() : this.autoBox.clone();
    a.enabled = true;
    a.paused = true; // 暂停时 mixer.update(0) 只按 a.time 采样，不推进时间、不触发 finished
    for (let i = 0; i <= samples; i++) {
      a.time = Math.min(d * i / samples, Math.max(0, d - 1e-3));
      this.mixer.update(0);
      union.union(this.bounds());
    }
    a.time = keepTime;
    a.paused = keepPaused;
    a.enabled = keepEnabled;
    this.mixer.update(0);
    this.autoBoxFresh = false;
    if (union.isEmpty()) return false;
    const b = this.autoBox;
    const s0 = b.getSize(new THREE.Vector3());
    const tol = Math.max(s0.x, s0.y, s0.z) * 0.04;
    const grew = union.min.x < b.min.x - tol || union.min.y < b.min.y - tol || union.min.z < b.min.z - tol
      || union.max.x > b.max.x + tol || union.max.y > b.max.y + tol || union.max.z > b.max.z + tol;
    const shrank = fresh && (union.min.x > b.min.x + tol || union.min.y > b.min.y + tol || union.min.z > b.min.z + tol
      || union.max.x < b.max.x - tol || union.max.y < b.max.y - tol || union.max.z < b.max.z - tol);
    const refit = grew || shrank;
    if (refit) this.frame(union);
    this.invalidate();
    return refit;
  }

  setGrid(on) {
    this.showGrid = on;
    if (this.grid) this.grid.visible = on;
    this.ground.visible = on && !this.effect;
    this.invalidate();
  }

  setWireframe(on) {
    this.wireframe = on;
    this.applyWireframe();
  }

  applyWireframe() {
    if (!this.object) return;
    this.object.traverse(o => {
      if (!o.isMesh) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) if (m && 'wireframe' in m) m.wireframe = this.wireframe;
    });
    this.invalidate();
  }

  setSkeleton(on) {
    this._skeletonOn = on;
    if (this.skeletonHelper) { this.scene.remove(this.skeletonHelper); this.skeletonHelper.dispose(); this.skeletonHelper = null; }
    if (on && this.object) {
      let hasBones = false;
      this.object.traverse(o => { if (o.isBone) hasBones = true; });
      if (hasBones) {
        this.skeletonHelper = new THREE.SkeletonHelper(this.object);
        this.skeletonHelper.material.depthTest = false;
        this.skeletonHelper.material.transparent = true;
        this.scene.add(this.skeletonHelper);
      }
    }
    this.invalidate();
  }

  /* ---------------- 动画 ---------------- */

  /** 指定动画根（mixer root），并记录静止姿态以便停止时恢复 */
  setAnimationRoot(root) {
    if (this.mixer) { this.mixer.stopAllAction(); this.mixer.uncacheRoot(this.mixer.getRoot()); }
    this.mixer = root ? new THREE.AnimationMixer(root) : null;
    this.action = null;
    this.playing = false;
    this.restPose = [];
    if (root) {
      root.traverse(o => this.restPose.push([o, o.position.clone(), o.quaternion.clone(), o.scale.clone()]));
      this.mixer.addEventListener('finished', () => {
        this.playing = false;
        if (this.hooks.onFinished) this.hooks.onFinished();
        if (this.hooks.onFrame) this.hooks.onFrame(this);
      });
    }
  }

  /**
   * 播放片段。
   * @param {THREE.AnimationClip} clip
   * @param {{loop?:boolean, time?:number, paused?:boolean}} [opts]
   */
  play(clip, opts = {}) {
    if (!this.mixer) throw new Error('没有可播放动画的模型');
    const prev = this.action;
    if (prev) { prev.stop(); this.mixer.uncacheAction(prev.getClip()); }
    const a = this.mixer.clipAction(clip);
    a.setLoop(opts.loop === false ? THREE.LoopOnce : THREE.LoopRepeat, Infinity);
    a.clampWhenFinished = true;
    a.timeScale = this.speed;
    a.reset();
    a.play();
    a.time = Math.max(0, Math.min(opts.time || 0, clip.duration));
    this.action = a;
    this.mixer.update(0);
    this.playing = !opts.paused;
    a.paused = !!opts.paused;
    this.invalidate();
    if (this.hooks.onFrame) this.hooks.onFrame(this);
  }

  pause() {
    if (this.effect) { this.effect.pause(); this.invalidate(); if (this.hooks.onFrame) this.hooks.onFrame(this); return; }
    if (!this.action) return;
    this.playing = false;
    this.action.paused = true;
    if (this.hooks.onFrame) this.hooks.onFrame(this);
  }

  resume() {
    if (this.effect) { this.effect.play(); this.invalidate(); return; }
    if (!this.action) return;
    // 单次播放已结束时从头开始
    if (this.action.loop === THREE.LoopOnce && this.action.time >= this.action.getClip().duration - 1e-4) {
      this.action.reset();
      this.action.play();
    }
    this.action.paused = false;
    this.action.enabled = true;
    this.playing = true;
  }

  seek(t) {
    if (this.effect) { this.effect.seek(t); this.effect.update(0, this.camera); this.followEffect(); this.invalidate(); if (this.hooks.onFrame) this.hooks.onFrame(this); return; }
    if (!this.action) return;
    const d = this.action.getClip().duration;
    this.action.enabled = true;
    this.action.time = Math.max(0, Math.min(t, d));
    this.mixer.update(0);
    this.invalidate();
    if (this.hooks.onFrame) this.hooks.onFrame(this);
  }

  setSpeed(s) {
    this.speed = s;
    if (this.effect) this.effect.setSpeed(s);
    if (this.action) this.action.timeScale = s;
  }

  setLoop(loop) {
    if (this.effect) { this.effect.setLoop(loop); return; }
    if (!this.action) return;
    this.action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
  }

  /** 停止动画并恢复静止姿态 */
  stopAnimation() {
    if (this.mixer) this.mixer.stopAllAction();
    if (this.action) this.mixer && this.mixer.uncacheAction(this.action.getClip());
    this.action = null;
    this.playing = false;
    if (this.restPose) {
      for (const [o, p, q, s] of this.restPose) { o.position.copy(p); o.quaternion.copy(q); o.scale.copy(s); }
    }
    this.invalidate();
  }

  timeInfo() {
    if (this.effect) return this.effect.timeInfo();
    const a = this.action;
    if (!a) return { time: 0, duration: 0, playing: false, speed: this.speed, loop: false, clip: null };
    return { time: a.time, duration: a.getClip().duration, playing: this.playing, speed: this.speed, loop: a.loop !== THREE.LoopOnce, clip: a.getClip().name };
  }

  /**
   * 统计可见网格信息。
   * vertices：FBX 控制点数（建模软件里看到的顶点数；非 FBX 几何体为不同位置的顶点数）；
   * renderVertices：按全部顶点属性（法线、UV、蒙皮…）合并后的顶点数（≈ Unity 导入后显示的顶点数）；
   * gpuVertices：FBXLoader 生成的非索引几何体的顶点数（= 3 × 三角面）。
   */
  stats() {
    const out = { meshes: 0, vertices: 0, renderVertices: 0, gpuVertices: 0, triangles: 0, bones: 0, materials: 0, size: [0, 0, 0] };
    if (!this.object) return out;
    const bones = new Set();
    this.object.traverseVisible(o => {
      if (!o.isMesh || !o.geometry) return;
      if (o.userData.upvFigure) {
        // 骨架小人（没有网格的骨骼动画）：只统计骨骼
        if (o.skeleton) for (const b of o.skeleton.bones) if (b.isBone) bones.add(b);
        return;
      }
      out.meshes++;
      const g = o.geometry;
      const c = geometryCounts(g);
      out.vertices += c.vertices;
      out.renderVertices += c.welded;
      out.gpuVertices += c.count;
      out.triangles += c.triangles;
      out.materials += Array.isArray(o.material) ? o.material.length : 1;
      if (o.isSkinnedMesh && o.skeleton) for (const b of o.skeleton.bones) bones.add(b);
    });
    out.bones = bones.size;
    // 内容容器已按 Unity 导入缩放，世界坐标即 Unity 单位
    const b = this.modelBounds || this.lastBounds;
    if (b) out.size = [b.size.x, b.size.y, b.size.z];
    return out;
  }

  dispose() {
    this.renderer.setAnimationLoop(null);
    this._ro.disconnect();
    this.timer.dispose();
    this.setObject(null);
    this.shadowDepth.dispose();
    if (this.post) { this.post.composer.dispose(); this.post.bloom.dispose(); }
    this.renderer.dispose();
  }
}
