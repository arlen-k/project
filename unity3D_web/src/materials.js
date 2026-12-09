/**
 * Unity 材质 → three.js 材质。
 *
 * 以 Unity 内置 Standard 着色器为准（同时兼容 URP/HDRP 的常见属性名）：
 *   _MainTex/_BaseMap → map（sRGB）       _Color/_BaseColor → color（sRGB→线性）
 *   _EmissionMap + _EmissionColor（仅当关键字 _EMISSION 开启）→ emissiveMap / emissive
 *   _BumpMap → normalMap                  _OcclusionMap → aoMap
 *   _Metallic → metalness                 _Glossiness/_Smoothness → roughness = 1 - 光滑度
 *   _Mode：0 不透明 / 1 镂空(alphaTest=_Cutoff) / 2 渐隐 / 3 透明
 * 粒子类着色器（_TintColor 等）用 MeshBasicMaterial 近似（加色混合）。
 * 贴图在解码时已垂直翻转，所以 flipY=false；FBX 的 UV 与 Unity/OpenGL 约定一致（v 向上）。
 */

import * as THREE from 'three';
import { isNullRef, isParticleMaterial } from './unity.js';

const MAP_KEYS = ['_MainTex', '_BaseMap', '_BaseColorMap', '_MainTexture', '_Albedo', '_Diffuse'];
const COLOR_KEYS = ['_Color', '_BaseColor', '_TintColor', '_MainColor'];

function firstTex(mat, keys) {
  for (const k of keys) {
    const t = mat.textures[k];
    if (t && t.texture && !isNullRef(t.texture) && t.texture.guid) return { slot: k, ...t };
  }
  return null;
}

function firstColor(mat, keys) {
  for (const k of keys) if (mat.colors[k]) return { slot: k, value: mat.colors[k] };
  return null;
}

/** Unity gamma 空间颜色 → three Color（线性） */
function toThreeColor(c, target = new THREE.Color()) {
  // setRGB 的 sRGB→线性转换对 >1 的 HDR 分量同样成立
  return target.setRGB(c.r, c.g, c.b, THREE.SRGBColorSpace);
}

/** Unity 渲染模式（Standard 着色器 _Mode）→ 说明 */
export function renderModeOf(mat) {
  const m = mat.floats._Mode;
  if (m === undefined) {
    if (mat.floats._Surface === 1) return 3; // URP 透明
    if (mat.floats._AlphaClip === 1) return 1;
    return 0;
  }
  return Math.max(0, Math.min(3, Math.round(m)));
}

/** 中性材质（没有可用的 Unity 材质时使用） */
export function neutralMaterial() {
  const m = new THREE.MeshStandardMaterial({ color: 0xb9b4aa, roughness: 0.75, metalness: 0 });
  m.name = '中性材质';
  m.userData.upv = { name: '中性材质', guid: null, neutral: true, hasMap: false, mapLoaded: false, errors: [] };
  return m;
}

/**
 * 创建 three 材质。贴图异步加载，加载完成后自动挂上（返回的 ready Promise 在全部贴图结束后 resolve）。
 *
 * @param {object} mat parseMaterial() 结果
 * @param {object} ctx
 * @param {string} ctx.guid 材质 guid
 * @param {(guid:string)=>Promise<{bitmap:ImageBitmap}>} ctx.loadTexture
 * @param {(guid:string)=>object|undefined} ctx.textureMeta 贴图 .meta 解析结果
 * @param {number} [ctx.anisotropy]
 * @param {()=>void} [ctx.onUpdate] 贴图到位后的回调（用于请求重绘）
 * @returns {{material:THREE.Material, ready:Promise<void>, textureGuids:string[]}}
 */
export function createMaterial(mat, ctx) {
  const particle = isParticleMaterial(mat);
  const mode = renderModeOf(mat);
  const report = {
    name: mat.name,
    guid: ctx.guid,
    shader: mat.shaderName,
    particle,
    mode,
    hasMap: false,
    mapLoaded: false,
    mapGuid: null,
    color: null,
    emissive: null,
    transparent: false,
    alphaTest: 0,
    errors: [],
  };
  let material;
  const colorEntry = firstColor(mat, COLOR_KEYS);
  if (particle) {
    material = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide });
    const tint = mat.colors._TintColor;
    if (tint) {
      // 旧版粒子着色器：颜色 = 2 × TintColor × 贴图
      toThreeColor({ r: tint.r * 2, g: tint.g * 2, b: tint.b * 2 }, material.color);
      material.opacity = Math.min(1, tint.a * 2);
    } else if (colorEntry) {
      toThreeColor(colorEntry.value, material.color);
      material.opacity = colorEntry.value.a;
    }
    material.blending = THREE.AdditiveBlending;
    report.transparent = true;
  } else {
    material = new THREE.MeshStandardMaterial();
    if (colorEntry) toThreeColor(colorEntry.value, material.color);
    const metallic = mat.floats._Metallic;
    const gloss = mat.floats._Glossiness ?? mat.floats._Smoothness;
    material.metalness = Number.isFinite(metallic) ? Math.max(0, Math.min(1, metallic)) : 0;
    material.roughness = Number.isFinite(gloss) ? Math.max(0.04, Math.min(1, 1 - gloss)) : 0.5;
    if (mode === 1) {
      material.alphaTest = Number.isFinite(mat.floats._Cutoff) ? mat.floats._Cutoff : 0.5;
      report.alphaTest = material.alphaTest;
    } else if (mode >= 2) {
      material.transparent = true;
      material.depthWrite = false;
      material.opacity = colorEntry ? colorEntry.value.a : 1;
      report.transparent = true;
    }
    const emissionOn = mat.keywords.includes('_EMISSION') || (!mat.shader || mat.shader.guid !== '0000000000000000f000000000000000') && !!mat.colors._EmissionColor;
    if (emissionOn && mat.colors._EmissionColor) {
      toThreeColor(mat.colors._EmissionColor, material.emissive);
      report.emissive = { ...mat.colors._EmissionColor };
    }
    if (mat.floats._BumpScale !== undefined) material.normalScale.set(mat.floats._BumpScale, mat.floats._BumpScale);
    if (mat.floats._OcclusionStrength !== undefined) material.aoMapIntensity = mat.floats._OcclusionStrength;
  }
  if (mat.floats._Cull === 0) material.side = THREE.DoubleSide;
  material.name = mat.name || '材质';
  report.color = colorEntry ? { ...colorEntry.value } : null;

  // 需要加载的贴图槽
  const jobs = [];
  const mapTex = firstTex(mat, MAP_KEYS);
  if (mapTex) jobs.push({ prop: 'map', tex: mapTex, srgb: true });
  if (!particle) {
    const emissionOn = !!report.emissive;
    const em = firstTex(mat, ['_EmissionMap', '_EmissiveColorMap']);
    if (em && emissionOn) jobs.push({ prop: 'emissiveMap', tex: em, srgb: true });
    const bump = firstTex(mat, ['_BumpMap', '_NormalMap']);
    if (bump) jobs.push({ prop: 'normalMap', tex: bump, srgb: false });
    const ao = firstTex(mat, ['_OcclusionMap']);
    if (ao) jobs.push({ prop: 'aoMap', tex: ao, srgb: false });
  }
  report.hasMap = !!mapTex;
  report.mapGuid = mapTex ? mapTex.texture.guid : null;
  material.userData.upv = report;

  const textureGuids = jobs.map(j => j.tex.texture.guid);
  const ready = Promise.all(jobs.map(async job => {
    const guid = job.tex.texture.guid;
    try {
      const src = await ctx.loadTexture(guid);
      if (material.userData.disposed) return;
      const t = new THREE.Texture(src.bitmap);
      t.flipY = false; // 位图在解码时已翻转
      t.colorSpace = job.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      const meta = ctx.textureMeta ? ctx.textureMeta(guid) : null;
      const wrapOf = (w) => (w === 1 ? THREE.ClampToEdgeWrapping : w === 2 ? THREE.MirroredRepeatWrapping : THREE.RepeatWrapping);
      t.wrapS = wrapOf(meta && meta.wrapU);
      t.wrapT = wrapOf(meta && meta.wrapV);
      if (meta && meta.filterMode === 0) { t.magFilter = THREE.NearestFilter; t.minFilter = THREE.NearestMipmapNearestFilter; }
      t.repeat.set(job.tex.scale.x, job.tex.scale.y);
      t.offset.set(job.tex.offset.x, job.tex.offset.y);
      t.anisotropy = ctx.anisotropy || 4;
      t.channel = 0;
      t.name = guid;
      t.needsUpdate = true;
      material[job.prop] = t;
      material.needsUpdate = true;
      if (job.prop === 'map') report.mapLoaded = true;
      if (ctx.onUpdate) ctx.onUpdate();
    } catch (err) {
      report.errors.push(job.tex.slot + '：' + (err && err.message || err));
    }
  })).then(() => {});
  return { material, ready, textureGuids };
}
