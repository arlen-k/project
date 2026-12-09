/**
 * 特效材质：Unity 粒子着色器 → three.js ShaderMaterial。
 *
 * - MasterMagicFX 的 UberParticles（Shader Graph，按节点图逐项还原）：
 *     主贴图：uv × _Tiling + 时间 × _ScrollSpeed + _Offset × Custom1.y（_Repeat 时取小数部分）；
 *     _WARP：用 Shader Graph 的 Simple Noise / Gradient Noise 扰动主贴图 UV；
 *     _USEMASK / _USEMASK2：遮罩贴图 R 通道按 smoothstep 溶解，强度 = _MaskIntensity + Custom1.w（Custom2.y）；
 *     _LUT：(贴图×顶点色) 的亮度经 _RemapDark/_RemapWhite 映射后查渐变贴图；
 *     _EDGEFADE：按法线与视线夹角（Fresnel）淡出边缘；_DEPTHFADE 需要场景深度，预览中不做；
 *     亮度 = Custom1.x + 1 + _AddIntensity；透明度 = 贴图 A × 遮罩 × 边缘 × 顶点 A。
 * - 其它粒子 / 无光照着色器：主贴图 × 颜色 × 顶点色（_TintColor 按旧版粒子着色器 ×2）。
 * 混合方式取自材质的 _SrcBlend / _DstBlend / _ZWrite / _Cull（URP 与 Built-in 的属性名都认）。
 *
 * Unity 的 TEXCOORD 打包规则：UV、CustomData 等顶点流按顺序填进 TEXCOORD0..n（每个 4 分量，可以跨两个），
 * 着色器从 UV0.zw / UV1 读 CustomData。这里按渲染器的顶点流列表生成相同的打包代码；
 * 只填了一部分的 TEXCOORD 其余分量为 (0,0,0,1)，完全没有的 TEXCOORD 为 0。
 */

import * as THREE from 'three';
import { packStreams } from './particles.js';
import { isNullRef } from './unity.js';

const BLEND = [
  THREE.ZeroFactor, THREE.OneFactor, THREE.DstColorFactor, THREE.SrcColorFactor, THREE.OneMinusDstColorFactor,
  THREE.SrcAlphaFactor, THREE.OneMinusSrcColorFactor, THREE.DstAlphaFactor, THREE.OneMinusDstAlphaFactor,
  THREE.SrcAlphaSaturateFactor, THREE.OneMinusSrcAlphaFactor,
];

/** 着色器对齐方式代码（GLSL 里的 ALIGN） */
export const ALIGN = { VIEW: 0, WORLD: 1, LOCAL: 2, FACING: 3, VELOCITY: 4, STRETCH: 5, HORIZONTAL: 6, VERTICAL: 7 };

/** 渲染器设置 → 着色器对齐方式 */
export function alignOf(rcfg) {
  switch (rcfg.renderMode) {
    case 1: return ALIGN.STRETCH;
    case 2: return ALIGN.HORIZONTAL;
    case 3: return ALIGN.VERTICAL;
    default: return Math.max(0, Math.min(4, rcfg.alignment | 0));
  }
}

/** 是否是 UberParticles（按着色器文件名，或按它特有的属性组合判断） */
export function isUberMaterial(info, shaderName) {
  if (!info) return false;
  if (shaderName && /uberparticles/i.test(shaderName)) return true;
  return !!info.textures._BaseTexture && info.floats._RemapWhite !== undefined && info.floats._MaskFeather !== undefined;
}

/** 材质的混合 / 深度 / 剔除设置 */
export function blendInfo(info, particleDefault = true) {
  const f = info ? info.floats : {};
  const pick = (...keys) => { for (const k of keys) if (Number.isFinite(f[k])) return f[k]; return undefined; };
  const surface = pick('_Surface', '_BUILTIN_Surface');
  let src = pick('_SrcBlend', '_BUILTIN_SrcBlend');
  let dst = pick('_DstBlend', '_BUILTIN_DstBlend');
  const mode = pick('_Blend', '_BUILTIN_Blend') ?? 0;
  let transparent = surface !== undefined ? surface === 1 : (src !== undefined && dst !== undefined ? !(src === 1 && dst === 0) : particleDefault);
  if (src === undefined || dst === undefined) {
    // 没有混合属性（旧版粒子着色器）：按名字 / 属性猜测，默认加色
    const additive = info && (/add/i.test(info.shaderName) || !!info.colors._TintColor);
    src = 5;
    dst = additive || particleDefault ? (additive ? 1 : 10) : 10;
  }
  const zwrite = pick('_ZWrite', '_BUILTIN_ZWrite');
  const cull = pick('_Cull', '_BUILTIN_CullMode', '_CullMode') ?? 2;
  const queue = info && info.renderQueue >= 0 ? info.renderQueue : (transparent ? 3000 : 2000);
  if (queue >= 2500 && surface === undefined) transparent = true;
  return { transparent, src: src | 0, dst: dst | 0, mode: mode | 0, zwrite: zwrite === undefined ? !transparent : zwrite !== 0, cull: cull | 0, queue };
}

/* ------------------------------------------------------------------ */
/* GLSL                                                                */
/* ------------------------------------------------------------------ */

const EULER = /* glsl */`
// Unity 的欧拉角顺序：先 Z、再 X、最后 Y（R = Ry * Rx * Rz），弧度
mat3 upvEuler(vec3 r) {
  float cx = cos(r.x), sx = sin(r.x), cy = cos(r.y), sy = sin(r.y), cz = cos(r.z), sz = sin(r.z);
  return mat3(
    cy * cz + sy * sx * sz, cx * sz, -sy * cz + cy * sx * sz,
    -cy * sz + sy * sx * cz, cx * cz, sy * sz + cy * sx * cz,
    sy * cx, -sx, cy * cx);
}
`;

const INSTANCE_ATTRS = /* glsl */`
attribute vec3 iPos;
attribute vec3 iSize;
attribute vec3 iRot;
attribute vec4 iColor;
attribute vec3 iVel;
attribute vec4 iUv;
attribute vec4 iC1;
attribute vec4 iC2;
attribute vec4 iExtra;
uniform mat3 uSysRot;
uniform mat3 uVelMat;
uniform vec3 uScale;
uniform float uLengthScale;
uniform float uVelScale;
uniform float uMaxSize;
uniform vec3 uPivot;
`;

const VARYINGS = /* glsl */`
varying vec4 vColor;
varying vec4 vT0;
varying vec4 vT1;
varying vec4 vT2;
varying vec3 vNormalW;
varying vec3 vViewW;
`;

/** 粒子朝向基（R 右、U 上、F 前；与相机基同手性：R = cross(F, U)），按 ALIGN 选择 */
const BASIS = /* glsl */`
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 camF = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  vec3 R = camR;
  vec3 U = camU;
  vec3 F = camF;
#if ALIGN == 1
  R = vec3(-1.0, 0.0, 0.0); U = vec3(0.0, 1.0, 0.0); F = vec3(0.0, 0.0, 1.0);
#elif ALIGN == 2
  R = -normalize(uSysRot[0]); U = normalize(uSysRot[1]); F = normalize(uSysRot[2]);
#elif ALIGN == 3
  F = normalize(center - cameraPosition); R = normalize(cross(F, camU)); U = cross(R, F);
#elif ALIGN == 4
  vec3 vdir = uVelMat * iVel;
  F = length(vdir) > 1e-6 ? normalize(vdir) : camF;
  vec3 up0 = abs(F.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
  R = normalize(cross(F, up0)); U = cross(R, F);
#elif ALIGN == 6
  R = vec3(-1.0, 0.0, 0.0); U = vec3(0.0, 0.0, 1.0); F = vec3(0.0, -1.0, 0.0);
#elif ALIGN == 7
  U = vec3(0.0, 1.0, 0.0); F = vec3(camF.x, 0.0, camF.z);
  F = length(F) > 1e-5 ? normalize(F) : vec3(0.0, 0.0, 1.0); R = cross(F, U);
#endif
`;

/** 顶点流 → GLSL 表达式（实例化粒子可用的全部数据） */
function streamExpr(name, comp, instanced) {
  const c = 'xyzw'[comp];
  if (name === 'uv' || name === 'uv2' || name === 'uv3' || name === 'uv4') return 'uv0.' + c;
  if (!instanced) return '0.0';
  switch (name) {
    case 'animBlend': return '0.0';
    case 'animFrame': return 'iExtra.w';
    case 'center': return comp === 0 ? '-iPos.x' : 'iPos.' + c;
    case 'vertexID': return 'float(gl_VertexID)';
    case 'sizeX': case 'sizeXY': case 'sizeXYZ': return 'iSize.' + c;
    case 'rotation': return 'iRot.z';
    case 'rotation3D': return 'iRot.' + c;
    case 'velocity': return comp === 0 ? '-iVel.x' : 'iVel.' + c;
    case 'speed': return 'length(iVel)';
    case 'ageLifetime': return 'iExtra.y';
    case 'invStartLifetime': return '1.0';
    case 'stableRandom': case 'varyingRandom': return comp === 0 ? 'iExtra.z' : 'fract(iExtra.z * ' + (17.13 + comp * 7.31).toFixed(2) + ')';
    case 'custom1': return 'iC1.' + c;
    case 'custom2': return 'iC2.' + c;
    case 'particleIndex': return 'float(gl_InstanceID)';
    default: return '0.0';
  }
}

/** 生成 vT0..vT2 的赋值代码 */
export function texcoordCode(streams, instanced) {
  const { slots } = packStreams(streams);
  const lines = [];
  for (let k = 0; k < 3; k++) {
    const s = slots[k];
    if (!s || !s.length) { lines.push('  vT' + k + ' = vec4(0.0);'); continue; }
    const comps = [0, 1, 2, 3].map(i => (s[i] ? streamExpr(s[i].name, s[i].comp, instanced) : (i === 3 ? '1.0' : '0.0')));
    lines.push('  vT' + k + ' = vec4(' + comps.join(', ') + ');');
  }
  return lines.join('\n');
}

function vertexShader(kind, streams) {
  const instanced = kind === 'billboard' || kind === 'mesh';
  const tc = texcoordCode(streams, instanced);
  if (kind === 'billboard') {
    return INSTANCE_ATTRS + VARYINGS + EULER + /* glsl */`
void main() {
  vec3 center = (modelMatrix * vec4(iPos, 1.0)).xyz;
  vec3 sc = uScale;
  vec2 uv0 = iUv.xy + uv * iUv.zw;
${BASIS}
  vec3 offs;
  vec3 N;
#if ALIGN == 5
  // 拉伸：贴图 U 轴沿速度方向，U=0 在粒子位置（头部），尾部向后延伸
  vec3 vel = uVelMat * iVel;
  float speed = length(vel);
  vec3 dir = speed > 1e-6 ? vel / speed : camU;
  vec3 toCam = normalize(cameraPosition - center);
  vec3 side = cross(dir, toCam);
  side = length(side) > 1e-6 ? normalize(side) : camR;
  float w = iSize.x * sc.x;
  float len = iSize.y * sc.y * uLengthScale + speed * uVelScale;
  offs = -dir * (uv.x * len) + side * (position.y * w);
  N = toCam;
#else
  mat3 rm = upvEuler(vec3(iRot.x, iRot.y, -iRot.z));
  vec3 l = rm * vec3((position.xy + uPivot.xy) * iSize.xy, uPivot.z * iSize.z);
  l *= sc;
#if ALIGN == 0 || ALIGN == 3 || ALIGN == 7
  // 最大粒子尺寸（占视口高度的比例）
  float dist = max(dot(center - cameraPosition, camF), 1e-4);
  float maxW = uMaxSize * 2.0 * dist / projectionMatrix[1][1];
  float big = max(abs(iSize.x * sc.x), abs(iSize.y * sc.y));
  if (big > maxW && big > 0.0) l *= maxW / big;
#endif
  offs = R * l.x + U * l.y + F * l.z;
  N = -normalize(R * rm[2].x + U * rm[2].y + F * rm[2].z);
#endif
  vec3 wp = center + offs;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  vNormalW = N;
  vViewW = cameraPosition - wp;
  vColor = iColor;
${tc}
}
`;
  }
  if (kind === 'mesh') {
    return INSTANCE_ATTRS + VARYINGS + EULER + /* glsl */`
void main() {
  vec3 center = (modelMatrix * vec4(iPos, 1.0)).xyz;
  vec3 sc = uScale;
  vec2 uv0 = iUv.xy + uv * iUv.zw;
${BASIS}
  mat3 rm = upvEuler(vec3(iRot.x, iRot.y, -iRot.z));
  // 网格顶点（three 坐标）→ Unity 坐标，按粒子大小缩放、旋转，再放进朝向基
  vec3 l = rm * (vec3(-position.x, position.y, position.z) * iSize) * sc;
  vec3 wp = center + R * l.x + U * l.y + F * l.z;
  vec3 nu = rm * (vec3(-normal.x, normal.y, normal.z) / max(abs(iSize), vec3(1e-6)));
  vNormalW = normalize(R * nu.x + U * nu.y + F * nu.z);
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  vViewW = cameraPosition - wp;
  vColor = iColor;
${tc}
}
`;
  }
  // trail / static：普通网格
  return VARYINGS + /* glsl */`
attribute vec4 aColor;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * wp;
  vViewW = cameraPosition - wp.xyz;
#ifdef UPV_TRAIL
  vNormalW = normalize(vViewW);
#else
  vNormalW = normalize(mat3(modelMatrix) * normal);
#endif
  vColor = aColor;
  vec2 uv0 = uv;
${tc}
}
`;
}

const FRAG_COMMON = /* glsl */`
uniform float uTime;
vec4 upvOutput(vec3 c, float a) {
  a = clamp(a, 0.0, 1.0);
#if UPV_BLEND == 1
  c *= a;
#elif UPV_BLEND == 3
  c = mix(vec3(1.0), c, a);
#endif
  return vec4(c, a);
}
`;

const UBER_FRAG = VARYINGS + FRAG_COMMON + /* glsl */`
uniform sampler2D tBase;
uniform vec2 uTiling;
uniform vec2 uOffset;
uniform vec2 uScroll;
uniform bool uRepeat;
uniform sampler2D tMask;
uniform vec2 uMaskTiling;
uniform vec2 uMaskOffset;
uniform vec2 uMaskScroll;
uniform bool uMaskRepeat;
uniform float uMaskFeather;
uniform float uMaskIntensity;
uniform sampler2D tMask2;
uniform vec2 uMask2Tiling;
uniform vec2 uMask2Offset;
uniform vec2 uMask2Scroll;
uniform bool uMask2Repeat;
uniform float uMask2Feather;
uniform float uMask2Intensity;
uniform sampler2D tRamp;
uniform float uRemapDark;
uniform float uRemapWhite;
uniform float uAddIntensity;
uniform float uEdgeMin;
uniform float uEdgeMax;
uniform vec2 uWarpScroll;
uniform float uWarpIntensity;
uniform float uWarpScale;

vec2 upvScroll(vec2 uv, vec2 scroll, vec2 off, vec2 tiling, bool rep) {
  vec2 r = uv * tiling + (uTime * scroll + off);
  return rep ? fract(r) : r;
}
float upvSmooth(float e0, float e1, float x) {
  float d = e1 - e0;
  if (d == 0.0) return x >= e0 ? 1.0 : 0.0;
  float t = clamp((x - e0) / d, 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
float upvMask(sampler2D t, vec2 uv, vec2 scroll, vec2 off, vec2 tiling, bool rep, float feather, float intensity) {
  float r = texture2D(t, upvScroll(uv, scroll, off, tiling, rep)).r;
  float l = mix(-feather, 1.0 + feather, intensity);
  return upvSmooth(l - feather, l + feather, r);
}
// Shader Graph：Simple Noise（3 层值噪声）与 Gradient Noise
float sgRand(vec2 uv) { return fract(sin(dot(uv, vec2(12.9898, 78.233))) * 43758.5453); }
float sgValue(vec2 uv) {
  vec2 i = floor(uv);
  vec2 f = fract(uv);
  f = f * f * (3.0 - 2.0 * f);
  float r0 = sgRand(i), r1 = sgRand(i + vec2(1.0, 0.0)), r2 = sgRand(i + vec2(0.0, 1.0)), r3 = sgRand(i + vec2(1.0, 1.0));
  return mix(mix(r0, r1, f.x), mix(r2, r3, f.x), f.y);
}
float sgSimpleNoise(vec2 uv, float scale) {
  return sgValue(uv * scale) * 0.125 + sgValue(uv * scale / 2.0) * 0.25 + sgValue(uv * scale / 4.0) * 0.5;
}
float hmod(float x, float y) { return x - y * trunc(x / y); }
vec2 sgGradDir(vec2 p) {
  p = vec2(hmod(p.x, 289.0), hmod(p.y, 289.0));
  float x = hmod((34.0 * p.x + 1.0) * p.x, 289.0) + p.y;
  x = hmod((34.0 * x + 1.0) * x, 289.0);
  x = fract(x / 41.0) * 2.0 - 1.0;
  return normalize(vec2(x - floor(x + 0.5), abs(x) - 0.5));
}
float sgGradientNoise(vec2 uv, float scale) {
  vec2 p = uv * scale;
  vec2 ip = floor(p);
  vec2 fp = fract(p);
  float d00 = dot(sgGradDir(ip), fp);
  float d01 = dot(sgGradDir(ip + vec2(0.0, 1.0)), fp - vec2(0.0, 1.0));
  float d10 = dot(sgGradDir(ip + vec2(1.0, 0.0)), fp - vec2(1.0, 0.0));
  float d11 = dot(sgGradDir(ip + vec2(1.0, 1.0)), fp - vec2(1.0, 1.0));
  fp = fp * fp * fp * (fp * (fp * 6.0 - 15.0) + 10.0);
  return mix(mix(d00, d01, fp.y), mix(d10, d11, fp.y), fp.x) + 0.5;
}

void main() {
  vec2 uv0 = vT0.xy;
  vec2 mainUV = upvScroll(uv0, uScroll, uOffset * vT0.w, uTiling, uRepeat);
#ifdef UPV_WARP
  vec2 wuv = uv0 + uTime * uWarpScroll;
  mainUV += (vec2(sgSimpleNoise(wuv, uWarpScale), sgGradientNoise(wuv, uWarpScale)) - 0.5) * uWarpIntensity;
#endif
  vec4 tex = texture2D(tBase, mainUV);
  float a = tex.a;
#ifdef UPV_MASK
  a *= upvMask(tMask, uv0, uMaskScroll, uMaskOffset * vT1.x, uMaskTiling, uMaskRepeat, uMaskFeather, uMaskIntensity + vT1.y);
#endif
#ifdef UPV_MASK2
  a *= upvMask(tMask2, uv0, uMask2Scroll, uMask2Offset * vT1.z, uMask2Tiling, uMask2Repeat, uMask2Feather, uMask2Intensity + vT1.w);
#endif
#ifdef UPV_EDGEFADE
  vec3 n = normalize(vNormalW) * (gl_FrontFacing ? 1.0 : -1.0);
  float ndv = clamp(dot(n, normalize(vViewW)), 0.0, 1.0);
  float ed = uEdgeMax - uEdgeMin;
  a *= clamp(ed != 0.0 ? (ndv - uEdgeMin) / ed : 1.0, 0.0, 1.0);
#endif
  a *= vColor.a;
  float bright = vT0.z + 1.0 + uAddIntensity;
#ifdef UPV_LUT
  float lum = dot(tex.rgb * vColor.rgb, vec3(0.2989, 0.587, 0.114));
  float t = mix(uRemapDark, uRemapWhite, lum);
  vec3 c = texture2D(tRamp, clamp(vec2(1.0 - t, 0.0), vec2(0.01), vec2(0.95))).rgb * bright;
#else
  vec3 c = bright * vColor.rgb * tex.rgb;
#endif
  gl_FragColor = upvOutput(c, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const SIMPLE_FRAG = VARYINGS + FRAG_COMMON + /* glsl */`
uniform sampler2D tMain;
uniform bool uHasMain;
uniform vec4 uColor;
uniform vec4 uMainST;
void main() {
  vec4 t = uHasMain ? texture2D(tMain, vT0.xy * uMainST.xy + uMainST.zw) : vec4(1.0);
  vec4 c = t * uColor * vColor;
  gl_FragColor = upvOutput(c.rgb, c.a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/* ------------------------------------------------------------------ */
/* 材质                                                                */
/* ------------------------------------------------------------------ */

let whiteTex = null;
/** 贴图尚未加载时使用的 1×1 白色贴图（所有特效材质共用，不随材质释放） */
export function whiteTexture() {
  if (!whiteTex) {
    whiteTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    whiteTex.needsUpdate = true;
    whiteTex.name = 'upv-white';
  }
  return whiteTex;
}

const v2 = (c, dx = 0, dy = 0) => new THREE.Vector2(c ? c.r : dx, c ? c.g : dy);

function texRef(info, ...keys) {
  for (const k of keys) {
    const t = info.textures[k];
    if (t && t.texture && !isNullRef(t.texture) && t.texture.guid) return { slot: k, guid: t.texture.guid, scale: t.scale, offset: t.offset };
  }
  return null;
}

/** Unity gamma 空间颜色 → 线性（与 Mathf.GammaToLinearSpace 一致，>1 的 HDR 值同样适用） */
export function gammaToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * 创建特效材质。
 * @param {object|null} info parseMaterial 结果（null 时为默认粒子材质）
 * @param {object} opts
 * @param {'billboard'|'mesh'|'trail'|'static'} opts.kind
 * @param {number} [opts.align] ALIGN 代码（billboard / mesh）
 * @param {number[]} opts.streams 顶点流
 * @param {string} [opts.shaderName] 着色器文件名（用于识别 UberParticles）
 * @param {(guid:string)=>Promise<THREE.Texture>} opts.getTexture 取共享的 three 贴图
 * @returns {{material:THREE.ShaderMaterial, ready:Promise<void>, uber:boolean, blend:object, textureGuids:string[]}}
 */
export function createVfxMaterial(info, opts) {
  const uber = isUberMaterial(info, opts.shaderName);
  const blend = blendInfo(info, true);
  const kind = opts.kind;
  const align = opts.align ?? ALIGN.VIEW;
  const defines = { ALIGN: align, UPV_BLEND: blend.transparent ? blend.mode : 0 };
  if (kind === 'trail') defines.UPV_TRAIL = 1;
  const uniforms = {
    uTime: { value: 0 },
    uSysRot: { value: new THREE.Matrix3() },
    uVelMat: { value: new THREE.Matrix3() },
    uScale: { value: new THREE.Vector3(1, 1, 1) },
    uLengthScale: { value: 2 },
    uVelScale: { value: 0 },
    uMaxSize: { value: 100 },
    uPivot: { value: new THREE.Vector3() },
  };
  const textureJobs = [];
  const fl = info ? info.floats : {};
  const co = info ? info.colors : {};
  const kw = new Set(info ? info.keywords : []);
  const on = k => fl[k] === 1 || kw.has(k);
  if (uber) {
    Object.assign(uniforms, {
      tBase: { value: whiteTexture() }, uTiling: { value: v2(co._Tiling, 1, 1) }, uOffset: { value: v2(co._Offset) }, uScroll: { value: v2(co._ScrollSpeed) },
      uRepeat: { value: fl._Repeat === 1 },
      tMask: { value: whiteTexture() }, uMaskTiling: { value: v2(co._MaskTiling, 1, 1) }, uMaskOffset: { value: v2(co._MaskOffset) }, uMaskScroll: { value: v2(co._MaskScroll) },
      uMaskRepeat: { value: fl._MaskRepeat === 1 }, uMaskFeather: { value: fl._MaskFeather ?? 0.2 }, uMaskIntensity: { value: fl._MaskIntensity ?? 0 },
      tMask2: { value: whiteTexture() }, uMask2Tiling: { value: v2(co._MaskTiling2, 1, 1) }, uMask2Offset: { value: v2(co._MaskOffset2) }, uMask2Scroll: { value: v2(co._MaskScroll2) },
      uMask2Repeat: { value: fl._MaskRepeat2 === 1 }, uMask2Feather: { value: fl._MaskFeather2 ?? 0.2 }, uMask2Intensity: { value: fl._MaskIntensity2 ?? 0 },
      tRamp: { value: whiteTexture() }, uRemapDark: { value: fl._RemapDark ?? 0 }, uRemapWhite: { value: fl._RemapWhite ?? 1 },
      uAddIntensity: { value: fl._AddIntensity ?? 0 }, uEdgeMin: { value: fl._EdgeFadeMin ?? 1 }, uEdgeMax: { value: fl._EdgeFadeMax ?? 0.6 },
      uWarpScroll: { value: v2(co._WarpScroll) }, uWarpIntensity: { value: fl._WarpIntensity ?? 0 }, uWarpScale: { value: fl._WarpScale ?? 1 },
    });
    if (on('_USEMASK')) defines.UPV_MASK = 1;
    if (on('_USEMASK2')) defines.UPV_MASK2 = 1;
    if (on('_LUT')) defines.UPV_LUT = 1;
    if (on('_EDGEFADE')) defines.UPV_EDGEFADE = 1;
    if (on('_WARP')) defines.UPV_WARP = 1;
    const base = texRef(info, '_BaseTexture');
    if (base) textureJobs.push(['tBase', base]);
    const m1 = texRef(info, '_MaskTexture');
    if (m1 && defines.UPV_MASK) textureJobs.push(['tMask', m1]);
    const m2 = texRef(info, '_MaskTexture2');
    if (m2 && defines.UPV_MASK2) textureJobs.push(['tMask2', m2]);
    const ramp = texRef(info, '_RampTexture');
    if (ramp && defines.UPV_LUT) textureJobs.push(['tRamp', ramp]);
  } else {
    const main = info ? texRef(info, '_MainTex', '_BaseMap', '_BaseTexture', '_Texture', '_BaseColorMap') : null;
    let c = { r: 1, g: 1, b: 1, a: 1 };
    let k = 1;
    if (info) {
      if (co._TintColor) { c = co._TintColor; k = 2; } else c = co._BaseColor || co._Color || c;
    }
    uniforms.tMain = { value: whiteTexture() };
    uniforms.uHasMain = { value: false };
    uniforms.uColor = { value: new THREE.Vector4(gammaToLinear(c.r * k), gammaToLinear(c.g * k), gammaToLinear(c.b * k), Math.min(1, c.a * k)) };
    uniforms.uMainST = { value: new THREE.Vector4(main ? main.scale.x : 1, main ? main.scale.y : 1, main ? main.offset.x : 0, main ? main.offset.y : 0) };
    if (main) textureJobs.push(['tMain', main]);
  }
  const material = new THREE.ShaderMaterial({
    name: (info && info.name) || '默认粒子材质',
    uniforms,
    defines,
    vertexShader: vertexShader(kind, opts.streams || [0, 1, 3, 4]),
    fragmentShader: uber ? UBER_FRAG : SIMPLE_FRAG,
    transparent: blend.transparent,
    depthWrite: blend.zwrite,
    depthTest: true,
    toneMapped: false,
  });
  if (blend.transparent) {
    material.blending = THREE.CustomBlending;
    material.blendSrc = BLEND[blend.src] ?? THREE.SrcAlphaFactor;
    material.blendDst = BLEND[blend.dst] ?? THREE.OneMinusSrcAlphaFactor;
    // alpha 通道：加色不增加覆盖度，其余按“预乘”规则累积
    material.blendSrcAlpha = blend.dst === 1 ? THREE.ZeroFactor : THREE.OneFactor;
    material.blendDstAlpha = blend.dst === 1 ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor;
  } else {
    material.blending = THREE.NoBlending;
  }
  // 面向相机的粒子总是双面；Local / World 对齐的面片与网格按材质的剔除设置
  const camFacing = kind === 'billboard' && align !== ALIGN.LOCAL && align !== ALIGN.WORLD && align !== ALIGN.HORIZONTAL;
  material.side = camFacing || kind === 'trail' ? THREE.DoubleSide : blend.cull === 0 ? THREE.DoubleSide : blend.cull === 1 ? THREE.BackSide : THREE.FrontSide;
  material.userData.upvVfx = { uber, blend, name: material.name, keywords: Object.keys(defines).filter(k => k.startsWith('UPV_') && k !== 'UPV_BLEND') };
  const textureGuids = textureJobs.map(j => j[1].guid);
  const ready = Promise.all(textureJobs.map(async ([u, ref]) => {
    try {
      const t = await opts.getTexture(ref.guid);
      if (material.userData.disposed || !t) return;
      uniforms[u].value = t;
      if (u === 'tMain') uniforms.uHasMain.value = true;
    } catch (err) {
      (material.userData.upvVfx.errors ||= []).push(ref.slot + '：' + ((err && err.message) || err));
    }
  })).then(() => {});
  return { material, ready, uber, blend, textureGuids };
}
