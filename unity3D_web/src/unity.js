/**
 * Unity 序列化 YAML 的轻量解析（纯函数，无依赖，Node 可测）。
 *
 * 不实现完整 YAML，只针对 Unity 的固定格式按缩进与正则提取需要的字段：
 *   - 对象引用 {fileID: N, guid: G, type: T}
 *   - .prefab：GameObject / 渲染器 / MeshFilter / Animator / 粒子系统 / PrefabInstance 覆盖
 *   - .mat：着色器、关键字、贴图槽、浮点、颜色（同时兼容 serializedVersion 2 与 3 的写法）
 *   - .meta：导入器类型、fileID→名称表、缩放、动画片段（clipAnimations）、贴图导入设置
 * 所有返回的字符串都只是数据，调用方负责在显示时转义。
 */

export const BUILTIN_GUID = '0000000000000000f000000000000000';
export const DEFAULT_RESOURCES_GUID = '0000000000000000e000000000000000';

/** Unity 类 ID → 名称（只列常用的） */
export const CLASS_NAMES = {
  1: 'GameObject', 4: 'Transform', 20: 'Camera', 21: 'Material', 23: 'MeshRenderer', 33: 'MeshFilter',
  54: 'Rigidbody', 64: 'MeshCollider', 65: 'BoxCollider', 82: 'AudioSource', 95: 'Animator', 108: 'Light',
  111: 'Animation', 114: 'MonoBehaviour', 120: 'LineRenderer', 135: 'SphereCollider', 136: 'CapsuleCollider',
  137: 'SkinnedMeshRenderer', 96: 'TrailRenderer', 198: 'ParticleSystem', 199: 'ParticleSystemRenderer',
  212: 'SpriteRenderer', 224: 'RectTransform', 1001: 'PrefabInstance', 1660057539: 'SceneRoots',
};

/** 已知的内置着色器 fileID（guid 为 BUILTIN_GUID 时） */
const BUILTIN_SHADERS = {
  45: 'Standard (Specular setup)',
  46: 'Standard',
};

/** 去掉 YAML 标量的引号 */
export function unquote(s) {
  if (s == null) return s;
  s = String(s).trim();
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") return s.slice(1, -1).replace(/''/g, "'");
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  return s;
}

/** 解析行内映射 "{a: 1, b: x}" → {a: 1, b: 'x'}（数字自动转换） */
export function parseInlineMap(s) {
  const out = {};
  if (!s) return out;
  const m = String(s).match(/\{([^}]*)\}/);
  if (!m) return out;
  for (const part of m[1].split(',')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    const n = Number(v);
    out[k] = v !== '' && Number.isFinite(n) && !/^0[0-9a-f]{31}$/i.test(v) && !/^[0-9a-f]{32}$/i.test(v) ? n : unquote(v);
  }
  return out;
}

/**
 * 解析对象引用 "{fileID: 2100000, guid: abc..., type: 2}"。
 * @returns {{fileID:string, guid:string|null, type:number|null}|null} fileID 用字符串保存（可能超出 2^53）
 */
export function parseRef(s) {
  if (!s) return null;
  const m = String(s).match(/\{\s*fileID:\s*(-?\d+)\s*(?:,\s*guid:\s*([0-9a-fA-F]{32}))?\s*(?:,\s*type:\s*(\d+))?\s*\}/);
  if (!m) return null;
  return { fileID: m[1], guid: m[2] ? m[2].toLowerCase() : null, type: m[3] != null ? Number(m[3]) : null };
}

/** 引用是否为空（fileID 0） */
export function isNullRef(ref) {
  return !ref || ref.fileID === '0';
}

/**
 * 按 "--- !u!<classId> &<fileId>" 拆分 Unity YAML 文档。
 * @returns {{classId:number, fileId:string, stripped:boolean, type:string, body:string, lines:string[]}[]}
 */
export function splitDocuments(text) {
  const docs = [];
  const re = /^--- !u!(\d+) &(-?\d+)( stripped)?[^\n]*$/gm;
  let m;
  let last = null;
  while ((m = re.exec(text))) {
    if (last) last.body = text.slice(last.start, m.index);
    last = { classId: Number(m[1]), fileId: m[2], stripped: !!m[3], start: re.lastIndex };
    docs.push(last);
  }
  if (last) last.body = text.slice(last.start);
  for (const d of docs) {
    delete d.start;
    d.lines = d.body.split(/\r?\n/);
    const first = d.lines.find(l => /^\S[^:]*:\s*$/.test(l));
    d.type = first ? first.replace(/:\s*$/, '') : (CLASS_NAMES[d.classId] || 'Unknown');
  }
  return docs;
}

function indentOf(line) {
  let i = 0;
  while (i < line.length && line[i] === ' ') i++;
  return i;
}

/**
 * 读取某个键的标量值（按缩进限定层级）。
 * @param {string[]} lines
 * @param {string} key
 * @param {number} [indent=2] 键所在缩进（文档顶层字段为 2）
 */
export function getField(lines, key, indent = 2) {
  const prefix = ' '.repeat(indent) + key + ':';
  for (const l of lines) {
    if (l.startsWith(prefix) && indentOf(l) === indent) return l.slice(prefix.length).trim();
  }
  return undefined;
}

/**
 * 读取某个键下面的块（缩进更深的行，以及 Unity 风格的同缩进 "- " 列表项）。
 * @returns {string[]|null} 不含键本身；键不存在返回 null
 */
export function getBlock(lines, key, indent = 2) {
  const prefix = ' '.repeat(indent) + key + ':';
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!(l.startsWith(prefix) && indentOf(l) === indent)) continue;
    const out = [];
    const rest = l.slice(prefix.length).trim();
    if (rest && rest !== '|' && rest !== '>') return rest === '[]' || rest === '{}' ? [] : [rest];
    for (let j = i + 1; j < lines.length; j++) {
      const lj = lines[j];
      if (lj.trim() === '') continue;
      const ind = indentOf(lj);
      if (ind > indent || (ind === indent && lj.slice(ind).startsWith('- '))) out.push(lj);
      else break;
    }
    return out;
  }
  return null;
}

/** 读取引用列表（例如 m_Materials 下的 "- {fileID: ..., guid: ...}"） */
export function getRefList(lines, key, indent = 2) {
  const block = getBlock(lines, key, indent);
  if (!block) return [];
  const out = [];
  for (const l of block) {
    const t = l.trim();
    if (!t.startsWith('-')) continue;
    const r = parseRef(t);
    if (r) out.push(r);
  }
  return out;
}

/** 把块按 "- " 列表项切分，返回每项的行数组（首行去掉 "- "） */
export function splitListItems(block) {
  if (!block || !block.length) return [];
  const items = [];
  let itemIndent = -1;
  let cur = null;
  for (const l of block) {
    const ind = indentOf(l);
    const t = l.slice(ind);
    if (t.startsWith('- ') && (itemIndent < 0 || ind === itemIndent)) {
      itemIndent = ind;
      cur = [' '.repeat(ind + 2) + t.slice(2)];
      items.push(cur);
    } else if (cur) cur.push(l);
  }
  return items.map(lines => ({ lines, indent: itemIndent + 2 }));
}

/* ------------------------------------------------------------------ */
/* .meta                                                               */
/* ------------------------------------------------------------------ */

/**
 * 解析 .meta 文件。
 * @returns {{guid?:string, importer?:string, folder:boolean, recycleNames:Map<string,string>,
 *   externalObjects:{type:string,name:string,ref:object}[], model?:object, texture?:object, clips:object[]}}
 */
export function parseMeta(text) {
  const out = { guid: undefined, importer: undefined, folder: false, recycleNames: new Map(), externalObjects: [], clips: [] };
  if (!text) return out;
  const lines = text.split(/\r?\n/);
  const g = getField(lines, 'guid', 0);
  if (g) out.guid = g.toLowerCase();
  out.folder = /^folderAsset:\s*yes/m.test(text);
  const imp = text.match(/^(\w+Importer):\s*$/m);
  if (imp) out.importer = imp[1];
  if (!imp) return out;
  const impIndex = lines.findIndex(l => l === imp[1] + ':' || l.startsWith(imp[1] + ':'));
  const body = lines.slice(impIndex + 1);

  // 旧格式：fileIDToRecycleName: { 4300002: Forest Bunny }
  const recycle = getBlock(body, 'fileIDToRecycleName', 2);
  if (recycle) {
    for (const l of recycle) {
      const m = l.match(/^\s*(-?\d+):\s*(.*)$/);
      if (m) out.recycleNames.set(m[1], unquote(m[2]));
    }
  }
  // 新格式（2019.3+）：internalIDToNameTable: - first: {74: 123} second: Name
  const table = getBlock(body, 'internalIDToNameTable', 2);
  if (table) {
    for (const item of splitListItems(table)) {
      let id = null;
      let name = null;
      for (const l of item.lines) {
        const mi = l.match(/^\s*(?:first:\s*)?(-?\d+):\s*(-?\d+)\s*$/);
        if (mi && id == null) id = mi[2];
        const mn = l.match(/^\s*second:\s*(.*)$/);
        if (mn) name = unquote(mn[1]);
      }
      if (id != null && name != null) out.recycleNames.set(id, name);
    }
  }
  // 外部对象重映射（FBX 内嵌材质 → 工程材质）
  const ext = getBlock(body, 'externalObjects', 2);
  if (ext) {
    for (const item of splitListItems(ext)) {
      let type = '';
      let name = '';
      let ref = null;
      for (const l of item.lines) {
        const mt = l.match(/^\s*type:\s*(.*)$/);
        if (mt) type = unquote(mt[1]);
        const mn = l.match(/^\s*name:\s*(.*)$/);
        if (mn) name = unquote(mn[1]);
        const ms = l.match(/^\s*second:\s*(\{.*\})/);
        if (ms) ref = parseRef(ms[1]);
      }
      if (ref) out.externalObjects.push({ type, name, ref });
    }
  }

  if (out.importer === 'ModelImporter') {
    const num = (k, d) => {
      const m = text.match(new RegExp('^\\s+' + k + ':\\s*(-?[\\d.eE+-]+)\\s*$', 'm'));
      return m ? Number(m[1]) : d;
    };
    out.model = {
      globalScale: num('globalScale', 1),
      useFileScale: num('useFileScale', 1),
      useFileUnits: num('useFileUnits', 1),
      fileScale: num('fileScale', undefined),
      importAnimation: num('importAnimation', 1),
      animationType: num('animationType', 2),
      importMaterials: num('importMaterials', 1),
    };
    out.clips = parseClipAnimations(text);
  } else if (out.importer === 'TextureImporter') {
    const num = (k) => {
      const m = text.match(new RegExp('^\\s+' + k + ':\\s*(-?[\\d.]+)\\s*$', 'm'));
      return m ? Number(m[1]) : undefined;
    };
    out.texture = {
      textureType: num('textureType'),
      sRGBTexture: num('sRGBTexture'),
      alphaIsTransparency: num('alphaIsTransparency'),
      alphaUsage: num('alphaUsage'), // 0 无 alpha / 1 来自贴图 / 2 来自灰度
      grayScaleToAlpha: num('grayScaleToAlpha'),
      maxTextureSize: num('maxTextureSize'),
      wrapU: num('wrapU') ?? num('wrapMode'),
      wrapV: num('wrapV') ?? num('wrapMode'),
      filterMode: num('filterMode'),
      spriteMode: num('spriteMode'),
    };
  }
  return out;
}

/**
 * 解析 ModelImporter 的 animations.clipAnimations 列表。
 * @returns {{name:string, takeName:string, firstFrame:number, lastFrame:number, loopTime:boolean, loop:boolean}[]}
 */
export function parseClipAnimations(text) {
  const lines = text.split(/\r?\n/);
  // clipAnimations 位于 "  animations:" 之下（缩进 4）；为兼容不同版本，直接查找任意缩进
  let idx = -1;
  let ind = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)clipAnimations:\s*(.*)$/);
    if (m) { idx = i; ind = m[1].length; if (m[2].trim() === '[]') return []; break; }
  }
  if (idx < 0) return [];
  const block = getBlock(lines.slice(idx), 'clipAnimations', ind) || [];
  const clips = [];
  for (const item of splitListItems(block)) {
    const get = (k) => {
      for (const l of item.lines) {
        if (indentOf(l) !== item.indent) continue;
        const m = l.match(new RegExp('^\\s*' + k + ':\\s*(.*)$'));
        if (m) return m[1];
      }
      return undefined;
    };
    const name = unquote(get('name') ?? '');
    const first = Number(get('firstFrame'));
    const last = Number(get('lastFrame'));
    clips.push({
      name,
      takeName: unquote(get('takeName') ?? ''),
      firstFrame: Number.isFinite(first) ? first : 0,
      lastFrame: Number.isFinite(last) ? last : 0,
      loopTime: get('loopTime') === '1',
      loop: get('loop') === '1',
      wrapMode: Number(get('wrapMode') || 0),
    });
  }
  return clips;
}

/* ------------------------------------------------------------------ */
/* .mat                                                                */
/* ------------------------------------------------------------------ */

/**
 * 解析材质。
 * @returns {{name:string, shader:object|null, shaderName:string, keywords:string[],
 *   textures:Record<string,{texture:object|null, scale:{x:number,y:number}, offset:{x:number,y:number}}>,
 *   floats:Record<string,number>, colors:Record<string,{r:number,g:number,b:number,a:number}>,
 *   renderQueue:number}|null}
 */
export function parseMaterial(text) {
  const docs = splitDocuments(text);
  const doc = docs.find(d => d.classId === 21) || docs[0];
  if (!doc) return null;
  const lines = doc.lines;
  const name = unquote(getField(lines, 'm_Name') ?? '');
  const shader = parseRef(getField(lines, 'm_Shader'));
  const kw = getField(lines, 'm_ShaderKeywords');
  let keywords = [];
  if (kw != null) keywords = unquote(kw).split(/\s+/).filter(Boolean);
  // 新版本：m_ValidKeywords 列表
  const valid = getBlock(lines, 'm_ValidKeywords');
  if (valid) for (const l of valid) { const m = l.match(/^\s*-\s*(\S+)/); if (m) keywords.push(m[1]); }
  keywords = [...new Set(keywords)];
  const rq = Number(getField(lines, 'm_CustomRenderQueue'));

  const textures = {};
  const floats = {};
  const colors = {};
  const saved = getBlock(lines, 'm_SavedProperties') || [];
  const texBlock = getBlock(saved, 'm_TexEnvs', 4) || [];
  const floatBlock = getBlock(saved, 'm_Floats', 4) || [];
  const intBlock = getBlock(saved, 'm_Ints', 4) || [];
  const colorBlock = getBlock(saved, 'm_Colors', 4) || [];

  // 贴图：v3 "- _MainTex:" + 子字段；v2 "first: name: _MainTex / second: m_Texture..."
  let cur = null;
  for (const l of texBlock) {
    let m = l.match(/^\s*-\s+([^:\s]+):\s*$/);
    if (m) { cur = m[1]; textures[cur] = { texture: null, scale: { x: 1, y: 1 }, offset: { x: 0, y: 0 } }; continue; }
    m = l.match(/^\s*name:\s*(\S+)\s*$/);
    if (m) { cur = unquote(m[1]); textures[cur] = { texture: null, scale: { x: 1, y: 1 }, offset: { x: 0, y: 0 } }; continue; }
    if (!cur) continue;
    m = l.match(/m_Texture:\s*(\{.*\})/);
    if (m) { textures[cur].texture = parseRef(m[1]); continue; }
    m = l.match(/m_Scale:\s*(\{.*\})/);
    if (m) { const v = parseInlineMap(m[1]); textures[cur].scale = { x: num(v.x, 1), y: num(v.y, 1) }; continue; }
    m = l.match(/m_Offset:\s*(\{.*\})/);
    if (m) { const v = parseInlineMap(m[1]); textures[cur].offset = { x: num(v.x, 0), y: num(v.y, 0) }; }
  }
  parseScalarList(floatBlock, floats);
  parseScalarList(intBlock, floats);
  // 颜色：v3 "- _Color: {r:..}"；v2 "name: _Color" + "second: {r:..}"
  cur = null;
  for (const l of colorBlock) {
    let m = l.match(/^\s*-\s+([^:\s]+):\s*(\{.*\})\s*$/);
    if (m) { colors[m[1]] = toColor(parseInlineMap(m[2])); continue; }
    m = l.match(/^\s*name:\s*(\S+)\s*$/);
    if (m) { cur = unquote(m[1]); continue; }
    m = l.match(/^\s*second:\s*(\{.*\})\s*$/);
    if (m && cur) { colors[cur] = toColor(parseInlineMap(m[1])); cur = null; }
  }
  return {
    name,
    shader,
    shaderName: describeShader(shader, { floats, colors, textures }),
    keywords,
    textures,
    floats,
    colors,
    renderQueue: Number.isFinite(rq) ? rq : -1,
  };
}

function num(v, d) {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}

function toColor(v) {
  return { r: num(v.r, 0), g: num(v.g, 0), b: num(v.b, 0), a: num(v.a, 1) };
}

function parseScalarList(block, out) {
  let cur = null;
  for (const l of block) {
    let m = l.match(/^\s*-\s+([^:\s]+):\s*(\S+)\s*$/);
    if (m) { const n = Number(m[2]); if (Number.isFinite(n)) out[m[1]] = n; continue; }
    m = l.match(/^\s*name:\s*(\S+)\s*$/);
    if (m) { cur = unquote(m[1]); continue; }
    m = l.match(/^\s*second:\s*(\S+)\s*$/);
    if (m && cur) { const n = Number(m[1]); if (Number.isFinite(n)) out[cur] = n; cur = null; }
  }
}

/** 着色器的可读名称（内置着色器按 fileID 识别，否则按属性推测） */
export function describeShader(ref, props) {
  if (!ref) return '未知着色器';
  if (ref.guid === BUILTIN_GUID) {
    if (BUILTIN_SHADERS[ref.fileID]) return BUILTIN_SHADERS[ref.fileID];
    if (props && (props.colors._TintColor || props.floats._InvFade !== undefined)) return '内置粒子着色器（fileID ' + ref.fileID + '）';
    return '内置着色器（fileID ' + ref.fileID + '）';
  }
  if (ref.guid) return '自定义着色器（' + ref.guid.slice(0, 8) + '…）';
  return '着色器 fileID ' + ref.fileID;
}

/** 材质是否看起来是粒子 / 特效着色器（不适合用标准 PBR 预览） */
export function isParticleMaterial(mat) {
  if (!mat) return false;
  if (mat.shader && mat.shader.guid === BUILTIN_GUID && (mat.shader.fileID === '46' || mat.shader.fileID === '45')) return false;
  // MasterMagicFX 的 UberParticles（Shader Graph）：_BaseTexture + 遮罩 / 渐变映射参数
  const uber = !!mat.textures._BaseTexture && mat.floats._RemapWhite !== undefined && mat.floats._MaskFeather !== undefined;
  return !!(uber || mat.colors._TintColor || mat.floats._InvFade !== undefined || /particle/i.test(mat.shaderName));
}

/** Standard 着色器的渲染模式 */
export const RENDER_MODES = ['不透明 (Opaque)', '镂空 (Cutout)', '渐隐 (Fade)', '透明 (Transparent)'];

/* ------------------------------------------------------------------ */
/* .prefab                                                             */
/* ------------------------------------------------------------------ */

const RENDERER_CLASSES = new Set([23, 137, 199, 96, 120, 212]);

/**
 * 解析预制体（也可用于 .unity 场景的粗略统计）。
 * @returns {{
 *   gameObjects: Map<string,{name:string, components:string[]}>,
 *   renderers: {kind:string, classId:number, fileId:string, gameObject:string, goName:string, mesh:object|null, materials:object[]}[],
 *   animators: {avatar:object|null, controller:object|null, gameObject:string}[],
 *   particleSystems: number, classCounts: Record<string,number>,
 *   instances: {source:object|null, overrides:{target:object|null, index:number, material:object}[]}[],
 *   rootName: string
 * }}
 */
export function parsePrefab(text) {
  const docs = splitDocuments(text);
  const gameObjects = new Map();
  const meshFilters = new Map(); // gameObject fileId → mesh ref
  const transforms = new Map(); // transform fileId → {go, father}
  const renderers = [];
  const animators = [];
  const instances = [];
  const classCounts = {};
  let particleSystems = 0;

  for (const d of docs) {
    const cname = CLASS_NAMES[d.classId] || d.type;
    classCounts[cname] = (classCounts[cname] || 0) + 1;
    if (d.stripped) continue;
    const L = d.lines;
    const go = parseRef(getField(L, 'm_GameObject'));
    const goId = go ? go.fileID : null;
    switch (d.classId) {
      case 1: {
        gameObjects.set(d.fileId, { name: unquote(getField(L, 'm_Name') ?? ''), components: [] });
        break;
      }
      case 4:
      case 224: {
        const father = parseRef(getField(L, 'm_Father'));
        transforms.set(d.fileId, { go: goId, father: father ? father.fileID : '0' });
        break;
      }
      case 33: {
        if (goId) meshFilters.set(goId, parseRef(getField(L, 'm_Mesh')));
        break;
      }
      case 95: {
        animators.push({ avatar: parseRef(getField(L, 'm_Avatar')), controller: parseRef(getField(L, 'm_Controller')), gameObject: goId });
        break;
      }
      case 198: particleSystems++; break;
      case 1001: {
        // 新版 PrefabInstance（或旧版 Prefab 根对象，旧版没有 m_SourcePrefab）
        const mod = getBlock(L, 'm_Modification') || [];
        const src = parseRef(getField(L, 'm_SourcePrefab')) || parseRef(getField(L, 'm_ParentPrefab'));
        if (!src || isNullRef(src)) break;
        const overrides = [];
        const modList = getBlock(mod, 'm_Modifications', 4) || [];
        for (const item of splitListItems(modList)) {
          let target = null;
          let prop = '';
          let obj = null;
          for (const l of item.lines) {
            let m = l.match(/^\s*target:\s*(\{.*\})/);
            if (m) target = parseRef(m[1]);
            m = l.match(/^\s*propertyPath:\s*(.*)$/);
            if (m) prop = unquote(m[1]);
            m = l.match(/^\s*objectReference:\s*(\{.*\})/);
            if (m) obj = parseRef(m[1]);
          }
          const pm = prop.match(/^m_Materials\.Array\.data\[(\d+)\]$/);
          if (pm && obj && !isNullRef(obj)) overrides.push({ target, index: Number(pm[1]), material: obj });
        }
        instances.push({ source: src, overrides });
        break;
      }
      default:
        break;
    }
    if (RENDERER_CLASSES.has(d.classId)) {
      renderers.push({
        kind: CLASS_NAMES[d.classId] || d.type,
        classId: d.classId,
        fileId: d.fileId,
        gameObject: goId,
        mesh: d.classId === 137 ? parseRef(getField(L, 'm_Mesh')) : (d.classId === 199 ? parseRef(getField(L, 'm_Mesh')) : null),
        materials: getRefList(L, 'm_Materials'),
        enabled: getField(L, 'm_Enabled') !== '0',
      });
    }
  }
  for (const r of renderers) {
    if (r.classId === 23 && r.gameObject) r.mesh = meshFilters.get(r.gameObject) || null;
    const g = r.gameObject ? gameObjects.get(r.gameObject) : null;
    r.goName = g ? g.name : '';
  }
  // 根对象名：没有父节点的 Transform 所属 GameObject
  let rootName = '';
  for (const t of transforms.values()) {
    if (t.father === '0' && t.go && gameObjects.has(t.go)) { rootName = gameObjects.get(t.go).name; break; }
  }
  return { gameObjects, renderers, animators, particleSystems, classCounts, instances, rootName };
}

/** 预制体里“可以当作网格显示”的渲染器 */
export function meshRenderers(prefab) {
  return prefab.renderers.filter(r => (r.classId === 137 || r.classId === 23) && r.mesh && !isNullRef(r.mesh) && r.mesh.guid);
}

/** 预制体里粒子 / 拖尾等特效渲染器 */
export function effectRenderers(prefab) {
  return prefab.renderers.filter(r => r.classId === 199 || r.classId === 96 || r.classId === 120);
}

/* ------------------------------------------------------------------ */
/* .controller                                                         */
/* ------------------------------------------------------------------ */

/** 粗略解析 AnimatorController：状态名与 motion 引用 */
export function parseController(text) {
  const docs = splitDocuments(text);
  const states = [];
  let name = '';
  const params = [];
  for (const d of docs) {
    if (d.classId === 91) {
      name = unquote(getField(d.lines, 'm_Name') ?? '');
      const pb = getBlock(d.lines, 'm_AnimatorParameters') || [];
      for (const item of splitListItems(pb)) {
        for (const l of item.lines) { const m = l.match(/^\s*m_Name:\s*(.*)$/); if (m) params.push(unquote(m[1])); }
      }
    } else if (d.classId === 1102) {
      states.push({ name: unquote(getField(d.lines, 'm_Name') ?? ''), motion: parseRef(getField(d.lines, 'm_Motion')) });
    }
  }
  return { name, states, params };
}
