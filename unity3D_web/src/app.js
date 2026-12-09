/**
 * 应用主体：资源包加载、选择与视图调度、模型/材质/动画组装、测试 API。
 */

import * as THREE from 'three';
import { h, setChildren, fmtBytes, fmtNum, hexColor } from './dom.js';
import { readUnityPackage } from './package.js';
import { parseMeta, parseMaterial, parsePrefab, parseController, meshRenderers, effectRenderers, isNullRef, isParticleMaterial, RENDER_MODES } from './unity.js';
import { buildModelGroups, findGroupFor, splitAnimName, stem, groupFolderOf, fbxToScan, animCounterpart, normName } from './analyze.js';
import { readFbxInfo, readFbxInfoBlob, resolveClipRanges } from './fbxinfo.js';
import { scanFbxBlob, fbxRole } from './fbxscan.js';
import { parseAnimClipSummary } from './animclip.js';
import { parseFbx, extractTakes, buildBindingIndex, retargetTake, subclip, makeInPlace, buildSkeletonFigure, disposeObject, disposeMaterial } from './fbx.js';
import { createMaterial, neutralMaterial, renderModeOf } from './materials.js';
import { TextureStore } from './textures.js';
import { buildXlsx, XLSX_MIME } from './xlsx.js';
import { clipTiming, clipWorkbook, exportFileName, fbxVersionLabel, ANIMATION_TYPES, CLIP_SOURCES } from './cliptable.js';
import { Viewer3D, VFX_VIEW_DIR } from './viewer3d.js';
import { buildEffect, builtinMesh, BUILTIN_MESH_GUID } from './vfx.js';
import { nestedPrefabGuids } from './prefabtree.js';
import { Sidebar, KIND_LABELS, displayKind } from './ui-sidebar.js';
import {
  section, kvTable, assetHeader, metaBlock, swatch, colorText, asyncThumb,
  messageView, textureView, textView, hexView, pdfView, audioView, folderView, vfxView, overviewView,
} from './ui-panels.js';

const TEXT_KINDS = new Set(['controller', 'scene', 'asset', 'script', 'shader', 'text', 'anim', 'prefab']);
const TEXT_LIMIT = 512 * 1024;

/** 材质的主贴图槽（第一个确实引用了贴图的槽：_MainTex / _BaseMap / UberParticles 的 _BaseTexture） */
function mainTextureOf(info) {
  if (!info) return null;
  for (const k of ['_MainTex', '_BaseMap', '_BaseTexture', '_Texture']) {
    const t = info.textures[k];
    if (t && t.texture && !isNullRef(t.texture)) return t;
  }
  return null;
}

function sanitizeNodeName(s) {
  return THREE.PropertyBinding.sanitizeNodeName(String(s || ''));
}

/** 给用户看的错误说明：程序内部错误（TypeError 等）不直接显示英文原文 */
function userMessage(err) {
  const msg = (err && err.message) || String(err);
  if (err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError) {
    return '处理该资源时出错（文件内容可能已损坏或不受支持），可以重新选择或换一个资源试试。技术细节：' + msg;
  }
  return msg;
}

export class App {
  constructor(root) {
    this.root = root;
    this.errorsList = [];
    this.selectSeq = 0;
    this.inPlace = true;
    this.clipFilter = '';
    this.animRedirect = null;
    this.resetPackageState();
    this.buildShell();
    this.textures = new TextureStore(guid => this.byGuid.get(guid), {
      inUse: guid => this.textureInUse(guid),
      // 导入设置的 Alpha Source（0 无 / 1 贴图自带 / 2 来自灰度；旧版为 grayScaleToAlpha）
      alphaMode: guid => {
        const t = this.meta(guid).texture;
        if (!t) return 1;
        if (t.alphaUsage !== undefined) return t.alphaUsage;
        return t.grayScaleToAlpha === 1 ? 2 : 1;
      },
    });
    this.viewer = new Viewer3D(this.glHost, {
      onFrame: () => this.scheduleAnimUi(),
      onFinished: () => this.scheduleAnimUi(),
      onError: err => this.reportError('渲染', err),
    });
    if (!this.viewer.ok) this.reportError('WebGL', this.viewer.error || new Error('无法创建 WebGL 上下文'));
    this.showWelcome();
    window.addEventListener('error', e => this.reportError('脚本', e.error || e.message));
    window.addEventListener('unhandledrejection', e => this.reportError('异步', e.reason));
  }

  resetPackageState() {
    this.phase = 'idle';
    this.fileName = '';
    this.totalBytes = 0;
    this.readBytes = 0;
    this.unpackedBytes = 0;
    this.entries = 0;
    this.assets = [];
    this.byGuid = new Map();
    this.byPath = new Map();
    this.groups = [];
    this.prefabInfos = new Map();
    this.metaCache = new Map();
    this.matCache = new Map();
    this.takeCache = new Map();
    this.fbxScans = new Map();
    this.animInfoCache = new Map();
    this.fbxInfoCache = new Map();
    this.animTwins = null;
    this.objectUrls = [];
    this.previewUrls = new Map();
    this.matUsers = null;
    this.texUsers = null;
    this.warning = null;
    this.loadMs = 0;
    this.kindCounts = null;
    this.selected = null;
    this.view = 'empty';
    this.model = null;
    this.previewRec = null;
    this.currentMaterial = null;
    this.currentTexture = null;
    this.busy = 0;
    this.effect = null; // 正在显示的特效 {fx: VfxEffect, asset, bounds}
    this.effectAssets = [];
    this.effectKinds = new Map();
    this.meshCache = new Map();
  }

  /* ================================================================ */
  /* 外壳 DOM                                                          */
  /* ================================================================ */

  buildShell() {
    this.fileInput = h('input', { type: 'file', accept: '.unitypackage,.gz,.tgz,.tar', hidden: true, onchange: () => {
      const f = this.fileInput.files && this.fileInput.files[0];
      if (f) this.loadFile(f);
      this.fileInput.value = '';
    } });
    this.pkgInfo = h('div.pkg-info');
    const top = h('header.topbar',
      h('div.brand', h('span.logo', { 'aria-hidden': 'true' }), h('span', 'Unity 资源包预览')),
      this.pkgInfo,
      h('div.spacer'),
      h('span.privacy', '本地解析 · 不上传'),
      h('button.btn.primary', { type: 'button', onclick: () => this.fileInput.click() }, '打开 .unitypackage'),
    );
    this.sidebarEl = h('aside.sidebar');
    this.sidebar = new Sidebar(this.sidebarEl, {
      onSelect: a => this.select(a),
      onGroup: g => this.openGroup(g),
      previewUrl: a => this.previewUrl(a),
      variantDots: g => g.variants.map(v => this.variantMaterialPreview(v)).filter(Boolean),
    });
    this.sidebar.clear();

    this.glHost = h('div.gl-host');
    this.view2d = h('div.view2d');
    this.stageTitle = h('div.stage-title');
    this.stageHint = h('div.stage-hint', '左键旋转 · 右键 / Shift+左键平移 · 滚轮缩放 · 空格播放/暂停');
    this.toolbar = this.buildToolbar();
    this.animBar = this.buildAnimBar();
    this.stageBusy = h('div.stage-busy', h('span.spinner'), this.busyText = h('span', '加载中…'));
    this.stageBusy.hidden = true;
    this.overlay = h('div.stage-overlay');
    this.stage = h('section.stage', this.glHost, this.view2d, this.stageTitle, this.stageHint, this.toolbar, this.animBar, this.stageBusy, this.overlay);
    this.inspector = h('aside.inspector');
    this.dropOverlay = h('div.drop-overlay', h('div.drop-box', '松开鼠标以打开资源包'));
    this.dropOverlay.hidden = true;
    setChildren(this.root, h('div.app', top, h('main.layout', this.sidebarEl, this.stage, this.inspector)), this.dropOverlay, this.fileInput);

    // 拖放（整个窗口）
    let depth = 0;
    const hasFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
    window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); depth++; this.dropOverlay.hidden = false; });
    window.addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    window.addEventListener('dragleave', e => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) this.dropOverlay.hidden = true; });
    window.addEventListener('drop', e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      this.dropOverlay.hidden = true;
      const f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) this.loadFile(f);
    });
    window.addEventListener('keydown', e => {
      const t = e.target;
      if (e.code !== 'Space' || (t && t.closest && t.closest('input, textarea, select, button'))) return;
      if ((this.view === 'model' && this.viewer.action) || (this.view === 'vfx' && this.effect)) { e.preventDefault(); this.togglePlay(); }
    });
  }

  buildToolbar() {
    const mk = (label, title, onclick, toggled) => {
      const b = h('button.tool', { type: 'button', title, onclick: () => { const on = onclick(b); if (toggled) b.classList.toggle('active', on); } }, label);
      if (toggled && toggled()) b.classList.add('active');
      return b;
    };
    let grid = true;
    let wire = false;
    let bones = false;
    this.bloomBtn = mk('泛光', '特效的泛光（Bloom）后处理', () => { this.viewer.setBloom(!this.viewer.bloomOn); return this.viewer.bloomOn; }, () => true);
    this.bloomBtn.hidden = true;
    this.motionBtn = mk('移动', '移动预览：特效沿自身 +Z 方向移动（子弹、拖尾类特效需要移动才看得出效果）', () => this.toggleMotion(), () => false);
    this.motionBtn.hidden = true;
    return h('div.toolbar3d',
      mk('重置视角', '重新对准模型', () => { this.frameCurrent(); return false; }),
      this.bloomBtn,
      this.motionBtn,
      mk('网格', '显示 / 隐藏地面网格', () => { grid = !grid; this.viewer.setGrid(grid); return grid; }, () => grid),
      mk('线框', '线框显示', () => { wire = !wire; this.viewer.setWireframe(wire); return wire; }, () => wire),
      mk('骨骼', '显示骨骼', () => { bones = !bones; this.viewer.setSkeleton(bones); return bones; }, () => bones),
    );
  }

  buildAnimBar() {
    this.playBtn = h('button.play', { type: 'button', title: '播放 / 暂停（空格）', onclick: () => this.togglePlay() }, '▶');
    this.scrub = h('input.scrub', { type: 'range', min: '0', max: '1000', value: '0', step: '1', 'aria-label': '时间轴' });
    this.scrub.addEventListener('input', () => {
      const t = this.viewer.timeInfo();
      if (!t.duration) return;
      this.viewer.pause();
      this.viewer.seek(Number(this.scrub.value) / 1000 * t.duration);
    });
    this.timeLabel = h('span.time', '0.00 / 0.00 秒');
    this.speedSel = h('select.speed', { 'aria-label': '播放速度', onchange: () => this.viewer.setSpeed(Number(this.speedSel.value)) },
      ['0.1', '0.25', '0.5', '1', '1.5', '2'].map(v => h('option', { value: v, selected: v === '1' }, v + '×')));
    this.loopChk = h('input', { type: 'checkbox', onchange: () => this.viewer.setLoop(this.loopChk.checked) });
    this.inPlaceChk = h('input', { type: 'checkbox', checked: this.inPlace, onchange: () => this.setInPlace(this.inPlaceChk.checked) });
    this.clipLabel = h('span.clip-name');
    this.restartBtn = h('button.play', { type: 'button', title: '从头播放', onclick: () => this.restartEffect() }, '⟲');
    this.restartBtn.hidden = true;
    this.inPlaceCtl = h('label.ctl', { title: '去掉根骨骼的水平位移（W Root / Root Motion 类片段会原地播放）' }, this.inPlaceChk, ' 原地播放');
    const bar = h('div.animbar',
      this.playBtn, this.restartBtn, this.scrub, this.timeLabel,
      h('label.ctl', '速度 ', this.speedSel),
      h('label.ctl', this.loopChk, ' 循环'),
      this.inPlaceCtl,
      this.clipLabel,
    );
    bar.hidden = true;
    return bar;
  }

  /* ================================================================ */
  /* 错误与状态                                                        */
  /* ================================================================ */

  reportError(where, err) {
    const message = (err && err.message) || String(err);
    this.errorsList.push({ time: new Date().toISOString(), where, message });
    if (this.errorsList.length > 200) this.errorsList.shift();
    console.error('[unitypackage-viewer] ' + where + '：', err);
  }

  setBusy(text) {
    this.busy++;
    this.busyText.textContent = text;
    this.stageBusy.hidden = false;
  }

  clearBusy() {
    this.busy = Math.max(0, this.busy - 1);
    if (!this.busy) this.stageBusy.hidden = true;
  }

  previewUrl(a) {
    if (!a || !a.preview) return null;
    let u = this.previewUrls.get(a.guid);
    if (!u) {
      u = URL.createObjectURL(a.preview);
      this.previewUrls.set(a.guid, u);
    }
    return u;
  }

  meta(guid) {
    let m = this.metaCache.get(guid);
    if (!m) {
      const a = this.byGuid.get(guid);
      m = parseMeta(a && a.meta);
      this.metaCache.set(guid, m);
    }
    return m;
  }

  async matInfo(guid) {
    let p = this.matCache.get(guid);
    if (!p) {
      const a = this.byGuid.get(guid);
      p = a && a.blob ? a.blob.text().then(t => parseMaterial(t)) : Promise.resolve(null);
      this.matCache.set(guid, p);
    }
    return p;
  }

  async prefabInfo(guid) {
    if (this.prefabInfos.has(guid)) return this.prefabInfos.get(guid);
    const a = this.byGuid.get(guid);
    const info = parsePrefab(a && a.blob ? await a.blob.text() : '');
    this.prefabInfos.set(guid, info);
    return info;
  }

  /* ================================================================ */
  /* 资源包加载                                                        */
  /* ================================================================ */

  showWelcome() {
    this.hide3d();
    this.view = 'empty';
    setChildren(this.view2d, h('div.welcome',
      h('div.welcome-card',
        h('div.welcome-icon', { 'aria-hidden': 'true' }),
        h('h1', '拖入 .unitypackage 文件'),
        h('p', '或者 ', h('button.btn.primary', { type: 'button', onclick: () => this.fileInput.click() }, '选择文件')),
        h('ul.welcome-list',
          h('li', '文件只在本机浏览器中解压和解析，不会上传，也不会发起任何网络请求'),
          h('li', '支持 FBX 模型与预制体（自动套用 Unity 材质与贴图）、动画片段播放、PNG / PSD / TGA 贴图、材质参数'),
          h('li', '动作包也能直接播放：只有骨骼的动作文件按骨骼名自动套到同骨架的角色上（没有角色时以骨架显示），支持 ASCII FBX 6.x'),
          h('li', '大文件流式解压，内存中按文件保存，几百 MB 的资源包也能打开'),
        ),
      ),
    ));
    this.view2d.hidden = false;
    setChildren(this.inspector, h('div.inspector-empty', '打开资源包后，在左侧选择资源查看详情'));
  }

  showProgress() {
    this.hide3d();
    this.progressBar = h('div.bar-fill');
    this.progressText = h('div.progress-text', '准备中…');
    setChildren(this.view2d, h('div.welcome',
      h('div.welcome-card.progress-card',
        h('h2', '正在打开 ', h('span.fname', this.fileName)),
        h('div.bar', this.progressBar),
        this.progressText,
        h('button.btn', { type: 'button', onclick: () => this.cancel() }, '取消'),
      ),
    ));
    this.view2d.hidden = false;
  }

  updateProgress(p) {
    this.readBytes = p.read;
    this.unpackedBytes = p.unpacked;
    this.entries = p.entries;
    if (!this.progressBar) return;
    const pct = p.total ? Math.min(100, (p.read / p.total) * 100) : 0;
    this.progressBar.style.width = (p.total ? pct : 30) + '%';
    this.progressText.textContent = '已读取 ' + (p.read / 1048576).toFixed(1) + (p.total ? ' / ' + (p.total / 1048576).toFixed(1) + ' MB（' + pct.toFixed(0) + '%）' : ' MB')
      + ' · 已解压 ' + (p.unpacked / 1048576).toFixed(1) + ' MB · ' + fmtNum(p.entries) + ' 个条目';
  }

  cancel() {
    if (this.abort) this.abort.abort();
  }

  async loadFile(file) {
    return this.loadStream(file.name, file.size, () => file.stream());
  }

  async loadUrl(url) {
    let u;
    try {
      u = new URL(url, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'blob:') throw new Error('只支持 http(s) 地址：' + url);
    } catch (err) {
      this.phase = 'error';
      this.reportError('打开资源包', err);
      this.showLoadError(String(url), err.message.startsWith('只支持') ? err : new Error('无效的地址：' + url));
      return this.state();
    }
    let name = u.pathname.split('/').pop() || 'package.unitypackage';
    try { name = decodeURIComponent(name); } catch { /* 保留原样 */ }
    return this.loadStream(name, 0, async (signal) => {
      let res;
      try {
        res = await fetch(u.href, { signal });
      } catch (err) {
        if (signal.aborted) throw err;
        // 页面 CSP 只允许同源请求；双击打开（file://）时无法通过 ?url= 加载
        throw new Error('无法下载 ' + u.href + '（' + ((err && err.message) || err) + '）。'
          + (location.protocol === 'file:' ? '直接双击打开页面时请把资源包拖进来，?url= 只适用于通过本地服务器访问。' : '只能加载与页面同源的地址。'));
      }
      if (!res.ok || !res.body) throw new Error('下载失败：HTTP ' + res.status);
      const len = Number(res.headers.get('content-length')) || 0;
      return { stream: res.body, total: len };
    });
  }

  /**
   * @param {string} name
   * @param {number} size
   * @param {(signal:AbortSignal)=>ReadableStream|Promise<{stream:ReadableStream,total:number}>} open
   */
  async loadStream(name, size, open) {
    if (this.abort) this.abort.abort();
    let unloadError = null;
    try {
      this.unloadPackage();
    } catch (err) {
      // 卸载旧包失败也不能挡住新包：强制重置状态（错误在清空日志后记录）
      unloadError = err;
      this.model = null;
      this.resetPackageState();
      this.sidebar.clear();
    }
    this.errorsList = []; // 错误日志按资源包记录
    if (unloadError) this.reportError('卸载上一个资源包', unloadError);
    this.fileName = name;
    this.totalBytes = size;
    this.phase = 'loading';
    this.pkgInfo.textContent = name;
    const ctrl = new AbortController();
    this.abort = ctrl;
    const started = performance.now();
    this.showProgress();
    let raf = 0;
    let lastP = null;
    try {
      let src = await open(ctrl.signal);
      let total = size;
      if (src && src.stream) { total = src.total || size; src = src.stream; }
      this.totalBytes = total;
      const res = await readUnityPackage(src, {
        totalBytes: total,
        signal: ctrl.signal,
        onProgress: p => {
          lastP = p;
          // 状态立即更新（测试 API / 取消判断用），界面在下一帧刷新（页面不可见时 rAF 会暂停）
          this.readBytes = p.read;
          this.unpackedBytes = p.unpacked;
          this.entries = p.entries;
          if (!raf) raf = requestAnimationFrame(() => { raf = 0; this.updateProgress(lastP); });
        },
      });
      if (lastP) this.updateProgress(lastP);
      this.entries = res.entries;
      this.unpackedBytes = res.unpackedBytes;
      this.readBytes = res.read;
      if (!this.totalBytes) this.totalBytes = res.read;
      this.assets = res.assets;
      this.warning = res.warning || null;
      if (this.warning) this.reportError('解包', new Error(this.warning));
      for (const a of this.assets) { this.byGuid.set(a.guid, a); this.byPath.set(a.path, a); }
      this.progressText.textContent = '正在分析预制体与模型关系…';
      for (const a of this.assets) {
        if (ctrl.signal.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
        if (a.kind !== 'prefab') continue;
        try { await this.prefabInfo(a.guid); } catch (err) { this.reportError('预制体 ' + a.path, err); }
      }
      await this.scanModels(ctrl.signal);
      this.groups = buildModelGroups(this.assets, this.prefabInfos, this.fbxScans);
      // 只有骨骼和动画的 FBX、以及按骨架挂到模型上的动作文件，都按“动画”显示
      for (const a of this.assets) if (a.kind === 'model' && fbxRole(this.fbxScans.get(a.guid)) === 'anim') a.isAnimFbx = true;
      for (const g of this.groups) for (const c of g.clips) c.isAnimFbx = true;
      // 能实时播放的特效预制体（含粒子系统、或嵌套了特效预制体，且不是带蒙皮网格的角色）
      this.effectAssets = this.assets.filter(a => a.kind === 'prefab' && this.isEffectPrefab(a.guid))
        .sort((x, y) => x.path.localeCompare(y.path, 'zh-CN', { numeric: true }));
      this.loadMs = Math.round(performance.now() - started);
      this.phase = 'ready';
      this.abort = null;
      this.onReady();
    } catch (err) {
      if (raf) cancelAnimationFrame(raf);
      if (ctrl.signal.aborted || (err && err.name === 'AbortError')) {
        if (this.abort === ctrl) {
          this.abort = null;
          this.unloadPackage();
          this.phase = 'cancelled';
          this.pkgInfo.textContent = '';
          this.showWelcome();
        }
        return this.state();
      }
      this.abort = null;
      this.phase = 'error';
      this.reportError('打开资源包', err);
      this.showLoadError(name, err);
    }
    return this.state();
  }

  /**
   * 轻量扫描 FBX（对象统计 + 节点名），用于识别“骨骼动画”文件并按骨骼名匹配模型。
   * 能按 "<模型>@<片段>" 归入合集的动画不扫描；动作文件通常只读开头 256 KB。
   */
  async scanModels(signal) {
    const list = fbxToScan(this.assets).filter(a => a.blob);
    const shared = new Map(); // 同一骨架签名的 ASCII 动作文件只完整扫描一次
    let next = 0;
    let done = 0;
    let last = performance.now();
    // 4 路并发：读取 Blob 是异步的，可以和解码 / 查找交错进行
    const worker = async () => {
      while (next < list.length) {
        if (signal.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
        const a = list[next++];
        try {
          this.fbxScans.set(a.guid, await scanFbxBlob(a.blob, shared));
        } catch (err) {
          this.reportError('扫描 ' + a.path, err);
        }
        done++;
        if (performance.now() - last > 120) {
          last = performance.now();
          this.progressText.textContent = '正在分析模型与骨骼动画（' + done + ' / ' + list.length + '）…';
          await new Promise(r => setTimeout(r, 0));
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  }

  showLoadError(name, err) {
    this.hide3d();
    this.pkgInfo.textContent = '';
    setChildren(this.view2d, h('div.welcome', h('div.welcome-card.error-card',
      h('div.msg-icon', '!'),
      h('h2', '无法打开“' + name + '”'),
      h('p.err-text', (err && err.message) || String(err)),
      h('button.btn.primary', { type: 'button', onclick: () => this.fileInput.click() }, '选择其他文件'),
    )));
    this.view2d.hidden = false;
    setChildren(this.inspector, h('div.inspector-empty', '请选择一个有效的 .unitypackage 文件'));
  }

  unloadPackage() {
    this.selectSeq++;
    this.disposeEffect();
    if (this.viewer && this.viewer.ok) this.viewer.setObject(null);
    this.disposeModel();
    if (this.textures) this.textures.clear();
    for (const u of this.previewUrls.values()) URL.revokeObjectURL(u);
    for (const u of this.objectUrls) URL.revokeObjectURL(u);
    this.resetPackageState();
    this.sidebar.clear();
  }

  onReady() {
    const counts = {};
    for (const a of this.assets) { const k = displayKind(a); counts[k] = (counts[k] || 0) + 1; }
    this.kindCounts = counts;
    const files = this.assets.length - (counts.folder || 0);
    this.pkgInfo.textContent = '';
    this.pkgInfo.append(
      h('span.fname', this.fileName),
      h('span.dim', ' · ' + fmtBytes(this.totalBytes) + ' · 解压 ' + fmtBytes(this.unpackedBytes) + ' · ' + files + ' 个文件 · 用时 ' + (this.loadMs / 1000).toFixed(1) + ' 秒'),
    );
    if (this.warning) this.pkgInfo.append(h('span.warn', ' ⚠ ' + this.warning));
    this.sidebar.setData(this.assets, this.groups, this.effectAssets);
    const withClips = this.groups.find(g => g.clips.length);
    if (withClips) {
      // 优先打开带动画的合集（动作包里通常只有它是主角）
      this.openGroup(withClips);
    } else if (this.effectAssets.length && this.viewer.ok && this.effectAssets.length >= this.groups.length) {
      // 特效包：直接播放第一个特效
      this.select(this.effectAssets[0]);
    } else if (this.groups.length) {
      this.openGroup(this.groups[0]);
    } else {
      this.showOverview();
    }
  }

  showOverview() {
    this.hide3d();
    this.view = 'overview';
    const c = this.kindCounts || {};
    const stats = Object.keys(c).filter(k => k !== 'folder').sort((a, b) => c[b] - c[a]).map(k => [KIND_LABELS[k] || k, c[k]]);
    setChildren(this.view2d, overviewView(stats, this.groups, g => this.openGroup(g), a => this.previewUrl(a)));
    this.view2d.hidden = false;
    setChildren(this.inspector, h('div.inspector-empty', '在左侧选择资源查看详情'));
  }

  /* ================================================================ */
  /* 选择与视图调度                                                    */
  /* ================================================================ */

  openGroup(g) {
    const target = g.variants[0] || g.base;
    return this.select(target);
  }

  hide3d() {
    this.glHost.hidden = true;
    this.toolbar.hidden = true;
    this.animBar.hidden = true;
    this.stageHint.hidden = true;
    this.stageTitle.textContent = '';
    // 3D 视图被遮住时不推进动画、不渲染（播放状态保留，回到 3D 视图后继续）
    if (this.viewer) this.viewer.setActive(false);
  }

  show3d(title) {
    this.view2d.hidden = true;
    setChildren(this.view2d);
    if (this.textures) this.textures.shown = null;
    this.glHost.hidden = false;
    this.toolbar.hidden = false;
    this.stageHint.hidden = false;
    this.stageTitle.textContent = title || '';
    const fxShown = !!(this.effect && this.viewer.object === this.effect.fx.root);
    this.bloomBtn.hidden = !fxShown;
    this.motionBtn.hidden = !fxShown;
    this.motionBtn.classList.toggle('active', fxShown && this.effect.fx.motion.enabled);
    this.viewer.setActive(true);
    this.viewer.invalidate();
  }

  /**
   * @param {Node} node
   * @param {string} [title]
   * @param {string|null} [textureGuid] 视图中显示的贴图（其解码位图在视图存在期间不会被关闭）
   */
  show2d(node, title, textureGuid = null) {
    this.hide3d();
    this.stageTitle.textContent = title || '';
    setChildren(this.view2d, node);
    if (this.textures) this.textures.shown = textureGuid;
    this.view2d.hidden = false;
  }

  /**
   * 选择资源并显示。
   * @returns {Promise<{ok:boolean, view:string, path:string, error?:string}>}
   */
  async select(asset) {
    if (!asset) return { ok: false, view: this.view, path: '', error: '资源不存在' };
    const seq = ++this.selectSeq;
    this.selected = asset;
    this.sidebar.select(asset);
    this.currentMaterial = null;
    this.currentTexture = null;
    this.animRedirect = null;
    this.currentAnim = null;
    const group = findGroupFor(this.groups, asset);
    this.sidebar.markGroup(group ? group.id : null);
    this.sidebar.markEffect(asset.guid);
    try {
      let view;
      switch (asset.kind) {
        case 'prefab': view = await this.showPrefab(asset, seq); break;
        case 'model': view = await this.showFbxAsset(asset, seq); break;
        case 'material': view = await this.showMaterial(asset, seq); break;
        case 'texture': view = await this.showTexture(asset, seq); break;
        case 'pdf': view = await this.showPdf(asset, seq); break;
        case 'folder': view = this.showFolder(asset); break;
        case 'audio': view = this.showAudio(asset); break;
        case 'anim': view = await this.showAnimAsset(asset, seq); break;
        default: view = await this.showText(asset, seq); break;
      }
      if (seq !== this.selectSeq) return { ok: false, view: this.view, path: asset.path, error: '已被新的选择取代' };
      this.view = view;
      return { ok: true, view, path: asset.path };
    } catch (err) {
      if (seq !== this.selectSeq) return { ok: false, view: this.view, path: asset.path, error: '已被新的选择取代' };
      this.reportError(asset.path, err);
      this.view = 'error';
      const msg = userMessage(err);
      this.show2d(messageView('error', '无法预览“' + asset.name + '”', msg), asset.name);
      this.renderInspectorBasic(asset, [section('错误', h('p.err-text', msg))]);
      return { ok: false, view: 'error', path: asset.path, error: msg };
    }
  }

  stale(seq) {
    return seq !== this.selectSeq;
  }

  /** 3D 视图需要 WebGL；不可用时给出明确的中文错误（而不是内部的 TypeError） */
  requireGl() {
    if (!this.viewer || !this.viewer.ok) {
      throw new Error('当前浏览器无法创建 WebGL 上下文，无法显示 3D 模型（可尝试开启硬件加速或换用新版 Chrome / Edge）');
    }
  }

  renderInspectorBasic(asset, sections = []) {
    setChildren(this.inspector, assetHeader(asset), ...sections, metaBlock(asset));
  }

  /* ---------------- 模型（预制体 / FBX） ---------------- */

  /**
   * 解析预制体得到“显示方案”。
   * @returns {Promise<{kind:'mesh'|'vfx'|'empty', fbxGuid?:string, renderers?:object[], info:object, effects:object[], otherFbx?:string[]}>}
   */
  async prefabPlan(asset, depth = 0) {
    const info = await this.prefabInfo(asset.guid);
    const effects = effectRenderers(info);
    const mr = meshRenderers(info);
    if (mr.length) {
      const counts = new Map();
      for (const r of mr) counts.set(r.mesh.guid, (counts.get(r.mesh.guid) || 0) + (r.classId === 137 ? 2 : 1));
      let fbxGuid = null;
      let max = -1;
      for (const [g, n] of counts) {
        const a = this.byGuid.get(g);
        if (a && a.kind === 'model' && n > max) { fbxGuid = g; max = n; }
      }
      if (!fbxGuid) {
        return { kind: effects.length || info.particleSystems ? 'vfx' : 'empty', info, effects, missing: [...counts.keys()] };
      }
      const renderers = mr.filter(r => r.mesh.guid === fbxGuid).map(r => ({
        fileId: r.fileId, meshFileID: r.mesh.fileID, goName: r.goName, kind: r.kind,
        materials: r.materials.map(m => (m && !isNullRef(m) ? m.guid : null)),
      }));
      const otherFbx = [...counts.keys()].filter(g => g !== fbxGuid);
      return { kind: 'mesh', fbxGuid, renderers, info, effects, otherFbx, source: asset };
    }
    if (info.instances.length && depth < 4) {
      const inst = info.instances[0];
      const src = inst.source && this.byGuid.get(inst.source.guid);
      if (src && src.kind === 'model') {
        // 新版“模型预制体”：网格来自 FBX，材质覆盖记录在 m_Modifications 中
        const meta = this.meta(src.guid);
        const byTarget = new Map();
        for (const o of inst.overrides) {
          const key = o.target ? o.target.fileID : '?';
          if (!byTarget.has(key)) byTarget.set(key, []);
          byTarget.get(key)[o.index] = o.material.guid;
        }
        const renderers = [...byTarget.entries()].map(([fid, mats]) => ({
          fileId: fid, meshFileID: null, goName: meta.recycleNames.get(fid) || '', kind: 'override', materials: mats,
        }));
        return { kind: 'mesh', fbxGuid: src.guid, renderers, info, effects, otherFbx: [], showAll: true, source: asset };
      }
      if (src && src.kind === 'prefab') {
        const base = await this.prefabPlan(src, depth + 1);
        if (base.kind === 'mesh') {
          for (const o of inst.overrides) {
            const r = base.renderers.find(x => o.target && x.fileId === o.target.fileID);
            if (r) r.materials[o.index] = o.material.guid;
          }
          base.source = asset;
          base.info = info;
        }
        return base;
      }
    }
    if (effects.length || info.particleSystems) return { kind: 'vfx', info, effects };
    return { kind: 'empty', info, effects };
  }

  /** 裸 FBX 的显示方案：借用引用它的第一个变体预制体的材质 */
  async fbxPlan(asset) {
    const group = findGroupFor(this.groups, asset);
    if (group) {
      for (const v of group.variants) {
        const p = await this.prefabPlan(v);
        if (p.kind === 'mesh' && p.fbxGuid === asset.guid) return { ...p, showAll: true, materialFrom: v };
      }
    }
    const meta = this.meta(asset.guid);
    const remap = new Map();
    for (const e of meta.externalObjects) if (/Material/i.test(e.type) && e.ref.guid) remap.set(e.name, e.ref.guid);
    if (remap.size) return { kind: 'mesh', fbxGuid: asset.guid, renderers: [], remap, showAll: true, info: null, effects: [] };
    // 同一合集文件夹（或其 Materials 子文件夹）中的第一个材质
    const folder = groupFolderOf(asset);
    const mats = this.assets.filter(a => a.kind === 'material' && (a.dir === folder || a.dir.startsWith(folder + '/')));
    let fallback = null;
    for (const m of mats) {
      const info = await this.matInfo(m.guid);
      if (info && !isParticleMaterial(info)) { fallback = m; break; }
    }
    return { kind: 'mesh', fbxGuid: asset.guid, renderers: [], defaultMaterials: fallback ? [fallback.guid] : [], showAll: true, materialFrom: fallback, info: null, effects: [] };
  }

  async showPrefab(asset, seq) {
    if (this.viewer.ok && this.isEffectPrefab(asset.guid)) return this.showEffect(asset, seq);
    const plan = await this.prefabPlan(asset);
    if (this.stale(seq)) return 'stale';
    if (plan.kind === 'vfx') return this.showVfx(asset, plan, seq);
    if (plan.kind === 'empty') {
      this.show2d(messageView('info', '这个预制体没有可显示的网格', '没有 MeshRenderer / SkinnedMeshRenderer' + (plan.missing && plan.missing.length ? '，或引用的模型不在包内' : '')), asset.name);
      this.renderInspectorBasic(asset, [this.prefabComponentsSection(plan.info)]);
      return 'empty';
    }
    return this.showModel(asset, plan, seq);
  }

  /**
   * @param {object} asset FBX 资源
   * @param {number} seq
   * @param {object} [shownAs] 检视面板标题显示的资源（.anim 改为播放同名 FBX 动作时是那个 .anim）
   */
  async showFbxAsset(asset, seq, shownAs = null) {
    const shown = shownAs || asset;
    if (asset.ext !== 'fbx') {
      this.show2d(messageView('info', '暂不支持预览 .' + asset.ext + ' 模型', '目前只能预览 FBX（二进制或 ASCII，7.x 版本）'), asset.name);
      this.renderInspectorBasic(asset);
      return 'unsupported';
    }
    if (asset.isAnimFbx) {
      const group = findGroupFor(this.groups, asset);
      if (group) {
        // 动画文件：在合集的模型上播放它
        const m = this.model;
        const sameGroup = m && m.group === group && m.fbxGuid === group.base.guid && this.viewer.object === m.container;
        if (sameGroup && !this.glHost.hidden) {
          this.renderModelInspector(shown);
        } else {
          // 同一合集时保留当前颜色变体，否则用第一个变体
          const target = sameGroup && m.asset ? m.asset : (group.variants[0] || group.base);
          const plan = target.kind === 'prefab' ? await this.prefabPlan(target) : await this.fbxPlan(target);
          if (this.stale(seq)) return 'stale';
          await this.showModel(target, plan, seq, { selectedAsset: shown });
          if (this.stale(seq)) return 'stale';
        }
        const entry = this.model.clips.find(c => c.asset.guid === asset.guid);
        if (entry) await this.playEntry(entry);
        return 'model';
      }
    }
    const plan = await this.fbxPlan(asset);
    if (this.stale(seq)) return 'stale';
    const view = await this.showModel(asset, plan, seq, { selectedAsset: shown });
    if (this.stale(seq)) return 'stale';
    // 动作文件（包内没有同骨架的模型）：和合集里的动画一样，选中即播放它自己的动画
    const m = this.model;
    if (view === 'model' && m && (asset.isAnimFbx || m.figure) && !this.viewer.action && m.clips.length) {
      await this.playEntry(m.clips.find(c => /idle/i.test(c.name)) || m.clips[0]);
    }
    return view;
  }

  /**
   * 释放当前模型。先把模型移出场景，再释放材质与贴图：
   * 已释放的材质只要还挂在场景里的网格上，下一帧（含阴影贴图）就会被 three 重新上传，那些 WebGL 贴图再也不会被释放。
   */
  disposeModel() {
    const m = this.model;
    if (!m) return;
    this.model = null;
    m.matToken = (m.matToken || 0) + 1; // 作废尚未完成的材质分配
    if (this.viewer && this.viewer.ok && this.viewer.object === m.container) this.viewer.setObject(null, { dispose: true });
    else if (m.container) disposeObject(m.container, { keepMaterials: true });
    for (const rec of m.materialRecs.values()) this.dropRec(rec);
    for (const rec of m.retired) this.dropRec(rec);
    m.materialRecs = new Map();
    m.retired = [];
    if (m.neutral) disposeMaterial(m.neutral);
    if (m.figure) disposeMaterial(m.figure.material);
    if (this.textures) this.textures.trim();
  }

  /** 丢弃一个材质记录：尚未创建的材质不再创建，已创建的立即释放（调用方保证它已不在任何网格上） */
  dropRec(rec) {
    if (!rec) return;
    rec.cancelled = true;
    if (rec.material) disposeMaterial(rec.material);
  }

  /** 当前 3D 视图（模型的材质、材质球）是否正在使用这张贴图：使用中的 WebGL 位图不会被缓存淘汰 */
  textureInUse(guid) {
    if (this.effect && this.effect.fx.textureGuids.has(guid)) return true;
    const m = this.model;
    if (m) {
      for (const rec of m.materialRecs.values()) if (!rec.cancelled && rec.textureGuids.includes(guid)) return true;
      for (const rec of m.retired) if (rec.material && rec.textureGuids.includes(guid)) return true;
    }
    const p = this.previewRec;
    return !!(p && !p.material.userData.disposed && p.textureGuids.includes(guid));
  }

  /**
   * 释放已退役的材质（切换颜色变体后旧变体独有的材质）。
   * 只在新方案的材质全部挂到网格上之后调用；释放前再检查一遍网格，仍引用它们的网格改用中性材质。
   */
  sweepRetired(m) {
    if (!m.retired.length) return;
    const retired = new Set(m.retired.map(r => r.material).filter(Boolean));
    if (retired.size) {
      m.root.traverse(o => {
        if (!o.isMesh) return;
        if (Array.isArray(o.material)) o.material = o.material.map(x => (retired.has(x) ? this.neutralFor(m) : x));
        else if (retired.has(o.material)) o.material = this.neutralFor(m);
      });
    }
    for (const rec of m.retired) this.dropRec(rec);
    m.retired = [];
    this.textures.trim();
  }

  /**
   * 组装并显示模型。若与当前模型使用同一个 FBX（例如切换颜色变体），只替换材质，保留动画状态。
   */
  async showModel(asset, plan, seq, opts = {}) {
    this.requireGl();
    const fbx = this.byGuid.get(plan.fbxGuid);
    if (!fbx || !fbx.blob) throw new Error('预制体引用的模型不在包内（guid ' + plan.fbxGuid + '）');
    const group = findGroupFor(this.groups, fbx) || findGroupFor(this.groups, asset);
    let m = this.model;
    const reuse = m && m.fbxGuid === fbx.guid && this.viewer.object === m.container;
    if (!reuse) {
      this.setBusy('正在解析模型 ' + fbx.name + '…');
      let parsed;
      try {
        const buf = await fbx.blob.arrayBuffer();
        if (this.stale(seq)) return 'stale';
        const info = readFbxInfo(new Uint8Array(buf));
        if (info.format === 'unknown') throw new Error('无法识别的 FBX 文件（既不是二进制也不是 ASCII FBX）');
        if (info.version && info.version < (info.format === 'ascii' ? 6000 : 7000)) {
          throw new Error('FBX 版本 ' + info.version + (info.format === 'ascii' ? ' 过旧，仅支持 6.x / 7.x' : ' 的二进制格式暂不支持（支持二进制 7.x 与 ASCII 6.x / 7.x）'));
        }
        await new Promise(r => setTimeout(r, 0)); // 让“加载中”先画出来
        parsed = { root: parseFbx(buf), info };
      } finally {
        this.clearBusy();
      }
      if (this.stale(seq)) { disposeObject(parsed.root); return 'stale'; }
      this.disposeEffect();
      this.disposeModel();
      const meta = this.meta(fbx.guid);
      const mm = meta.model || {};
      const usf = parsed.info.unitScaleFactor || 1;
      const unityScale = (mm.globalScale ?? 1) * ((mm.useFileScale ?? 1) ? usf / 100 : 1);
      const container = new THREE.Group();
      container.name = 'unity-root';
      container.scale.setScalar(unityScale || 1);
      container.add(parsed.root);
      this.previewRec = null; // 材质球（若有）随 setObject 一起被替换释放
      m = this.model = {
        fbxGuid: fbx.guid, fbx, group, root: parsed.root, container, unityScale, fbxInfo: parsed.info, meta,
        bindingIndex: buildBindingIndex(parsed.root),
        materialRecs: new Map(), retired: [], matToken: 0, neutral: null, clips: [], current: null, asset, plan, hidden: 0,
        fbxWarnings: (parsed.root.userData.upvWarnings || []).slice(0, 20),
        figure: null,
      };
      // FBX 解析出的占位材质全部释放
      let hasMesh = false;
      parsed.root.traverse(o => {
        if (!o.isMesh) return;
        hasMesh = true;
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const x of mats) disposeMaterial(x);
        o.material = null;
      });
      // 只有骨骼的文件（骨骼动画、且包内没有同骨架的模型）：生成骨架小人来显示动作
      if (!hasMesh) m.figure = buildSkeletonFigure(parsed.root);
      m.clips = this.buildClipEntries(m);
      this.clipFilter = '';
    } else {
      m.asset = asset;
      m.plan = plan;
    }
    // 套用材质。新旧方案共用的材质记录直接沿用；旧方案独有的材质此刻可能还挂在网格上，
    // 先“退役”，等新材质全部挂上后再释放（sweepRetired），绝不让场景里的网格引用已释放的材质
    const oldRecs = m.materialRecs;
    m.materialRecs = new Map();
    const pending = this.assignMaterials(m, plan, oldRecs);
    for (const [guid, rec] of oldRecs) {
      if (m.materialRecs.get(guid) === rec) continue;
      if (rec.material) m.retired.push(rec);
      else this.dropRec(rec); // 还没创建出材质（.mat 仍在读取）：取消即可，不会有网格引用它
    }
    if (!reuse) {
      this.viewer.setObject(m.container);
      this.viewer.setAnimationRoot(m.root);
    } else {
      this.viewer.applyWireframe();
      this.viewer.invalidate();
    }
    this.show3d(asset.name);
    m.stats = this.viewer.stats();
    this.renderModelInspector(opts.selectedAsset || asset);
    this.updateAnimBar();
    // 等待贴图到位（失败不影响显示）
    this.setBusy('正在加载贴图…');
    try { await pending; } finally { this.clearBusy(); }
    if (this.stale(seq)) return 'stale';
    this.renderModelInspector(opts.selectedAsset || asset);
    return 'model';
  }

  /**
   * 按方案给每个网格分配材质；返回所有贴图加载完成的 Promise。
   * @param {Map<string,object>} [prev] 上一个方案的材质记录：同一个材质直接沿用，不重复创建
   */
  assignMaterials(m, plan, prev = null) {
    const meta = m.meta;
    const meshes = [];
    m.root.traverse(o => { if (o.isMesh && !o.userData.upvFigure) meshes.push(o); });
    // 每次分配有自己的令牌：被新的分配取代（快速切换变体）或模型被释放后，迟到的结果一律丢弃
    const token = m.matToken = (m.matToken || 0) + 1;
    const recs = m.materialRecs;
    const current = () => this.model === m && m.matToken === token;
    const ensureRec = (guid) => {
      // 包内没有该材质，或引用的是 FBX 内嵌材质（guid 指向模型本身）：用中性材质
      if (!guid || !this.byGuid.has(guid) || this.byGuid.get(guid).kind !== 'material') return Promise.resolve(null);
      if (recs.has(guid)) return recs.get(guid).promise;
      const old = prev && prev.get(guid);
      if (old && !old.cancelled) { recs.set(guid, old); return old.promise; }
      const rec = { guid, material: null, textureGuids: [], promise: null, ready: null, cancelled: false };
      recs.set(guid, rec);
      rec.promise = this.matInfo(guid).then(info => {
        if (rec.cancelled) return null; // 方案已被取代：不再创建材质
        if (!info) throw new Error('材质文件为空或无法解析');
        const r = createMaterial(info, {
          guid,
          loadTexture: g => this.textures.glSource(g),
          textureMeta: g => this.meta(g).texture,
          anisotropy: this.viewer.renderer.capabilities.getMaxAnisotropy(),
          onUpdate: () => this.viewer.invalidate(),
        });
        rec.material = r.material;
        rec.textureGuids = r.textureGuids;
        rec.ready = r.ready;
        return rec;
      });
      return rec.promise;
    };
    // 网格 → 渲染器匹配
    const sanitized = (s) => sanitizeNodeName(s);
    const findRenderer = (mesh) => {
      const names = [mesh.userData.upvOrigName, mesh.name, mesh.geometry && mesh.geometry.name].filter(Boolean);
      for (const r of plan.renderers || []) {
        const rn = r.meshFileID ? meta.recycleNames.get(r.meshFileID) : null;
        const cands = [rn, r.goName].filter(Boolean).map(sanitized);
        if (cands.some(c => names.includes(c))) return r;
      }
      return null;
    };
    let anyMatched = false;
    const assignments = meshes.map(mesh => {
      const r = findRenderer(mesh);
      if (r) anyMatched = true;
      return { mesh, r };
    });
    const defaultSlots = (plan.renderers && plan.renderers[0] && plan.renderers[0].materials) || plan.defaultMaterials || [];
    m.hidden = 0;
    const meshJobs = assignments.map(({ mesh, r }) => {
      const nSlots = Array.isArray(mesh.material) || (mesh.geometry && mesh.geometry.groups.length > 1)
        ? Math.max(1, mesh.geometry.groups.reduce((n, g) => Math.max(n, (g.materialIndex || 0) + 1), 0))
        : 1;
      let slots;
      if (r) slots = r.materials;
      else if (!anyMatched || plan.showAll) {
        if (plan.remap && mesh.userData.fbxMaterialNames) slots = mesh.userData.fbxMaterialNames.map(n => plan.remap.get(n) || null);
        else slots = defaultSlots;
      } else {
        mesh.visible = false;
        m.hidden++;
        return Promise.resolve();
      }
      mesh.visible = true;
      const guids = [];
      for (let i = 0; i < nSlots; i++) guids.push(slots.length ? (slots[i] !== undefined ? slots[i] : slots[slots.length - 1]) : null);
      return Promise.all(guids.map(g => ensureRec(g).catch(err => { this.reportError('材质 ' + g, err); return null; }))).then(list => {
        if (!current()) return null; // 已被新的分配取代：不碰网格
        const mats = list.map(rec => (rec && !rec.cancelled && rec.material) || this.neutralFor(m));
        mesh.material = nSlots > 1 ? mats : mats[0];
        return Promise.all(list.map(rec => rec && rec.ready));
      });
    });
    // 先给所有网格挂上中性材质，避免材质解析期间出现空材质
    for (const { mesh } of assignments) if (!mesh.material) mesh.material = this.neutralFor(m);
    return Promise.allSettled(meshJobs).then(results => {
      if (!current()) return;
      // 新材质已全部挂上：现在可以安全释放旧变体独有的材质
      this.sweepRetired(m);
      this.viewer.applyWireframe();
      this.viewer.invalidate();
      const failed = results.find(r => r.status === 'rejected');
      if (failed) this.reportError('材质分配', failed.reason);
    });
  }

  neutralFor(m) {
    if (!m.neutral) m.neutral = neutralMaterial();
    return m.neutral;
  }

  prefabComponentsSection(info) {
    if (!info) return null;
    const rows = Object.entries(info.classCounts).sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, n]) => [k, String(n)]);
    return section('组件统计', kvTable(rows));
  }

  /** 模型检视面板 */
  renderModelInspector(asset) {
    const m = this.model;
    if (!m) return;
    const st = m.stats || this.viewer.stats();
    const sz = st.size.map(v => v.toFixed(v < 10 ? 3 : 1));
    const sections = [];
    const rd = this.animRedirect;
    if (rd && rd.anim === asset) sections.push(this.animClipSection(rd.info, rd.fbx));
    if (m.figure) {
      sections.push(section('骨骼动画', h('p.hint', '这个 FBX 只有骨骼和动画、没有网格，包内也没有找到使用同一套骨骼的模型，这里用骨架显示动作。'
        + '（包内有同骨架的模型时，动作会自动套到模型上播放。）')));
    }
    sections.push(section('模型信息', kvTable([
      ['模型文件', m.fbx.name],
      m.figure ? null : ['顶点', fmtNum(st.vertices) + (st.renderVertices > st.vertices ? '（按 UV / 法线拆分后 ' + fmtNum(st.renderVertices) + '）' : '')],
      m.figure ? null : ['三角面', fmtNum(st.triangles)],
      ['网格', m.figure ? '无（以骨架显示）' : String(st.meshes) + (m.hidden ? '（另有 ' + m.hidden + ' 个未被预制体使用，已隐藏）' : '')],
      ['骨骼', fmtNum(st.bones)],
      m.figure ? null : ['材质槽', String(st.materials)],
      ['尺寸', sz[0] + ' × ' + sz[1] + ' × ' + sz[2] + '（Unity 单位，宽×高×深）'],
      ['导入缩放', String(+(m.unityScale.toPrecision(4))) + (m.meta.model ? '（globalScale ' + m.meta.model.globalScale + (m.meta.model.useFileScale ? '，转换文件单位' : '') + '）' : '')],
      ['FBX', (m.fbxInfo.format === 'binary' ? '二进制' : 'ASCII') + ' ' + (m.fbxInfo.version || '?') + ' · ' + m.fbxInfo.fps + ' fps'],
    ])));

    const g = m.group;
    if (g && g.variants.length) {
      sections.push(section('颜色变体（' + g.variants.length + '）', h('div.variants', g.variants.map((v, i) => {
        const btn = h('button.variant', {
          type: 'button', title: v.path, onclick: () => this.select(v),
          class: 'variant' + (m.asset && m.asset.guid === v.guid ? ' active' : ''),
        }, this.variantThumb(v), h('span', g.variantLabels[i]));
        return btn;
      }))));
    }

    // 材质
    const recs = [...m.materialRecs.values()].filter(r => r.material);
    if (recs.length || m.neutral) {
      sections.push(section('材质（' + recs.length + '）', h('div.mat-list', recs.map(rec => {
        const r = rec.material.userData.upv || {};
        const ma = this.byGuid.get(rec.guid);
        return h('button.mat-row', { type: 'button', onclick: () => ma && this.select(ma), title: ma ? ma.path : '' },
          ma && ma.preview ? h('span.thumb', h('img', { src: this.previewUrl(ma), alt: '' })) : (r.color ? swatch(r.color) : h('span.thumb.none')),
          h('span.mr-name', r.name || rec.guid),
          h('span.mr-meta', [r.particle ? '粒子' : RENDER_MODES[r.mode] || '', r.hasMap ? (r.mapLoaded ? '贴图 ✓' : '贴图 …') : '无贴图', r.emissive ? '自发光' : ''].filter(Boolean).join(' · ')),
          r.errors && r.errors.length ? h('span.err-badge', { title: r.errors.join('\n') }, '!') : null,
        );
      })), m.neutral && m.neutral.userData && this.usesNeutral(m) ? h('p.hint', '部分网格没有可用的 Unity 材质，使用了中性材质。') : null,
      m.plan && m.plan.materialFrom ? h('p.hint', '这是裸 FBX，材质借用自 “' + m.plan.materialFrom.name + '”。') : null));
    }

    // 动画
    sections.push(this.clipsSection());

    // 特效 / 粒子
    const plan = m.plan || {};
    if (plan.info && plan.info.particleSystems) {
      sections.push(section('粒子系统', h('p.hint', '此预制体包含 ' + plan.info.particleSystems + ' 个粒子系统；它带有蒙皮网格（角色），按模型显示，粒子不在模型视图中播放。以下为其材质：'),
        h('div.mat-list', (plan.effects || []).flatMap(r => r.materials).filter(x => x && x.guid).map(ref => {
          const ma = this.byGuid.get(ref.guid);
          return h('button.mat-row', { type: 'button', disabled: !ma, onclick: () => ma && this.select(ma) },
            ma && ma.preview ? h('span.thumb', h('img', { src: this.previewUrl(ma), alt: '' })) : h('span.thumb.none'),
            h('span.mr-name', ma ? ma.name : '缺失 ' + ref.guid));
        }))));
    }
    if (g && g.vfx.length) {
      sections.push(section('相关特效预制体（' + g.vfx.length + '）', h('div.link-list', g.vfx.map(v => h('button.link', { type: 'button', onclick: () => this.select(v) }, v.name)))));
    }
    if (plan.otherFbx && plan.otherFbx.length) {
      sections.push(section('提示', h('p.hint', '预制体还引用了 ' + plan.otherFbx.length + ' 个其他模型文件，当前只显示主模型。')));
    }
    if (m.fbxWarnings && m.fbxWarnings.length) sections.push(section('FBX 警告', h('pre.code', m.fbxWarnings.join('\n'))));
    setChildren(this.inspector, assetHeader(asset), ...sections, metaBlock(asset));
    this.revealActiveClip();
  }

  usesNeutral(m) {
    let used = false;
    m.root.traverseVisible(o => {
      if (!o.isMesh) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      if (mats.includes(m.neutral)) used = true;
    });
    return used;
  }

  /** 变体预制体第一个材质的 Unity 预览图（材质球）URL */
  variantMaterialPreview(v) {
    const info = this.prefabInfos.get(v.guid);
    const r = info && meshRenderers(info).sort((a, b) => b.classId - a.classId)[0];
    const matGuid = r && r.materials[0] && r.materials[0].guid;
    const ma = matGuid && this.byGuid.get(matGuid);
    return ma && ma.preview ? this.previewUrl(ma) : null;
  }

  variantThumb(v) {
    const url = this.variantMaterialPreview(v);
    return url ? h('span.vthumb', h('img', { src: url, alt: '' })) : h('span.vthumb.none');
  }

  /* ---------------- 动画 ---------------- */

  buildClipEntries(m) {
    const entries = [];
    const g = m.group;
    if (g && g.base.guid === m.fbxGuid) {
      for (const a of g.clips) {
        const metaClips = this.meta(a.guid).clips;
        const fallback = splitAnimName(a.name)[1] || stem(a.name);
        if (metaClips.length) {
          metaClips.forEach((c, i) => entries.push({
            id: a.guid + '#' + i, name: c.name || fallback, asset: a, metaIndex: i,
            frames: [c.firstFrame, c.lastFrame], loop: c.loopTime, fromMeta: true, status: 'idle',
          }));
        } else {
          entries.push({ id: a.guid + '#0', name: fallback, asset: a, metaIndex: 0, frames: null, loop: /idle|walk|run|fly|strafe|hover|loop/i.test(fallback), fromMeta: false, status: 'idle' });
        }
      }
    } else if (m.root.animations && m.root.animations.length) {
      // 没有合集：使用 FBX 自身的 take
      const metaClips = m.meta.clips;
      const ranges = resolveClipRanges(metaClips, m.root.animations.map(c => ({ name: c.name, duration: c.duration })), m.fbxInfo.fps, stem(m.fbx.name));
      ranges.forEach((r, i) => entries.push({
        id: m.fbxGuid + '#' + i, name: r.name, asset: m.fbx, metaIndex: i, frames: r.firstFrame != null ? [r.firstFrame, r.lastFrame] : null,
        loop: r.loop, fromMeta: r.fromMeta, status: 'idle', own: true,
      }));
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
    return entries;
  }

  async takesFor(asset) {
    let p = this.takeCache.get(asset.guid);
    if (!p) {
      p = (async () => {
        const buf = await asset.blob.arrayBuffer();
        const info = readFbxInfo(new Uint8Array(buf));
        if (info.format === 'unknown') throw new Error('不是 FBX 文件');
        const root = parseFbx(buf);
        const takes = extractTakes(root);
        // 动画文件里的网格 / 骨架用不到，立即释放
        root.traverse(o => { if (o.isMesh) { const ms = Array.isArray(o.material) ? o.material : [o.material]; for (const x of ms) disposeMaterial(x); } });
        disposeObject(root, { keepMaterials: true });
        return { takes, fps: info.fps, info };
      })();
      this.takeCache.set(asset.guid, p);
      p.catch(() => this.takeCache.delete(asset.guid));
    }
    return p;
  }

  async loadEntry(entry) {
    const m = this.model;
    if (entry.clip) return entry.clip;
    if (!entry.promise) {
      entry.status = 'loading';
      this.renderClipList();
      entry.promise = (async () => {
        let takes;
        let fps;
        if (entry.own) {
          takes = extractTakes(m.root);
          fps = m.fbxInfo.fps;
        } else {
          ({ takes, fps } = await this.takesFor(entry.asset));
        }
        if (!takes.length) throw new Error('该文件中没有动画数据');
        const metaClips = this.meta(entry.asset.guid).clips;
        const fallback = splitAnimName(entry.asset.name)[1] || stem(entry.asset.name);
        const ranges = resolveClipRanges(metaClips, takes.map(t => ({ name: t.name, duration: t.duration })), fps, fallback);
        const range = ranges[entry.metaIndex] || ranges[0];
        const take = takes.find(t => t.name === range.take) || takes[0];
        const rt = retargetTake(take, m.bindingIndex);
        if (!rt.bound) throw new Error('动画轨道与当前模型的骨骼不匹配');
        const needSub = range.start > 1e-4 || Math.abs(range.end - take.duration) > 1e-3;
        const clip = needSub ? subclip(rt.clip, entry.name, range.start, range.end) : rt.clip;
        clip.name = entry.name;
        entry.clip = clip;
        entry.duration = clip.duration;
        entry.fps = fps;
        entry.bound = rt.bound;
        entry.totalTracks = rt.total;
        if (!entry.frames && range.firstFrame == null) entry.frames = [0, Math.round(take.duration * fps)];
        entry.status = 'ready';
        return clip;
      })();
      entry.promise.catch(err => {
        entry.status = 'error';
        entry.error = (err && err.message) || String(err);
        this.reportError('动画 ' + entry.asset.path, err);
      }).finally(() => { if (this.model === m) this.renderClipList(); });
    }
    return entry.promise;
  }

  clipFor(entry) {
    if (!this.inPlace) return entry.clip;
    if (!entry.inPlaceResult) {
      try {
        // 只处理“带根运动”的片段：循环片段（移动类循环）或名字标明 Root Motion 的片段；
        // 死亡、攻击等单次动作保持原样
        const eligible = entry.loop || /\bw(ith)?\s*root\b|root\s*motion/i.test(entry.name);
        entry.inPlaceResult = eligible ? makeInPlace(entry.clip, this.model.root) : { clip: entry.clip, stripped: false };
      } catch (err) {
        this.reportError('原地播放 ' + entry.name, err);
        entry.inPlaceResult = { clip: entry.clip, stripped: false };
      }
    }
    return entry.inPlaceResult.clip;
  }

  async playEntry(entry, opts = {}) {
    const m = this.model;
    if (!m) throw new Error('没有加载模型');
    try {
      await this.loadEntry(entry);
    } catch (err) {
      return { ok: false, name: entry.name, error: (err && err.message) || String(err) };
    }
    if (this.model !== m) return { ok: false, name: entry.name, error: '模型已切换' };
    m.current = entry;
    const loop = opts.loop !== undefined ? opts.loop : entry.loop;
    this.viewer.play(this.clipFor(entry), { loop, paused: opts.paused });
    // 动作超出取景（飞行 / 跳跃 / 倒地）时扩大取景；用户调整过相机则不动
    try { this.viewer.fitAction(); } catch (err) { this.reportError('取景', err); }
    this.loopChk.checked = loop;
    this.updateAnimBar();
    this.renderClipList();
    this.revealActiveClip();
    return { ok: true, name: entry.name, duration: entry.clip.duration, loop, inPlace: this.inPlace && !!(entry.inPlaceResult && entry.inPlaceResult.stripped) };
  }

  setInPlace(on) {
    this.inPlace = on;
    this.inPlaceChk.checked = on;
    const m = this.model;
    if (!m || !m.current || !m.current.clip || !this.viewer.action) return;
    const t = this.viewer.timeInfo();
    this.viewer.play(this.clipFor(m.current), { loop: t.loop, time: t.time, paused: !t.playing });
    this.updateAnimBar();
  }

  togglePlay() {
    const v = this.viewer;
    if (this.effect && v.effect === this.effect.fx) {
      if (this.effect.fx.playing) v.pause();
      else v.resume();
      this.updateAnimBar();
      return;
    }
    if (!v.action) {
      const m = this.model;
      if (m && m.clips.length) this.playEntry(m.clips.find(c => /idle/i.test(c.name)) || m.clips[0]);
      return;
    }
    if (v.playing) v.pause();
    else v.resume();
    this.updateAnimBar();
  }

  clipsSection() {
    this.clipListEl = h('div.clip-list');
    this.clipCountEl = null;
    const m = this.model;
    const n = m ? m.clips.length : 0;
    let tools = null;
    if (n > 12) {
      const input = h('input.search.clip-filter', {
        type: 'search', placeholder: '筛选动画（名称或路径，空格分隔多个词）', 'aria-label': '筛选动画', value: this.clipFilter || '',
        oninput: () => { this.clipFilter = input.value.trim(); this.renderClipList(); },
      });
      this.clipCountEl = h('div.clip-count');
      tools = h('div.clip-tools', input, this.clipCountEl);
    }
    const src = m && m.group && m.group.clipSource;
    const bySkeleton = src ? new Set(m.clips.filter(c => src.get(c.asset.guid) === 'skeleton').map(c => c.asset.guid)).size : 0;
    const note = bySkeleton
      ? h('p.hint', bySkeleton + ' 个动作文件的文件名对应不到模型（没有按“模型名@片段名”命名），已按骨骼名自动匹配到这个模型。')
      : null;
    const exportBtn = n ? h('button.mini-btn', {
      type: 'button', title: '导出这个模型的动画列表（Excel 表格）：名称、时长、帧数、帧率、FBX 版本、文件等',
      disabled: !!this.exporting, onclick: () => this.exportClipTable(),
    }, this.exporting ? '导出中…' : '导出表格') : null;
    this.exportBtn = exportBtn;
    const sec = h('section.panel',
      h('div.panel-head', h('h3', '动画片段（' + n + '）'), exportBtn),
      note, tools, n ? this.clipListEl : h('p.hint', '这个模型没有关联的动画文件'));
    this.renderClipList();
    return sec;
  }

  /* ---------------- 导出表格 ---------------- */

  /** FBX 摘要（帧率、时间范围、版本），只读文件头尾，结果缓存 */
  fbxInfoFor(asset) {
    let p = this.fbxInfoCache.get(asset.guid);
    if (!p) {
      p = readFbxInfoBlob(asset.blob);
      this.fbxInfoCache.set(asset.guid, p);
      p.catch(() => this.fbxInfoCache.delete(asset.guid));
    }
    return p;
  }

  /** 动画 FBX guid → 同名的 .anim（动作包常同时提供两者） */
  animTwinMap() {
    if (this.animTwins) return this.animTwins;
    const map = new Map();
    const byKey = new Map();
    for (const f of this.assets) {
      if (f.kind !== 'model' || !f.isAnimFbx) continue;
      for (const k of new Set([normName(splitAnimName(f.name)[1] || stem(f.name)), normName(stem(f.name))])) {
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(f);
      }
    }
    for (const a of this.assets) {
      if (a.kind !== 'anim') continue;
      const twin = animCounterpart(a, byKey.get(normName(stem(a.name))) || []);
      if (twin && !map.has(twin.guid)) map.set(twin.guid, a);
    }
    this.animTwins = map;
    return map;
  }

  /**
   * 收集当前模型的动画表格内容。
   * @param {(done:number, total:number)=>void} [onProgress]
   */
  async collectClipTable(m, onProgress) {
    const files = [...new Map(m.clips.map(c => [c.asset.guid, c.asset])).values()];
    const infos = new Map();
    let next = 0;
    let done = 0;
    // 4 路并发读取各动画文件的头尾（帧率、时间范围、版本）
    const worker = async () => {
      while (next < files.length) {
        const a = files[next++];
        let info = null;
        try {
          info = a.guid === m.fbxGuid ? m.fbxInfo : await this.fbxInfoFor(a);
        } catch (err) {
          this.reportError('读取 FBX 信息 ' + a.path, err);
        }
        infos.set(a.guid, info);
        done++;
        if (onProgress) onProgress(done, files.length);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    const twins = this.animTwinMap();
    const src = m.group && m.group.clipSource;
    const clips = m.clips.map(c => {
      const meta = this.meta(c.asset.guid);
      const metaClip = c.fromMeta ? meta.clips[c.metaIndex] : null;
      const info = infos.get(c.asset.guid);
      const ip = c.inPlaceResult;
      const twin = twins.get(c.asset.guid);
      return {
        name: c.name,
        loop: !!c.loop,
        source: c.own ? 'own' : (src && src.get(c.asset.guid)) || 'name',
        timing: clipTiming({ loaded: c.clip ? { duration: c.clip.duration, fps: c.fps } : null, metaClip, info }),
        rootMotion: ip ? (ip.stripped ? '有（' + ip.node + '，预览时已去除）' : '无') : '',
        tracks: c.bound ? c.bound + ' / ' + c.totalTracks : '',
        file: { name: c.asset.name, path: c.asset.path, size: c.asset.size, guid: c.asset.guid },
        fbxInfo: info,
        takeName: metaClip ? metaClip.takeName : '',
        animationType: meta.model ? meta.model.animationType : null,
        animPath: twin ? twin.path : '',
      };
    });
    const st = m.stats || this.viewer.stats();
    const g = m.group;
    const count = (k) => clips.filter(c => c.source === k).length;
    const total = clips.reduce((t, c) => t + (c.timing.duration || 0), 0);
    const sz = st.size.map(v => +v.toFixed(3));
    const tool = 'Unity 资源包预览' + (typeof __BUILD_TIME__ !== 'undefined' ? '（构建 ' + __BUILD_TIME__ + '，three ' + __THREE_VERSION__ + '）' : '');
    const info = [
      ['资源包', this.fileName],
      ['导出时间', new Date().toLocaleString('zh-CN', { hour12: false })],
      ['当前显示', m.asset ? m.asset.path : m.fbx.path],
      ['模型文件', m.fbx.path],
      ['FBX 版本', fbxVersionLabel(m.fbxInfo) + ' · ' + m.fbxInfo.fps + ' fps'],
      ['Unity 导入类型', m.meta.model ? (ANIMATION_TYPES[m.meta.model.animationType] || String(m.meta.model.animationType)) : ''],
      g ? ['合集', g.name] : null,
      g && g.variants.length ? ['颜色变体', g.variants.map(v => v.name).join('、')] : null,
      m.figure ? ['网格', '无（文件只有骨骼，预览时以骨架显示）'] : ['顶点 / 三角面', fmtNum(st.vertices) + ' / ' + fmtNum(st.triangles)],
      ['骨骼', fmtNum(st.bones)],
      ['尺寸（Unity 单位）', sz.join(' × ') + '（宽 × 高 × 深）'],
      ['导入缩放', String(+(m.unityScale.toPrecision(4)))],
      ['动画片段', clips.length + ' 个（' + Object.keys(CLIP_SOURCES).map(k => [k, count(k)]).filter(([, n]) => n).map(([k, n]) => CLIP_SOURCES[k] + ' ' + n).join('，') + '）'],
      ['动画总时长', total.toFixed(2) + ' 秒'],
      ['说明', '时长、帧数按 Unity 导入设置（.meta 中 clipAnimations 的起止帧）与文件帧率计算，与 Unity 中的片段一致；没有导入设置的片段用文件的时间范围。'
        + '播放过的片段使用解析后的实际时长，并给出绑定到模型的轨道数与根运动。'],
      ['工具', tool],
    ];
    return { fileName: exportFileName((g && g.name) || stem(m.fbx.name)), sheets: clipWorkbook({ clips, info }) };
  }

  /**
   * 导出当前模型的动画列表为 .xlsx。
   * @param {{download?:boolean, base64?:boolean}} [opts] 测试用：download=false 时只返回内容
   */
  async exportClipTable(opts = {}) {
    const m = this.model;
    if (!m || !m.clips.length) return { ok: false, error: '当前模型没有动画片段' };
    if (this.exporting) return { ok: false, error: '正在导出' };
    this.exporting = true;
    const setBtn = (text, disabled) => { if (this.exportBtn) { this.exportBtn.textContent = text; this.exportBtn.disabled = disabled; } };
    setBtn('导出中…', true);
    this.setBusy('正在收集动画信息…');
    try {
      const table = await this.collectClipTable(m, (done, total) => {
        this.busyText.textContent = '正在收集动画信息（' + done + ' / ' + total + '）…';
      });
      const bytes = buildXlsx(table.sheets);
      if (opts.download !== false) this.downloadBytes(bytes, table.fileName, XLSX_MIME);
      const out = { ok: true, fileName: table.fileName, size: bytes.length, sheets: table.sheets.map(s => ({ name: s.name, header: s.columns.map(c => c.header), rows: s.rows })) };
      if (opts.base64) {
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        out.base64 = btoa(bin);
      }
      return out;
    } catch (err) {
      this.reportError('导出表格', err);
      return { ok: false, error: userMessage(err) };
    } finally {
      this.exporting = false;
      this.clearBusy();
      setBtn('导出表格', false);
    }
  }

  /** 让浏览器把字节保存为文件（本地 blob 链接，不经过网络） */
  downloadBytes(bytes, fileName, type) {
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const a = h('a', { href: url, download: fileName, hidden: true });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  renderClipList() {
    const m = this.model;
    if (!this.clipListEl || !m) return;
    const terms = (this.clipFilter || '').toLowerCase().split(/\s+/).filter(Boolean);
    const list = terms.length
      ? m.clips.filter(c => { const s = (c.name + ' ' + c.asset.path).toLowerCase(); return terms.every(t => s.includes(t)); })
      : m.clips;
    if (this.clipCountEl) this.clipCountEl.textContent = terms.length ? '显示 ' + list.length + ' / ' + m.clips.length : '';
    if (terms.length && !list.length) {
      setChildren(this.clipListEl, h('p.hint', '没有匹配的动画'));
      return;
    }
    setChildren(this.clipListEl, list.map(c => {
      const active = m.current === c;
      const frames = c.frames ? (c.frames[1] - c.frames[0]) + ' 帧' : '';
      const dur = c.duration ? c.duration.toFixed(2) + ' 秒' : '';
      return h('button.clip-row', {
        type: 'button', class: 'clip-row' + (active ? ' active' : '') + (c.status === 'error' ? ' failed' : ''),
        title: c.asset.path + (c.error ? '\n错误：' + c.error : ''), onclick: () => this.playEntry(c),
      },
      h('span.cr-icon', active && this.viewer.playing ? '❚❚' : '▶'),
      h('span.cr-name', c.name),
      h('span.cr-meta', [frames, dur, c.loop ? '循环' : ''].filter(Boolean).join(' · ')),
      c.status === 'loading' ? h('span.spinner.small') : null,
      c.status === 'error' ? h('span.err-badge', { title: c.error || '' }, '失败') : null,
      );
    }));
  }

  /** 把正在播放的片段滚动到动画列表的可见区域（只滚动列表本身，不带动整个检视面板） */
  revealActiveClip() {
    const list = this.clipListEl;
    const row = list && list.isConnected && list.querySelector('.clip-row.active');
    if (!row) return;
    const top = row.offsetTop; // .clip-list 是定位元素，offsetTop 相对列表
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + row.offsetHeight - list.clientHeight;
  }

  scheduleAnimUi() {
    if (this._animRaf) return;
    this._animRaf = requestAnimationFrame(() => { this._animRaf = 0; this.updateAnimBar(); });
  }

  updateAnimBar() {
    const e = this.effect;
    if (e && this.viewer.object === e.fx.root && !this.glHost.hidden) {
      this.animBar.hidden = false;
      this.inPlaceCtl.hidden = true;
      this.restartBtn.hidden = false;
      const t = this.viewer.timeInfo();
      this.playBtn.textContent = t.playing ? '❚❚' : '▶';
      this.scrub.disabled = !t.duration;
      if (document.activeElement !== this.scrub) this.scrub.value = String(t.duration ? Math.round(t.time / t.duration * 1000) : 0);
      this.timeLabel.textContent = t.time.toFixed(2) + ' / ' + t.duration.toFixed(2) + ' 秒';
      this.clipLabel.textContent = (e.fx.sim.looping ? '循环特效' : '特效') + ' · ' + t.particles + ' 个粒子';
      return;
    }
    this.inPlaceCtl.hidden = false;
    this.restartBtn.hidden = true;
    const m = this.model;
    const show = !!m && this.viewer.object === m.container && !this.glHost.hidden && (m.clips.length > 0 || !!this.viewer.action);
    this.animBar.hidden = !show;
    if (!show) return;
    const t = this.viewer.timeInfo();
    this.playBtn.textContent = t.playing ? '❚❚' : '▶';
    this.scrub.disabled = !t.duration;
    if (document.activeElement !== this.scrub) this.scrub.value = String(t.duration ? Math.round(t.time / t.duration * 1000) : 0);
    this.timeLabel.textContent = t.time.toFixed(2) + ' / ' + t.duration.toFixed(2) + ' 秒';
    const cur = m.current;
    let label = cur ? cur.name : '选择右侧的动画片段播放';
    if (cur && this.inPlace && cur.inPlaceResult && cur.inPlaceResult.stripped) label += '（已去除根运动）';
    this.clipLabel.textContent = label;
    if (this._lastPlaying !== t.playing) { this._lastPlaying = t.playing; this.renderClipList(); }
  }

  /* ---------------- 特效预制体 ---------------- */

  /** 预制体是否可以作为特效播放：含粒子系统（或嵌套了这样的预制体），且没有蒙皮网格（角色预制体按模型显示） */
  isEffectPrefab(guid, depth = 0) {
    if (this.effectKinds.has(guid)) return this.effectKinds.get(guid);
    const info = this.prefabInfos.get(guid);
    let yes = false;
    if (info && depth < 6 && !info.renderers.some(r => r.classId === 137)) {
      yes = info.particleSystems > 0 || info.instances.some(inst => {
        const src = inst.source && inst.source.guid && this.byGuid.get(inst.source.guid);
        return src && src.kind === 'prefab' && this.isEffectPrefab(src.guid, depth + 1);
      });
    }
    this.effectKinds.set(guid, yes);
    return yes;
  }

  /** 读取预制体（递归）嵌套的源预制体文本 */
  async nestedPrefabTexts(text) {
    const texts = new Map();
    const queue = nestedPrefabGuids(text);
    while (queue.length) {
      const g = queue.pop();
      if (texts.has(g)) continue;
      const a = this.byGuid.get(g);
      const t = a && a.kind === 'prefab' && a.blob ? await a.blob.text() : null;
      texts.set(g, t);
      if (t) queue.push(...nestedPrefabGuids(t));
    }
    return texts;
  }

  /**
   * 网格（粒子渲染器 / MeshFilter 引用）：Unity 内置网格或包内 FBX 的网格（只取网格本身的顶点，
   * 不含 FBX 节点变换，按导入缩放换算成 Unity 单位，与 Unity 的 Mesh 资源一致）。返回的几何体归调用方所有。
   */
  async meshGeometry(ref) {
    const guid = String((ref && ref.guid) || '').toLowerCase();
    if (guid === BUILTIN_MESH_GUID) return builtinMesh(ref.fileID);
    const a = this.byGuid.get(guid);
    if (!a || a.kind !== 'model' || !a.blob || a.ext !== 'fbx') return null;
    let p = this.meshCache.get(guid);
    if (!p) {
      p = (async () => {
        const buf = await a.blob.arrayBuffer();
        const info = readFbxInfo(new Uint8Array(buf));
        if (info.format === 'unknown') throw new Error('无法识别的 FBX 文件');
        const root = parseFbx(buf);
        const meshes = [];
        root.traverse(o => {
          if (!o.isMesh) return;
          if (o.geometry) meshes.push({ name: o.name, geometry: o.geometry });
          for (const x of Array.isArray(o.material) ? o.material : [o.material]) disposeMaterial(x);
        });
        const mm = this.meta(guid).model || {};
        const usf = info.unitScaleFactor || 1;
        const scale = (mm.globalScale ?? 1) * ((mm.useFileScale ?? 1) ? usf / 100 : 1);
        return { meshes, scale: scale || 1 };
      })();
      this.meshCache.set(guid, p);
      p.catch(() => this.meshCache.delete(guid));
    }
    const r = await p;
    if (!r.meshes.length) return null;
    let m = r.meshes[0];
    if (r.meshes.length > 1) {
      const name = this.meta(guid).recycleNames.get(String(ref.fileID));
      m = (name && r.meshes.find(x => x.name === name)) || m;
    }
    const g = m.geometry.clone();
    if (r.scale !== 1) g.scale(r.scale, r.scale, r.scale);
    return g;
  }

  effectContext(texts) {
    const aniso = this.viewer.renderer.capabilities.getMaxAnisotropy();
    return {
      getPrefabText: g => (texts.has(g) ? texts.get(g) : null),
      matInfo: g => { const a = this.byGuid.get(g); return a && a.kind === 'material' ? this.matInfo(g) : Promise.resolve(null); },
      assetName: g => { const a = this.byGuid.get(g); return a ? a.name : ''; },
      loadTexture: g => this.textures.glSource(g),
      textureMeta: g => this.meta(g).texture,
      anisotropy: aniso,
      loadMesh: ref => this.meshGeometry(ref),
      litMaterial: (g, info) => (info ? createMaterial(info, {
        guid: g, loadTexture: x => this.textures.glSource(x), textureMeta: x => this.meta(x).texture, anisotropy: aniso, onUpdate: () => this.viewer.invalidate(),
      }) : null),
      onUpdate: () => this.viewer.invalidate(),
    };
  }

  /** 释放当前特效（先移出场景、恢复普通渲染管线） */
  disposeEffect() {
    const e = this.effect;
    if (!e) return;
    this.effect = null;
    if (this.viewer && this.viewer.ok) {
      if (this.viewer.object === e.fx.root) this.viewer.setObject(null, { dispose: false });
      this.viewer.setEffect(null);
    }
    e.fx.dispose();
    if (this.textures) this.textures.trim();
  }

  /** 打开 / 关闭移动预览：重新取景并从头播放 */
  toggleMotion() {
    const e = this.effect;
    if (!e) return false;
    e.fx.setMotion(!e.fx.motion.enabled);
    e.bounds = e.fx.computeBounds();
    e.fx.restart();
    this.frameEffect(e);
    e.fx.play();
    this.renderEffectInspector(e.asset);
    this.updateAnimBar();
    return e.fx.motion.enabled;
  }

  restartEffect() {
    const e = this.effect;
    if (!e) return;
    e.fx.restart();
    e.fx.play();
    this.frameEffect(e);
    this.viewer.invalidate();
    this.updateAnimBar();
  }

  /** 重新取景（特效按整条时间线的范围） */
  frameCurrent() {
    const e = this.effect;
    if (e && this.viewer.object === e.fx.root && e.bounds) this.frameEffect(e);
    else this.viewer.frame();
  }

  /** 特效取景：移动预览时包围盒是相对特效自身的，按当前位移放置，相机随后跟随特效 */
  frameEffect(e, dir) {
    const fx = e.fx;
    this.viewer.gridMin = fx.motion.enabled ? fx.motion.speed * fx.length * 2.5 : 0;
    const box = e.bounds.clone().translate(fx.motionShift());
    this.viewer.frame(box, dir || this.effectViewDir(e.bounds));
    this.viewer.syncFollow();
  }

  /**
   * 特效的默认观察方向：沿 X 排开的（示例预制体把多个特效排成一排）从正面看，
   * 其它（沿 Z 发射的激光、子弹，以及地面光圈）从侧前上方看。
   */
  effectViewDir(box) {
    const s = box.getSize(new THREE.Vector3());
    return s.x > s.z * 1.3 ? new THREE.Vector3(0.35, 0.45, 1) : VFX_VIEW_DIR.clone();
  }

  /**
   * 按 Unity 的方向从正面 / 背面 / 左 / 右 / 顶部观察（测试与检查用）。
   * Unity 的“正面”= 相机在 -Z 看向 +Z；three 坐标与 Unity 的 X 相反。
   */
  viewFrom(name) {
    const dirs = { front: [0, 0.12, -1], back: [0, 0.12, 1], right: [-1, 0.12, 0], left: [1, 0.12, 0], top: [0, 1, 0.02], bottom: [0, -1, 0.02] };
    const e = this.effect && this.viewer.object === this.effect.fx.root ? this.effect : null;
    const d = dirs[name];
    if (!d || !e) { this.frameCurrent(); return; }
    this.frameEffect(e, new THREE.Vector3(d[0], d[1], d[2]));
  }

  /** 实时播放特效预制体 */
  async showEffect(asset, seq) {
    this.requireGl();
    this.setBusy('正在构建特效 ' + asset.name + '…');
    let fx;
    try {
      const text = await asset.blob.text();
      if (this.stale(seq)) return 'stale';
      const texts = await this.nestedPrefabTexts(text);
      if (this.stale(seq)) return 'stale';
      fx = await buildEffect(text, this.effectContext(texts));
    } finally {
      this.clearBusy();
    }
    if (this.stale(seq)) { fx.dispose(); return 'stale'; }
    this.disposeModel();
    this.disposeEffect();
    this.previewRec = null;
    fx.root.userData.upvVfx = true;
    fx.setSpeed(this.viewer.speed);
    fx.setLoop(true);
    this.loopChk.checked = true;
    this.effect = { fx, asset, bounds: null };
    this.viewer.setObject(fx.root, { frame: false });
    this.viewer.setAnimationRoot(null);
    this.viewer.setEffect(fx);
    this.effect.bounds = fx.computeBounds();
    fx.restart();
    this.frameEffect(this.effect);
    this.show3d(asset.name);
    this.renderEffectInspector(asset);
    this.updateAnimBar();
    this.setBusy('正在加载贴图…');
    try {
      await Promise.race([Promise.allSettled(fx.texturesReady), new Promise(r => setTimeout(r, 8000))]);
    } finally {
      this.clearBusy();
    }
    if (this.stale(seq) || !this.effect || this.effect.fx !== fx) return 'stale';
    fx.restart(); // 贴图到位后从头播放
    fx.play();
    this.viewer.syncFollow();
    this.renderEffectInspector(asset);
    return 'vfx';
  }

  renderEffectInspector(asset) {
    const e = this.effect;
    if (!e) return;
    const fx = e.fx;
    const sm = fx.summary();
    const sections = [];
    const scripts = [...new Set(sm.scripts)].map(k => (k === 'billboard' ? 'BillBoardParticles（朝向相机）' : 'SubEmitterByTime（定时触发子发射器）'));
    sections.push(section('特效', kvTable([
      ['粒子系统', String(sm.systems) + (sm.subEmitters ? '（其中 ' + sm.subEmitters + ' 个是子发射器）' : '')],
      ['时长', sm.length.toFixed(2) + ' 秒' + (sm.looping ? '（含循环发射的系统）' : '')],
      ['渲染方式', Object.entries(sm.render).map(([k, n]) => k + ' ' + n).join('、') || '—'],
      sm.statics ? ['网格渲染器', String(sm.statics)] : null,
      sm.trailRenderers ? ['拖尾渲染器', String(sm.trailRenderers) + '（TrailRenderer，物体移动时才有拖尾）'] : null,
      sm.motion || sm.wantsMotion ? ['移动预览', (sm.motion ? '开' : '关') + '（沿 +Z 以 ' + fx.motion.speed + ' 单位/秒移动，工具栏“移动”切换）'] : null,
      sm.nested ? ['嵌套预制体', String(sm.nested)] : null,
      scripts.length ? ['执行的脚本', scripts.join('、')] : null,
    ]), h('p.hint', '粒子按 Unity 粒子系统（Shuriken）的模块在浏览器中模拟：发射、形状、速度 / 限速 / 力、颜色 / 大小 / 旋转、噪声、序列帧、'
      + '自定义数据、子发射器与拖尾；UberParticles 材质按其 Shader Graph 还原。碰撞、灯光、外部力与深度渐隐不模拟，随机数与 Unity 不同，细节会有差别。')));
    const rows = fx.views.map(v => {
      const chk = h('input', {
        type: 'checkbox', checked: v.shown !== false, 'aria-label': '显示 ' + v.name,
        onchange: () => {
          v.shown = chk.checked;
          if (v.mesh) v.mesh.visible = chk.checked;
          if (v.trail) v.trail.mesh.visible = chk.checked;
          this.viewer.invalidate();
        },
      });
      const kind = v.kind === 'none' ? '不渲染' : v.kind === 'mesh' ? '网格' : ['Billboard', 'Stretched', '水平', '垂直'][v.rcfg.renderMode] || 'Billboard';
      const meta = [kind, v.cfg.looping ? '循环' : '', v.sim.isSubEmitter ? '子发射器' : '', v.trail ? '拖尾' : '', v.error ? '⚠ ' + v.error : ''].filter(Boolean).join(' · ');
      return h('label.ps-row', { title: v.path }, chk, h('span.ps-name', v.name), h('span.ps-meta', meta));
    });
    sections.push(section('粒子系统（' + fx.views.length + '）', h('div.ps-list', rows), h('p.hint', '取消勾选可以隐藏单个粒子系统，方便查看各层效果。')));
    const mods = Object.entries(sm.modules).sort((a, b) => b[1] - a[1]);
    if (mods.length) sections.push(section('使用的模块', kvTable(mods.map(([k, n]) => [k, n + ' 个系统']))));
    const mats = [...new Set([...fx.materials].map(m => m.userData.upvVfx && m.userData.upvVfx.guid).filter(Boolean))];
    if (mats.length) {
      sections.push(section('材质（' + mats.length + '）', h('div.mat-list', mats.map(g => {
        const ma = this.byGuid.get(g);
        return h('button.mat-row', { type: 'button', disabled: !ma, onclick: () => ma && this.select(ma), title: ma ? ma.path : '' },
          ma && ma.preview ? h('span.thumb', h('img', { src: this.previewUrl(ma), alt: '' })) : h('span.thumb.none'),
          h('span.mr-name', ma ? ma.name : '缺失 ' + g));
      }))));
    }
    const notes = [];
    for (const [k, n] of Object.entries(sm.unsupported)) {
      notes.push(k + ' × ' + n + '：' + (k === 'TrailRenderer' ? '拖尾渲染器沿物体的移动轨迹绘制，预览中物体不移动，所以不显示' : '暂不支持，未显示'));
    }
    notes.push(...sm.warnings, ...sm.errors);
    if (notes.length) sections.push(section('说明', h('ul.notes', notes.map(n => h('li', n)))));
    const group = findGroupFor(this.groups, asset);
    if (group) sections.push(section('所属合集', h('button.link', { type: 'button', onclick: () => this.openGroup(group) }, group.name)));
    sections.push(this.prefabComponentsSection(this.prefabInfos.get(asset.guid)));
    setChildren(this.inspector, assetHeader(asset), ...sections.filter(Boolean), metaBlock(asset));
  }

  /** 测试 API：当前特效 */
  effectInfo() {
    const e = this.effect;
    if (!e || this.viewer.object !== e.fx.root) return null;
    const b = e.bounds;
    return {
      path: e.asset.path, ...e.fx.summary(), time: e.fx.timeInfo(), systemsInfo: e.fx.systemsInfo(), trailRenderersInfo: e.fx.trailRenderersInfo(), textures: e.fx.textureGuids.size,
      bounds: b ? { min: b.min.toArray().map(v => +v.toFixed(3)), max: b.max.toArray().map(v => +v.toFixed(3)) } : null,
      bloom: this.viewer.bloomOn,
    };
  }

  async showVfx(asset, plan, seq) {
    const refs = [];
    const seen = new Set();
    for (const r of plan.effects) for (const ref of r.materials) if (ref && ref.guid && !seen.has(ref.guid)) { seen.add(ref.guid); refs.push(ref.guid); }
    const mats = [];
    for (const g of refs) {
      const ma = this.byGuid.get(g);
      const info = ma ? await this.matInfo(g) : null;
      const mainTex = mainTextureOf(info);
      const texGuid = mainTex && mainTex.texture && !isNullRef(mainTex.texture) ? mainTex.texture.guid : null;
      const texAsset = texGuid && this.byGuid.get(texGuid);
      mats.push({
        name: info ? info.name : (ma ? ma.name : '缺失的材质'),
        guid: g,
        shader: info ? info.shaderName : '—',
        tint: info ? (info.colors._TintColor || info.colors._Color || null) : null,
        thumb: texAsset && this.textures.canDecode(texAsset) ? this.textures.thumbUrl(texGuid, 160) : (ma && ma.preview ? Promise.resolve(this.previewUrl(ma)) : null),
        asset: ma || null,
      });
    }
    // 缩略图解码完成（或超时）后再显示，保证 select() 返回时视图已完整
    await Promise.race([Promise.allSettled(mats.map(m => m.thumb)), new Promise(r => setTimeout(r, 4000))]);
    if (this.stale(seq)) return 'stale';
    this.show2d(vfxView(asset, plan.info, mats, a => this.select(a)), asset.name);
    const group = findGroupFor(this.groups, asset);
    this.renderInspectorBasic(asset, [
      section('特效', kvTable([
        ['粒子系统', String(plan.info.particleSystems)],
        ['特效渲染器', String(plan.effects.length)],
        ['使用材质', String(mats.length)],
        ['根对象', plan.info.rootName],
      ]), h('p.hint', plan.info.particleSystems ? '当前浏览器无法使用 WebGL，不能播放粒子系统。' : '没有粒子系统，拖尾 / 线条渲染器需要物体移动才会出现。')),
      group ? section('所属合集', h('button.link', { type: 'button', onclick: () => this.openGroup(group) }, group.name)) : null,
      this.prefabComponentsSection(plan.info),
    ]);
    return 'vfx';
  }

  /* ---------------- 材质 ---------------- */

  async showMaterial(asset, seq) {
    const info = await this.matInfo(asset.guid);
    if (this.stale(seq)) return 'stale';
    if (!info) throw new Error('材质文件为空或无法解析');
    const particle = isParticleMaterial(info);
    const report = { name: info.name, guid: asset.guid, shader: info.shaderName, particle, mode: renderModeOf(info) };
    this.currentMaterial = report;
    if (!particle && this.viewer.ok) {
      // 用球体预览 Standard 材质（没有 WebGL 时只显示参数）
      this.disposeEffect();
      this.disposeModel();
      const r = createMaterial(info, {
        guid: asset.guid,
        loadTexture: g => this.textures.glSource(g),
        textureMeta: g => this.meta(g).texture,
        anisotropy: this.viewer.renderer.capabilities.getMaxAnisotropy(),
        onUpdate: () => this.viewer.invalidate(),
      });
      const sphere = new THREE.Mesh(new THREE.SphereGeometry(0.5, 96, 48), r.material);
      sphere.position.y = 0.5;
      sphere.name = 'material-preview';
      this.viewer.setObject(sphere); // 同时释放上一个材质球
      this.previewRec = { material: r.material, textureGuids: r.textureGuids };
      this.viewer.setAnimationRoot(null);
      this.show3d(asset.name + '（材质球预览）');
      this.animBar.hidden = true;
      this.renderMaterialInspector(asset, info, r.material.userData.upv);
      this.setBusy('正在加载贴图…');
      try { await r.ready; } finally { this.clearBusy(); }
      if (this.stale(seq)) return 'stale';
      Object.assign(report, r.material.userData.upv);
      this.renderMaterialInspector(asset, info, r.material.userData.upv);
      return 'material';
    }
    // 粒子材质（或没有 WebGL）：2D 显示主贴图
    const mainTex = mainTextureOf(info);
    const texGuid = mainTex && mainTex.texture && !isNullRef(mainTex.texture) ? mainTex.texture.guid : null;
    const texAsset = texGuid && this.byGuid.get(texGuid);
    let node;
    let shownTex = null;
    if (texAsset && this.textures.canDecode(texAsset)) {
      this.textures.shown = texGuid; // 解码结果要留给 2D 视图使用
      const d = await this.textures.decode(texGuid);
      if (this.stale(seq)) return 'stale';
      shownTex = texGuid;
      node = textureView(d, {
        note: particle
          ? '粒子材质：显示主贴图（' + texAsset.name + '）。实际效果还会乘以颜色 / 顶点色，并按材质的混合方式（加色 / 透明）叠加；打开使用它的特效预制体可以看到播放效果。'
          : '当前浏览器不支持 WebGL，无法显示材质球，这里显示主贴图（' + texAsset.name + '）。',
      });
      report.hasMap = true;
      report.mapLoaded = true;
    } else {
      node = messageView('info', particle ? '粒子材质' : '材质', texAsset ? '主贴图格式暂不支持预览' : '没有主贴图');
    }
    this.show2d(node, asset.name, shownTex);
    this.renderMaterialInspector(asset, info, report);
    return 'material';
  }

  usersOfMaterial(guid) {
    if (!this.matUsers) {
      this.matUsers = new Map();
      for (const [pg, info] of this.prefabInfos) {
        for (const r of info.renderers) for (const ref of r.materials) {
          if (!ref || !ref.guid) continue;
          if (!this.matUsers.has(ref.guid)) this.matUsers.set(ref.guid, new Set());
          this.matUsers.get(ref.guid).add(pg);
        }
      }
    }
    return [...(this.matUsers.get(guid) || [])].map(g => this.byGuid.get(g)).filter(Boolean);
  }

  async usersOfTexture(guid) {
    if (!this.texUsers) {
      const map = new Map();
      for (const a of this.assets) {
        if (a.kind !== 'material') continue;
        const info = await this.matInfo(a.guid);
        if (!info) continue;
        for (const t of Object.values(info.textures)) {
          if (!t.texture || !t.texture.guid) continue;
          if (!map.has(t.texture.guid)) map.set(t.texture.guid, new Set());
          map.get(t.texture.guid).add(a.guid);
        }
      }
      this.texUsers = map;
    }
    return [...(this.texUsers.get(guid) || [])].map(g => this.byGuid.get(g)).filter(Boolean);
  }

  renderMaterialInspector(asset, info, report) {
    const slots = Object.entries(info.textures);
    const used = slots.filter(([, t]) => t.texture && !isNullRef(t.texture));
    const empty = slots.filter(([, t]) => !t.texture || isNullRef(t.texture)).map(([k]) => k);
    const texRows = used.map(([slot, t]) => {
      const ta = t.texture.guid && this.byGuid.get(t.texture.guid);
      const thumb = ta && this.textures.canDecode(ta) ? asyncThumb(this.textures.thumbUrl(ta.guid, 64)) : (ta && ta.preview ? h('span.thumb', h('img', { src: this.previewUrl(ta), alt: '' })) : h('span.thumb.none'));
      const tiling = (t.scale.x !== 1 || t.scale.y !== 1 || t.offset.x || t.offset.y) ? ' · 平铺 ' + t.scale.x + '×' + t.scale.y + ' 偏移 ' + t.offset.x + ',' + t.offset.y : '';
      return h('button.mat-row', { type: 'button', disabled: !ta, onclick: () => ta && this.select(ta), title: ta ? ta.path : '包内缺少该贴图' },
        thumb,
        h('span.mr-name', slot),
        h('span.mr-meta', (ta ? ta.name : '缺失（guid ' + t.texture.guid + '）') + tiling),
      );
    });
    const colorRows = Object.entries(info.colors).map(([k, c]) => [k, h('span.color-val', swatch(c), ' ', colorText(c), ' ', h('code', hexColor(c)), Math.max(c.r, c.g, c.b) > 1 ? h('span.hdr', 'HDR') : null)]);
    const floatRows = Object.entries(info.floats).map(([k, v]) => [k, String(v)]);
    const users = this.usersOfMaterial(asset.guid);
    const sections = [
      section('着色器', kvTable([
        ['着色器', info.shaderName],
        ['渲染模式', report.particle ? '粒子（加色 / 透明混合）' : RENDER_MODES[report.mode]],
        info.floats._Mode === 1 ? ['Alpha 裁剪阈值', String(info.floats._Cutoff ?? 0.5)] : null,
        ['关键字', info.keywords.length ? info.keywords.join(' ') : '（无）'],
        ['渲染队列', info.renderQueue >= 0 ? String(info.renderQueue) : '跟随着色器'],
      ])),
      section('贴图（' + used.length + '）', used.length ? h('div.mat-list', texRows) : h('p.hint', '没有使用贴图'), empty.length ? h('p.hint', '空槽位：' + empty.join('、')) : null),
      colorRows.length ? section('颜色', kvTable(colorRows)) : null,
      floatRows.length ? h('details.panel-details', h('summary', '数值属性（' + floatRows.length + '）'), kvTable(floatRows)) : null,
      users.length ? section('使用它的预制体（' + users.length + '）', h('div.link-list', users.map(u => h('button.link', { type: 'button', onclick: () => this.select(u) }, u.name)))) : null,
      report.errors && report.errors.length ? section('贴图加载问题', h('pre.code', report.errors.join('\n'))) : null,
    ];
    this.renderInspectorBasic(asset, sections);
  }

  /* ---------------- 贴图 ---------------- */

  async showTexture(asset, seq) {
    if (!this.textures.canDecode(asset)) {
      this.show2d(messageView('info', '暂不支持预览 .' + asset.ext + ' 贴图', '支持 PNG、JPEG、GIF、BMP、WebP、PSD、TGA'), asset.name);
      this.renderInspectorBasic(asset, [await this.textureImportSection(asset)]);
      return 'unsupported';
    }
    this.setBusy('正在解码贴图…');
    this.textures.shown = asset.guid; // 解码结果要留给 2D 视图（通道切换时重画）
    let d;
    try { d = await this.textures.decode(asset.guid); } finally { this.clearBusy(); }
    if (this.stale(seq)) return 'stale';
    this.currentTexture = { path: asset.path, guid: asset.guid, width: d.width, height: d.height, format: d.format, hasAlpha: d.hasAlpha, info: d.info };
    this.show2d(textureView(d, { onError: err => this.reportError('贴图 ' + asset.path, err) }), asset.name, asset.guid);
    const info = d.info || {};
    const rows = [
      ['尺寸', d.width + ' × ' + d.height],
      ['格式', d.format],
      ['Alpha', d.hasAlpha ? '有' : '无'],
    ];
    if (d.format === 'PSD' || d.format === 'PSB') {
      rows.push(['颜色模式', info.colorMode], ['通道数', String(info.channels)], ['位深', info.depth + ' 位'], ['合成图压缩', info.compression], ['图层', info.layers == null ? '无图层信息' : String(Math.abs(info.layers)) + (info.layers < 0 ? '（含合成透明度' + (info.matteRemoved ? '，已去除白色杂边' : '') + '）' : '')]);
    } else if (info && info.colorTypeName) {
      rows.push(['PNG 类型', info.colorTypeName + ' · ' + info.bitDepth + ' 位' + (info.interlace ? ' · 隔行' : '')]);
    }
    const users = await this.usersOfTexture(asset.guid);
    if (this.stale(seq)) return 'stale';
    this.renderInspectorBasic(asset, [
      section('贴图', kvTable(rows)),
      await this.textureImportSection(asset),
      users.length ? section('使用它的材质（' + users.length + '）', h('div.link-list', users.map(u => h('button.link', { type: 'button', onclick: () => this.select(u) }, u.name)))) : null,
    ]);
    return 'texture';
  }

  async textureImportSection(asset) {
    const t = this.meta(asset.guid).texture;
    if (!t) return null;
    const types = { 0: '默认', 1: '法线贴图', 2: '编辑器 GUI', 4: '光照 Cookie', 6: '光照贴图', 7: '光标', 8: 'Sprite', 10: '单通道' };
    const wrap = { '-1': '默认（重复）', 0: '重复', 1: '钳制', 2: '镜像', 3: '镜像一次' };
    return section('Unity 导入设置', kvTable([
      ['贴图类型', types[t.textureType] || String(t.textureType ?? '—')],
      ['sRGB', t.sRGBTexture === undefined ? '—' : (t.sRGBTexture ? '是' : '否')],
      ['Alpha 作透明', t.alphaIsTransparency ? '是' : '否'],
      ['最大尺寸', t.maxTextureSize ? String(t.maxTextureSize) : '—'],
      ['平铺模式', wrap[t.wrapU] || '—'],
    ]));
  }

  /* ---------------- 其它类型 ---------------- */

  async showPdf(asset, seq) {
    const head = new Uint8Array(await asset.blob.slice(0, 8).arrayBuffer());
    if (this.stale(seq)) return 'stale';
    const isPdf = String.fromCharCode(...head.subarray(0, 5)) === '%PDF-';
    let pages = 0;
    if (isPdf && asset.size < 64 * 1024 * 1024) {
      const text = new TextDecoder('latin1').decode(new Uint8Array(await asset.blob.arrayBuffer()));
      pages = (text.match(/\/Type\s*\/Page(?![a-z])/g) || []).length;
    }
    if (this.stale(seq)) return 'stale';
    const open = () => {
      if (!isPdf) return;
      const url = URL.createObjectURL(asset.blob.slice(0, asset.size, 'application/pdf'));
      this.objectUrls.push(url);
      window.open(url, '_blank', 'noopener');
    };
    this.show2d(isPdf ? pdfView(asset, pages, open) : messageView('error', '文件头不是 PDF', '扩展名为 .pdf，但内容不是 PDF，不予打开'), asset.name);
    this.renderInspectorBasic(asset, [section('PDF', kvTable([['大小', fmtBytes(asset.size)], ['页数（估算）', pages ? String(pages) : '—']]))]);
    return 'pdf';
  }

  showFolder(asset) {
    const children = this.assets.filter(a => a.dir === asset.path).sort((a, b) => (a.kind === 'folder') === (b.kind === 'folder') ? a.name.localeCompare(b.name) : a.kind === 'folder' ? -1 : 1);
    this.show2d(folderView(asset, children, a => this.select(a), a => this.previewUrl(a)), asset.name);
    this.renderInspectorBasic(asset, [section('文件夹', kvTable([['直接子项', String(children.length)]]))]);
    return 'folder';
  }

  showAudio(asset) {
    const types = { wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', aif: 'audio/aiff', aiff: 'audio/aiff' };
    const url = URL.createObjectURL(asset.blob.slice(0, asset.size, types[asset.ext] || 'application/octet-stream'));
    this.objectUrls.push(url);
    this.show2d(audioView(asset, url), asset.name);
    this.renderInspectorBasic(asset);
    return 'audio';
  }

  /* ---------------- Unity 动画片段（.anim） ---------------- */

  /** .anim 摘要（整个文件读成文本统计曲线，结果缓存） */
  animInfo(asset) {
    let p = this.animInfoCache.get(asset.guid);
    if (!p) {
      p = asset.blob ? asset.blob.text().then(parseAnimClipSummary) : Promise.resolve(null);
      this.animInfoCache.set(asset.guid, p);
      p.catch(() => this.animInfoCache.delete(asset.guid));
    }
    return p;
  }

  /**
   * .anim：Humanoid 片段存的是肌肉曲线，需要 Unity 的 Avatar 才能换算成骨骼旋转，本工具不直接执行；
   * 动作包通常同时提供导出它的 FBX，包内有同名的 FBX 动作时改为在模型上播放那个 FBX。
   */
  async showAnimAsset(asset, seq) {
    let info = null;
    try { info = await this.animInfo(asset); } catch (err) { this.reportError('动画片段 ' + asset.path, err); }
    if (this.stale(seq)) return 'stale';
    const fbxClips = this.assets.filter(a => a.kind === 'model' && a.isAnimFbx);
    const twin = this.viewer.ok ? animCounterpart(asset, fbxClips) : null;
    this.currentAnim = { anim: asset, info, twin };
    if (twin) {
      this.animRedirect = { anim: asset, fbx: twin, info };
      const g = findGroupFor(this.groups, twin);
      this.sidebar.markGroup(g ? g.id : null);
      const view = await this.showFbxAsset(twin, seq, asset);
      if (this.stale(seq)) return 'stale';
      return view;
    }
    return this.showText(asset, seq, [info ? this.animClipSection(info, null) : null]);
  }

  /** 检视面板：.anim 摘要（twin = 实际播放的同名 FBX 动作） */
  animClipSection(info, twin) {
    if (!info) return null;
    const kind = info.legacy ? 'Legacy（旧版动画）' : info.humanoid ? 'Humanoid（肌肉动画）' : 'Generic（按路径绑定的变换曲线）';
    const curves = [
      info.transformCurves ? '变换 ' + info.transformCurves : '',
      info.humanCurves ? '肌肉 / 目标 ' + info.humanCurves : '',
      (info.curves.float || 0) - info.humanCurves > 0 ? '其它浮点 ' + ((info.curves.float || 0) - info.humanCurves) : '',
    ].filter(Boolean).join(' · ');
    let hint;
    if (twin) {
      hint = h('p.hint', (info.humanoid ? 'Humanoid 动画需要 Unity 的 Avatar 重定向才能驱动骨骼，本工具不直接执行它；' : '')
        + '这里播放的是包内同名的 FBX 动作“', h('button.link.inline', { type: 'button', title: twin.path, onclick: () => this.select(twin) }, twin.name), '”（同一份动作）。');
    } else {
      hint = h('p.hint', info.humanoid
        ? 'Humanoid 动画需要 Unity 的 Avatar 重定向才能驱动骨骼，本工具不直接执行；包内也没有找到同名的 FBX 动作。'
        : '本工具只播放 FBX 里的动画，.anim 片段仅显示内容；包内没有找到同名的 FBX 动作。');
    }
    return section('Unity 动画片段（.anim）', kvTable([
      ['名称', info.name || '—'],
      ['类型', kind + (info.compressed ? '，已压缩' : '')],
      ['时长', info.duration != null ? info.duration.toFixed(2) + ' 秒' + (info.sampleRate ? '（' + info.sampleRate + ' fps，约 ' + Math.round(info.duration * info.sampleRate) + ' 帧）' : '') : '—'],
      ['循环', info.loop ? '是' : '否'],
      ['曲线', curves || '—'],
    ]), hint);
  }

  async showText(asset, seq, extraSections = []) {
    if (!asset.blob) {
      this.show2d(messageView('info', '没有文件内容', '这个条目只有 .meta'), asset.name);
      this.renderInspectorBasic(asset);
      return 'empty';
    }
    const slice = new Uint8Array(await asset.blob.slice(0, TEXT_LIMIT).arrayBuffer());
    if (this.stale(seq)) return 'stale';
    const probe = slice.subarray(0, 8192);
    let binary = false;
    for (let i = 0; i < probe.length; i++) if (probe[i] === 0) { binary = true; break; }
    const extra = [];
    if (binary) {
      this.show2d(hexView(slice.subarray(0, 1024), asset.size), asset.name);
    } else {
      const text = new TextDecoder('utf-8').decode(slice);
      this.show2d(textView(text, asset.size > TEXT_LIMIT, asset.size), asset.name);
      if (asset.kind === 'controller' && asset.size <= TEXT_LIMIT) {
        const c = parseController(text);
        extra.push(section('动画控制器', kvTable([['名称', c.name], ['状态数', String(c.states.length)], ['参数', c.params.join('、') || '（无）']])));
        if (c.states.length) {
          extra.push(section('状态（' + c.states.length + '）', h('div.link-list', c.states.map(s => {
            const motion = s.motion && s.motion.guid ? this.byGuid.get(s.motion.guid) : null;
            return h('button.link', { type: 'button', disabled: !motion, onclick: () => motion && this.select(motion), title: motion ? motion.path : '' }, s.name + (motion ? ' → ' + motion.name : ''));
          }))));
        }
      } else if (asset.kind === 'scene' && asset.size <= TEXT_LIMIT) {
        extra.push(this.prefabComponentsSection(parsePrefab(text)));
      }
    }
    this.renderInspectorBasic(asset, [...extraSections, section('文件', kvTable([['类型', KIND_LABELS[displayKind(asset)] || asset.ext], ['大小', fmtBytes(asset.size)], ['内容', binary ? '二进制' : '文本 / YAML']])), ...extra]);
    return binary ? 'binary' : 'text';
  }

  /* ================================================================ */
  /* 测试 API                                                          */
  /* ================================================================ */

  state() {
    return {
      phase: this.phase,
      fileName: this.fileName,
      totalBytes: this.totalBytes,
      readBytes: this.readBytes,
      unpackedBytes: this.unpackedBytes,
      entries: this.entries,
      assets: this.assets.length,
      previews: this.assets.filter(a => a.preview).length,
      groups: this.groups.length,
      kinds: { ...(this.kindCounts || {}) },
      warning: this.warning,
      loadMs: this.loadMs,
      selected: this.selected ? this.selected.path : null,
      view: this.view,
      busy: this.busy > 0,
      webgl: !!(this.viewer && this.viewer.ok),
      effects: this.effectAssets.length,
      errors: this.errorsList.map(e => e.where + '：' + e.message),
    };
  }

  findAsset(q) {
    if (!q) return null;
    if (typeof q === 'object' && q.guid) return this.byGuid.get(q.guid) || null;
    const s = String(q);
    if (this.byPath.has(s)) return this.byPath.get(s);
    if (this.byGuid.has(s.toLowerCase())) return this.byGuid.get(s.toLowerCase());
    const lower = s.toLowerCase();
    const hits = this.assets.filter(a => a.path.toLowerCase().endsWith(lower));
    if (hits.length === 1) return hits[0];
    const exactName = this.assets.filter(a => a.name.toLowerCase() === lower);
    if (exactName.length === 1) return exactName[0];
    if (hits.length) return hits[0];
    // 不带扩展名的名字（如 "Poison Breath"）：同名时按 预制体 > 模型 > 材质 > 贴图 > 其它 优先
    const order = ['prefab', 'model', 'material', 'texture'];
    const rank = a => { const i = order.indexOf(a.kind); return i < 0 ? order.length : i; };
    const byStem = this.assets.filter(a => a.kind !== 'folder' && stem(a.name).toLowerCase() === lower).sort((x, y) => rank(x) - rank(y));
    return byStem[0] || null;
  }

  list(filter) {
    let items = this.assets;
    let limit = Infinity;
    if (typeof filter === 'string' && filter) {
      const f = filter.toLowerCase();
      items = items.filter(a => a.path.toLowerCase().includes(f));
    } else if (filter && typeof filter === 'object') {
      if (filter.kind) items = items.filter(a => a.kind === filter.kind || displayKind(a) === filter.kind);
      if (filter.ext) items = items.filter(a => a.ext === String(filter.ext).toLowerCase().replace(/^\./, ''));
      if (filter.q) { const f = String(filter.q).toLowerCase(); items = items.filter(a => a.path.toLowerCase().includes(f)); }
      if (filter.limit) limit = filter.limit;
    }
    return items.slice(0, limit).map(a => ({
      path: a.path, guid: a.guid, kind: displayKind(a), ext: a.ext, size: a.size, hasPreview: !!a.preview,
      role: a.kind === 'model' ? (a.isAnimFbx ? 'anim' : fbxRole(this.fbxScans.get(a.guid))) : null,
    }));
  }

  modelInfo() {
    const m = this.model;
    if (!m || this.view === 'material' || this.viewer.object !== m.container) return null;
    const st = this.viewer.stats();
    const mats = [];
    const seen = new Set();
    m.root.traverseVisible(o => {
      if (!o.isMesh) return;
      for (const x of Array.isArray(o.material) ? o.material : [o.material]) {
        if (!x || seen.has(x)) continue;
        seen.add(x);
        const r = x.userData.upv || {};
        mats.push({
          name: x.name, guid: r.guid || null, hasMap: !!r.hasMap, mapLoaded: !!(x.map && x.map.image), color: '#' + x.color.getHexString(THREE.SRGBColorSpace),
          transparent: !!x.transparent, alphaTest: x.alphaTest || 0, emissive: x.emissive ? '#' + x.emissive.getHexString(THREE.SRGBColorSpace) : null,
          emissiveMap: !!x.emissiveMap, neutral: !!r.neutral, errors: (r.errors || []).slice(),
        });
      }
    });
    return {
      path: m.asset ? m.asset.path : null, fbx: m.fbx.path, meshes: st.meshes, vertices: st.vertices, renderVertices: st.renderVertices, gpuVertices: st.gpuVertices,
      triangles: st.triangles, bones: st.bones,
      materialSlots: st.materials, materials: mats, size: st.size.map(v => +v.toFixed(4)), unityScale: m.unityScale, hiddenMeshes: m.hidden,
      fps: m.fbxInfo.fps, group: m.group ? m.group.name : null, particleSystems: m.plan && m.plan.info ? m.plan.info.particleSystems : 0,
      figure: !!m.figure,
    };
  }

  clipsInfo() {
    const m = this.model;
    if (!m) return [];
    return m.clips.map(c => ({
      name: c.name, file: c.asset.path, frames: c.frames, duration: c.duration ?? null, loop: c.loop, status: c.status,
      source: c.own ? 'own' : (m.group && m.group.clipSource && m.group.clipSource.get(c.asset.guid)) || 'name',
      error: c.error || null, tracks: c.bound ? c.bound + '/' + c.totalTracks : null, current: m.current === c,
      rootMotionStripped: !!(c.inPlaceResult && c.inPlaceResult.stripped),
      rootMotion: c.inPlaceResult && c.inPlaceResult.stripped ? { node: c.inPlaceResult.node, ratio: +c.inPlaceResult.ratio.toFixed(3) } : null,
    }));
  }

  async playByName(name, opts) {
    const m = this.model;
    if (!m) return { ok: false, error: '没有加载模型' };
    const lower = String(name).toLowerCase();
    const entry = m.clips.find(c => c.name === name) || m.clips.find(c => c.name.toLowerCase() === lower)
      || m.clips.find(c => c.asset.path === name || c.asset.name === name)
      || m.clips.find(c => c.name.toLowerCase().startsWith(lower))
      || m.clips.find(c => c.name.toLowerCase().includes(lower));
    if (!entry) return { ok: false, error: '没有名为 “' + name + '” 的片段' };
    return this.playEntry(entry, opts || {});
  }

  installTestApi() {
    const app = this;
    const timeOut = () => ({ ...app.viewer.timeInfo(), inPlace: app.inPlace });
    const api = {
      version: 1,
      state: () => app.state(),
      loadUrl: (url) => app.loadUrl(url),
      loadFile: (file) => app.loadFile(file),
      cancel: () => app.cancel(),
      list: (filter) => app.list(filter),
      groups: () => app.groups.map(g => ({
        name: g.name, base: g.base.path, variants: g.variants.map(v => v.path), variantLabels: g.variantLabels.slice(), clips: g.clips.length,
        skeletonClips: g.clips.filter(c => g.clipSource.get(c.guid) === 'skeleton').length, vfx: g.vfx.map(v => v.path),
      })),
      select: (q) => {
        const a = app.findAsset(q);
        if (!a) return Promise.resolve({ ok: false, error: '找不到资源：' + q });
        return app.select(a);
      },
      view: () => app.view,
      model: () => app.modelInfo(),
      clips: () => app.clipsInfo(),
      play: (name, opts) => app.playByName(name, opts),
      pause: () => { app.viewer.pause(); app.updateAnimBar(); return timeOut(); },
      resume: () => { app.viewer.resume(); app.updateAnimBar(); return timeOut(); },
      seek: (t) => { app.viewer.pause(); app.viewer.seek(t); return timeOut(); },
      setSpeed: (s) => { app.speedSel.value = String(s); app.viewer.setSpeed(Number(s)); return timeOut(); },
      setLoop: (b) => { app.loopChk.checked = !!b; app.viewer.setLoop(!!b); return timeOut(); },
      setInPlace: (b) => { app.setInPlace(!!b); return timeOut(); },
      time: () => timeOut(),
      variants: () => {
        const m = app.model;
        if (!m || !m.group) return [];
        return m.group.variants.map((v, i) => ({ path: v.path, label: m.group.variantLabels[i], current: m.asset === v }));
      },
      selectVariant: (q) => {
        const m = app.model;
        if (!m || !m.group) return Promise.resolve({ ok: false, error: '当前模型没有变体' });
        const vs = m.group.variants;
        const v = typeof q === 'number' ? vs[q] : vs.find((x, i) => m.group.variantLabels[i] === q || x.path === q || x.name === q);
        if (!v) return Promise.resolve({ ok: false, error: '找不到变体：' + q });
        return app.select(v);
      },
      exportTable: (opts) => app.exportClipTable({ download: false, ...(opts || {}) }),
      animClip: () => {
        const c = app.currentAnim;
        if (!c) return null;
        const i = c.info || {};
        return {
          path: c.anim.path, playing: c.twin ? c.twin.path : null, name: i.name ?? null, humanoid: !!i.humanoid, legacy: !!i.legacy,
          duration: i.duration ?? null, sampleRate: i.sampleRate ?? null, loop: !!i.loop, curves: i.curves ? { ...i.curves } : null,
          transformCurves: i.transformCurves || 0, humanCurves: i.humanCurves || 0,
        };
      },
      texture: () => app.currentTexture,
      material: () => app.currentMaterial,
      errors: () => app.errorsList.map(e => ({ ...e })),
      memory: () => ({
        gl: app.viewer && app.viewer.ok ? { ...app.viewer.renderer.info.memory } : null,
        textureCache: app.textures.stats(),
        materials: app.model ? { current: app.model.materialRecs.size, retired: app.model.retired.length } : null,
      }),
      snapshot: () => app.viewer.snapshot(),
      frame: () => app.frameCurrent(),
      effect: () => app.effectInfo(),
      camera: (name) => { app.viewFrom(name); return true; },
      effects: () => app.effectAssets.map(a => a.path),
      restart: () => { app.restartEffect(); return timeOut(); },
      setMotion: (b) => { if (app.effect && !!b !== app.effect.fx.motion.enabled) { app.toggleMotion(); app.motionBtn.classList.toggle('active', !!b); } return app.effect ? app.effect.fx.motion.enabled : false; },
      setBloom: (b) => { app.viewer.setBloom(!!b); return app.viewer.bloomOn; },
      showSystem: (name, on) => {
        const e = app.effect;
        if (!e) return false;
        let n = 0;
        for (const v of e.fx.views) if (v.name === name || v.path === name) { v.shown = !!on; if (v.mesh) v.mesh.visible = !!on; if (v.trail) v.trail.mesh.visible = !!on; n++; }
        app.viewer.invalidate();
        return n;
      },
    };
    Object.defineProperty(window, '__upv', { value: Object.freeze(api), configurable: true });
  }
}
