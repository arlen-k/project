/**
 * Unity 粒子系统（Shuriken）的 CPU 模拟（纯函数 / 纯 JS，无依赖，Node 可测）。
 *
 * 输入是 unityyaml.js 解析出的 ParticleSystem 组件（serializedVersion 5～8 的字段名）。
 * 全部计算都在 Unity 的坐标系（左手、Y 向上）里进行，结果交给 vfx.js 转换到 three.js。
 *
 * 支持的模块：
 *   Main（时长 / 循环 / 预热 / 延迟 / 寿命 / 速度 / 3D 大小 / 3D 旋转 / 翻转旋转 / 颜色 / 重力 / 模拟空间 / 最大粒子数）
 *   Emission（随时间发射、Burst：次数 / 间隔 / 概率）
 *   Shape（球 / 半球 / 锥（底面 / 体积）/ 盒（体积 / 表面 / 边）/ 圆 / 圆环 / 边 / 矩形；位置 / 旋转 / 缩放、
 *          半径厚度、弧度（随机 / 循环 / 往返 / 均布）、随机方向、球面化方向、随机位置、沿方向对齐）
 *   Velocity over Lifetime（线速度 / 轨道 / 径向 / 速度倍率，局部或世界空间）
 *   Limit Velocity over Lifetime（限速 + 阻尼、阻力）
 *   Force over Lifetime、Color over Lifetime、Color by Speed、Size over Lifetime、Size by Speed、
 *   Rotation over Lifetime、Rotation by Speed、Noise（近似：平滑值噪声场）、
 *   Texture Sheet Animation（网格模式：整张 / 单行，按寿命 / 按速度 / 固定帧率，起始帧、循环次数）、
 *   Custom Data（向量 / 颜色）、Sub Emitters（出生 / 死亡 / 手动触发）、Trails（粒子模式）
 * 不支持：碰撞、触发器、灯光、外部力、继承速度（预览中发射器不移动）。
 */

/* ------------------------------------------------------------------ */
/* 随机数                                                              */
/* ------------------------------------------------------------------ */

/** 32 位整数哈希（lowbias32） */
export function hash32(x) {
  x = (x ^ (x >>> 16)) >>> 0;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  return x;
}

/** [0,1) 的确定性随机数：同一个 (seed, salt) 永远得到同一个值 */
export function rand01(seed, salt) {
  return hash32((seed ^ Math.imul(salt + 1, 0x9e3779b9)) >>> 0) / 4294967296;
}

/** 可推进的随机数发生器（mulberry32） */
export class Rng {
  constructor(seed) { this.s = seed >>> 0; }
  next() {
    let t = (this.s = (this.s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(a, b) { return a + (b - a) * this.next(); }
  u32() { return (this.next() * 4294967296) >>> 0; }
}

/** 字符串 → 32 位种子 */
export function seedOf(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/* ------------------------------------------------------------------ */
/* 曲线 / MinMaxCurve / 渐变                                            */
/* ------------------------------------------------------------------ */

const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/**
 * AnimationCurve → {keys:[{t,v,i,o,iw,ow,wm}]}，按时间排序。
 * 没有关键帧时返回 null（求值为 0）。
 */
export function parseCurve(c) {
  if (!c || !Array.isArray(c.m_Curve) || !c.m_Curve.length) return null;
  const keys = c.m_Curve.map(k => ({
    t: num(k.time), v: num(k.value),
    i: Number.isFinite(k.inSlope) ? k.inSlope : (k.inSlope === Infinity || k.inSlope === -Infinity ? k.inSlope : 0),
    o: Number.isFinite(k.outSlope) ? k.outSlope : (k.outSlope === Infinity || k.outSlope === -Infinity ? k.outSlope : 0),
    iw: num(k.inWeight, 1 / 3), ow: num(k.outWeight, 1 / 3), wm: num(k.weightedMode, 0),
  })).sort((a, b) => a.t - b.t);
  return { keys, pre: num(c.m_PreInfinity, 2), post: num(c.m_PostInfinity, 2) };
}

/** 三次贝塞尔（权重切线）：求 x(s)=t 的 s，再算 y(s) */
function weightedSegment(k0, k1, t) {
  const dt = k1.t - k0.t;
  const ow = (k0.wm & 2) ? k0.ow : 1 / 3;
  const iw = (k1.wm & 1) ? k1.iw : 1 / 3;
  const x1 = ow, x2 = 1 - iw;
  const y0 = k0.v, y3 = k1.v;
  const y1 = y0 + k0.o * dt * ow;
  const y2 = y3 - k1.i * dt * iw;
  const u = (t - k0.t) / dt;
  // 牛顿迭代求参数 s（x 单调）
  let s = u;
  for (let n = 0; n < 8; n++) {
    const is = 1 - s;
    const x = 3 * is * is * s * x1 + 3 * is * s * s * x2 + s * s * s;
    const dx = 3 * is * is * x1 + 6 * is * s * (x2 - x1) + 3 * s * s * (1 - x2);
    if (Math.abs(dx) < 1e-6) break;
    s -= (x - u) / dx;
    s = Math.min(1, Math.max(0, s));
  }
  const is = 1 - s;
  return is * is * is * y0 + 3 * is * is * s * y1 + 3 * is * s * s * y2 + s * s * s * y3;
}

/** AnimationCurve 求值（Hermite；Infinity 切线为阶跃；支持权重切线；前后段按 clamp 处理） */
export function evalCurve(curve, t) {
  if (!curve) return 0;
  const k = curve.keys;
  const n = k.length;
  if (n === 1) return k[0].v;
  if (t <= k[0].t) return k[0].v;
  if (t >= k[n - 1].t) return k[n - 1].v;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (k[mid].t <= t) lo = mid; else hi = mid; }
  const a = k[lo];
  const b = k[hi];
  const dt = b.t - a.t;
  if (dt <= 0) return b.v;
  if (!Number.isFinite(a.o) || !Number.isFinite(b.i)) return a.v; // 常量（阶跃）切线
  if ((a.wm & 2) || (b.wm & 1)) return weightedSegment(a, b, t);
  const u = (t - a.t) / dt;
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;
  return h00 * a.v + h10 * dt * a.o + h01 * b.v + h11 * dt * b.i;
}

/**
 * MinMaxCurve → {mode, scalar, minScalar, min, max}
 * mode：0 常量 / 1 曲线 / 2 两条曲线间随机 / 3 两个常量间随机
 */
export function parseMinMax(v, def = 0) {
  if (v == null || typeof v !== 'object') return { mode: 0, scalar: num(v, def), minScalar: num(v, def), min: null, max: null };
  const mode = num(v.minMaxState, 0);
  return {
    mode,
    scalar: num(v.scalar, def),
    minScalar: num(v.minScalar, num(v.scalar, def)),
    max: mode === 1 || mode === 2 ? parseCurve(v.maxCurve) : null,
    min: mode === 2 ? parseCurve(v.minCurve) : null,
  };
}

/** MinMaxCurve 求值：t 为归一化时间（0..1），r 为随机数（0..1） */
export function evalMinMax(mm, t, r) {
  switch (mm.mode) {
    case 0: return mm.scalar;
    case 1: return evalCurve(mm.max, t) * mm.scalar;
    case 2: { const a = evalCurve(mm.min, t); const b = evalCurve(mm.max, t); return (a + (b - a) * r) * mm.scalar; }
    case 3: return mm.minScalar + (mm.scalar - mm.minScalar) * r;
    default: return mm.scalar;
  }
}

/** MinMaxCurve 在整个 0..1 上的最大可能值（用于估算寿命 / 取景） */
export function maxOfMinMax(mm) {
  const curveMax = c => (c ? Math.max(...c.keys.map(k => k.v)) : 0);
  switch (mm.mode) {
    case 0: return mm.scalar;
    case 1: return curveMax(mm.max) * mm.scalar;
    case 2: return Math.max(curveMax(mm.min), curveMax(mm.max)) * mm.scalar;
    case 3: return Math.max(mm.minScalar, mm.scalar);
    default: return mm.scalar;
  }
}

/** MinMaxCurve 是否恒为常量 c */
function isConst(mm, c) {
  return (mm.mode === 0 || (mm.mode === 3 && mm.minScalar === mm.scalar)) && mm.scalar === c;
}

const col = (c, d = 1) => ({ r: num(c && c.r, d), g: num(c && c.g, d), b: num(c && c.b, d), a: num(c && c.a, 1) });

/** Gradient → {mode(0 混合 / 1 固定), ck:[{t,r,g,b}], ak:[{t,a}]} */
export function parseGradient(g) {
  if (!g || typeof g !== 'object') return { mode: 0, ck: [{ t: 0, r: 1, g: 1, b: 1 }], ak: [{ t: 0, a: 1 }] };
  const nc = num(g.m_NumColorKeys, 2);
  const na = num(g.m_NumAlphaKeys, 2);
  const ck = [];
  const ak = [];
  for (let i = 0; i < nc; i++) {
    const k = col(g['key' + i]);
    ck.push({ t: num(g['ctime' + i]) / 65535, r: k.r, g: k.g, b: k.b });
  }
  for (let i = 0; i < na; i++) {
    const k = col(g['key' + i]);
    ak.push({ t: num(g['atime' + i]) / 65535, a: k.a });
  }
  if (!ck.length) ck.push({ t: 0, r: 1, g: 1, b: 1 });
  if (!ak.length) ak.push({ t: 0, a: 1 });
  ck.sort((a, b) => a.t - b.t);
  ak.sort((a, b) => a.t - b.t);
  return { mode: num(g.m_Mode, 0), ck, ak };
}

function gradChannel(keys, t, fixed, get) {
  if (t <= keys[0].t) return get(keys[0]);
  const last = keys[keys.length - 1];
  if (t >= last.t) return get(last);
  for (let i = 1; i < keys.length; i++) {
    const b = keys[i];
    if (t <= b.t) {
      if (fixed) return get(b);
      const a = keys[i - 1];
      const u = b.t > a.t ? (t - a.t) / (b.t - a.t) : 1;
      return get(a) + (get(b) - get(a)) * u;
    }
  }
  return get(last);
}

/** 渐变求值，写入 out = [r,g,b,a] */
export function evalGradient(g, t, out) {
  const fixed = g.mode === 1;
  out[0] = gradChannel(g.ck, t, fixed, k => k.r);
  out[1] = gradChannel(g.ck, t, fixed, k => k.g);
  out[2] = gradChannel(g.ck, t, fixed, k => k.b);
  out[3] = gradChannel(g.ak, t, fixed, k => k.a);
  return out;
}

/**
 * MinMaxGradient → {mode, minColor, maxColor, minGradient, maxGradient}
 * mode：0 颜色 / 1 渐变 / 2 两种颜色间随机 / 3 两个渐变间随机 / 4 随机颜色（在渐变上随机取一点）
 */
export function parseMinMaxGradient(v) {
  if (!v || typeof v !== 'object') return { mode: 0, minColor: col(null), maxColor: col(null), minGradient: null, maxGradient: null };
  const mode = num(v.minMaxState, 0);
  return {
    mode,
    minColor: col(v.minColor),
    maxColor: col(v.maxColor),
    minGradient: mode === 3 ? parseGradient(v.minGradient) : null,
    maxGradient: mode === 1 || mode === 3 || mode === 4 ? parseGradient(v.maxGradient) : null,
  };
}

const _ga = [0, 0, 0, 0];
const _gb = [0, 0, 0, 0];

/** MinMaxGradient 求值，写入 out = [r,g,b,a]（gamma 空间，与 Unity 检视面板一致） */
export function evalMinMaxGradient(mg, t, r, out) {
  switch (mg.mode) {
    case 1: return evalGradient(mg.maxGradient, t, out);
    case 2: {
      const a = mg.minColor, b = mg.maxColor;
      out[0] = a.r + (b.r - a.r) * r; out[1] = a.g + (b.g - a.g) * r; out[2] = a.b + (b.b - a.b) * r; out[3] = a.a + (b.a - a.a) * r;
      return out;
    }
    case 3: {
      evalGradient(mg.minGradient, t, _ga);
      evalGradient(mg.maxGradient, t, _gb);
      for (let i = 0; i < 4; i++) out[i] = _ga[i] + (_gb[i] - _ga[i]) * r;
      return out;
    }
    case 4: return evalGradient(mg.maxGradient, r, out);
    default: {
      const c = mg.maxColor;
      out[0] = c.r; out[1] = c.g; out[2] = c.b; out[3] = c.a;
      return out;
    }
  }
}

/* ------------------------------------------------------------------ */
/* 小型向量 / 矩阵工具（列主序 4x4，与 three.js 的 elements 一致）       */
/* ------------------------------------------------------------------ */

export const IDENTITY = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** 由欧拉角（弧度，Unity 顺序：先 Z、再 X、最后 Y）得到 3x3 旋转（列主序 9 元素） */
export function eulerZXY(x, y, z, out = new Array(9)) {
  const cx = Math.cos(x), sx = Math.sin(x);
  const cy = Math.cos(y), sy = Math.sin(y);
  const cz = Math.cos(z), sz = Math.sin(z);
  // R = Ry * Rx * Rz
  const m00 = cy * cz + sy * sx * sz, m01 = -cy * sz + sy * sx * cz, m02 = sy * cx;
  const m10 = cx * sz, m11 = cx * cz, m12 = -sx;
  const m20 = -sy * cz + cy * sx * sz, m21 = sy * sz + cy * sx * cz, m22 = cy * cx;
  out[0] = m00; out[1] = m10; out[2] = m20;
  out[3] = m01; out[4] = m11; out[5] = m21;
  out[6] = m02; out[7] = m12; out[8] = m22;
  return out;
}

/** 3x3 × 向量 */
function m3v(m, x, y, z, out, o = 0) {
  out[o] = m[0] * x + m[3] * y + m[6] * z;
  out[o + 1] = m[1] * x + m[4] * y + m[7] * z;
  out[o + 2] = m[2] * x + m[5] * y + m[8] * z;
  return out;
}

/** 4x4（列主序）变换点 */
function m4p(m, x, y, z, out, o = 0) {
  out[o] = m[0] * x + m[4] * y + m[8] * z + m[12];
  out[o + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
  out[o + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  return out;
}

/** 4x4（列主序）变换方向（不含平移） */
function m4d(m, x, y, z, out, o = 0) {
  out[o] = m[0] * x + m[4] * y + m[8] * z;
  out[o + 1] = m[1] * x + m[5] * y + m[9] * z;
  out[o + 2] = m[2] * x + m[6] * y + m[10] * z;
  return out;
}

/** 只含旋转与缩放的 4x4 的逆变换方向（用 3x3 求逆） */
function invDir(m, x, y, z, out, o = 0) {
  const a = m[0], b = m[4], c = m[8], d = m[1], e = m[5], f = m[9], g = m[2], h = m[6], i = m[10];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) { out[o] = x; out[o + 1] = y; out[o + 2] = z; return out; }
  const D = -(b * i - c * h), E = a * i - c * g, F = -(a * h - b * g);
  const G = b * f - c * e, H = -(a * f - c * d), I = a * e - b * d;
  out[o] = (A * x + D * y + G * z) / det;
  out[o + 1] = (B * x + E * y + H * z) / det;
  out[o + 2] = (C * x + F * y + I * z) / det;
  return out;
}

/* ------------------------------------------------------------------ */
/* 噪声（Noise 模块的近似：三线性插值的值噪声，按轴错开采样）             */
/* ------------------------------------------------------------------ */

function lattice(ix, iy, iz, salt) {
  return hash32((Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791) ^ salt) >>> 0) / 2147483648 - 1;
}

/** 平滑值噪声，返回约 [-1,1] */
export function valueNoise3(x, y, z, salt = 0) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  let fx = x - ix, fy = y - iy, fz = z - iz;
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy); fz = fz * fz * (3 - 2 * fz);
  const l = (a, b, t) => a + (b - a) * t;
  const c000 = lattice(ix, iy, iz, salt), c100 = lattice(ix + 1, iy, iz, salt);
  const c010 = lattice(ix, iy + 1, iz, salt), c110 = lattice(ix + 1, iy + 1, iz, salt);
  const c001 = lattice(ix, iy, iz + 1, salt), c101 = lattice(ix + 1, iy, iz + 1, salt);
  const c011 = lattice(ix, iy + 1, iz + 1, salt), c111 = lattice(ix + 1, iy + 1, iz + 1, salt);
  return l(l(l(c000, c100, fx), l(c010, c110, fx), fy), l(l(c001, c101, fx), l(c011, c111, fx), fy), fz);
}

/* ------------------------------------------------------------------ */
/* 配置解析                                                            */
/* ------------------------------------------------------------------ */

const v3 = (o, d = 0) => [num(o && o.x, d), num(o && o.y, d), num(o && o.z, d)];
const on = m => !!(m && num(m.enabled, 0));
const DEG = Math.PI / 180;

/** 解析粒子系统渲染器（ParticleSystemRenderer）中模拟和渲染需要的字段 */
export function parseRenderer(r) {
  r = r || {};
  const streamsHex = typeof r.m_VertexStreams === 'string' ? r.m_VertexStreams : '';
  const streams = [];
  for (let i = 0; i + 1 < streamsHex.length; i += 2) streams.push(parseInt(streamsHex.slice(i, i + 2), 16));
  const trailHex = typeof r.m_TrailVertexStreams === 'string' ? r.m_TrailVertexStreams : '';
  const trailStreams = [];
  for (let i = 0; i + 1 < trailHex.length; i += 2) trailStreams.push(parseInt(trailHex.slice(i, i + 2), 16));
  const mats = Array.isArray(r.m_Materials) ? r.m_Materials : [];
  const meshes = [r.m_Mesh, r.m_Mesh1, r.m_Mesh2, r.m_Mesh3].filter(m => m && String(m.fileID) !== '0' && m.guid);
  return {
    enabled: num(r.m_Enabled, 1) !== 0,
    renderMode: num(r.m_RenderMode, 0), // 0 Billboard / 1 Stretch / 2 水平 / 3 垂直 / 4 Mesh / 5 None
    alignment: num(r.m_RenderAlignment, 0), // 0 View / 1 World / 2 Local / 3 Facing / 4 Velocity
    sortMode: num(r.m_SortMode, 0), // 0 None / 1 距离 / 2 最老在前 / 3 最新在前
    sortingFudge: num(r.m_SortingFudge, 0),
    sortingOrder: num(r.m_SortingOrder, 0),
    minParticleSize: num(r.m_MinParticleSize, 0),
    maxParticleSize: num(r.m_MaxParticleSize, 0.5),
    cameraVelocityScale: num(r.m_CameraVelocityScale, 0),
    velocityScale: num(r.m_VelocityScale, 0),
    lengthScale: num(r.m_LengthScale, 2),
    freeformStretching: num(r.m_FreeformStretching, 0) !== 0,
    rotateWithStretch: num(r.m_RotateWithStretchDirection, 1) !== 0,
    pivot: v3(r.m_Pivot),
    flip: v3(r.m_Flip),
    allowRoll: num(r.m_AllowRoll, 1) !== 0,
    normalDirection: num(r.m_NormalDirection, 1),
    useCustomStreams: num(r.m_UseCustomVertexStreams, 0) !== 0,
    streams: num(r.m_UseCustomVertexStreams, 0) && streams.length ? streams : [0, 1, 3, 4],
    trailStreams: num(r.m_UseCustomTrailVertexStreams, 0) && trailStreams.length ? trailStreams : [0, 1, 3, 4],
    material: mats[0] && String(mats[0].fileID) !== '0' ? mats[0] : null,
    trailMaterial: mats[1] && String(mats[1].fileID) !== '0' ? mats[1] : null,
    meshes,
    meshDistribution: num(r.m_MeshDistribution, 0),
    meshWeights: [num(r.m_MeshWeighting, 1), num(r.m_MeshWeighting1, 1), num(r.m_MeshWeighting2, 1), num(r.m_MeshWeighting3, 1)],
  };
}

/**
 * 解析 ParticleSystem 组件 → 模拟配置。
 * @param {object} ps unityyaml 解析出的 ParticleSystem 字段
 */
export function parseParticleSystem(ps) {
  ps = ps || {};
  const I = ps.InitialModule || {};
  const S = ps.ShapeModule || {};
  const E = ps.EmissionModule || {};
  const mm = (v, d) => parseMinMax(v, d);
  const cfg = {
    duration: Math.max(0.05, num(ps.lengthInSec, 5)),
    looping: num(ps.looping, 1) !== 0,
    prewarm: num(ps.prewarm, 0) !== 0,
    playOnAwake: num(ps.playOnAwake, 1) !== 0,
    simulationSpeed: num(ps.simulationSpeed, 1),
    startDelay: mm(ps.startDelay, 0),
    simulationSpace: num(ps.moveWithTransform, 0), // 0 Local / 1 World / 2 Custom
    scalingMode: num(ps.scalingMode, 1), // 0 Hierarchy / 1 Local / 2 Shape
    seed: num(ps.randomSeed, 0) >>> 0,
    autoRandomSeed: num(ps.autoRandomSeed, 1) !== 0,
    main: {
      startLifetime: mm(I.startLifetime, 5),
      startSpeed: mm(I.startSpeed, 5),
      startColor: parseMinMaxGradient(I.startColor),
      size3D: num(I.size3D, 0) !== 0,
      startSize: mm(I.startSize, 1),
      startSizeY: mm(I.startSizeY, 1),
      startSizeZ: mm(I.startSizeZ, 1),
      rotation3D: num(I.rotation3D, 0) !== 0,
      startRotation: mm(I.startRotation, 0),
      startRotationX: mm(I.startRotationX, 0),
      startRotationY: mm(I.startRotationY, 0),
      flipRotation: num(I.randomizeRotationDirection, 0),
      gravity: mm(I.gravityModifier, 0),
      maxParticles: Math.max(0, Math.min(100000, num(I.maxNumParticles, 1000))),
    },
    emission: {
      enabled: on(E),
      rateOverTime: mm(E.rateOverTime, 10),
      rateOverDistance: mm(E.rateOverDistance, 0),
      bursts: (Array.isArray(E.m_Bursts) ? E.m_Bursts : []).map(b => ({
        time: num(b.time, 0),
        count: mm(b.countCurve !== undefined ? b.countCurve : { minMaxState: 3, scalar: num(b.maxCount, 30), minScalar: num(b.minCount, 30) }, 30),
        cycles: Math.max(0, Math.round(num(b.cycleCount, 1))),
        interval: Math.max(0.0001, num(b.repeatInterval, 0.01)),
        probability: num(b.probability, 1),
      })).sort((a, b) => a.time - b.time),
    },
    shape: on(S) ? {
      type: num(S.type, 4),
      angle: num(S.angle, 25) * DEG,
      length: num(S.length, 5),
      boxThickness: v3(S.boxThickness),
      radius: num(S.radius && S.radius.value, num(S.radius, 1)),
      radiusMode: num(S.radius && S.radius.mode, 0),
      radiusSpread: num(S.radius && S.radius.spread, 0),
      radiusThickness: num(S.radiusThickness, 1),
      arc: num(S.arc && S.arc.value, 360) * DEG,
      arcMode: num(S.arc && S.arc.mode, 0), // 0 随机 / 1 循环 / 2 往返 / 3 均布（Burst Spread）
      arcSpread: num(S.arc && S.arc.spread, 0),
      arcSpeed: mm(S.arc && S.arc.speed, 1),
      donutRadius: num(S.donutRadius, 0.2),
      position: v3(S.m_Position),
      rotation: v3(S.m_Rotation).map(d => d * DEG),
      scale: v3(S.m_Scale, 1),
      alignToDirection: num(S.alignToDirection, 0) !== 0,
      randomDirection: num(S.randomDirectionAmount, 0),
      sphericalDirection: num(S.sphericalDirectionAmount, 0),
      randomPosition: num(S.randomPositionAmount, 0),
    } : null,
    velocity: on(ps.VelocityModule) ? (V => ({
      x: mm(V.x), y: mm(V.y), z: mm(V.z),
      orbitalX: mm(V.orbitalX), orbitalY: mm(V.orbitalY), orbitalZ: mm(V.orbitalZ),
      offsetX: mm(V.orbitalOffsetX), offsetY: mm(V.orbitalOffsetY), offsetZ: mm(V.orbitalOffsetZ),
      radial: mm(V.radial), speedModifier: mm(V.speedModifier, 1),
      world: num(V.inWorldSpace, 0) !== 0,
    }))(ps.VelocityModule) : null,
    limit: on(ps.ClampVelocityModule) ? (L => ({
      separate: num(L.separateAxis, 0) !== 0,
      x: mm(L.x, 1), y: mm(L.y, 1), z: mm(L.z, 1), magnitude: mm(L.magnitude, 1),
      dampen: num(L.dampen, 0),
      drag: mm(L.drag, 0),
      dragBySize: num(L.multiplyDragByParticleSize, 1) !== 0,
      dragByVelocity: num(L.multiplyDragByParticleVelocity, 1) !== 0,
      world: num(L.inWorldSpace, 0) !== 0,
    }))(ps.ClampVelocityModule) : null,
    force: on(ps.ForceModule) ? (F => ({
      x: mm(F.x), y: mm(F.y), z: mm(F.z), world: num(F.inWorldSpace, 0) !== 0, randomizePerFrame: num(F.randomizePerFrame, 0) !== 0,
    }))(ps.ForceModule) : null,
    color: on(ps.ColorModule) ? { gradient: parseMinMaxGradient(ps.ColorModule.gradient) } : null,
    colorBySpeed: on(ps.ColorBySpeedModule) ? {
      gradient: parseMinMaxGradient(ps.ColorBySpeedModule.gradient),
      range: [num(ps.ColorBySpeedModule.range && ps.ColorBySpeedModule.range.x, 0), num(ps.ColorBySpeedModule.range && ps.ColorBySpeedModule.range.y, 1)],
    } : null,
    size: on(ps.SizeModule) ? (M => ({ separate: num(M.separateAxes, 0) !== 0, x: mm(M.curve, 1), y: mm(M.y, 1), z: mm(M.z, 1) }))(ps.SizeModule) : null,
    sizeBySpeed: on(ps.SizeBySpeedModule) ? (M => ({
      separate: num(M.separateAxes, 0) !== 0, x: mm(M.curve, 1), y: mm(M.y, 1), z: mm(M.z, 1),
      range: [num(M.range && M.range.x, 0), num(M.range && M.range.y, 1)],
    }))(ps.SizeBySpeedModule) : null,
    rotation: on(ps.RotationModule) ? (M => ({ separate: num(M.separateAxes, 0) !== 0, x: mm(M.x), y: mm(M.y), z: mm(M.curve, 45 * DEG) }))(ps.RotationModule) : null,
    rotationBySpeed: on(ps.RotationBySpeedModule) ? (M => ({
      separate: num(M.separateAxes, 0) !== 0, x: mm(M.x), y: mm(M.y), z: mm(M.curve, 45 * DEG),
      range: [num(M.range && M.range.x, 0), num(M.range && M.range.y, 1)],
    }))(ps.RotationBySpeedModule) : null,
    noise: on(ps.NoiseModule) ? (N => ({
      separate: num(N.separateAxes, 0) !== 0,
      strength: mm(N.strength, 1), strengthY: mm(N.strengthY, 1), strengthZ: mm(N.strengthZ, 1),
      frequency: Math.max(1e-4, num(N.frequency, 0.5)),
      damping: num(N.damping, 1) !== 0,
      octaves: Math.max(1, Math.min(4, Math.round(num(N.octaves, 1)))),
      octaveMultiplier: num(N.octaveMultiplier, 0.5),
      octaveScale: num(N.octaveScale, 2),
      scrollSpeed: mm(N.scrollSpeed, 0),
      positionAmount: mm(N.positionAmount, 1),
      rotationAmount: mm(N.rotationAmount, 0),
      sizeAmount: mm(N.sizeAmount, 0),
      remapEnabled: num(N.remapEnabled, 0) !== 0,
      remap: mm(N.remap), remapY: mm(N.remapY), remapZ: mm(N.remapZ),
    }))(ps.NoiseModule) : null,
    uv: on(ps.UVModule) && num(ps.UVModule.mode, 0) === 0 ? (U => ({
      tilesX: Math.max(1, Math.round(num(U.tilesX, 1))),
      tilesY: Math.max(1, Math.round(num(U.tilesY, 1))),
      animationType: num(U.animationType, 0), // 0 整张 / 1 单行
      rowMode: num(U.rowMode, num(U.randomRow, 1)), // 0 指定行 / 1 随机行 / 2 网格索引
      rowIndex: Math.max(0, Math.round(num(U.rowIndex, 0))),
      timeMode: num(U.timeMode, 0), // 0 寿命 / 1 速度 / 2 FPS
      fps: num(U.fps, 30),
      speedRange: [num(U.speedRange && U.speedRange.x, 0), num(U.speedRange && U.speedRange.y, 1)],
      frameOverTime: mm(U.frameOverTime, 1),
      startFrame: mm(U.startFrame, 0),
      cycles: Math.max(1e-3, num(U.cycles, 1)),
      flipU: num(U.flipU, 0), flipV: num(U.flipV, 0),
    }))(ps.UVModule) : null,
    customData: on(ps.CustomDataModule) ? [0, 1].map(k => {
      const C = ps.CustomDataModule;
      const mode = num(C['mode' + k], 0);
      if (mode === 1) {
        const n = Math.max(0, Math.min(4, num(C['vectorComponentCount' + k], 4)));
        return { mode, n, comps: [0, 1, 2, 3].map(i => (i < n ? mm(C['vector' + k + '_' + i], 0) : null)) };
      }
      if (mode === 2) return { mode, color: parseMinMaxGradient(C['color' + k]) };
      return { mode: 0 };
    }) : null,
    sub: on(ps.SubModule) ? (Array.isArray(ps.SubModule.subEmitters) ? ps.SubModule.subEmitters : []).map(s => ({
      emitter: s.emitter ? String(s.emitter.fileID) : '0',
      type: num(s.type, 0), // 0 出生 / 1 碰撞 / 2 死亡 / 3 触发 / 4 手动
      properties: num(s.properties, 0), // 位标志：1 颜色 / 2 大小 / 4 旋转 / 8 寿命 / 16 时长
      probability: num(s.emitProbability, 1),
    })).filter(s => s.emitter !== '0') : [],
    trails: on(ps.TrailModule) ? (T => ({
      mode: num(T.mode, 0), // 0 粒子 / 1 条带
      ratio: num(T.ratio, 1),
      lifetime: mm(T.lifetime, 1),
      minVertexDistance: Math.max(1e-4, num(T.minVertexDistance, 0.2)),
      textureMode: num(T.textureMode, 0), // 0 拉伸 / 1 平铺 / 2 按段分布 / 3 按段重复
      textureScale: [num(T.textureScale && T.textureScale.x, 1), num(T.textureScale && T.textureScale.y, 1)],
      world: num(T.worldSpace, 0) !== 0,
      dieWithParticles: num(T.dieWithParticles, 1) !== 0,
      sizeAffectsWidth: num(T.sizeAffectsWidth, 1) !== 0,
      sizeAffectsLifetime: num(T.sizeAffectsLifetime, 0) !== 0,
      inheritParticleColor: num(T.inheritParticleColor, 1) !== 0,
      colorOverLifetime: parseMinMaxGradient(T.colorOverLifetime),
      widthOverTrail: mm(T.widthOverTrail, 1),
      colorOverTrail: parseMinMaxGradient(T.colorOverTrail),
      ribbonCount: Math.max(1, num(T.ribbonCount, 1)),
    }))(ps.TrailModule) : null,
  };
  cfg.main.flipRotation = Math.max(0, Math.min(1, cfg.main.flipRotation));
  return cfg;
}

/** 粒子最长寿命（秒） */
export function maxLifetime(cfg) {
  return Math.max(0, maxOfMinMax(cfg.main.startLifetime));
}

/**
 * 系统（单次播放）的可见时长：延迟 + 最后一次发射的时刻 + 最长寿命（不含子发射器）。
 * 只有 0 时刻 Burst 的系统即使 duration 很长，画面在粒子死亡后就空了，所以按最后一次发射计算。
 * 循环系统返回一个周期（延迟 + 时长）；不发射的系统返回 0。
 */
export function systemLength(cfg) {
  const delay = maxOfMinMax(cfg.startDelay);
  if (cfg.looping) return delay + cfg.duration;
  const em = cfg.emission;
  let lastEmit = -1;
  if (em.enabled) {
    if (maxOfMinMax(em.rateOverTime) > 0 || maxOfMinMax(em.rateOverDistance) > 0) lastEmit = cfg.duration;
    for (const b of em.bursts) {
      if (maxOfMinMax(b.count) <= 0 || b.time > cfg.duration) continue;
      const cycles = b.cycles === 0 ? Infinity : b.cycles;
      lastEmit = Math.max(lastEmit, Math.min(cfg.duration, b.time + (cycles - 1) * b.interval));
    }
  }
  if (lastEmit < 0) return 0;
  let life = maxLifetime(cfg);
  if (cfg.trails && !cfg.trails.dieWithParticles) life += maxOfMinMax(cfg.trails.lifetime) * maxLifetime(cfg);
  return delay + lastEmit + life;
}

/* ------------------------------------------------------------------ */
/* 形状（发射位置与方向）                                               */
/* ------------------------------------------------------------------ */

const TWO_PI = Math.PI * 2;

/** 单位球内（或球面）随机点 */
function randomInSphere(rng, out) {
  // 方向均匀
  const u = rng.next() * 2 - 1;
  const phi = rng.next() * TWO_PI;
  const s = Math.sqrt(Math.max(0, 1 - u * u));
  out[0] = s * Math.cos(phi); out[1] = s * Math.sin(phi); out[2] = u;
  return out;
}

/**
 * 计算发射位置与方向（形状模块局部空间 → 粒子系统局部空间）。
 * @returns {boolean} 是否成功
 */
function shapeEmit(sys, rng, pos, dir, burstIndex, burstCount) {
  const sh = sys.cfg.shape;
  if (!sh) {
    // 形状模块关闭：从原点沿 +Z 发射
    pos[0] = pos[1] = pos[2] = 0;
    dir[0] = 0; dir[1] = 0; dir[2] = 1;
    return true;
  }
  const t = sys.cfg.shape.type;
  const R = sh.radius;
  const thick = Math.max(0, Math.min(1, sh.radiusThickness));
  // 半径方向的随机量：体积均匀（厚度 1 时整个体积，厚度 0 时只在表面）
  const radial = (dim) => {
    const inner = 1 - thick;
    const u = rng.next();
    return Math.pow(inner ** dim + (1 - inner ** dim) * u, 1 / dim);
  };
  const arcAngle = () => {
    const arc = Math.max(0, Math.min(TWO_PI, sh.arc));
    let f;
    switch (sh.arcMode) {
      case 1: f = (sys.time * evalMinMax(sh.arcSpeed, sys.time / sys.cfg.duration, rng.next()) * TWO_PI / Math.max(arc, 1e-6)) % 1; break; // 循环
      case 2: { const p = (sys.time * evalMinMax(sh.arcSpeed, sys.time / sys.cfg.duration, rng.next()) * TWO_PI / Math.max(arc, 1e-6)) % 2; f = p > 1 ? 2 - p : p; break; }
      case 3: f = burstCount > 0 ? burstIndex / burstCount : rng.next(); break; // 均布
      default: f = rng.next();
    }
    if (sh.arcSpread > 0 && sh.arcMode !== 3) f = Math.round(f / sh.arcSpread) * sh.arcSpread;
    return f * arc;
  };
  switch (t) {
    case 0: case 1: { // 球 / 球壳（旧）
      randomInSphere(rng, dir);
      const r = (t === 1 ? 1 : radial(3)) * R;
      pos[0] = dir[0] * r; pos[1] = dir[1] * r; pos[2] = dir[2] * r;
      break;
    }
    case 2: case 3: { // 半球（+Z 一侧）
      randomInSphere(rng, dir);
      if (dir[2] < 0) dir[2] = -dir[2];
      const r = (t === 3 ? 1 : radial(3)) * R;
      pos[0] = dir[0] * r; pos[1] = dir[1] * r; pos[2] = dir[2] * r;
      break;
    }
    case 4: case 7: case 8: case 9: { // 锥：底面 / 底面边 / 体积 / 体积边
      const a = arcAngle();
      const shell = t === 7 || t === 9;
      const r = (shell ? 1 : radial(2)) * R;
      const ca = Math.cos(a), sa = Math.sin(a);
      const px = ca * r, py = sa * r;
      const ang = Math.max(0, Math.min(Math.PI / 2 - 1e-4, sh.angle));
      // 方向：从顶点出发、穿过该点（与 Unity 一致：半径越外侧倾斜越大）
      const tilt = R > 0 ? (r / R) * Math.tan(ang) : 0;
      let dx = ca * tilt, dy = sa * tilt, dz = 1;
      const dl = Math.hypot(dx, dy, dz);
      dx /= dl; dy /= dl; dz /= dl;
      if (t === 8 || t === 9) {
        const l = rng.next() * sh.length;
        pos[0] = px + dx * l / dz; pos[1] = py + dy * l / dz; pos[2] = l;
      } else {
        pos[0] = px; pos[1] = py; pos[2] = 0;
      }
      dir[0] = dx; dir[1] = dy; dir[2] = dz;
      break;
    }
    case 5: case 15: case 16: { // 盒：体积 / 表面 / 边
      let x = rng.next() - 0.5, y = rng.next() - 0.5, z = rng.next() - 0.5;
      if (t === 15) {
        const f = Math.floor(rng.next() * 6);
        const s = f & 1 ? 0.5 : -0.5;
        if (f < 2) x = s; else if (f < 4) y = s; else z = s;
      } else if (t === 16) {
        const e = Math.floor(rng.next() * 12);
        const s1 = e & 1 ? 0.5 : -0.5;
        const s2 = e & 2 ? 0.5 : -0.5;
        const axis = e >> 2;
        if (axis === 0) { y = s1; z = s2; } else if (axis === 1) { x = s1; z = s2; } else { x = s1; y = s2; }
      } else {
        // 体积模式下的 boxThickness：靠近表面的一层
        const bt = sh.boxThickness;
        if (bt[0] > 0 || bt[1] > 0 || bt[2] > 0) {
          const f = Math.floor(rng.next() * 3);
          const s = rng.next() < 0.5 ? -1 : 1;
          if (f === 0) x = s * (0.5 - rng.next() * Math.min(0.5, bt[0] / 2));
          else if (f === 1) y = s * (0.5 - rng.next() * Math.min(0.5, bt[1] / 2));
          else z = s * (0.5 - rng.next() * Math.min(0.5, bt[2] / 2));
        }
      }
      pos[0] = x; pos[1] = y; pos[2] = z;
      dir[0] = 0; dir[1] = 0; dir[2] = 1;
      break;
    }
    case 10: case 11: { // 圆 / 圆边（XY 平面，方向向外）
      const a = arcAngle();
      const r = (t === 11 ? 1 : radial(2)) * R;
      const ca = Math.cos(a), sa = Math.sin(a);
      pos[0] = ca * r; pos[1] = sa * r; pos[2] = 0;
      dir[0] = ca; dir[1] = sa; dir[2] = 0;
      break;
    }
    case 12: { // 单边（X 轴上的线段，方向 +Y）
      let f;
      if (sh.arcMode === 3 || sh.radiusMode === 3) f = burstCount > 0 ? burstIndex / Math.max(1, burstCount - 1) : rng.next();
      else f = rng.next();
      if (sh.radiusSpread > 0) f = Math.round(f / sh.radiusSpread) * sh.radiusSpread;
      pos[0] = (f * 2 - 1) * R; pos[1] = 0; pos[2] = 0;
      dir[0] = 0; dir[1] = 1; dir[2] = 0;
      break;
    }
    case 17: { // 圆环体
      const a = arcAngle();
      const ca = Math.cos(a), sa = Math.sin(a);
      const b = rng.next() * TWO_PI;
      const rr = sh.donutRadius * (thick >= 1 ? Math.sqrt(rng.next()) : radial(2));
      const cb = Math.cos(b), sb = Math.sin(b);
      // 圆环在 XY 平面，截面圆在包含径向与 Z 的平面上
      pos[0] = ca * (R + rr * cb); pos[1] = sa * (R + rr * cb); pos[2] = rr * sb;
      dir[0] = ca * cb; dir[1] = sa * cb; dir[2] = sb;
      break;
    }
    case 18: { // 矩形（XY 平面）
      pos[0] = rng.next() - 0.5; pos[1] = rng.next() - 0.5; pos[2] = 0;
      dir[0] = 0; dir[1] = 0; dir[2] = 1;
      break;
    }
    default: { // 网格类形状（Mesh / MeshRenderer / SkinnedMeshRenderer / Sprite）：用单位球近似
      randomInSphere(rng, dir);
      const r = radial(3) * R;
      pos[0] = dir[0] * r; pos[1] = dir[1] * r; pos[2] = dir[2] * r;
    }
  }
  // 随机位置
  if (sh.randomPosition > 0) {
    const q = [0, 0, 0];
    randomInSphere(rng, q);
    const s = sh.randomPosition * rng.next();
    pos[0] += q[0] * s; pos[1] += q[1] * s; pos[2] += q[2] * s;
  }
  // 球面化方向（从形状中心指向发射点）
  if (sh.sphericalDirection > 0) {
    const l = Math.hypot(pos[0], pos[1], pos[2]);
    if (l > 1e-6) {
      const k = sh.sphericalDirection;
      dir[0] += (pos[0] / l - dir[0]) * k; dir[1] += (pos[1] / l - dir[1]) * k; dir[2] += (pos[2] / l - dir[2]) * k;
    }
  }
  // 随机方向
  if (sh.randomDirection > 0) {
    const q = [0, 0, 0];
    randomInSphere(rng, q);
    const k = sh.randomDirection;
    dir[0] += (q[0] - dir[0]) * k; dir[1] += (q[1] - dir[1]) * k; dir[2] += (q[2] - dir[2]) * k;
  }
  const dl = Math.hypot(dir[0], dir[1], dir[2]);
  if (dl > 1e-9) { dir[0] /= dl; dir[1] /= dl; dir[2] /= dl; } else { dir[0] = 0; dir[1] = 0; dir[2] = 1; }
  // 形状变换：缩放 → 旋转（Z、X、Y 顺序）→ 平移
  const m = sys.shapeRot;
  const sx = sh.scale[0], sy = sh.scale[1], sz = sh.scale[2];
  const px = pos[0] * sx, py = pos[1] * sy, pz = pos[2] * sz;
  m3v(m, px, py, pz, pos);
  pos[0] += sh.position[0]; pos[1] += sh.position[1]; pos[2] += sh.position[2];
  // 方向随形状旋转（缩放不改变方向，Unity 对非均匀缩放也是如此近似）
  const dx0 = dir[0], dy0 = dir[1], dz0 = dir[2];
  m3v(m, dx0, dy0, dz0, dir);
  return true;
}

/* ------------------------------------------------------------------ */
/* 粒子系统模拟                                                        */
/* ------------------------------------------------------------------ */

/** 每个粒子的浮点字段（SoA 布局，stride = P_STRIDE） */
export const PF = {
  px: 0, py: 1, pz: 2, // 位置（模拟空间）
  vx: 3, vy: 4, vz: 5, // 速度（不含 Velocity over Lifetime 的动画速度）
  age: 6, life: 7,
  sx: 8, sy: 9, sz: 10, // 初始大小
  rx: 11, ry: 12, rz: 13, // 当前旋转（弧度）
  avx: 14, avy: 15, avz: 16, // 旋转方向符号 / 保留
  cr: 17, cg: 18, cb: 19, ca: 20, // 初始颜色（gamma）
  // 最近一帧的总速度（含动画速度），用于拉伸 / 按速度的模块
  tvx: 21, tvy: 22, tvz: 23,
  flip: 24, // 旋转方向（±1）
  emitTime: 25, // 发射时刻（系统时间）
  // 子发射器继承的大小 / 颜色倍率
  inheritSize: 26,
  meshIndex: 27,
  ox: 28, oy: 29, oz: 30, // 发射时的局部位置（轨道 / 径向速度的中心为系统原点）
};
export const P_STRIDE = 31;
const P = PF;

/**
 * 单个粒子系统的模拟状态。
 * 所有向量都在 Unity 坐标系；local 模拟空间时位置相对系统自身，world 模拟空间时为世界坐标。
 */
export class ParticleSim {
  /**
   * @param {object} cfg parseParticleSystem() 结果
   * @param {{seed?:number, renderer?:object}} [opts]
   */
  constructor(cfg, opts = {}) {
    this.cfg = cfg;
    this.renderer = opts.renderer || parseRenderer(null);
    this.baseSeed = (opts.seed != null ? opts.seed : cfg.seed) >>> 0;
    this.capacity = Math.max(1, Math.min(cfg.main.maxParticles || 1, 20000));
    this.data = new Float32Array(this.capacity * P_STRIDE);
    this.seeds = new Uint32Array(this.capacity);
    this.custom = new Float32Array(this.capacity * 8); // custom1.xyzw, custom2.xyzw
    this.trails = cfg.trails ? new Array(this.capacity).fill(null) : null;
    this.deadTrails = []; // dieWithParticles=false 时粒子死亡后残留的拖尾
    this.shapeRot = cfg.shape ? eulerZXY(cfg.shape.rotation[0], cfg.shape.rotation[1], cfg.shape.rotation[2]) : null;
    this.world = IDENTITY; // 系统的世界矩阵（Unity 坐标，列主序）
    this.isSubEmitter = false;
    this.subTargets = []; // [{sim, type, properties, probability}]
    this.onDeath = null;
    this.reset();
  }

  /** 回到未播放状态（时间 0） */
  reset() {
    this.count = 0;
    this.time = 0; // 系统时间（循环时在 0..duration 间回绕）
    this.elapsed = 0; // 自播放起经过的时间（含延迟）
    this.cycle = 0;
    this.emitAcc = 0;
    this.rng = new Rng(hash32(this.baseSeed ^ 0x51ed270b));
    this.delay = evalMinMax(this.cfg.startDelay, 0, this.rng.next());
    this.playing = this.cfg.playOnAwake && !this.isSubEmitter;
    this.emitting = this.playing;
    this.burstFired = this.cfg.emission.bursts.map(() => 0);
    this.nextSeed = hash32(this.baseSeed + 1);
    this.prewarmed = false;
    if (this.trails) this.trails.fill(null);
    this.deadTrails = [];
    this.lastDt = 0;
    this.lastEmitPos = null; // 按距离发射：上一步发射器的世界位置
    this.distAcc = 0;
  }

  /** 手动开始播放（子发射器 / 测试用） */
  play() {
    this.playing = true;
    this.emitting = true;
  }

  get alive() { return this.count; }

  /** 系统是否还有活动（仍在发射或还有粒子 / 拖尾） */
  isAlive() {
    return (this.playing && this.emitting) || this.count > 0 || this.deadTrails.length > 0;
  }

  /**
   * 发射一个粒子。
   * @param {object} [at] 子发射器：{pos:[x,y,z]（模拟空间）, color?, size?, rotation?, lifetime?}
   * @param {number[]} [shift] 世界空间模拟时附加的位移（按距离发射时把粒子摆到本步移动路径上）
   */
  emitOne(at, burstIndex = 0, burstCount = 0, shift = null) {
    if (this.count >= this.capacity) return -1;
    const cfg = this.cfg;
    const main = cfg.main;
    const rng = this.rng;
    const i = this.count++;
    const o = i * P_STRIDE;
    const d = this.data;
    const seed = this.nextSeed = hash32(this.nextSeed + 0x9e3779b9);
    this.seeds[i] = seed;
    const tn = Math.min(1, this.time / cfg.duration); // 系统归一化时间
    const pos = [0, 0, 0];
    const dir = [0, 0, 1];
    shapeEmit(this, rng, pos, dir, burstIndex, burstCount);
    const speed = evalMinMax(main.startSpeed, tn, rng.next());
    let life = evalMinMax(main.startLifetime, tn, rng.next());
    let vx = dir[0] * speed, vy = dir[1] * speed, vz = dir[2] * speed;
    let px = pos[0], py = pos[1], pz = pos[2];
    // 子发射器：以父粒子位置为原点
    if (at) {
      px += at.pos[0]; py += at.pos[1]; pz += at.pos[2];
      if (at.lifetime != null) life = at.lifetime;
    } else if (cfg.simulationSpace === 1) {
      // 世界空间：发射时把位置 / 速度变换到世界坐标
      const tp = [0, 0, 0];
      m4p(this.world, px, py, pz, tp);
      px = tp[0]; py = tp[1]; pz = tp[2];
      m4d(this.world, vx, vy, vz, tp);
      vx = tp[0]; vy = tp[1]; vz = tp[2];
      if (shift) { px += shift[0]; py += shift[1]; pz += shift[2]; }
    }
    d[o + P.px] = px; d[o + P.py] = py; d[o + P.pz] = pz;
    d[o + P.ox] = px; d[o + P.oy] = py; d[o + P.oz] = pz;
    d[o + P.vx] = vx; d[o + P.vy] = vy; d[o + P.vz] = vz;
    d[o + P.tvx] = vx; d[o + P.tvy] = vy; d[o + P.tvz] = vz;
    d[o + P.age] = 0;
    d[o + P.life] = Math.max(1e-4, life);
    d[o + P.emitTime] = this.elapsed;
    // 大小
    if (main.size3D) {
      d[o + P.sx] = evalMinMax(main.startSize, tn, rng.next());
      d[o + P.sy] = evalMinMax(main.startSizeY, tn, rng.next());
      d[o + P.sz] = evalMinMax(main.startSizeZ, tn, rng.next());
    } else {
      const s = evalMinMax(main.startSize, tn, rng.next());
      d[o + P.sx] = d[o + P.sy] = d[o + P.sz] = s;
    }
    d[o + P.inheritSize] = at && at.size != null ? at.size : 1;
    // 旋转
    const flip = rng.next() < main.flipRotation ? -1 : 1;
    d[o + P.flip] = flip;
    if (main.rotation3D) {
      d[o + P.rx] = evalMinMax(main.startRotationX, tn, rng.next()) * flip;
      d[o + P.ry] = evalMinMax(main.startRotationY, tn, rng.next()) * flip;
      d[o + P.rz] = evalMinMax(main.startRotation, tn, rng.next()) * flip;
    } else {
      d[o + P.rx] = 0; d[o + P.ry] = 0;
      d[o + P.rz] = evalMinMax(main.startRotation, tn, rng.next()) * flip;
    }
    if (at && at.rotation != null) d[o + P.rz] += at.rotation;
    // 沿发射方向对齐（形状模块 alignToDirection）
    if (cfg.shape && cfg.shape.alignToDirection && speed !== 0) {
      // 只影响网格 / 3D 旋转：把 +Z 转到方向上（近似为欧拉角）
      d[o + P.rx] += Math.atan2(-dir[1], Math.hypot(dir[0], dir[2]));
      d[o + P.ry] += Math.atan2(dir[0], dir[2]);
    }
    // 颜色
    const c = [1, 1, 1, 1];
    evalMinMaxGradient(main.startColor, tn, rng.next(), c);
    if (at && at.color) { c[0] *= at.color[0]; c[1] *= at.color[1]; c[2] *= at.color[2]; c[3] *= at.color[3]; }
    d[o + P.cr] = c[0]; d[o + P.cg] = c[1]; d[o + P.cb] = c[2]; d[o + P.ca] = c[3];
    // 网格（多网格时按权重随机）
    let mi = 0;
    const meshes = this.renderer.meshes.length;
    if (meshes > 1) {
      const w = this.renderer.meshWeights.slice(0, meshes);
      const total = w.reduce((a, b) => a + b, 0) || 1;
      let r = rng.next() * total;
      for (mi = 0; mi < meshes - 1; mi++) { r -= w[mi]; if (r <= 0) break; }
    }
    d[o + P.meshIndex] = mi;
    if (this.trails) {
      this.trails[i] = rand01(seed, 77) < cfg.trails.ratio ? { pts: [px, py, pz], times: [this.elapsed], dist: [0] } : null;
    }
    return i;
  }

  /** 删除第 i 个粒子（与最后一个交换） */
  kill(i) {
    for (const s of this.subTargets) if (s.state) s.state.delete(this.seeds[i]);
    const last = --this.count;
    if (this.trails) {
      const tr = this.trails[i];
      if (tr && !this.cfg.trails.dieWithParticles && tr.times.length > 1) this.deadTrails.push({ ...tr, seed: this.seeds[i], color: this.particleColor(i, [1, 1, 1, 1]), size: this.data[i * P_STRIDE + P.sx], life: this.data[i * P_STRIDE + P.life] });
    }
    if (i !== last) {
      this.data.copyWithin(i * P_STRIDE, last * P_STRIDE, (last + 1) * P_STRIDE);
      this.custom.copyWithin(i * 8, last * 8, (last + 1) * 8);
      this.seeds[i] = this.seeds[last];
      if (this.trails) this.trails[i] = this.trails[last];
    }
    if (this.trails) this.trails[last] = null;
  }

  /** 世界空间向量 → 模拟空间（local 模拟时用系统世界矩阵的逆） */
  toSimDir(x, y, z, out) {
    if (this.cfg.simulationSpace === 1) { out[0] = x; out[1] = y; out[2] = z; return out; }
    return invDir(this.world, x, y, z, out);
  }

  /** 局部向量 → 模拟空间 */
  localToSimDir(x, y, z, out) {
    if (this.cfg.simulationSpace !== 1) { out[0] = x; out[1] = y; out[2] = z; return out; }
    return m4d(this.world, x, y, z, out);
  }

  /** 模拟空间的点 → 世界坐标 */
  simToWorldPoint(p, out = [0, 0, 0]) {
    if (this.cfg.simulationSpace === 1) { out[0] = p[0]; out[1] = p[1]; out[2] = p[2]; return out; }
    return m4p(this.world, p[0], p[1], p[2], out);
  }

  /** 世界坐标的点 → 模拟空间 */
  worldToSimPoint(p, out = [0, 0, 0]) {
    if (this.cfg.simulationSpace === 1) { out[0] = p[0]; out[1] = p[1]; out[2] = p[2]; return out; }
    const m = this.world;
    return invDir(m, p[0] - m[12], p[1] - m[13], p[2] - m[14], out);
  }

  /** 处理发射（随时间 + Burst） */
  emit(dt) {
    const cfg = this.cfg;
    const em = cfg.emission;
    if (!em.enabled || !this.emitting) return;
    const t0 = this.time;
    const t1 = t0 + dt;
    // 随时间发射
    const rate = evalMinMax(em.rateOverTime, Math.min(1, t0 / cfg.duration), this.rng.next());
    if (rate > 0) {
      this.emitAcc += rate * dt;
      let n = Math.floor(this.emitAcc);
      this.emitAcc -= n;
      while (n-- > 0) this.emitOne();
    }
    // 按移动距离发射（发射器移动时；单步位移过大视为瞬移，不发射）
    const w = this.world;
    const cur = [w[12], w[13], w[14]];
    if (this.lastEmitPos && maxOfMinMax(em.rateOverDistance) > 0) {
      const dx = cur[0] - this.lastEmitPos[0], dy = cur[1] - this.lastEmitPos[1], dz = cur[2] - this.lastEmitPos[2];
      const dist = Math.hypot(dx, dy, dz);
      if (dist > 1e-6 && dist < 5) {
        const rd = evalMinMax(em.rateOverDistance, Math.min(1, t0 / cfg.duration), this.rng.next());
        this.distAcc += rd * dist;
        const n = Math.floor(this.distAcc);
        this.distAcc -= n;
        for (let k = 0; k < n; k++) {
          // 均匀分布在 [上一位置, 当前位置] 之间（局部空间模拟时粒子随发射器移动，放在当前位置即可）
          const f = (k + 1) / n - 1;
          this.emitOne(null, k, n, cfg.simulationSpace === 1 ? [dx * f, dy * f, dz * f] : null);
        }
      }
    }
    this.lastEmitPos = cur;
    // Burst
    em.bursts.forEach((b, k) => {
      const cycles = b.cycles === 0 ? Infinity : b.cycles;
      while (this.burstFired[k] < cycles) {
        const bt = b.time + this.burstFired[k] * b.interval;
        if (bt > cfg.duration + 1e-6) { this.burstFired[k] = cycles; break; }
        // [t0, t1) 内到期（第一帧 t0=0 时含 0）
        if (bt < t1 || (bt <= t1 + 1e-6 && t1 >= cfg.duration)) {
          this.burstFired[k]++;
          if (b.probability < 1 && this.rng.next() >= b.probability) continue;
          const count = Math.max(0, Math.round(evalMinMax(b.count, Math.min(1, bt / cfg.duration), this.rng.next())));
          for (let j = 0; j < count; j++) this.emitOne(null, j, count);
        } else break;
      }
    });
  }

  /** 让父粒子在某处发射一批粒子（死亡 / 手动触发子发射器） */
  emitAt(pos, props, countOverride) {
    const em = this.cfg.emission;
    let count = countOverride;
    if (count == null) {
      count = 0;
      for (const b of em.bursts) {
        if (b.time > 1e-4) continue; // 只取 0 时刻的 Burst（子发射器常用）
        const cycles = b.cycles === 0 ? 1 : b.cycles;
        for (let c = 0; c < cycles; c++) if (b.probability >= 1 || this.rng.next() < b.probability) count += Math.max(0, Math.round(evalMinMax(b.count, 0, this.rng.next())));
      }
      if (!count && !em.bursts.length) count = 1;
    }
    for (let j = 0; j < count; j++) this.emitOne({ pos, ...props }, j, count);
  }

  /** 当前颜色（gamma，含颜色模块），写入 out */
  particleColor(i, out) {
    const cfg = this.cfg;
    const d = this.data;
    const o = i * P_STRIDE;
    const life = d[o + P.life];
    const t = Math.min(1, d[o + P.age] / life);
    const seed = this.seeds[i];
    out[0] = d[o + P.cr]; out[1] = d[o + P.cg]; out[2] = d[o + P.cb]; out[3] = d[o + P.ca];
    const tmp = this._tmpc || (this._tmpc = [0, 0, 0, 0]);
    if (cfg.color) {
      evalMinMaxGradient(cfg.color.gradient, t, rand01(seed, 11), tmp);
      out[0] *= tmp[0]; out[1] *= tmp[1]; out[2] *= tmp[2]; out[3] *= tmp[3];
    }
    if (cfg.colorBySpeed) {
      const sp = Math.hypot(d[o + P.tvx], d[o + P.tvy], d[o + P.tvz]);
      const [a, b] = cfg.colorBySpeed.range;
      const u = b > a ? Math.min(1, Math.max(0, (sp - a) / (b - a))) : 0;
      evalMinMaxGradient(cfg.colorBySpeed.gradient, u, rand01(seed, 12), tmp);
      out[0] *= tmp[0]; out[1] *= tmp[1]; out[2] *= tmp[2]; out[3] *= tmp[3];
    }
    return out;
  }

  /** 当前大小（含大小模块、噪声大小、继承倍率），写入 out */
  particleSize(i, out) {
    const cfg = this.cfg;
    const d = this.data;
    const o = i * P_STRIDE;
    const t = Math.min(1, d[o + P.age] / d[o + P.life]);
    const seed = this.seeds[i];
    let sx = d[o + P.sx], sy = d[o + P.sy], sz = d[o + P.sz];
    if (cfg.size) {
      const r = rand01(seed, 21);
      if (cfg.size.separate) {
        sx *= evalMinMax(cfg.size.x, t, r); sy *= evalMinMax(cfg.size.y, t, r); sz *= evalMinMax(cfg.size.z, t, r);
      } else {
        const k = evalMinMax(cfg.size.x, t, r);
        sx *= k; sy *= k; sz *= k;
      }
    }
    if (cfg.sizeBySpeed) {
      const sp = Math.hypot(d[o + P.tvx], d[o + P.tvy], d[o + P.tvz]);
      const [a, b] = cfg.sizeBySpeed.range;
      const u = b > a ? Math.min(1, Math.max(0, (sp - a) / (b - a))) : 0;
      const r = rand01(seed, 22);
      if (cfg.sizeBySpeed.separate) {
        sx *= evalMinMax(cfg.sizeBySpeed.x, u, r); sy *= evalMinMax(cfg.sizeBySpeed.y, u, r); sz *= evalMinMax(cfg.sizeBySpeed.z, u, r);
      } else {
        const k = evalMinMax(cfg.sizeBySpeed.x, u, r);
        sx *= k; sy *= k; sz *= k;
      }
    }
    if (cfg.noise && !isConst(cfg.noise.sizeAmount, 0)) {
      const n = this.noiseAt(i, 3);
      const amt = evalMinMax(cfg.noise.sizeAmount, t, rand01(seed, 31));
      const k = Math.max(0, 1 + n * amt);
      sx *= k; sy *= k; sz *= k;
    }
    const inh = d[o + P.inheritSize];
    out[0] = sx * inh; out[1] = sy * inh; out[2] = sz * inh;
    return out;
  }

  /** 噪声值（axis 0..2：位置三个轴；3：大小；4：旋转），约 [-1,1] */
  noiseAt(i, axis) {
    const N = this.cfg.noise;
    const d = this.data;
    const o = i * P_STRIDE;
    const f = N.frequency;
    const scroll = evalMinMax(N.scrollSpeed, 0, 0) * this.elapsed;
    let x = d[o + P.px] * f, y = d[o + P.py] * f, z = d[o + P.pz] * f + scroll;
    let amp = 1, sum = 0, norm = 0;
    for (let k = 0; k < N.octaves; k++) {
      sum += valueNoise3(x, y, z, 1013 * (axis + 1) + k * 7919) * amp;
      norm += amp;
      amp *= N.octaveMultiplier;
      x *= N.octaveScale; y *= N.octaveScale; z *= N.octaveScale;
    }
    let v = sum / (norm || 1);
    v = Math.max(-1, Math.min(1, v * 1.6)); // 值噪声的分布偏窄，放大到接近 [-1,1]
    if (N.remapEnabled) {
      const rm = axis === 1 && N.separate ? N.remapY : axis === 2 && N.separate ? N.remapZ : N.remap;
      v = evalMinMax(rm, (v + 1) / 2, rand01(this.seeds[i], 32));
    }
    return v;
  }

  /**
   * 推进一步。
   * @param {number} dt 秒（已乘模拟速度）
   */
  step(dt) {
    if (dt <= 0) return;
    const cfg = this.cfg;
    this.lastDt = dt;
    // 延迟
    if (this.playing && this.elapsed < this.delay) {
      const wait = Math.min(dt, this.delay - this.elapsed);
      this.elapsed += wait;
      dt -= wait;
      this.updateParticles(wait);
      if (dt <= 0) return;
    }
    // 发射
    if (this.playing && this.emitting) {
      let remaining = dt;
      while (remaining > 1e-9) {
        const left = cfg.duration - this.time;
        const h = Math.min(remaining, left > 1e-9 ? left : remaining);
        this.emit(h);
        this.time += h;
        remaining -= h;
        if (this.time >= cfg.duration - 1e-9) {
          if (cfg.looping) {
            this.time = 0;
            this.cycle++;
            this.burstFired.fill(0);
          } else {
            this.time = cfg.duration;
            this.emitting = false;
            break;
          }
        }
      }
    }
    this.elapsed += dt;
    this.updateParticles(dt);
  }

  /** 更新已有粒子（年龄、速度、位置、旋转、自定义数据、拖尾、子发射器） */
  updateParticles(dt) {
    if (dt <= 0) return;
    const cfg = this.cfg;
    const d = this.data;
    const g = 9.81;
    const grav = [0, 0, 0];
    const tmp = [0, 0, 0];
    const tmp2 = [0, 0, 0];
    this.toSimDir(0, -g, 0, grav);
    const V = cfg.velocity;
    const L = cfg.limit;
    const F = cfg.force;
    const N = cfg.noise;
    const R = cfg.rotation;
    const RS = cfg.rotationBySpeed;
    const birthSubs = this.subTargets.filter(s => s.type === 0);
    const deathSubs = this.subTargets.filter(s => s.type === 2);
    for (let i = 0; i < this.count; i++) {
      const o = i * P_STRIDE;
      const life = d[o + P.life];
      const age = d[o + P.age] + dt;
      if (age >= life) {
        // 死亡子发射器
        if (deathSubs.length) {
          const pos = [d[o + P.px], d[o + P.py], d[o + P.pz]];
          for (const s of deathSubs) this.fireSub(s, i, pos);
        }
        this.kill(i);
        i--;
        continue;
      }
      d[o + P.age] = age;
      const t = age / life;
      const seed = this.seeds[i];
      // 重力（只受 t=系统时间影响）
      const gm = evalMinMax(cfg.main.gravity, Math.min(1, this.time / cfg.duration), rand01(seed, 5));
      if (gm !== 0) {
        d[o + P.vx] += grav[0] * gm * dt; d[o + P.vy] += grav[1] * gm * dt; d[o + P.vz] += grav[2] * gm * dt;
      }
      // 力
      if (F) {
        const r = F.randomizePerFrame ? this.rng.next() : rand01(seed, 41);
        let fx = evalMinMax(F.x, t, r), fy = evalMinMax(F.y, t, r), fz = evalMinMax(F.z, t, r);
        if (F.world) { this.toSimDir(fx, fy, fz, tmp); fx = tmp[0]; fy = tmp[1]; fz = tmp[2]; } else { this.localToSimDir(fx, fy, fz, tmp); fx = tmp[0]; fy = tmp[1]; fz = tmp[2]; }
        d[o + P.vx] += fx * dt; d[o + P.vy] += fy * dt; d[o + P.vz] += fz * dt;
      }
      let vx = d[o + P.vx], vy = d[o + P.vy], vz = d[o + P.vz];
      // Velocity over Lifetime（动画速度：不累积到粒子速度上）
      let ax = 0, ay = 0, az = 0;
      let speedMod = 1;
      if (V) {
        const r = rand01(seed, 51);
        let lx = evalMinMax(V.x, t, r), ly = evalMinMax(V.y, t, r), lz = evalMinMax(V.z, t, r);
        if (V.world) this.toSimDir(lx, ly, lz, tmp); else this.localToSimDir(lx, ly, lz, tmp);
        ax += tmp[0]; ay += tmp[1]; az += tmp[2];
        // 轨道与径向：绕系统原点（局部空间）
        const ox = evalMinMax(V.orbitalX, t, r), oy = evalMinMax(V.orbitalY, t, r), oz = evalMinMax(V.orbitalZ, t, r);
        const rad = evalMinMax(V.radial, t, r);
        if (ox || oy || oz || rad) {
          // 相对轨道中心（系统原点 + 偏移，局部空间）的位置
          const cx = evalMinMax(V.offsetX, t, r), cy = evalMinMax(V.offsetY, t, r), cz = evalMinMax(V.offsetZ, t, r);
          let qx = d[o + P.px], qy = d[o + P.py], qz = d[o + P.pz];
          if (cfg.simulationSpace === 1) {
            m4p(this.world, cx, cy, cz, tmp2);
            invDir(this.world, qx - tmp2[0], qy - tmp2[1], qz - tmp2[2], tmp2);
            qx = tmp2[0]; qy = tmp2[1]; qz = tmp2[2];
          } else {
            qx -= cx; qy -= cy; qz -= cz;
          }
          // 轨道：把相对位置按角速度直接旋转（依次绕 X、Y、Z），位移 / dt 作为本帧的动画速度。
          // 用线速度 ω×r 积分会让半径每帧变大（转得越快越明显），所以不用它。
          let x1 = qx, y1 = qy, z1 = qz;
          if (ox) { const a = ox * dt, c = Math.cos(a), s = Math.sin(a); const ny = y1 * c - z1 * s; z1 = y1 * s + z1 * c; y1 = ny; }
          if (oy) { const a = oy * dt, c = Math.cos(a), s = Math.sin(a); const nx = x1 * c + z1 * s; z1 = -x1 * s + z1 * c; x1 = nx; }
          if (oz) { const a = oz * dt, c = Math.cos(a), s = Math.sin(a); const nx = x1 * c - y1 * s; y1 = x1 * s + y1 * c; x1 = nx; }
          let wx = (x1 - qx) / dt, wy = (y1 - qy) / dt, wz = (z1 - qz) / dt;
          if (rad) {
            const l = Math.hypot(qx, qy, qz);
            if (l > 1e-6) { wx += qx / l * rad; wy += qy / l * rad; wz += qz / l * rad; }
          }
          this.localToSimDir(wx, wy, wz, tmp2);
          ax += tmp2[0]; ay += tmp2[1]; az += tmp2[2];
        }
        speedMod = evalMinMax(V.speedModifier, t, r);
      }
      let tvx = (vx + ax) * speedMod, tvy = (vy + ay) * speedMod, tvz = (vz + az) * speedMod;
      // Limit Velocity over Lifetime
      if (L) {
        const r = rand01(seed, 61);
        const damp = 1 - Math.pow(1 - Math.max(0, Math.min(1, L.dampen)), dt * 30);
        if (L.separate) {
          // 分轴限速（按模拟空间的轴近似；预览中发射器静止，局部 / 世界轴的差别只在系统有旋转时出现）
          const lx = Math.abs(evalMinMax(L.x, t, r)), ly = Math.abs(evalMinMax(L.y, t, r)), lz = Math.abs(evalMinMax(L.z, t, r));
          const lim = (v, l) => { const a = Math.abs(v); return a > l ? Math.sign(v) * (a - (a - l) * damp) : v; };
          const nx = lim(tvx, lx), ny = lim(tvy, ly), nz = lim(tvz, lz);
          vx += nx - tvx; vy += ny - tvy; vz += nz - tvz;
          tvx = nx; tvy = ny; tvz = nz;
        } else {
          const lm = Math.abs(evalMinMax(L.magnitude, t, r));
          const sp = Math.hypot(tvx, tvy, tvz);
          if (sp > lm && sp > 1e-9) {
            const ns = sp - (sp - lm) * damp;
            const k = ns / sp;
            // 限速作用在粒子速度上（Unity 会把超出的部分从粒子速度中扣除）
            vx = vx * k; vy = vy * k; vz = vz * k;
            tvx *= k; tvy *= k; tvz *= k;
          }
        }
        const drag = evalMinMax(L.drag, t, r);
        if (drag > 0) {
          let dk = drag;
          if (L.dragBySize) { const s = this.particleSize(i, tmp); dk *= Math.max(s[0], s[1], s[2]); }
          if (L.dragByVelocity) dk *= Math.hypot(vx, vy, vz);
          const f = Math.max(0, 1 - dk * dt);
          vx *= f; vy *= f; vz *= f;
          tvx *= f; tvy *= f; tvz *= f;
        }
      }
      d[o + P.vx] = vx; d[o + P.vy] = vy; d[o + P.vz] = vz;
      // 噪声（位置偏移以速度的形式加入）
      if (N) {
        const r = rand01(seed, 71);
        const amt = evalMinMax(N.positionAmount, t, r);
        if (amt) {
          const sxN = evalMinMax(N.strength, t, r);
          const syN = N.separate ? evalMinMax(N.strengthY, t, r) : sxN;
          const szN = N.separate ? evalMinMax(N.strengthZ, t, r) : sxN;
          const k = amt * (N.damping ? 1 : 1);
          tvx += this.noiseAt(i, 0) * sxN * k; tvy += this.noiseAt(i, 1) * syN * k; tvz += this.noiseAt(i, 2) * szN * k;
        }
      }
      d[o + P.tvx] = tvx; d[o + P.tvy] = tvy; d[o + P.tvz] = tvz;
      d[o + P.px] += tvx * dt; d[o + P.py] += tvy * dt; d[o + P.pz] += tvz * dt;
      // 旋转
      if (R || RS || (N && !isConst(N.rotationAmount, 0))) {
        const flip = d[o + P.flip];
        let wx = 0, wy = 0, wz = 0;
        if (R) {
          const r = rand01(seed, 81);
          if (R.separate) { wx += evalMinMax(R.x, t, r); wy += evalMinMax(R.y, t, r); }
          wz += evalMinMax(R.z, t, r);
        }
        if (RS) {
          const sp = Math.hypot(tvx, tvy, tvz);
          const [a, b] = RS.range;
          const u = b > a ? Math.min(1, Math.max(0, (sp - a) / (b - a))) : 0;
          const r = rand01(seed, 82);
          if (RS.separate) { wx += evalMinMax(RS.x, u, r); wy += evalMinMax(RS.y, u, r); }
          wz += evalMinMax(RS.z, u, r);
        }
        if (N && !isConst(N.rotationAmount, 0)) {
          wz += this.noiseAt(i, 4) * evalMinMax(N.rotationAmount, t, rand01(seed, 83)) * Math.PI;
        }
        d[o + P.rx] += wx * flip * dt; d[o + P.ry] += wy * flip * dt; d[o + P.rz] += wz * flip * dt;
      }
      // 拖尾
      if (this.trails && this.trails[i]) this.updateTrail(this.trails[i], d[o + P.px], d[o + P.py], d[o + P.pz], life);
      // 出生子发射器（持续发射）
      if (birthSubs.length) {
        const pos = [d[o + P.px], d[o + P.py], d[o + P.pz]];
        for (const s of birthSubs) this.birthSub(s, i, pos, dt);
      }
    }
    // 自定义数据（只依赖年龄，渲染前统一计算）
    if (cfg.customData) this.updateCustom();
    // 已死亡粒子残留的拖尾：点逐渐过期
    if (this.deadTrails.length) {
      const now = this.elapsed;
      this.deadTrails = this.deadTrails.filter(tr => {
        const tl = evalMinMax(cfg.trails.lifetime, 1, rand01(tr.seed, 78)) * tr.life;
        while (tr.times.length && now - tr.times[0] > tl) { tr.times.shift(); tr.pts.splice(0, 3); tr.dist.shift(); }
        return tr.times.length > 1;
      });
    }
  }

  /** 给拖尾追加点 / 删除过期点 */
  updateTrail(tr, x, y, z, life) {
    const T = this.cfg.trails;
    const n = tr.times.length;
    const lx = tr.pts[(n - 1) * 3], ly = tr.pts[(n - 1) * 3 + 1], lz = tr.pts[(n - 1) * 3 + 2];
    const seg = Math.hypot(x - lx, y - ly, z - lz);
    if (seg >= T.minVertexDistance) {
      tr.pts.push(x, y, z);
      tr.times.push(this.elapsed);
      tr.dist.push(tr.dist[n - 1] + seg);
    }
    tr.head = [x, y, z];
    const tl = evalMinMax(T.lifetime, 0, 0) * life;
    const now = this.elapsed;
    while (tr.times.length > 1 && now - tr.times[0] > tl) { tr.times.shift(); tr.pts.splice(0, 3); tr.dist.shift(); }
  }

  /** 出生子发射器：每个父粒子按子系统的发射速率持续发射 */
  birthSub(s, i, pos, dt) {
    const sub = s.sim;
    if (!s.state) s.state = new Map();
    const seed = this.seeds[i];
    let st = s.state.get(seed);
    if (!st) {
      if (rand01(seed, 91) >= s.probability) { st = { skip: true }; s.state.set(seed, st); return; }
      st = { acc: 0, fired: sub.cfg.emission.bursts.map(() => 0), t: 0 };
      s.state.set(seed, st);
    }
    if (st.skip) return;
    const em = sub.cfg.emission;
    if (!em.enabled) return;
    const props = this.inheritProps(s, i);
    pos = sub.worldToSimPoint(this.simToWorldPoint(pos));
    const rate = evalMinMax(em.rateOverTime, Math.min(1, st.t / sub.cfg.duration), sub.rng.next());
    st.acc += rate * dt;
    let n = Math.floor(st.acc);
    st.acc -= n;
    while (n-- > 0) sub.emitOne({ pos, ...props });
    em.bursts.forEach((b, k) => {
      if (st.fired[k] < (b.cycles || 1) && b.time + st.fired[k] * b.interval <= st.t + dt) {
        st.fired[k]++;
        const c = Math.round(evalMinMax(b.count, 0, sub.rng.next()));
        for (let j = 0; j < c; j++) sub.emitOne({ pos, ...props }, j, c);
      }
    });
    st.t += dt;
  }

  /** 死亡 / 手动子发射器：在父粒子位置发射一批 */
  fireSub(s, i, pos) {
    if (s.probability < 1 && this.rng.next() >= s.probability) return;
    s.sim.emitAt(s.sim.worldToSimPoint(this.simToWorldPoint(pos)), this.inheritProps(s, i));
  }

  /** 手动触发子发射器（SubEmitterByTime 脚本：对所有存活粒子触发第 index 个子发射器） */
  triggerSub(index) {
    const s = this.subTargets[index];
    if (!s) return;
    const d = this.data;
    for (let i = 0; i < this.count; i++) {
      const o = i * P_STRIDE;
      this.fireSub(s, i, [d[o + P.px], d[o + P.py], d[o + P.pz]]);
    }
  }

  inheritProps(s, i) {
    const out = {};
    const p = s.properties;
    const d = this.data;
    const o = i * P_STRIDE;
    if (p & 1) out.color = this.particleColor(i, [1, 1, 1, 1]);
    if (p & 2) { const sz = this.particleSize(i, [0, 0, 0]); out.size = sz[0]; }
    if (p & 4) out.rotation = d[o + P.rz];
    if (p & 8) out.lifetime = Math.max(1e-3, d[o + P.life] - d[o + P.age]);
    return out;
  }

  updateCustom() {
    const C = this.cfg.customData;
    const d = this.data;
    const c = this.custom;
    const tmp = [0, 0, 0, 0];
    for (let i = 0; i < this.count; i++) {
      const o = i * P_STRIDE;
      const t = Math.min(1, d[o + P.age] / d[o + P.life]);
      const seed = this.seeds[i];
      for (let k = 0; k < 2; k++) {
        const cd = C[k];
        const base = i * 8 + k * 4;
        if (cd.mode === 1) {
          for (let j = 0; j < 4; j++) c[base + j] = cd.comps[j] ? evalMinMax(cd.comps[j], t, rand01(seed, 100 + k * 4 + j)) : 0;
        } else if (cd.mode === 2) {
          evalMinMaxGradient(cd.color, t, rand01(seed, 110 + k), tmp);
          c[base] = tmp[0]; c[base + 1] = tmp[1]; c[base + 2] = tmp[2]; c[base + 3] = tmp[3];
        } else {
          c[base] = c[base + 1] = c[base + 2] = c[base + 3] = 0;
        }
      }
    }
  }

  /**
   * 序列帧：返回帧号（0..帧数-1，可为小数，供帧间混合）与总帧数。
   * @returns {{frame:number, frames:number, tilesX:number, tilesY:number}|null}
   */
  uvFrame(i, out) {
    const U = this.cfg.uv;
    if (!U) return null;
    const d = this.data;
    const o = i * P_STRIDE;
    const seed = this.seeds[i];
    const t = Math.min(1, d[o + P.age] / d[o + P.life]);
    const total = U.tilesX * U.tilesY;
    const perRow = U.animationType === 1;
    const frames = perRow ? U.tilesX : total;
    let f;
    if (U.timeMode === 2) {
      f = d[o + P.age] * U.fps / frames; // 归一化
    } else if (U.timeMode === 1) {
      const sp = Math.hypot(d[o + P.tvx], d[o + P.tvy], d[o + P.tvz]);
      const [a, b] = U.speedRange;
      f = b > a ? Math.min(1, Math.max(0, (sp - a) / (b - a))) : 0;
      f = evalMinMax(U.frameOverTime, f, rand01(seed, 121));
    } else {
      f = evalMinMax(U.frameOverTime, (t * U.cycles) % 1, rand01(seed, 121));
      if (U.cycles > 1 && t >= 1) f = evalMinMax(U.frameOverTime, 1, rand01(seed, 121));
    }
    // startFrame 以帧为单位（Unity 序列化为帧号）
    const start = evalMinMax(U.startFrame, t, rand01(seed, 122));
    let frame = f * frames + start;
    frame = ((frame % frames) + frames) % frames;
    frame = Math.min(frames - 1, Math.floor(frame));
    let row = 0;
    if (perRow) {
      if (U.rowMode === 1) row = Math.floor(rand01(seed, 123) * U.tilesY);
      else if (U.rowMode === 2) row = d[o + P.meshIndex] % U.tilesY;
      else row = Math.min(U.tilesY - 1, U.rowIndex);
      frame += row * U.tilesX;
    }
    out.frame = frame;
    out.tilesX = U.tilesX;
    out.tilesY = U.tilesY;
    return out;
  }
}

/* ------------------------------------------------------------------ */
/* 多个粒子系统组成的特效                                               */
/* ------------------------------------------------------------------ */

/** 固定步长（秒）：保证播放与拖动时间轴得到同样的结果 */
export const FIXED_STEP = 1 / 60;

/**
 * 特效时间线：管理一组 ParticleSim，按固定步长推进，支持跳转（从头重新模拟）。
 */
export class EffectSim {
  /**
   * @param {{sim:ParticleSim, id:string}[]} systems
   * @param {{beforeStep?:(t:number)=>void, afterStep?:(t:number)=>void, onReset?:()=>void, scripts?:object[]}} [opts]
   *   beforeStep / afterStep：每个固定步长前后调用（参数为步长开始时的时间），用于移动发射器、记录拖尾
   */
  constructor(systems, opts = {}) {
    this.systems = systems;
    this.beforeStep = opts.beforeStep || null;
    this.afterStep = opts.afterStep || null;
    this.onReset = opts.onReset || null;
    this.scripts = opts.scripts || []; // SubEmitterByTime：{sim, interval}
    const roots = systems.filter(s => !s.sim.isSubEmitter);
    this.looping = roots.some(s => s.sim.cfg.looping);
    let len = 0;
    for (const s of roots) {
      let l = systemLength(s.sim.cfg);
      // 子发射器的粒子在父粒子死亡后还会存活
      for (const t of s.sim.subTargets) l += maxLifetime(t.sim.cfg) * (t.type === 0 ? 0.5 : 1);
      len = Math.max(len, l);
    }
    this.length = Math.max(0.1, Math.min(len, 60));
    this.time = 0;
    this.acc = 0;
    this.reset();
  }

  reset() {
    for (const s of this.systems) s.sim.reset();
    for (const sc of this.scripts) sc.timer = 0;
    this.time = 0;
    this.acc = 0;
    if (this.onReset) this.onReset();
    // 预热：循环系统先模拟一个周期
    for (const s of this.systems) {
      const c = s.sim.cfg;
      if (c.prewarm && c.looping && !s.sim.isSubEmitter) {
        const n = Math.ceil(c.duration / FIXED_STEP);
        for (let k = 0; k < n; k++) s.sim.step(FIXED_STEP);
        s.sim.elapsed = s.sim.delay; // 预热不计入播放时间
      }
    }
  }

  /** 推进一个固定步长 */
  tick() {
    const h = FIXED_STEP;
    if (this.beforeStep) this.beforeStep(this.time);
    for (const sc of this.scripts) {
      sc.timer += h;
      if (sc.timer >= sc.interval && sc.sim.playing && sc.sim.isAlive()) { sc.timer = 0; sc.sim.triggerSub(0); }
    }
    for (const s of this.systems) s.sim.step(h * s.sim.cfg.simulationSpeed);
    if (this.afterStep) this.afterStep(this.time);
    this.time += h;
  }

  /** 推进 dt 秒（内部按固定步长） */
  advance(dt) {
    this.acc += dt;
    let n = 0;
    while (this.acc >= FIXED_STEP - 1e-9 && n < 600) {
      this.acc -= FIXED_STEP;
      this.tick();
      n++;
    }
    if (n >= 600) this.acc = 0;
  }

  /** 跳到时间 t（从头重新模拟） */
  seek(t) {
    t = Math.max(0, t);
    if (t < this.time - 1e-9) this.reset();
    while (this.time + FIXED_STEP <= t + 1e-9) this.tick();
    this.acc = 0;
  }

  /** 非循环系统全部结束后重新触发（循环播放时用，循环系统保持连续） */
  restartFinished() {
    for (const s of this.systems) {
      const sim = s.sim;
      if (sim.isSubEmitter || sim.cfg.looping) continue;
      const keep = sim.count;
      if (keep) continue;
      sim.reset();
    }
  }

  /** 当前存活粒子总数 */
  particleCount() {
    let n = 0;
    for (const s of this.systems) n += s.sim.count;
    return n;
  }
}

/** Unity 顶点流 ID → 分量数（TEXCOORD 打包用）；位置 / 法线 / 切线 / 颜色不进 TEXCOORD */
export const STREAM_INFO = {
  0: ['position', 0], 1: ['normal', 0], 2: ['tangent', 0], 3: ['color', 0],
  4: ['uv', 2], 5: ['uv2', 2], 6: ['uv3', 2], 7: ['uv4', 2],
  8: ['animBlend', 1], 9: ['animFrame', 1], 10: ['center', 3], 11: ['vertexID', 1],
  12: ['sizeX', 1], 13: ['sizeXY', 2], 14: ['sizeXYZ', 3],
  15: ['rotation', 1], 16: ['rotation3D', 3], 17: ['rotationSpeed', 1], 18: ['rotationSpeed3D', 3],
  19: ['velocity', 3], 20: ['speed', 1], 21: ['ageLifetime', 1], 22: ['invStartLifetime', 1],
  23: ['stableRandom', 1], 24: ['stableRandom', 2], 25: ['stableRandom', 3], 26: ['stableRandom', 4],
  27: ['varyingRandom', 1], 28: ['varyingRandom', 2], 29: ['varyingRandom', 3], 30: ['varyingRandom', 4],
  31: ['custom1', 1], 32: ['custom1', 2], 33: ['custom1', 3], 34: ['custom1', 4],
  35: ['custom2', 1], 36: ['custom2', 2], 37: ['custom2', 3], 38: ['custom2', 4],
  39: ['noiseSum', 1], 40: ['noiseSum', 2], 41: ['noiseSum', 3],
  42: ['noiseImpulse', 1], 43: ['noiseImpulse', 2], 44: ['noiseImpulse', 3],
  45: ['meshIndex', 1], 46: ['particleIndex', 1], 47: ['colorPacked', 1], 48: ['meshAxisOfRotation', 3],
};

/**
 * 按顶点流计算 TEXCOORD 打包方式：每个 TEXCOORD 最多 4 个分量，一个流可以跨两个 TEXCOORD。
 * @param {number[]} streams
 * @returns {{slots:{name:string, comp:number}[][], used:number[]}}
 *   slots[k][c] = 第 k 个 TEXCOORD 的第 c 个分量来自哪个流的哪个分量；used[k] = 该 TEXCOORD 的分量数
 */
export function packStreams(streams) {
  const flat = [];
  for (const id of streams) {
    const info = STREAM_INFO[id];
    if (!info || !info[1]) continue;
    for (let c = 0; c < info[1]; c++) flat.push({ name: info[0], comp: c });
  }
  const slots = [];
  for (let i = 0; i < flat.length; i += 4) slots.push(flat.slice(i, i + 4));
  return { slots, used: slots.map(s => s.length) };
}
