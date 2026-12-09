/**
 * 右侧检视面板的通用部件，以及舞台区的 2D 视图（贴图 / 文本 / PDF / 特效 / 文件夹 / 二进制）。
 */

import { h, setChildren, fmtBytes, cssColor, hexColor } from './dom.js';
import { drawChannels } from './textures.js';
import { KIND_LABELS, displayKind, badgeText } from './ui-sidebar.js';

/* ------------------------------------------------------------------ */
/* 检视面板部件                                                        */
/* ------------------------------------------------------------------ */

export function section(title, ...content) {
  return h('section.panel', h('h3', title), ...content);
}

/** 键值表：rows = [[键, 值], ...]（值可以是字符串或节点；null 行被跳过） */
export function kvTable(rows) {
  return h('table.kv', h('tbody', rows.filter(Boolean).map(([k, v]) => h('tr', h('th', k), h('td', v == null || v === '' ? '—' : v)))));
}

export function assetHeader(asset) {
  const k = displayKind(asset);
  return h('div.asset-head',
    h('div.asset-title',
      h('span.badge.big.b-' + k, badgeText(asset) || KIND_LABELS[k]),
      h('span.asset-name', asset.name),
    ),
    h('div.asset-path', asset.path),
    h('div.asset-sub', KIND_LABELS[k] || k, asset.size ? ' · ' + fmtBytes(asset.size) : '', ' · guid ', h('code', asset.guid)),
  );
}

export function metaBlock(asset) {
  if (!asset.meta) return null;
  const text = asset.meta.length > 20000 ? asset.meta.slice(0, 20000) + '\n…（已截断）' : asset.meta;
  return h('details.meta-block', h('summary', 'asset.meta（导入设置）'), h('pre.code', text));
}

export function swatch(c, title) {
  return h('span.swatch', { style: { background: cssColor(c, true) }, title: title || hexColor(c) });
}

export function colorText(c) {
  const f = v => (Math.round(v * 1000) / 1000).toString();
  return `${f(c.r)}, ${f(c.g)}, ${f(c.b)}, ${f(c.a)}`;
}

/** 异步缩略图：先放占位，解码完成后替换 */
export function asyncThumb(promise, cls = 'thumb') {
  const el = h('span.' + cls + '.loading');
  Promise.resolve(promise).then(url => {
    el.classList.remove('loading');
    if (url) el.appendChild(h('img', { src: url, alt: '', draggable: false }));
    else el.classList.add('none');
  }).catch(() => { el.classList.remove('loading'); el.classList.add('none'); el.title = '无法解码'; });
  return el;
}

/* ------------------------------------------------------------------ */
/* 2D 视图                                                             */
/* ------------------------------------------------------------------ */

export function messageView(kind, title, detail, extra) {
  return h('div.msg-view.' + kind,
    h('div.msg-icon', kind === 'error' ? '!' : kind === 'busy' ? '' : 'i'),
    h('div.msg-title', title),
    detail ? h('div.msg-detail', detail) : null,
    extra || null,
  );
}

/**
 * 贴图视图：棋盘格背景、RGBA / RGB / A 通道切换、适应 / 原始大小。
 */
export function textureView(decoded, opts = {}) {
  const canvas = h('canvas.tex-canvas');
  let mode = 'rgba';
  let fit = true;
  const wrap = h('div.tex-wrap.fit', canvas);
  const btns = {};
  // 适应窗口：按容器大小缩放（小图最多放大 8 倍）；原始大小：1:1
  const layout = () => {
    const w = decoded.width;
    const hh = decoded.height;
    let s = 1;
    if (fit) {
      const W = Math.max(1, wrap.clientWidth - 32);
      const H = Math.max(1, wrap.clientHeight - 32);
      s = Math.min(W / w, H / hh, 8);
    }
    canvas.style.width = Math.max(1, Math.round(w * s)) + 'px';
    canvas.style.height = Math.max(1, Math.round(hh * s)) + 'px';
    canvas.style.imageRendering = s >= 3 ? 'pixelated' : 'auto';
  };
  const ro = new ResizeObserver(() => { if (!wrap.isConnected) { ro.disconnect(); return; } layout(); });
  ro.observe(wrap);
  const setMode = (m) => {
    mode = m;
    try { drawChannels(canvas, decoded, mode); } catch (err) { if (opts.onError) opts.onError(err); }
    for (const [k, b] of Object.entries(btns)) b.classList.toggle('active', k === m);
    layout();
  };
  const toolbar = h('div.tex-toolbar',
    h('div.seg',
      btns.rgba = h('button', { type: 'button', onclick: () => setMode('rgba') }, 'RGBA'),
      btns.rgb = h('button', { type: 'button', onclick: () => setMode('rgb') }, 'RGB'),
      btns.a = h('button', { type: 'button', onclick: () => setMode('a'), disabled: !decoded.hasAlpha, title: decoded.hasAlpha ? '' : '此贴图没有 Alpha 通道' }, 'Alpha'),
    ),
    h('div.seg',
      h('button.active', {
        type: 'button',
        onclick: (e) => {
          fit = !fit;
          wrap.classList.toggle('fit', fit);
          e.currentTarget.textContent = fit ? '适应窗口' : '原始大小 1:1';
          layout();
        },
      }, '适应窗口'),
    ),
    h('span.tex-dim', decoded.width + ' × ' + decoded.height + ' · ' + decoded.format + (decoded.hasAlpha ? ' · 含 Alpha' : '')),
  );
  setMode('rgba');
  if (opts.tint) wrap.style.setProperty('--tint', opts.tint);
  return h('div.tex-view', toolbar, wrap, opts.note ? h('div.tex-note', opts.note) : null);
}

export function textView(text, truncated, total) {
  const lines = text.split(/\r?\n/).length;
  return h('div.text-view',
    h('div.text-bar', lines.toLocaleString('zh-CN') + ' 行' + (truncated ? '（仅显示前 ' + fmtBytes(text.length) + '，共 ' + fmtBytes(total) + '）' : '')),
    h('pre.code.big', text),
  );
}

export function hexView(bytes, total) {
  const lines = [];
  for (let o = 0; o < bytes.length; o += 16) {
    const row = bytes.subarray(o, o + 16);
    const hex = [...row].map(b => b.toString(16).padStart(2, '0')).join(' ');
    const asc = [...row].map(b => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    lines.push(o.toString(16).padStart(8, '0') + '  ' + hex.padEnd(48) + '  ' + asc);
  }
  return h('div.text-view',
    h('div.text-bar', '二进制文件，显示前 ' + bytes.length + ' 字节（共 ' + fmtBytes(total) + '）'),
    h('pre.code.big', lines.join('\n')),
  );
}

export function pdfView(asset, pages, onOpen) {
  return h('div.msg-view.info',
    h('div.msg-icon.pdf', 'PDF'),
    h('div.msg-title', asset.name),
    h('div.msg-detail', fmtBytes(asset.size) + (pages ? ' · 约 ' + pages + ' 页' : '')),
    h('button.btn.primary', { type: 'button', onclick: onOpen }, '在新标签页中打开'),
    h('div.msg-hint', '使用浏览器内置的 PDF 阅读器打开（本地 blob 链接，不会上传）'),
  );
}

export function audioView(asset, url) {
  return h('div.msg-view.info',
    h('div.msg-icon', '♪'),
    h('div.msg-title', asset.name),
    h('div.msg-detail', fmtBytes(asset.size)),
    h('audio', { controls: true, src: url, preload: 'metadata' }),
  );
}

/** 文件夹视图：直接子项列表 */
export function folderView(asset, children, onSelect, previewUrl) {
  return h('div.folder-view',
    h('div.folder-head', h('span.glyph', '▣'), h('span', asset.path), h('span.count', children.length + ' 项')),
    h('div.folder-grid', children.map(c => {
      const url = previewUrl(c);
      const k = displayKind(c);
      return h('button.folder-item', { type: 'button', title: c.path, onclick: () => onSelect(c) },
        h('span.fi-thumb.k-' + k, url ? h('img', { src: url, alt: '', loading: 'lazy' }) : h('span.glyph', k === 'folder' ? '▣' : (badgeText(c) || '·'))),
        h('span.fi-name', c.name),
        h('span.fi-kind', KIND_LABELS[k] || k),
      );
    })),
  );
}

/**
 * 特效预制体视图：说明 + 材质卡片
 * @param {{name:string, guid:string|null, shader:string, tint:object|null, thumb:Promise<string|null>|null, asset:object|null}[]} mats
 */
export function vfxView(asset, info, mats, onSelect) {
  const ps = info.particleSystems;
  return h('div.vfx-view',
    h('div.vfx-notice',
      h('div.msg-icon', '✦'),
      h('div',
        h('div.msg-title', '无法实时播放这个特效'),
        h('div.msg-detail', ps
          ? '“' + asset.name + '” 包含 ' + ps + ' 个粒子系统（ParticleSystem）。当前浏览器无法使用 WebGL，不能播放粒子；这里列出它使用的材质与贴图。'
          : '“' + asset.name + '” 只有拖尾 / 线条等渲染器，没有粒子系统；这里列出它使用的材质与贴图。'),
      ),
    ),
    mats.length
      ? h('div.mat-cards', mats.map(m => h('button.mat-card', {
        type: 'button', disabled: !m.asset, onclick: () => m.asset && onSelect(m.asset), title: m.asset ? m.asset.path : '包内缺少该材质',
      },
      m.thumb ? asyncThumb(m.thumb, 'mc-thumb') : h('span.mc-thumb.none'),
      h('span.mc-name', m.name),
      h('span.mc-shader', m.shader),
      m.tint ? h('span.mc-tint', swatch(m.tint), ' ', colorText(m.tint)) : null,
      )))
      : h('div.msg-detail', '没有找到粒子渲染器引用的材质'),
  );
}

/** 资源包概览（未选择资源时） */
export function overviewView(stats, groups, onGroup, previewUrl) {
  return h('div.overview',
    h('h2', '资源包概览'),
    h('div.ov-stats', stats.map(([label, n]) => h('div.ov-stat', h('b', String(n)), h('span', label)))),
    groups.length ? h('h3', '模型合集（点击预览）') : null,
    h('div.ov-groups', groups.map(g => {
      const url = previewUrl(g.base);
      return h('button.ov-group', { type: 'button', onclick: () => onGroup(g) },
        h('span.card-thumb', url ? h('img', { src: url, alt: '' }) : null),
        h('span.card-name', g.name),
        h('span.card-meta', g.variants.length + ' 变体 · ' + g.clips.length + ' 动画'),
      );
    })),
  );
}

export { setChildren };
