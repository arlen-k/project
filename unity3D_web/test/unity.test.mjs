import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRef, parseInlineMap, parseMeta, parseClipAnimations, parseMaterial, parsePrefab, meshRenderers, effectRenderers,
  isParticleMaterial, parseController, splitDocuments, unquote,
} from '../src/unity.js';

// 以下 YAML 均为按 Unity 序列化格式手写的合成样例
const PREFAB = `%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!1 &100000
GameObject:
  m_ObjectHideFlags: 0
  serializedVersion: 5
  m_Component:
  - component: {fileID: 400000}
  - component: {fileID: 9500000}
  m_Name: Hero Blue
--- !u!1 &100002
GameObject:
  m_Name: HeroMesh
--- !u!4 &400000
Transform:
  m_GameObject: {fileID: 100000}
  m_Father: {fileID: 0}
--- !u!4 &400002
Transform:
  m_GameObject: {fileID: 100002}
  m_Father: {fileID: 400000}
--- !u!95 &9500000
Animator:
  m_GameObject: {fileID: 100000}
  m_Avatar: {fileID: 9000000, guid: 11111111111111111111111111111111, type: 3}
  m_Controller: {fileID: 9100000, guid: 22222222222222222222222222222222, type: 2}
--- !u!137 &13700000
SkinnedMeshRenderer:
  m_GameObject: {fileID: 100002}
  m_Enabled: 1
  m_Materials:
  - {fileID: 2100000, guid: 33333333333333333333333333333333, type: 2}
  - {fileID: 2100000, guid: 44444444444444444444444444444444, type: 2}
  m_Mesh: {fileID: 4300002, guid: 11111111111111111111111111111111, type: 3}
--- !u!198 &19800000
ParticleSystem:
  m_GameObject: {fileID: 100000}
--- !u!199 &19900000
ParticleSystemRenderer:
  m_GameObject: {fileID: 100000}
  m_Materials:
  - {fileID: 2100000, guid: 55555555555555555555555555555555, type: 2}
  m_Mesh: {fileID: 0}
`;

const MAT = `%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!21 &2100000
Material:
  serializedVersion: 6
  m_Name: Hero-Blue
  m_Shader: {fileID: 46, guid: 0000000000000000f000000000000000, type: 0}
  m_ShaderKeywords: _ALPHATEST_ON _EMISSION
  m_CustomRenderQueue: 2450
  m_SavedProperties:
    serializedVersion: 3
    m_TexEnvs:
    - _BumpMap:
        m_Texture: {fileID: 0}
        m_Scale: {x: 1, y: 1}
        m_Offset: {x: 0, y: 0}
    - _EmissionMap:
        m_Texture: {fileID: 2800000, guid: 66666666666666666666666666666666, type: 3}
        m_Scale: {x: 1, y: 1}
        m_Offset: {x: 0, y: 0}
    - _MainTex:
        m_Texture: {fileID: 2800000, guid: 77777777777777777777777777777777, type: 3}
        m_Scale: {x: 2, y: 3}
        m_Offset: {x: 0.5, y: 0}
    m_Floats:
    - _Cutoff: 0.35
    - _Glossiness: 0.2
    - _Metallic: 0
    - _Mode: 1
    m_Colors:
    - _Color: {r: 1, g: 0.5, b: 0.25, a: 1}
    - _EmissionColor: {r: 2.5, g: 0, b: 0, a: 1}
`;

const MAT_V2 = `--- !u!21 &2100000
Material:
  m_Name: Old Particle
  m_Shader: {fileID: 200, guid: 0000000000000000f000000000000000, type: 0}
  m_ShaderKeywords:
  m_SavedProperties:
    serializedVersion: 2
    m_TexEnvs:
      data:
        first:
          name: _MainTex
        second:
          m_Texture: {fileID: 2800000, guid: 88888888888888888888888888888888, type: 3}
          m_Scale: {x: 1, y: 1}
          m_Offset: {x: 0, y: 0}
    m_Floats:
      data:
        first:
          name: _InvFade
        second: 1
    m_Colors:
      data:
        first:
          name: _TintColor
        second: {r: 0.5, g: 0.25, b: 0, a: 0.5}
`;

const ANIM_META = `fileFormatVersion: 2
guid: 99999999999999999999999999999999
ModelImporter:
  serializedVersion: 18
  fileIDToRecycleName:
    100000: Root
    4300002: Hero Mesh
    7400000: Idle
  materials:
    importMaterials: 0
  animations:
    legacyGenerateAnimations: 4
    clipAnimations:
    - serializedVersion: 16
      name: Idle
      takeName: Take 001
      firstFrame: 0
      lastFrame: 40
      wrapMode: 0
      orientationOffsetY: 0
      loopTime: 1
      loopBlend: 0
      curves: []
      events: []
      transformMask:
      - path:
        weight: 1
      - path: Bip/Spine
        weight: 1
      maskType: 0
    - serializedVersion: 16
      name: 'Attack: Heavy'
      takeName: Take 001
      firstFrame: 41
      lastFrame: 70.5
      loopTime: 0
    isReadable: 1
  meshes:
    globalScale: 0.01
    useFileScale: 0
  animationType: 2
`;

test('parseRef / parseInlineMap / unquote', () => {
  assert.deepEqual(parseRef('{fileID: 2100000, guid: ABCDEFabcdef0123456789abcdef0123, type: 2}'), { fileID: '2100000', guid: 'abcdefabcdef0123456789abcdef0123', type: 2 });
  assert.deepEqual(parseRef('{fileID: 0}'), { fileID: '0', guid: null, type: null });
  assert.equal(parseRef('{fileID: -4216859302048453862, guid: 11111111111111111111111111111111, type: 3}').fileID, '-4216859302048453862');
  assert.equal(parseRef('nothing'), null);
  assert.deepEqual(parseInlineMap('{r: 1, g: 0.5, b: 0, a: 1}'), { r: 1, g: 0.5, b: 0, a: 1 });
  assert.equal(unquote("'it''s'"), "it's");
  assert.equal(unquote('"a\\nb"'), 'a\nb');
});

test('splitDocuments', () => {
  const docs = splitDocuments(PREFAB);
  assert.equal(docs.length, 8);
  assert.equal(docs[0].classId, 1);
  assert.equal(docs[0].type, 'GameObject');
  assert.equal(docs[5].fileId, '13700000');
});

test('parsePrefab：渲染器、材质顺序、网格、Animator、粒子', () => {
  const p = parsePrefab(PREFAB);
  assert.equal(p.rootName, 'Hero Blue');
  const mr = meshRenderers(p);
  assert.equal(mr.length, 1);
  assert.equal(mr[0].kind, 'SkinnedMeshRenderer');
  assert.equal(mr[0].goName, 'HeroMesh');
  assert.equal(mr[0].mesh.guid, '11111111111111111111111111111111');
  assert.equal(mr[0].mesh.fileID, '4300002');
  assert.deepEqual(mr[0].materials.map(m => m.guid), ['33333333333333333333333333333333', '44444444444444444444444444444444']);
  assert.equal(p.animators[0].controller.guid, '22222222222222222222222222222222');
  assert.equal(p.animators[0].avatar.guid, '11111111111111111111111111111111');
  assert.equal(p.particleSystems, 1);
  const fx = effectRenderers(p);
  assert.equal(fx.length, 1);
  assert.equal(fx[0].materials[0].guid, '55555555555555555555555555555555');
});

test('parseMaterial v3：贴图槽、平铺、数值、颜色、关键字', () => {
  const m = parseMaterial(MAT);
  assert.equal(m.name, 'Hero-Blue');
  assert.equal(m.shaderName, 'Standard');
  assert.deepEqual(m.keywords, ['_ALPHATEST_ON', '_EMISSION']);
  assert.equal(m.renderQueue, 2450);
  assert.equal(m.textures._MainTex.texture.guid, '77777777777777777777777777777777');
  assert.deepEqual(m.textures._MainTex.scale, { x: 2, y: 3 });
  assert.deepEqual(m.textures._MainTex.offset, { x: 0.5, y: 0 });
  assert.equal(m.textures._BumpMap.texture.fileID, '0');
  assert.equal(m.textures._EmissionMap.texture.guid, '66666666666666666666666666666666');
  assert.equal(m.floats._Mode, 1);
  assert.equal(m.floats._Cutoff, 0.35);
  assert.deepEqual(m.colors._Color, { r: 1, g: 0.5, b: 0.25, a: 1 });
  assert.equal(m.colors._EmissionColor.r, 2.5);
  assert.equal(isParticleMaterial(m), false);
});

test('parseMaterial v2（旧版 first/second 写法）与粒子识别', () => {
  const m = parseMaterial(MAT_V2);
  assert.equal(m.name, 'Old Particle');
  assert.equal(m.textures._MainTex.texture.guid, '88888888888888888888888888888888');
  assert.equal(m.floats._InvFade, 1);
  assert.deepEqual(m.colors._TintColor, { r: 0.5, g: 0.25, b: 0, a: 0.5 });
  assert.equal(isParticleMaterial(m), true);
});

test('parseMeta：ModelImporter 缩放、recycle 名称、clipAnimations', () => {
  const meta = parseMeta(ANIM_META);
  assert.equal(meta.guid, '99999999999999999999999999999999');
  assert.equal(meta.importer, 'ModelImporter');
  assert.equal(meta.model.globalScale, 0.01);
  assert.equal(meta.model.useFileScale, 0);
  assert.equal(meta.model.animationType, 2);
  assert.equal(meta.model.importMaterials, 0);
  assert.equal(meta.recycleNames.get('4300002'), 'Hero Mesh');
  assert.equal(meta.clips.length, 2);
  assert.deepEqual(meta.clips[0], { name: 'Idle', takeName: 'Take 001', firstFrame: 0, lastFrame: 40, loopTime: true, loop: false, wrapMode: 0 });
  assert.equal(meta.clips[1].name, 'Attack: Heavy');
  assert.equal(meta.clips[1].firstFrame, 41);
  assert.equal(meta.clips[1].lastFrame, 70.5);
  assert.equal(meta.clips[1].loopTime, false);
});

test('parseClipAnimations：空列表 / CRLF', () => {
  assert.deepEqual(parseClipAnimations('ModelImporter:\n  animations:\n    clipAnimations: []\n'), []);
  const crlf = ANIM_META.replace(/\n/g, '\r\n');
  assert.equal(parseClipAnimations(crlf).length, 2);
});

test('parseMeta：文件夹与贴图导入设置', () => {
  const f = parseMeta('fileFormatVersion: 2\nguid: abc\nfolderAsset: yes\nDefaultImporter:\n  userData:\n');
  assert.equal(f.folder, true);
  const t = parseMeta('guid: 0123\nTextureImporter:\n  textureType: 1\n  sRGBTexture: 0\n  wrapMode: 1\n  maxTextureSize: 2048\n');
  assert.equal(t.texture.textureType, 1);
  assert.equal(t.texture.sRGBTexture, 0);
  assert.equal(t.texture.wrapU, 1);
  assert.equal(t.texture.maxTextureSize, 2048);
});

test('parseController：状态与 motion 引用', () => {
  const c = parseController(`--- !u!91 &9100000
AnimatorController:
  m_Name: Hero
  m_AnimatorParameters:
  - m_Name: Speed
    m_Type: 1
--- !u!1102 &110200000
AnimatorState:
  m_Name: Idle
  m_Motion: {fileID: 7400000, guid: 99999999999999999999999999999999, type: 3}
`);
  assert.equal(c.name, 'Hero');
  assert.deepEqual(c.params, ['Speed']);
  assert.equal(c.states[0].name, 'Idle');
  assert.equal(c.states[0].motion.guid, '99999999999999999999999999999999');
});
