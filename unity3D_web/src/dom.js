/**
 * 极简 DOM 工具。所有来自资源包的字符串都通过 textContent / 属性赋值写入，
 * 从不拼接 innerHTML，因此精心构造的路径名无法注入标记。
 */

/**
 * 创建元素：h('div.cls#id', {attrs/props/on*}, ...children)
 * children 中的字符串会成为文本节点（自动转义），null/false 会被忽略。
 */
export function h(spec, props, ...children) {
  const m = /^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i.exec(spec);
  const tag = (m && m[1]) || 'div';
  const el = document.createElement(tag);
  if (m && m[2]) {
    for (const part of m[2].match(/[.#][\w-]+/g)) {
      if (part[0] === '.') el.classList.add(part.slice(1));
      else el.id = part.slice(1);
    }
  }
  if (props && (typeof props !== 'object' || props instanceof Node || Array.isArray(props))) {
    children.unshift(props);
    props = null;
  }
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) {
          if (sk.startsWith('--')) el.style.setProperty(sk, String(sv));
          else el.style[sk] = sv;
        }
      }
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'text') el.textContent = v;
      else if (k in el && typeof v !== 'string') el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else if (c instanceof Node) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  }
}

/** 清空并（可选）填充子节点 */
export function setChildren(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '-';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}

export function fmtNum(n) {
  return Number.isFinite(n) ? n.toLocaleString('zh-CN') : '-';
}

export function fmtSec(s) {
  return Number.isFinite(s) ? s.toFixed(2) + ' 秒' : '-';
}

/** Unity 颜色（gamma 空间 0..1，可能 > 1）→ CSS 颜色 */
export function cssColor(c, withAlpha = false) {
  if (!c) return 'transparent';
  const max = Math.max(1, c.r, c.g, c.b);
  const to = v => Math.round(Math.max(0, Math.min(1, v / max)) * 255);
  return withAlpha ? `rgba(${to(c.r)}, ${to(c.g)}, ${to(c.b)}, ${Math.max(0, Math.min(1, c.a))})` : `rgb(${to(c.r)}, ${to(c.g)}, ${to(c.b)})`;
}

export function hexColor(c) {
  if (!c) return '';
  const to = v => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
  return '#' + to(c.r) + to(c.g) + to(c.b);
}

/** 简单的 HTML 转义（仅用于需要字符串的场合，例如 title 属性之外的调试输出） */
export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
