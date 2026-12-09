/**
 * Unity 序列化 YAML → JS 对象树（纯函数，无依赖，Node 可测）。
 *
 * unity.js 按行提取少量字段；粒子系统等组件字段多、嵌套深（一个 ParticleSystem 约 5000 行），
 * 这里把单个文档完整解析成对象树。只支持 Unity 实际使用的 YAML 子集：
 *   - 块映射 "key: value" / "key:" + 缩进更深的子块
 *   - Unity 风格的列表：列表项 "- " 与父键同缩进（也接受更深缩进）
 *   - 行内映射 / 序列 {a: 1, b: {c: 2}}、[]
 *   - 单引号 / 双引号字符串，以及折行到下一行（缩进更深）的长字符串
 * 标量：数字（含 Infinity / -Infinity / NaN）转成 number；超过 15 位的整数（fileID、全数字 guid）保留为字符串。
 */

const NUM_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

/** 标量字符串 → number / string */
export function scalar(s) {
  s = s.trim();
  if (s === '') return '';
  const c = s[0];
  if (c === "'") return s.length >= 2 && s.endsWith("'") ? s.slice(1, -1).replace(/''/g, "'") : s.slice(1);
  if (c === '"') {
    try { return JSON.parse(s); } catch { return s.replace(/^"|"$/g, ''); }
  }
  if (NUM_RE.test(s)) {
    // 长整数（fileID）、前导 0 的数字串（十六进制字节串，如 m_VertexStreams: 000103042226）、
    // 32 位十六进制 guid（如内置资源 0000000000000000e000000000000000，形式上像科学计数法）保留为字符串
    if (/^[0-9a-fA-F]{32}$/.test(s) || /^[-+]?0\d/.test(s)) return s;
    if (/^[-+]?\d+$/.test(s) && s.replace(/^[-+]/, '').length > 15) return s;
    return Number(s);
  }
  if (s === 'Infinity' || s === '+Infinity') return Infinity;
  if (s === '-Infinity') return -Infinity;
  if (s === 'NaN') return NaN;
  return s;
}

/** 解析行内映射 / 序列（可嵌套），例如 "{fileID: 1, guid: abc, type: 2}" */
export function parseFlow(s) {
  let i = 0;
  const ws = () => { while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++; };
  function value(stop) {
    ws();
    if (s[i] === '{') return map();
    if (s[i] === '[') return seq();
    if (s[i] === "'" || s[i] === '"') {
      const q = s[i];
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === q) {
          if (q === "'" && s[j + 1] === "'") { j += 2; continue; }
          break;
        }
        if (q === '"' && s[j] === '\\') j++;
        j++;
      }
      const raw = s.slice(i, j + 1);
      i = j + 1;
      return scalar(raw);
    }
    let j = i;
    while (j < s.length && !stop.includes(s[j])) j++;
    const raw = s.slice(i, j);
    i = j;
    return scalar(raw);
  }
  function map() {
    const out = {};
    i++; // {
    for (;;) {
      ws();
      if (i >= s.length) break;
      if (s[i] === '}') { i++; break; }
      if (s[i] === ',') { i++; continue; }
      let j = i;
      while (j < s.length && s[j] !== ':' && s[j] !== ',' && s[j] !== '}') j++;
      const key = s.slice(i, j).trim();
      i = j;
      if (s[i] === ':') {
        i++;
        out[key] = value(',}');
      } else if (key) out[key] = null;
    }
    return out;
  }
  function seq() {
    const out = [];
    i++; // [
    for (;;) {
      ws();
      if (i >= s.length) break;
      if (s[i] === ']') { i++; break; }
      if (s[i] === ',') { i++; continue; }
      out.push(value(',]'));
    }
    return out;
  }
  return value('');
}

function inlineValue(text) {
  const t = text.trim();
  if (t[0] === '{' || t[0] === '[') return parseFlow(t);
  return scalar(t);
}

function toLines(text) {
  const raw = text.split(/\r?\n/);
  const out = [];
  for (const l of raw) {
    if (!l.trim()) continue;
    let ind = 0;
    while (ind < l.length && l[ind] === ' ') ind++;
    out.push({ indent: ind, text: l.slice(ind).replace(/\s+$/, '') });
  }
  return out;
}

const KEY_RE = /^([^\s:'"{[#-][^:]*?|-[^\s:][^:]*?):(?:\s+(.*))?$/;

/**
 * 解析一段块结构 YAML（一个 Unity 文档的正文，不含 "--- !u!" 行）。
 * @param {string} text
 * @returns {object} 顶层映射，例如 {ParticleSystem: {...}}
 */
export function parseYaml(text) {
  const lines = toLines(text);
  const ctx = { lines, i: 0 };
  // 跳过 %YAML / %TAG 指令
  while (ctx.i < lines.length && lines[ctx.i].text.startsWith('%')) ctx.i++;
  if (ctx.i >= lines.length) return {};
  return parseMap(ctx, lines[ctx.i].indent);
}

/**
 * 读取续行：带行内值的键不会有子块，所以缩进比 indent 更深的行都属于这个标量
 * （Unity 会把很长的字符串 / 行内映射折到下一行）。
 */
function continuation(ctx, indent, first) {
  let t = first;
  const L = ctx.lines;
  while (ctx.i < L.length && L[ctx.i].indent > indent) {
    t += ' ' + L[ctx.i].text;
    ctx.i++;
  }
  return t;
}

function parseMap(ctx, indent) {
  const obj = {};
  const L = ctx.lines;
  while (ctx.i < L.length) {
    const ln = L[ctx.i];
    if (ln.indent < indent) break;
    if (ln.indent > indent) { ctx.i++; continue; } // 不应出现：容错跳过
    if (ln.text === '-' || ln.text.startsWith('- ')) break; // 属于外层列表
    const m = ln.text.match(KEY_RE);
    if (!m) { ctx.i++; continue; }
    const key = m[1].trim();
    const rest = m[2] != null ? m[2].trim() : '';
    ctx.i++;
    if (rest === '' || rest === '|' || rest === '>') {
      obj[key] = parseChild(ctx, indent);
    } else {
      obj[key] = inlineValue(continuation(ctx, indent, rest));
    }
  }
  return obj;
}

/** "key:" 之后的值：更深缩进的映射 / 列表，或同缩进的 Unity 风格列表；都没有时为 null */
function parseChild(ctx, indent) {
  const L = ctx.lines;
  if (ctx.i >= L.length) return null;
  const nx = L[ctx.i];
  const isItem = nx.text === '-' || nx.text.startsWith('- ');
  if (nx.indent > indent) return isItem ? parseList(ctx, nx.indent) : parseMap(ctx, nx.indent);
  if (nx.indent === indent && isItem) return parseList(ctx, indent);
  return null;
}

function parseList(ctx, indent) {
  const out = [];
  const L = ctx.lines;
  while (ctx.i < L.length) {
    const ln = L[ctx.i];
    if (ln.indent !== indent || !(ln.text === '-' || ln.text.startsWith('- '))) break;
    const rest = ln.text === '-' ? '' : ln.text.slice(2).trim();
    if (rest === '') {
      ctx.i++;
      out.push(parseChild(ctx, indent));
    } else if (rest[0] !== '{' && rest[0] !== '[' && rest[0] !== "'" && rest[0] !== '"' && KEY_RE.test(rest)) {
      // "- key: value"：把这一行改写成缩进 +2 的映射首行
      L[ctx.i] = { indent: indent + 2, text: rest };
      out.push(parseMap(ctx, indent + 2));
    } else if (rest.startsWith('- ')) {
      // 嵌套列表 "- - x"（Unity 不使用，容错）
      L[ctx.i] = { indent: indent + 2, text: rest };
      out.push(parseList(ctx, indent + 2));
    } else {
      ctx.i++;
      out.push(inlineValue(continuation(ctx, indent, rest)));
    }
  }
  return out;
}

/**
 * 把 Unity YAML 文件拆成文档并解析。
 * @returns {{classId:number, fileId:string, stripped:boolean, type:string, data:object}[]}
 *   data 是类型名下的映射（例如 ParticleSystem 的字段）
 */
export function parseUnityDocuments(text) {
  const out = [];
  const re = /^--- !u!(\d+) &(-?\d+)( stripped)?[^\n]*$/gm;
  const heads = [];
  let m;
  while ((m = re.exec(text))) heads.push({ classId: Number(m[1]), fileId: m[2], stripped: !!m[3], start: re.lastIndex, at: m.index });
  for (let k = 0; k < heads.length; k++) {
    const h = heads[k];
    const body = text.slice(h.start, k + 1 < heads.length ? heads[k + 1].at : text.length);
    const tree = parseYaml(body);
    const type = Object.keys(tree)[0] || '';
    out.push({ classId: h.classId, fileId: h.fileId, stripped: h.stripped, type, data: (type && tree[type]) || {} });
  }
  return out;
}
