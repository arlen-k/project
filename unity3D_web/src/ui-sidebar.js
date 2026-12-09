/**
 * 左侧栏：模型合集卡片、搜索 / 类型筛选、资源树。
 * 所有包内字符串都经 h()（textContent）写入。
 */

import { h, setChildren, fmtBytes } from './dom.js';

export const KIND_LABELS = {
  folder: '文件夹', model: '模型', anim: '动画', prefab: '预制体', material: '材质', texture: '贴图',
  controller: '控制器', scene: '场景', pdf: 'PDF', script: '脚本', shader: '着色器', asset: '资源',
  text: '文本', audio: '音频', video: '视频', font: '字体', other: '其它',
};

/** 资源的显示类别（动画 FBX 单独归为“动画”） */
export function displayKind(a) {
  if (a.kind === 'model' && a.isAnimFbx) return 'anim';
  return a.kind;
}

/** 较长扩展名的徽标缩写（徽标最多显示 6 个字符） */
const SHORT_EXT = {
  controller: 'CTRL', overridecontroller: 'OCTRL', shadergraph: 'SHADER', shadersubgraph: 'SUBGR', physicmaterial: 'PHYMAT',
  physicsmaterial2d: 'PHY2D', fontsettings: 'FONT', guiskin: 'SKIN', playable: 'TIMELN', mixer: 'MIXER', lighting: 'LIGHT',
  spriteatlas: 'ATLAS', terrainlayer: 'TLAYER', inputactions: 'INPUT', asmdef: 'ASMDEF', signal: 'SIGNAL', rendertexture: 'RT',
};

/** 列表上的类型徽标文字 */
export function badgeText(a) {
  if (a.kind === 'folder') return '';
  if (a.kind === 'model' && a.isAnimFbx) return '动画';
  const ext = String(a.ext || '?').toLowerCase();
  if (SHORT_EXT[ext]) return SHORT_EXT[ext];
  const up = ext.toUpperCase();
  return up.length > 6 ? up.slice(0, 5) + '…' : up;
}

const GLYPHS = {
  folder: '▣', model: '◆', anim: '▶', prefab: '⬢', material: '●', texture: '▦', controller: '⇄', scene: '◈',
  pdf: '¶', script: '{}', shader: '◐', asset: '◇', text: '≡', audio: '♪', video: '▷', font: 'A', other: '·',
};

const FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'model', label: '模型' },
  { id: 'anim', label: '动画' },
  { id: 'prefab', label: '预制体' },
  { id: 'material', label: '材质' },
  { id: 'texture', label: '贴图' },
  { id: 'other', label: '其它' },
];

function matchesFilter(a, f) {
  if (f === 'all') return a.kind !== 'folder';
  const k = displayKind(a);
  if (f === 'anim') return k === 'anim' || a.kind === 'anim' || a.kind === 'controller';
  if (f === 'other') return !['folder', 'model', 'anim', 'prefab', 'material', 'texture', 'controller'].includes(k);
  return k === f;
}

export class Sidebar {
  /**
   * @param {HTMLElement} root
   * @param {{onSelect:(asset:object)=>void, onGroup:(group:object)=>void, previewUrl:(asset:object)=>string|null}} hooks
   */
  constructor(root, hooks) {
    this.root = root;
    this.hooks = hooks;
    this.assets = [];
    this.groups = [];
    this.expanded = new Set();
    this.filter = 'all';
    this.query = '';
    this.selectedGuid = null;
    this.rows = new Map();

    this.groupsSection = h('section.groups',
      h('div.section-head',
        h('h2', '模型合集'),
        this.groupCount = h('span.count'),
        this.groupToggle = h('button.link-btn', { type: 'button', onclick: () => this.toggleGroups() }, '收起'),
      ),
      this.cards = h('div.cards'),
    );
    this.effectsSection = h('section.groups.effects',
      h('div.section-head',
        h('h2', '特效'),
        this.effectCount = h('span.count'),
        this.effectToggle = h('button.link-btn', { type: 'button', onclick: () => this.toggleEffects() }, '收起'),
      ),
      this.effectCards = h('div.cards'),
    );
    this.effects = [];
    this.search = h('input.search', {
      type: 'search', placeholder: '搜索路径或文件名…', 'aria-label': '搜索资源',
      oninput: () => { this.query = this.search.value.trim(); this.renderTree(); },
    });
    this.chips = h('div.chips', FILTERS.map(f => h('button.chip', {
      type: 'button', dataset: { filter: f.id }, onclick: () => { this.filter = f.id; this.renderChips(); this.renderTree(); },
    }, f.label)));
    this.summary = h('div.tree-summary');
    this.tree = h('div.tree', { role: 'tree', 'aria-label': '资源列表' });
    this.tree.addEventListener('click', e => this.onTreeClick(e));
    this.tree.addEventListener('keydown', e => this.onTreeKey(e));
    setChildren(root, this.groupsSection, this.effectsSection, h('div.filter', this.search, this.chips), this.summary, this.tree);
    this.renderChips();
  }

  toggleGroups() {
    const collapsed = this.groupsSection.classList.toggle('collapsed');
    this.groupToggle.textContent = collapsed ? '展开' : '收起';
  }

  toggleEffects() {
    const collapsed = this.effectsSection.classList.toggle('collapsed');
    this.effectToggle.textContent = collapsed ? '展开' : '收起';
  }

  /**
   * @param {object[]} assets
   * @param {object[]} groups 模型合集
   * @param {object[]} [effects] 可实时播放的特效预制体
   */
  setData(assets, groups, effects = []) {
    this.assets = assets;
    this.groups = groups;
    this.effects = effects;
    this.byGuid = new Map(assets.map(a => [a.guid, a]));
    // 构建文件夹树
    this.children = new Map(); // 目录路径 → 子项（文件夹路径或资源）
    this.folderAssets = new Map();
    const ensureDir = (dir) => {
      if (this.children.has(dir)) return;
      this.children.set(dir, { dirs: new Set(), files: [] });
      if (dir) {
        const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
        ensureDir(parent);
        this.children.get(parent).dirs.add(dir);
      }
    };
    ensureDir('');
    for (const a of assets) {
      if (a.kind === 'folder') { ensureDir(a.path); this.folderAssets.set(a.path, a); continue; }
      ensureDir(a.dir);
      this.children.get(a.dir).files.push(a);
    }
    // 默认展开前两层
    this.expanded = new Set();
    const top = [...this.children.get('').dirs];
    for (const d of top) {
      this.expanded.add(d);
      for (const d2 of this.children.get(d).dirs) if (this.children.get(d).dirs.size <= 3) this.expanded.add(d2);
    }
    this.renderGroups();
    this.renderEffects();
    this.renderTree();
  }

  clear() {
    this.assets = [];
    this.groups = [];
    setChildren(this.cards);
    setChildren(this.tree, h('div.empty-hint', '尚未打开资源包'));
    this.summary.textContent = '';
    this.groupCount.textContent = '';
    this.groupsSection.hidden = true;
    this.effects = [];
    setChildren(this.effectCards);
    this.effectCount.textContent = '';
    this.effectsSection.hidden = true;
  }

  renderChips() {
    for (const c of this.chips.children) c.classList.toggle('active', c.dataset.filter === this.filter);
  }

  renderGroups() {
    this.groupsSection.hidden = this.groups.length === 0;
    this.groupCount.textContent = String(this.groups.length);
    setChildren(this.cards, this.groups.map(g => {
      const url = this.hooks.previewUrl(g.base);
      return h('button.card', {
        type: 'button', title: g.name, dataset: { group: g.id },
        onclick: () => this.hooks.onGroup(g),
      },
      h('span.card-thumb',
        url ? h('img', { src: url, alt: '', loading: 'lazy', draggable: false }) : h('span.glyph', GLYPHS.model),
        this.hooks.variantDots ? h('span.card-dots', this.hooks.variantDots(g).slice(0, 5).map(u => h('img', { src: u, alt: '', draggable: false }))) : null,
      ),
      h('span.card-name', g.name),
      h('span.card-meta',
        (g.variants.length ? g.variants.length + ' 变体' : '') + (g.variants.length && g.clips.length ? ' · ' : '') + (g.clips.length ? g.clips.length + ' 动画' : '')),
      );
    }));
  }

  renderEffects() {
    this.effectsSection.hidden = this.effects.length === 0;
    this.effectCount.textContent = String(this.effects.length);
    // 特效多、又有模型合集时默认收起，避免把资源树挤到下面
    const collapse = this.effects.length > 0 && this.groups.length > 0;
    this.effectsSection.classList.toggle('collapsed', collapse);
    this.effectToggle.textContent = collapse ? '展开' : '收起';
    setChildren(this.effectCards, this.effects.map(a => {
      const url = this.hooks.previewUrl(a);
      const parts = a.dir.split('/');
      let folder = parts[parts.length - 1] || '';
      if (/^prefabs?$/i.test(folder) && parts.length > 1) folder = parts[parts.length - 2];
      return h('button.card', {
        type: 'button', title: a.path, dataset: { effect: a.guid },
        onclick: () => this.hooks.onSelect(a),
      },
      h('span.card-thumb', url ? h('img', { src: url, alt: '', loading: 'lazy', draggable: false }) : h('span.glyph', '✦')),
      h('span.card-name', a.name.replace(/\.prefab$/i, '')),
      h('span.card-meta', folder),
      );
    }));
  }

  markEffect(guid) {
    let active = null;
    for (const c of this.effectCards.children) {
      const on = c.dataset.effect === guid;
      c.classList.toggle('active', on);
      if (on) active = c;
    }
    if (active && !this.effectsSection.classList.contains('collapsed')) {
      const box = this.effectCards;
      const top = active.offsetTop - box.offsetTop;
      if (top < box.scrollTop || top + active.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = Math.max(0, top - 4);
    }
  }

  markGroup(groupId) {
    for (const c of this.cards.children) c.classList.toggle('active', c.dataset.group === groupId);
  }

  renderTree() {
    this.rows = new Map();
    if (!this.assets.length) return;
    const q = this.query.toLowerCase();
    if (q || this.filter !== 'all') {
      const terms = q.split(/\s+/).filter(Boolean);
      const list = this.assets.filter(a => matchesFilter(a, this.filter) && terms.every(t => a.path.toLowerCase().includes(t)));
      const LIMIT = 500;
      this.summary.textContent = '找到 ' + list.length + ' 项' + (list.length > LIMIT ? '（显示前 ' + LIMIT + ' 项）' : '');
      setChildren(this.tree, list.length
        ? list.slice(0, LIMIT).map(a => this.row(a, 0, true))
        : h('div.empty-hint', '没有匹配的资源'));
    } else {
      const files = this.assets.filter(a => a.kind !== 'folder').length;
      this.summary.textContent = files + ' 个文件 · ' + this.folderAssets.size + ' 个文件夹';
      const frag = document.createDocumentFragment();
      this.renderDir('', 0, frag);
      setChildren(this.tree, frag);
    }
    this.highlight();
  }

  renderDir(dir, depth, out) {
    const node = this.children.get(dir);
    if (!node) return;
    const dirs = [...node.dirs].sort((a, b) => a.localeCompare(b));
    for (const d of dirs) {
      const open = this.expanded.has(d);
      const fa = this.folderAssets.get(d);
      const name = d.slice(d.lastIndexOf('/') + 1);
      const count = this.countFiles(d);
      const row = h('div.row.folder', {
        role: 'treeitem', tabindex: '-1', 'aria-expanded': String(open),
        dataset: { dir: d, guid: fa ? fa.guid : '' }, style: { '--depth': depth },
      },
      h('span.twisty', { 'aria-hidden': 'true' }),
      h('span.ico.k-folder', GLYPHS.folder),
      h('span.label', name),
      h('span.size', String(count)),
      );
      if (fa) this.rows.set(fa.guid, row);
      out.appendChild(row);
      if (open) this.renderDir(d, depth + 1, out);
    }
    const files = node.files.slice().sort((a, b) => a.name.localeCompare(b.name));
    for (const a of files) out.appendChild(this.row(a, depth, false));
  }

  countFiles(dir) {
    const node = this.children.get(dir);
    if (!node) return 0;
    if (node._count !== undefined) return node._count;
    let n = node.files.length;
    for (const d of node.dirs) n += this.countFiles(d);
    node._count = n;
    return n;
  }

  row(a, depth, flat) {
    const k = displayKind(a);
    const url = this.hooks.previewUrl(a);
    const row = h('div.row', {
      role: 'treeitem', tabindex: '-1', dataset: { guid: a.guid }, style: { '--depth': depth }, title: a.path,
    },
    h('span.twisty'),
    h('span.ico.k-' + k, url ? h('img', { src: url, alt: '', loading: 'lazy', draggable: false }) : GLYPHS[k] || GLYPHS.other),
    h('span.label', flat ? [h('span.fname', a.name), h('span.fdir', a.dir)] : a.name),
    h('span.badge.b-' + k, badgeText(a)),
    );
    if (a.size) row.dataset.size = fmtBytes(a.size);
    this.rows.set(a.guid, row);
    return row;
  }

  onTreeClick(e) {
    const row = e.target.closest('.row');
    if (!row) return;
    if (row.dataset.dir !== undefined && row.classList.contains('folder')) {
      const d = row.dataset.dir;
      const onTwisty = e.target.classList.contains('twisty');
      if (this.expanded.has(d) && (onTwisty || this.selectedGuid === row.dataset.guid || !row.dataset.guid)) this.expanded.delete(d);
      else this.expanded.add(d);
      this.renderTree();
      if (row.dataset.guid && !onTwisty) {
        const a = this.byGuid.get(row.dataset.guid);
        if (a) this.hooks.onSelect(a);
      }
      const again = this.tree.querySelector('.row.folder[data-dir="' + cssEscape(d) + '"]');
      if (again) again.focus({ preventScroll: true });
      return;
    }
    const a = this.byGuid.get(row.dataset.guid);
    if (a) this.hooks.onSelect(a);
    row.focus({ preventScroll: true });
  }

  onTreeKey(e) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
    const rows = [...this.tree.querySelectorAll('.row')];
    const cur = document.activeElement && document.activeElement.closest ? document.activeElement.closest('.row') : null;
    let i = rows.indexOf(cur);
    if (e.key === 'Enter') { if (cur) cur.click(); e.preventDefault(); return; }
    i = e.key === 'ArrowDown' ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1);
    if (rows[i]) { rows[i].focus(); rows[i].click(); }
    e.preventDefault();
  }

  /** 标记选中项，并展开其所在文件夹 */
  select(asset, reveal = true) {
    this.selectedGuid = asset ? asset.guid : null;
    if (asset && reveal && !this.query && this.filter === 'all') {
      let changed = false;
      const parts = (asset.kind === 'folder' ? asset.path : asset.dir).split('/');
      for (let i = 1; i <= parts.length; i++) {
        const d = parts.slice(0, i).join('/');
        if (d && d !== asset.path && !this.expanded.has(d)) { this.expanded.add(d); changed = true; }
      }
      if (changed) this.renderTree();
    }
    this.highlight(reveal);
  }

  highlight(scroll = false) {
    for (const r of this.tree.querySelectorAll('.row.selected, .row[aria-selected="true"]')) {
      r.classList.remove('selected');
      r.removeAttribute('aria-selected');
    }
    const row = this.selectedGuid ? this.rows.get(this.selectedGuid) : null;
    if (row) {
      row.classList.add('selected');
      row.setAttribute('aria-selected', 'true');
      if (scroll) row.scrollIntoView({ block: 'nearest' });
    }
  }
}

function cssEscape(s) {
  return (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&');
}
