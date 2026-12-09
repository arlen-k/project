/**
 * FBX 轻量扫描（fbxscan.js）、按骨骼匹配动画（analyze.js）、Unity .anim 摘要（animclip.js）的测试。全部是合成数据。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { scanFbx, scanFbxBlob, fbxRole, skeletonMatch } from '../src/fbxscan.js';
import { buildModelGroups, fbxToScan, animCounterpart } from '../src/analyze.js';
import { parseAnimClipSummary } from '../src/animclip.js';
import { concat } from './helpers.mjs';

const te = new TextEncoder();

/* ---------------- 合成二进制 FBX（7.4，32 位节点头） ---------------- */

function sProp(s) {
  const b = typeof s === 'string' ? te.encode(s) : s;
  const out = new Uint8Array(5 + b.length);
  out[0] = 0x53;
  new DataView(out.buffer).setUint32(1, b.length, true);
  out.set(b, 5);
  return out;
}
function iProp(n) { const o = new Uint8Array(5); o[0] = 0x49; new DataView(o.buffer).setInt32(1, n, true); return o; }
function lProp(n) { const o = new Uint8Array(9); o[0] = 0x4c; new DataView(o.buffer).setBigInt64(1, BigInt(n), true); return o; }

/** 节点记录：结束偏移（扫描器不使用，写 0）、属性数、属性长度、名字，子节点后跟 13 字节空记录 */
function node(name, props = [], children = []) {
  const p = concat(props);
  const head = new Uint8Array(13 + name.length);
  const dv = new DataView(head.buffer);
  dv.setUint32(4, props.length, true);
  dv.setUint32(8, p.length, true);
  head[12] = name.length;
  head.set(te.encode(name), 13);
  return concat([head, p, ...children, children.length ? new Uint8Array(13) : new Uint8Array(0)]);
}
/** 对象名："名字\x00\x01类名" */
function objName(name, cls) { return concat([te.encode(name), new Uint8Array([0, 1]), te.encode(cls)]); }

/**
 * @param {{defs:Object<string,number>, models:[string,string][], pad?:number, geometryFirst?:number}} o
 */
function binaryFbx({ defs, models, pad = 0, geometryFirst = 0 }) {
  const magic = new Uint8Array(27);
  magic.set(te.encode('Kaydara FBX Binary  \0'), 0);
  magic[21] = 0x1a;
  new DataView(magic.buffer).setUint32(23, 7400, true);
  const definitions = node('Definitions', [], Object.entries(defs).map(([type, n]) => node('ObjectType', [sProp(type)], [node('Count', [iProp(n)])])));
  const objs = [];
  if (geometryFirst) objs.push(node('Geometry', [lProp(1), sProp(objName('Body', 'Geometry')), sProp('Mesh')], [node('Vertices', [new Uint8Array(geometryFirst)])]));
  models.forEach(([name, type], i) => objs.push(node('Model', [lProp(100 + i), sProp(objName(name, 'Model')), sProp(type)])));
  // 动画曲线：用一大块填充模拟（扫描器只看 Definitions 与 Model）
  if (pad) objs.push(node('AnimationCurve', [lProp(9), sProp(objName('', 'AnimCurve')), sProp('')], [node('KeyValueFloat', [new Uint8Array(pad)])]));
  return concat([magic, definitions, node('Objects', [], objs), new Uint8Array(160)]);
}

const SKELETON = ['root', 'pelvis', 'spine_01', 'spine_02', 'thigh_l', 'thigh_r', 'calf_l', 'calf_r', 'ik_foot_root'];

test('scanFbx：二进制 FBX 的对象统计、节点名与类型、用途分类', () => {
  const anim = binaryFbx({
    defs: { Model: SKELETON.length, AnimationStack: 1, AnimationCurve: 30 },
    models: SKELETON.map(n => [n, 'LimbNode']),
  });
  const s = scanFbx(anim);
  assert.equal(s.format, 'binary');
  assert.equal(s.version, 7400);
  assert.deepEqual(s.counts, { Model: 9, AnimationStack: 1, AnimationCurve: 30 });
  assert.deepEqual(s.bones, SKELETON);
  assert.equal(s.geometry, 0);
  assert.equal(s.animated, true);
  assert.equal(fbxRole(s), 'anim');

  const mesh = binaryFbx({
    defs: { Model: 3, Geometry: 1, Deformer: 2 },
    models: [['Body', 'Mesh'], ['root', 'LimbNode'], ['pelvis', 'LimbNode']],
  });
  const m = scanFbx(mesh);
  assert.deepEqual(m.nodes, [{ name: 'Body', type: 'Mesh' }, { name: 'root', type: 'LimbNode' }, { name: 'pelvis', type: 'LimbNode' }]);
  assert.deepEqual(m.bones, ['root', 'pelvis']);
  assert.equal(m.geometry, 1);
  assert.equal(m.deformer, 2);
  assert.equal(fbxRole(m), 'mesh');

  // 只有骨骼、没有动画：不算动画文件
  assert.equal(fbxRole(scanFbx(binaryFbx({ defs: { Model: 2 }, models: [['a', 'LimbNode'], ['b', 'LimbNode']] }))), 'other');
  assert.equal(fbxRole(scanFbx(new Uint8Array(10))), 'other');
});

test('scanFbx：非 ASCII 节点名（UTF-8）', () => {
  const s = scanFbx(binaryFbx({ defs: { Model: 2, AnimationStack: 1, AnimationCurve: 1 }, models: [['骨盆', 'LimbNode'], ['脊椎 01', 'LimbNode']] }));
  assert.deepEqual(s.bones, ['骨盆', '脊椎 01']);
});

test('scanFbxBlob：动作文件只读开头；含网格或节点没读全时读整个文件，结果与完整扫描一致', async () => {
  const anim = binaryFbx({ defs: { Model: 9, AnimationStack: 1, AnimationCurve: 30 }, models: SKELETON.map(n => [n, 'LimbNode']), pad: 600 * 1024 });
  const meshFirst = binaryFbx({ defs: { Model: 2, Geometry: 1, Deformer: 1 }, models: [['Body', 'Mesh'], ['root', 'LimbNode']], geometryFirst: 400 * 1024 });
  for (const bytes of [anim, meshFirst]) {
    const viaBlob = await scanFbxBlob(new Blob([bytes]));
    assert.deepEqual(viaBlob, scanFbx(bytes));
  }
  // 几何体排在 Model 前面且超过 256 KB：必须读整个文件才能拿到节点名
  assert.deepEqual((await scanFbxBlob(new Blob([meshFirst]))).bones, ['root']);
});

/* ---------------- ASCII FBX ---------------- */

function ascii7({ models, defs }) {
  return [
    '; FBX 7.4.0 project file',
    'FBXHeaderExtension:  {',
    '\tFBXVersion: 7400',
    '}',
    'Definitions:  {',
    ...Object.entries(defs).map(([t, n]) => `\tObjectType: "${t}" {\n\t\tCount: ${n}\n\t}`),
    '}',
    'Objects:  {',
    ...models.map(([name, type], i) => `\tModel: ${2000 + i}, "Model::${name}", "${type}" {\n\t\tVersion: 232\n\t}`),
    '}',
    'Connections:  {',
    '}',
  ].join('\n');
}

/** 合成 FBX 6.1：节点（可带 Properties60 填充）+ Takes（每个节点 T.X 一条曲线） */
function ascii6({ models, keys = 3, defs = null, propsPad = 0 }) {
  const K = 1539538600;
  const keyList = Array.from({ length: keys }, (_, i) => `${i * K},${i * 1.5},L`).join(',');
  const d = defs || { Model: models.length };
  return [
    '; FBX 6.1.0 project file',
    'FBXHeaderExtension:  {',
    '\tFBXHeaderVersion: 1003',
    '\tFBXVersion: 6100',
    '}',
    'Definitions:  {',
    ...Object.entries(d).map(([t, n]) => `\tObjectType: "${t}" {\n\t\tCount: ${n}\n\t}`),
    '}',
    'Objects:  {',
    ...models.map(([name, type]) => `\tModel: "Model::${name}", "${type}" {\n\t\tVersion: 232\n\t\tProperties60:  {\n${'\t\t\tProperty: "Pad", "double", "",0\n'.repeat(propsPad)}\t\t}\n\t}`),
    '}',
    'Connections:  {',
    ...models.map(([name]) => `\tConnect: "OO", "Model::${name}", "Model::Scene"`),
    '}',
    'Takes:  {',
    '\tTake: "Take 001" {',
    ...models.map(([name]) => `\t\tModel: "Model::${name}" {\n\t\t\tChannel: "Transform" {\n\t\t\t\tChannel: "T" {\n\t\t\t\t\tChannel: "X" {\n\t\t\t\t\t\tKeyCount: ${keys}\n\t\t\t\t\t\tKey: ${keyList}\n\t\t\t\t\t}\n\t\t\t\t}\n\t\t\t}\n\t\t}`),
    '\t}',
    '}',
  ].join('\n');
}

test('scanFbx：ASCII 7.x 与 6.x', () => {
  const s7 = scanFbx(te.encode(ascii7({ defs: { Model: 3, Geometry: 1, AnimationStack: 1, AnimationCurve: 4 }, models: [['Body', 'Mesh'], ['Hips', 'LimbNode'], ['Spine', 'LimbNode']] })));
  assert.equal(s7.format, 'ascii');
  assert.equal(s7.version, 7400);
  assert.deepEqual(s7.bones, ['Hips', 'Spine']);
  assert.equal(s7.geometry, 1);
  assert.equal(s7.animated, true);

  // 6.x：网格是 Mesh 类型的 Model；动画在 Takes 段
  const bones = [['Bip01', 'Root'], ['Bip01 Pelvis', 'LimbNode'], ['Bip01 Spine', 'LimbNode'], ['Dummy01', 'Null']];
  const a6 = scanFbx(te.encode(ascii6({ models: bones })));
  assert.equal(a6.version, 6100);
  assert.deepEqual(a6.bones, ['Bip01', 'Bip01 Pelvis', 'Bip01 Spine', 'Dummy01']);
  assert.equal(a6.animated, true);
  assert.equal(fbxRole(a6), 'anim');
  assert.equal(scanFbx(te.encode(ascii6({ models: bones, keys: 1 }))).animated, false);
  const m6 = scanFbx(te.encode(ascii6({ models: [['Body', 'Mesh'], ...bones], keys: 1, defs: { Model: 5, Deformer: 3, Material: 1 } })));
  assert.equal(m6.geometry, 1);
  assert.equal(m6.deformer, 3);
  assert.equal(fbxRole(m6), 'mesh');
});

test('scanFbxBlob：大的 ASCII 6.x 动作文件只读到 Connections，同一骨架签名只完整扫描一次', async () => {
  const bones = SKELETON.map(n => [n, 'LimbNode']);
  const text = ascii6({ models: bones, keys: 4000, propsPad: 2000 }); // 对象段与 Takes 段都超过 256 KB
  assert.ok(text.length > 1024 * 1024);
  const full = scanFbx(te.encode(text));
  assert.deepEqual(await scanFbxBlob(new Blob([text])), full);

  const shared = new Map();
  const a = await scanFbxBlob(new Blob([text]), shared);
  const b = await scanFbxBlob(new Blob([text + '\n; 另一个文件']), shared);
  assert.deepEqual(a, full);
  assert.equal(a, b); // 同一签名：复用同一个结果
  assert.equal(shared.size, 1);
  const other = ascii6({ models: [['Other', 'LimbNode'], ...bones], keys: 4000, propsPad: 2000 });
  const c = await scanFbxBlob(new Blob([other]), shared);
  assert.notEqual(c, a);
  assert.deepEqual(c.bones, ['Other', ...SKELETON]);
  assert.equal(shared.size, 2);
});

test('skeletonMatch：共同骨骼数 / 较小一方的骨骼数', () => {
  assert.deepEqual(skeletonMatch(['a', 'b', 'c', 'x'], ['a', 'b', 'c']), { score: 1, common: 3 });
  assert.deepEqual(skeletonMatch(new Set(['a', 'b']), new Set(['a', 'c', 'd', 'e'])), { score: 0.5, common: 1 });
  assert.deepEqual(skeletonMatch([], ['a']), { score: 0, common: 0 });
});

/* ---------------- 按骨骼名归类动画 ---------------- */

const mk = (guid, path, kind, extra = {}) => {
  const parts = path.split('/');
  const name = parts.pop();
  return { guid, path, name, dir: parts.join('/'), ext: name.split('.').pop().toLowerCase(), kind, isAnimFbx: kind === 'model' && name.includes('@'), ...extra };
};
const scan = (bones, o = {}) => ({ format: 'binary', version: 7400, counts: {}, geometry: 0, deformer: 0, animated: true, nodes: [], bones, ...o });
const skinnedRenderer = (guid) => ({ classId: 137, mesh: { fileID: '4300000', guid }, materials: [] });

test('analyze：没有 @ 命名的动作文件按骨骼名挂到同骨架的模型上', () => {
  const assets = [
    mk('hero', 'Assets/Pack/Model/Hero.FBX', 'model'),
    mk('prop', 'Assets/Pack/Model/Crate.FBX', 'model'),
    mk('idle', 'Assets/Pack/Animation/FBX/01_Idle/Idle.fbx', 'model'),
    mk('walk', 'Assets/Pack/Animation/FBX/02_Walk/Walk.fbx', 'model'),
    mk('weapon', 'Assets/Pack/Animation/FBX/03_Attack/Attack.fbx', 'model'), // 动作文件里顺带导出了武器网格（不蒙皮）
    mk('alien', 'Assets/Pack/Animation/FBX/Alien_Dance.fbx', 'model'), // 别的骨架
    mk('named', 'Assets/Pack/Model/Hero@Jump.FBX', 'model'), // 按名字归类，不需要扫描
    mk('pf', 'Assets/Pack/Prefabs/Hero.prefab', 'prefab'),
  ];
  const prefabInfos = new Map([['pf', { renderers: [skinnedRenderer('hero')], animators: [], instances: [], particleSystems: 0 }]]);
  const scans = new Map([
    ['hero', scan(SKELETON, { geometry: 2, deformer: 9, animated: false })],
    ['prop', scan([], { geometry: 1, animated: false })],
    ['idle', scan(SKELETON)],
    ['walk', scan([...SKELETON, 'ik_hand_gun'])],
    ['weapon', scan(SKELETON, { geometry: 1 })],
    ['alien', scan(['Hips', 'Spine', 'Head', 'LeftArm'])],
  ]);
  assert.deepEqual(fbxToScan(assets).map(a => a.guid), ['hero', 'prop', 'idle', 'walk', 'weapon', 'alien']);
  const groups = buildModelGroups(assets, prefabInfos, scans);
  assert.equal(groups.length, 1);
  const g = groups[0];
  assert.equal(g.base.guid, 'hero');
  assert.deepEqual(g.clips.map(c => c.guid), ['weapon', 'named', 'idle', 'walk']); // 按文件名排序：Attack、Hero@Jump、Idle、Walk
  assert.equal(g.clipSource.get('named'), 'name');
  assert.equal(g.clipSource.get('idle'), 'skeleton');
  assert.equal(g.clipSource.get('weapon'), 'skeleton');
  // 没有扫描结果时保持原来的行为（只按名字归类）
  assert.deepEqual(buildModelGroups(assets, prefabInfos).find(x => x.base.guid === 'hero').clips.map(c => c.guid), ['named']);
});

test('analyze：多个模型骨架都匹配时选共同骨骼最多、被预制体使用、路径最近的', () => {
  const full = [...SKELETON, 'head', 'hand_l', 'hand_r'];
  const assets = [
    mk('body', 'Assets/C/Models/Parts/Body.fbx', 'model'), // 部件：骨骼较少
    mk('girl', 'Assets/C/Models/Girl.fbx', 'model'),
    mk('girl2', 'Assets/C/Models/Girl_Alt.fbx', 'model'), // 骨架相同但没有预制体使用
    mk('far', 'Assets/Other/Girl_Copy.fbx', 'model'),
    mk('a1', 'Assets/C/Animations/Run.fbx', 'model'),
    mk('pf1', 'Assets/C/Prefabs/Girl.prefab', 'prefab'),
    mk('pf2', 'Assets/C/Prefabs/Body.prefab', 'prefab'),
  ];
  const prefabInfos = new Map([
    ['pf1', { renderers: [skinnedRenderer('girl')], animators: [], instances: [], particleSystems: 0 }],
    ['pf2', { renderers: [skinnedRenderer('body')], animators: [], instances: [], particleSystems: 0 }],
  ]);
  const skinned = (bones) => scan(bones, { geometry: 1, deformer: 5, animated: false });
  const scans = new Map([
    ['body', skinned(SKELETON)],
    ['girl', skinned(full)],
    ['girl2', skinned(full)],
    ['far', skinned(full)],
    ['a1', scan(full)],
  ]);
  const groups = buildModelGroups(assets, prefabInfos, scans);
  const owner = groups.find(g => g.clips.some(c => c.guid === 'a1'));
  assert.equal(owner.base.guid, 'girl');
});

test('analyze：带蒙皮、自带动画、没被预制体使用的 FBX 只在骨架几乎一致时算作动作文件', () => {
  const assets = [
    mk('char', 'Assets/M/Character.fbx', 'model'),
    mk('withSkin', 'Assets/M/Anims/Idle_WithSkin.fbx', 'model'),
    mk('otherSkin', 'Assets/M/Anims/Other.fbx', 'model'),
    mk('pf', 'Assets/M/Character.prefab', 'prefab'),
  ];
  const prefabInfos = new Map([['pf', { renderers: [skinnedRenderer('char')], animators: [], instances: [], particleSystems: 0 }]]);
  const scans = new Map([
    ['char', scan(SKELETON, { geometry: 1, deformer: 9, animated: false })],
    ['withSkin', scan(SKELETON, { geometry: 1, deformer: 9 })],
    ['otherSkin', scan([...SKELETON.slice(0, 6), 'x1', 'x2', 'x3'], { geometry: 1, deformer: 9 })], // 6/9 ≈ 67%
  ]);
  const g = buildModelGroups(assets, prefabInfos, scans).find(x => x.base.guid === 'char');
  assert.deepEqual(g.clips.map(c => c.guid), ['withSkin']);
});

test('animCounterpart：.anim 对应同名、目录结构最相近的 FBX 动作', () => {
  const fbx = [
    mk('x1', 'Assets/P/Animation/FBX/01_Idle/Idle.fbx', 'model'),
    mk('x2', 'Assets/P/Animation/FBX/09_Other/Idle.fbx', 'model'),
    mk('x3', 'Assets/P/Animation/FBX/01_Idle/Idle_Combat.fbx', 'model'),
    mk('x4', 'Assets/P/Animation/FBX/Hero@Run.fbx', 'model'),
  ];
  assert.equal(animCounterpart(mk('a', 'Assets/P/Animation/Humanoid/01_Idle/Idle.anim', 'anim'), fbx).guid, 'x1');
  assert.equal(animCounterpart(mk('b', 'Assets/P/Animation/Humanoid/Run.anim', 'anim'), fbx).guid, 'x4');
  assert.equal(animCounterpart(mk('c', 'Assets/P/Animation/Humanoid/Jump.anim', 'anim'), fbx), null);
});

/* ---------------- Unity .anim ---------------- */

function animYaml({ rotation = [], floats = [], loop = 1, stop = 1.5 }) {
  const curve = (extra) => `  - curve:\n      serializedVersion: 2\n      m_Curve:\n      - serializedVersion: 3\n        time: 0\n        value: 0\n${extra}`;
  return [
    '%YAML 1.1',
    '--- !u!74 &7400000',
    'AnimationClip:',
    '  m_Name: Test_Clip',
    '  m_Legacy: 0',
    '  m_Compressed: 0',
    '  m_RotationCurves:' + (rotation.length ? '' : ' []'),
    ...rotation.map(p => curve(`    path: ${p}\n`)),
    '  m_CompressedRotationCurves: []',
    '  m_PositionCurves: []',
    '  m_FloatCurves:' + (floats.length ? '' : ' []'),
    ...floats.map(a => curve(`    attribute: ${a}\n    path: \n    classID: 95\n`)),
    '  m_PPtrCurves: []',
    '  m_SampleRate: 60',
    '  m_AnimationClipSettings:',
    '    m_StartTime: 0',
    `    m_StopTime: ${stop}`,
    `    m_LoopTime: ${loop}`,
    '  m_EditorCurves: []',
  ].join('\n');
}

test('parseAnimClipSummary：Humanoid 肌肉曲线与 Generic 变换曲线', () => {
  const hum = parseAnimClipSummary(animYaml({
    rotation: ['root/pelvis/hand_r/weapon_r'],
    floats: ['RootT.x', 'Spine Front-Back', 'LeftHand.Index.1 Stretched', 'Left Forearm Stretch', 'MyCustomFloat'],
  }));
  assert.equal(hum.name, 'Test_Clip');
  assert.equal(hum.humanoid, true);
  assert.equal(hum.humanCurves, 4);
  assert.equal(hum.curves.float, 5);
  assert.equal(hum.transformCurves, 1);
  assert.deepEqual(hum.paths, ['root/pelvis/hand_r/weapon_r']);
  assert.equal(hum.sampleRate, 60);
  assert.equal(hum.duration, 1.5);
  assert.equal(hum.loop, true);

  const gen = parseAnimClipSummary(animYaml({ rotation: ['Hips', 'Hips/Spine'], loop: 0, stop: 2 }));
  assert.equal(gen.humanoid, false);
  assert.equal(gen.transformCurves, 2);
  assert.deepEqual(gen.paths, ['Hips', 'Hips/Spine']);
  assert.equal(gen.loop, false);
  assert.equal(gen.duration, 2);
  assert.equal(parseAnimClipSummary('').humanoid, false);
});
