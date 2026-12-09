import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYaml, parseUnityDocuments, scalar, parseFlow } from '../src/unityyaml.js';
import { buildPrefabTree, setPropertyPath, nestedFileId, nestedPrefabGuids, activeInHierarchy, nodePath } from '../src/prefabtree.js';
import {
  parseCurve, evalCurve, parseMinMax, evalMinMax, maxOfMinMax, parseGradient, evalGradient, parseMinMaxGradient, evalMinMaxGradient,
  eulerZXY, parseParticleSystem, parseRenderer, ParticleSim, EffectSim, PF, P_STRIDE, systemLength, packStreams, FIXED_STEP,
} from '../src/particles.js';

// 以下 YAML 均为按 Unity 序列化格式手写的合成样例

/* ------------------------------------------------------------------ */
/* unityyaml                                                           */
/* ------------------------------------------------------------------ */

test('scalar：数字 / 长 fileID / 十六进制串 / guid / Infinity', () => {
  assert.equal(scalar('0.5'), 0.5);
  assert.equal(scalar('-3'), -3);
  assert.equal(scalar('1e-3'), 0.001);
  assert.equal(scalar('-4974468161004867859'), '-4974468161004867859'); // 超出 2^53 的 fileID
  assert.equal(scalar('000103042226'), '000103042226'); // m_VertexStreams
  assert.equal(scalar('0000000000000000e000000000000000'), '0000000000000000e000000000000000'); // 形似科学计数法的内置 guid
  assert.equal(scalar('Infinity'), Infinity);
  assert.equal(scalar('-Infinity'), -Infinity);
  assert.equal(scalar("'a ''b'''"), "a 'b'");
  assert.equal(scalar('"x\\ty"'), 'x\ty');
  assert.equal(scalar('Mat_Wave'), 'Mat_Wave');
});

test('parseFlow：嵌套行内映射与序列', () => {
  assert.deepEqual(parseFlow('{fileID: 2100000, guid: 9ac0a1b2c3d4e5f60718293a4b5c6d7e, type: 2}'), { fileID: 2100000, guid: '9ac0a1b2c3d4e5f60718293a4b5c6d7e', type: 2 });
  assert.deepEqual(parseFlow('{first: {fileID: 1}, second: [1, 2, {x: 3}]}'), { first: { fileID: 1 }, second: [1, 2, { x: 3 }] });
  assert.deepEqual(parseFlow('[]'), []);
  assert.deepEqual(parseFlow("{name: 'a, b', v: 1}"), { name: 'a, b', v: 1 });
});

test('parseYaml：块映射、Unity 风格列表（与父键同缩进）、列表项映射、折行标量', () => {
  const y = parseYaml(`ParticleSystem:
  lengthInSec: 1
  startDelay:
    serializedVersion: 2
    minMaxState: 0
    scalar: 0.25
  m_Bursts:
  - serializedVersion: 2
    time: 0
    countCurve:
      minMaxState: 0
      scalar: 30
  - serializedVersion: 2
    time: 0.5
  m_Materials:
  - {fileID: 2100000, guid: 11111111111111111111111111111111, type: 2}
  - {fileID: 0}
  m_Children: []
  m_Name: a long
    wrapped name
  m_Empty:
  last: 7
`);
  const ps = y.ParticleSystem;
  assert.equal(ps.lengthInSec, 1);
  assert.equal(ps.startDelay.scalar, 0.25);
  assert.equal(ps.m_Bursts.length, 2);
  assert.equal(ps.m_Bursts[0].countCurve.scalar, 30);
  assert.equal(ps.m_Bursts[1].time, 0.5);
  assert.equal(ps.m_Materials[0].guid, '11111111111111111111111111111111');
  assert.equal(ps.m_Materials[1].fileID, 0);
  assert.deepEqual(ps.m_Children, []);
  assert.equal(ps.m_Name, 'a long wrapped name');
  assert.equal(ps.m_Empty, null);
  assert.equal(ps.last, 7);
});

test('parseUnityDocuments：按 --- !u! 拆分，stripped 标记，类型名', () => {
  const docs = parseUnityDocuments(`%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!1 &100
GameObject:
  m_Name: Root
--- !u!4 &200 stripped
Transform:
  m_CorrespondingSourceObject: {fileID: 400, guid: 22222222222222222222222222222222, type: 3}
  m_PrefabInstance: {fileID: 300}
`);
  assert.equal(docs.length, 2);
  assert.deepEqual([docs[0].classId, docs[0].fileId, docs[0].type, docs[0].data.m_Name], [1, '100', 'GameObject', 'Root']);
  assert.equal(docs[1].stripped, true);
  assert.equal(docs[1].data.m_PrefabInstance.fileID, 300);
});

/* ------------------------------------------------------------------ */
/* prefabtree                                                          */
/* ------------------------------------------------------------------ */

const SRC_GUID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SRC = `%YAML 1.1
--- !u!1 &10
GameObject:
  m_Name: Fx
  m_IsActive: 1
--- !u!4 &11
Transform:
  m_GameObject: {fileID: 10}
  m_LocalPosition: {x: 1, y: 2, z: 3}
  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}
  m_LocalScale: {x: 1, y: 1, z: 1}
  m_Father: {fileID: 0}
--- !u!198 &12
ParticleSystem:
  m_GameObject: {fileID: 10}
  lengthInSec: 5
  InitialModule:
    startSize:
      minMaxState: 0
      scalar: 1
--- !u!199 &13
ParticleSystemRenderer:
  m_GameObject: {fileID: 10}
  m_Materials:
  - {fileID: 2100000, guid: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb, type: 2}
--- !u!1 &20
GameObject:
  m_Name: Child
  m_IsActive: 1
--- !u!4 &21
Transform:
  m_GameObject: {fileID: 20}
  m_LocalPosition: {x: 0, y: 1, z: 0}
  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}
  m_LocalScale: {x: 1, y: 1, z: 1}
  m_Father: {fileID: 11}
--- !u!114 &22
MonoBehaviour:
  m_GameObject: {fileID: 20}
  m_Script: {fileID: 11500000, guid: cccccccccccccccccccccccccccccccc, type: 3}
`;
const OUTER = `%YAML 1.1
--- !u!1 &1
GameObject:
  m_Name: Outer
  m_IsActive: 1
--- !u!4 &2
Transform:
  m_GameObject: {fileID: 1}
  m_LocalPosition: {x: 0, y: 0, z: 0}
  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}
  m_LocalScale: {x: 1, y: 1, z: 1}
  m_Father: {fileID: 0}
--- !u!1001 &500
PrefabInstance:
  m_Modification:
    serializedVersion: 3
    m_TransformParent: {fileID: 2}
    m_Modifications:
    - target: {fileID: 11, guid: ${SRC_GUID}, type: 3}
      propertyPath: m_LocalPosition.x
      value: -8.6
      objectReference: {fileID: 0}
    - target: {fileID: 10, guid: ${SRC_GUID}, type: 3}
      propertyPath: m_Name
      value: Renamed
      objectReference: {fileID: 0}
    - target: {fileID: 20, guid: ${SRC_GUID}, type: 3}
      propertyPath: m_IsActive
      value: 0
      objectReference: {fileID: 0}
    - target: {fileID: 12, guid: ${SRC_GUID}, type: 3}
      propertyPath: InitialModule.startSize.scalar
      value: 2.5
      objectReference: {fileID: 0}
    - target: {fileID: 13, guid: ${SRC_GUID}, type: 3}
      propertyPath: m_Materials.Array.data[0]
      value:
      objectReference: {fileID: 2100000, guid: dddddddddddddddddddddddddddddddd, type: 2}
    m_RemovedComponents:
    - {fileID: 22, guid: ${SRC_GUID}, type: 3}
  m_SourcePrefab: {fileID: 100100000, guid: ${SRC_GUID}, type: 3}
--- !u!4 &600 stripped
Transform:
  m_CorrespondingSourceObject: {fileID: 21, guid: ${SRC_GUID}, type: 3}
  m_PrefabInstance: {fileID: 500}
--- !u!1 &700
GameObject:
  m_Name: Added
  m_IsActive: 1
--- !u!4 &701
Transform:
  m_GameObject: {fileID: 700}
  m_LocalPosition: {x: 0, y: 0, z: 1}
  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}
  m_LocalScale: {x: 1, y: 1, z: 1}
  m_Father: {fileID: 600}
`;

test('buildPrefabTree：嵌套预制体的属性覆盖、移除组件、stripped 引用、激活状态', () => {
  const tree = buildPrefabTree(OUTER, g => (g === SRC_GUID ? SRC : null));
  assert.equal(tree.instances, 1);
  assert.deepEqual(tree.warnings, []);
  assert.deepEqual(tree.roots.map(r => r.name), ['Outer']);
  const fx = tree.roots[0].children[0];
  assert.equal(fx.name, 'Renamed');
  assert.deepEqual(fx.pos, [-8.6, 2, 3]);
  const ps = fx.components.find(c => c.classId === 198);
  assert.equal(ps.data.InitialModule.startSize.scalar, 2.5);
  const r = fx.components.find(c => c.classId === 199);
  assert.equal(r.data.m_Materials[0].guid, 'dddddddddddddddddddddddddddddddd');
  const child = fx.children[0];
  assert.equal(child.name, 'Child');
  assert.equal(child.active, false);
  assert.equal(activeInHierarchy(child), false);
  assert.equal(child.components.length, 0, 'MonoBehaviour 已被移除');
  // 外层新增的物体挂在 stripped Transform（实例里的 Child）下面
  assert.deepEqual(child.children.map(c => c.name), ['Added']);
  assert.equal(nodePath(child.children[0]), 'Outer/Renamed/Child/Added');
  // 源预制体数据不受覆盖影响（每次实例化都复制）
  const again = buildPrefabTree(SRC, () => null);
  assert.equal(again.components.find(c => c.classId === 198).data.InitialModule.startSize.scalar, 1);
});

test('buildPrefabTree：源预制体缺失时给出警告', () => {
  const tree = buildPrefabTree(OUTER, () => null);
  assert.equal(tree.instances, 0);
  assert.match(tree.warnings[0], /不在包内/);
  // 挂在缺失实例下的新增物体成为根节点，仍然会显示
  assert.deepEqual(tree.roots.map(r => r.name), ['Outer', 'Added']);
});

test('setPropertyPath / nestedFileId / nestedPrefabGuids', () => {
  const d = { EmissionModule: { m_Bursts: [{ time: 0 }] }, ref: { fileID: 5 } };
  setPropertyPath(d, 'EmissionModule.m_Bursts.Array.size', '2');
  assert.equal(d.EmissionModule.m_Bursts.length, 2);
  setPropertyPath(d, 'EmissionModule.m_Bursts.Array.data[1].time', '0.5');
  assert.equal(d.EmissionModule.m_Bursts[1].time, 0.5);
  assert.equal(d.EmissionModule.m_Bursts[0].time, 0);
  setPropertyPath(d, 'ref', '', { fileID: 0 });
  assert.deepEqual(d.ref, { fileID: 0 });
  setPropertyPath(d, 'NewModule.enabled', '1');
  assert.equal(d.NewModule.enabled, 1);
  // Unity：(实例 fileID XOR 源 fileID) & 0x7FFFFFFFFFFFFFFF
  assert.equal(nestedFileId('5', '3'), '6');
  assert.equal(nestedFileId('-1', '0'), '9223372036854775807');
  assert.deepEqual(nestedPrefabGuids(OUTER), [SRC_GUID]);
});

/* ------------------------------------------------------------------ */
/* 曲线 / 渐变                                                         */
/* ------------------------------------------------------------------ */

const key = (time, value, inSlope = 0, outSlope = 0) => ({ time, value, inSlope, outSlope, weightedMode: 0, inWeight: 1 / 3, outWeight: 1 / 3 });

test('evalCurve：Hermite 插值、两端 clamp、Infinity 切线为阶跃', () => {
  const lin = parseCurve({ m_Curve: [key(0, 0, 1, 1), key(1, 1, 1, 1)] });
  assert.ok(Math.abs(evalCurve(lin, 0.25) - 0.25) < 1e-9);
  assert.equal(evalCurve(lin, -1), 0);
  assert.equal(evalCurve(lin, 2), 1);
  const ease = parseCurve({ m_Curve: [key(0, 0), key(1, 1)] });
  assert.ok(Math.abs(evalCurve(ease, 0.5) - 0.5) < 1e-9);
  assert.ok(evalCurve(ease, 0.1) < 0.1); // 平切线：起步慢
  const step = parseCurve({ m_Curve: [key(0, 2, 0, Infinity), key(1, 5, Infinity, 0)] });
  assert.equal(evalCurve(step, 0.7), 2);
  assert.equal(evalCurve(null, 0.5), 0);
});

test('evalMinMax：常量 / 曲线 / 两条曲线随机 / 两个常量随机', () => {
  const curve = { serializedVersion: 2, m_Curve: [key(0, 0, 1, 1), key(1, 1, 1, 1)] };
  assert.equal(evalMinMax(parseMinMax({ minMaxState: 0, scalar: 3 }), 0.5, 0.9), 3);
  assert.ok(Math.abs(evalMinMax(parseMinMax({ minMaxState: 1, scalar: 2, maxCurve: curve }), 0.5, 0) - 1) < 1e-9);
  const two = parseMinMax({ minMaxState: 2, scalar: 1, minCurve: { m_Curve: [key(0, 0), key(1, 0)] }, maxCurve: { m_Curve: [key(0, 1), key(1, 1)] } });
  assert.ok(Math.abs(evalMinMax(two, 0.3, 0.25) - 0.25) < 1e-9);
  const rnd = parseMinMax({ minMaxState: 3, minScalar: 2, scalar: 6 });
  assert.equal(evalMinMax(rnd, 0, 0.5), 4);
  assert.equal(maxOfMinMax(rnd), 6);
});

test('渐变：混合 / 固定模式；MinMaxGradient 两种颜色随机', () => {
  const g = parseGradient({
    key0: { r: 1, g: 0, b: 0, a: 1 }, key1: { r: 0, g: 0, b: 1, a: 0 },
    ctime0: 0, ctime1: 65535, atime0: 0, atime1: 65535, m_Mode: 0, m_NumColorKeys: 2, m_NumAlphaKeys: 2,
  });
  const out = [0, 0, 0, 0];
  evalGradient(g, 0.5, out);
  assert.deepEqual(out.map(v => +v.toFixed(3)), [0.5, 0, 0.5, 0.5]);
  evalGradient({ ...g, mode: 1 }, 0.5, out);
  assert.deepEqual(out, [0, 0, 1, 0]); // 固定模式取右侧关键帧
  const mg = parseMinMaxGradient({ minMaxState: 2, minColor: { r: 0, g: 0, b: 0, a: 1 }, maxColor: { r: 1, g: 1, b: 1, a: 1 } });
  evalMinMaxGradient(mg, 0, 0.25, out);
  assert.deepEqual(out, [0.25, 0.25, 0.25, 1]);
});

test('eulerZXY：与 Unity 的 Quaternion.Euler 顺序一致（先 Z、再 X、最后 Y）', () => {
  const m = eulerZXY(0, Math.PI / 2, 0);
  // 绕 Y 转 90°：X 轴 → -Z
  assert.ok(Math.abs(m[0]) < 1e-9 && Math.abs(m[2] + 1) < 1e-9);
  // Z 先于 X：(Rz 90°) 把 X 轴转到 Y，再 (Rx 90°) 把 Y 转到 Z
  const m2 = eulerZXY(Math.PI / 2, 0, Math.PI / 2);
  assert.deepEqual([m2[0], m2[1], m2[2]].map(v => Math.round(v * 1e6) / 1e6 + 0), [0, 0, 1]);
});

/* ------------------------------------------------------------------ */
/* 模拟                                                                */
/* ------------------------------------------------------------------ */

const mm = (scalar, extra = {}) => ({ minMaxState: 0, scalar, minScalar: scalar, ...extra });
function psData(over = {}) {
  const base = {
    lengthInSec: 1, looping: 0, prewarm: 0, playOnAwake: 1, simulationSpeed: 1, moveWithTransform: 0, scalingMode: 1,
    startDelay: mm(0),
    InitialModule: {
      enabled: 1, startLifetime: mm(1), startSpeed: mm(0), startSize: mm(1), startRotation: mm(0), gravityModifier: mm(0),
      startColor: { minMaxState: 0, maxColor: { r: 1, g: 1, b: 1, a: 1 } }, maxNumParticles: 1000, size3D: 0, rotation3D: 0,
    },
    ShapeModule: { enabled: 0 },
    EmissionModule: { enabled: 1, rateOverTime: mm(0), rateOverDistance: mm(0), m_Bursts: [] },
  };
  return deepMerge(base, over);
}
function deepMerge(a, b) {
  const out = Array.isArray(a) ? a.slice() : { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' ? deepMerge(a[k], v) : v;
  return out;
}
const burst = (time, count, cycles = 1, interval = 0.01) => ({ time, countCurve: mm(count), cycleCount: cycles, repeatInterval: interval, probability: 1 });
const run = (sim, seconds) => { const n = Math.round(seconds / FIXED_STEP); for (let i = 0; i < n; i++) sim.step(FIXED_STEP); };

test('ParticleSim：Burst 与随时间发射的数量、寿命结束后删除', () => {
  const sim = new ParticleSim(parseParticleSystem(psData({ EmissionModule: { m_Bursts: [burst(0, 30)] } })), { seed: 1 });
  sim.step(FIXED_STEP);
  assert.equal(sim.count, 30);
  run(sim, 1.1);
  assert.equal(sim.count, 0);
  const rate = new ParticleSim(parseParticleSystem(psData({ looping: 1, EmissionModule: { rateOverTime: mm(50) }, InitialModule: { startLifetime: mm(10) } })), { seed: 2 });
  run(rate, 1);
  assert.ok(Math.abs(rate.count - 50) <= 1, '1 秒发射约 50 个，实际 ' + rate.count);
});

test('ParticleSim：循环时 Burst 每个周期重新触发；非循环在 duration 后停止发射', () => {
  const loop = new ParticleSim(parseParticleSystem(psData({ looping: 1, lengthInSec: 0.5, EmissionModule: { m_Bursts: [burst(0, 5)] }, InitialModule: { startLifetime: mm(10) } })), { seed: 3 });
  run(loop, 1.2);
  assert.equal(loop.count, 15); // 0、0.5、1.0 秒各一次
  const once = new ParticleSim(parseParticleSystem(psData({ EmissionModule: { rateOverTime: mm(10) }, InitialModule: { startLifetime: mm(10) } })), { seed: 4 });
  run(once, 3);
  assert.ok(once.count >= 9 && once.count <= 11);
  assert.equal(once.emitting, false);
});

test('ParticleSim：重力、限速阻尼', () => {
  const g = new ParticleSim(parseParticleSystem(psData({ EmissionModule: { m_Bursts: [burst(0, 1)] }, InitialModule: { gravityModifier: mm(1), startLifetime: mm(5) } })), { seed: 5 });
  run(g, 1);
  const vy = g.data[PF.vy];
  assert.ok(Math.abs(vy + 9.81) < 0.3, '1 秒后竖直速度约 -9.81，实际 ' + vy);
  const lim = new ParticleSim(parseParticleSystem(psData({
    EmissionModule: { m_Bursts: [burst(0, 1)] }, InitialModule: { startSpeed: mm(20), startLifetime: mm(5) },
    ClampVelocityModule: { enabled: 1, separateAxis: 0, magnitude: mm(2), dampen: 0.5, drag: mm(0) },
  })), { seed: 6 });
  run(lim, 1);
  const sp = Math.hypot(lim.data[PF.vx], lim.data[PF.vy], lim.data[PF.vz]);
  assert.ok(sp < 2.2 && sp >= 2, '限速后约为 2，实际 ' + sp);
});

test('ParticleSim：轨道速度绕轴转动时半径保持不变', () => {
  const sim = new ParticleSim(parseParticleSystem(psData({
    EmissionModule: { m_Bursts: [burst(0, 1)] }, InitialModule: { startLifetime: mm(10) },
    ShapeModule: { enabled: 1, type: 10, radius: { value: 2, mode: 0 }, radiusThickness: 0, arc: { value: 360, mode: 0, speed: mm(1) }, m_Position: { x: 0, y: 0, z: 0 }, m_Rotation: { x: 0, y: 0, z: 0 }, m_Scale: { x: 1, y: 1, z: 1 } },
    VelocityModule: { enabled: 1, x: mm(0), y: mm(0), z: mm(0), orbitalX: mm(0), orbitalY: mm(0), orbitalZ: mm(6.283), orbitalOffsetX: mm(0), orbitalOffsetY: mm(0), orbitalOffsetZ: mm(0), radial: mm(0), speedModifier: mm(1), inWorldSpace: 0 },
  })), { seed: 7 });
  sim.step(FIXED_STEP);
  const r0 = Math.hypot(sim.data[PF.px], sim.data[PF.py]);
  run(sim, 3);
  const r1 = Math.hypot(sim.data[PF.px], sim.data[PF.py]);
  assert.ok(Math.abs(r0 - 2) < 1e-6);
  assert.ok(Math.abs(r1 - r0) < 0.01, '半径 ' + r0 + ' → ' + r1);
});

test('ParticleSim：锥形发射方向在锥角内，球形发射位置在半径内', () => {
  const cone = new ParticleSim(parseParticleSystem(psData({
    EmissionModule: { m_Bursts: [burst(0, 200)] }, InitialModule: { startSpeed: mm(1) },
    ShapeModule: { enabled: 1, type: 4, angle: 20, radius: { value: 1 }, radiusThickness: 1, arc: { value: 360 }, m_Position: {}, m_Rotation: {}, m_Scale: { x: 1, y: 1, z: 1 } },
  })), { seed: 8 });
  cone.step(FIXED_STEP);
  for (let i = 0; i < cone.count; i++) {
    const o = i * P_STRIDE;
    const ang = Math.acos(cone.data[o + PF.vz] / Math.hypot(cone.data[o + PF.vx], cone.data[o + PF.vy], cone.data[o + PF.vz]));
    assert.ok(ang <= 20 * Math.PI / 180 + 1e-3);
  }
  const sphere = new ParticleSim(parseParticleSystem(psData({
    EmissionModule: { m_Bursts: [burst(0, 200)] },
    ShapeModule: { enabled: 1, type: 0, radius: { value: 3 }, radiusThickness: 1, m_Position: {}, m_Rotation: {}, m_Scale: { x: 1, y: 1, z: 1 } },
  })), { seed: 9 });
  sphere.step(FIXED_STEP);
  for (let i = 0; i < sphere.count; i++) {
    const o = i * P_STRIDE;
    assert.ok(Math.hypot(sphere.data[o + PF.px], sphere.data[o + PF.py], sphere.data[o + PF.pz]) <= 3 + 1e-6);
  }
});

test('ParticleSim：自定义数据、序列帧帧号', () => {
  const curve = { m_Curve: [key(0, 0, 1, 1), key(1, 1, 1, 1)] };
  const sim = new ParticleSim(parseParticleSystem(psData({
    EmissionModule: { m_Bursts: [burst(0, 1)] }, InitialModule: { startLifetime: mm(1) },
    CustomDataModule: { enabled: 1, mode0: 1, vectorComponentCount0: 2, vector0_0: mm(3), vector0_1: { minMaxState: 1, scalar: 2, maxCurve: curve }, mode1: 0 },
    UVModule: { enabled: 1, mode: 0, tilesX: 2, tilesY: 2, animationType: 0, timeMode: 0, frameOverTime: { minMaxState: 1, scalar: 0.9999, maxCurve: curve }, startFrame: mm(0), cycles: 1 },
  })), { seed: 10 });
  run(sim, 0.55);
  assert.equal(sim.custom[0], 3);
  assert.ok(Math.abs(sim.custom[1] - 1.1) < 0.05); // 2 × 0.55
  const fr = sim.uvFrame(0, {});
  assert.equal(fr.frame, 2); // 4 帧，寿命 55%：floor(0.55 × 0.9999 × 4) = 2
  assert.equal(fr.tilesX, 2);
});

test('ParticleSim：按移动距离发射（世界空间，沿路径分布）', () => {
  const cfg = parseParticleSystem(psData({ looping: 1, moveWithTransform: 1, EmissionModule: { rateOverDistance: mm(2) }, InitialModule: { startLifetime: mm(10) } }));
  const sim = new ParticleSim(cfg, { seed: 11 });
  const world = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (let i = 0; i <= 100; i++) {
    world[14] = i * 0.1; // 共移动 10 个单位
    sim.world = world.slice();
    sim.step(FIXED_STEP);
  }
  assert.ok(Math.abs(sim.count - 20) <= 1, '约 20 个，实际 ' + sim.count);
  const zs = [];
  for (let i = 0; i < sim.count; i++) zs.push(sim.data[i * P_STRIDE + PF.pz]);
  assert.ok(Math.min(...zs) < 1 && Math.max(...zs) > 9);
});

test('ParticleSim：死亡子发射器在父粒子位置发射', () => {
  const parent = new ParticleSim(parseParticleSystem(psData({ EmissionModule: { m_Bursts: [burst(0, 3)] }, InitialModule: { startLifetime: mm(0.2), startSpeed: mm(5) } })), { seed: 12 });
  const child = new ParticleSim(parseParticleSystem(psData({ EmissionModule: { m_Bursts: [burst(0, 4)] }, InitialModule: { startLifetime: mm(5) } })), { seed: 13 });
  child.isSubEmitter = true;
  child.reset();
  parent.subTargets.push({ sim: child, type: 2, properties: 0, probability: 1 });
  run(parent, 0.5);
  child.step(FIXED_STEP);
  assert.equal(child.count, 12);
  assert.ok(Math.abs(child.data[PF.pz] - 1) < 0.15, '父粒子 0.2 秒移动约 1 个单位');
});

test('systemLength / EffectSim：按最后一次发射计算时长；跳转与连续播放结果一致', () => {
  const longIdle = parseParticleSystem(psData({ lengthInSec: 10, EmissionModule: { m_Bursts: [burst(0, 1)] }, InitialModule: { startLifetime: mm(0.5) } }));
  assert.equal(systemLength(longIdle), 0.5);
  const looping = parseParticleSystem(psData({ looping: 1, lengthInSec: 2 }));
  assert.equal(systemLength(looping), 2);
  const mk = () => new EffectSim([{ id: 'a', sim: new ParticleSim(parseParticleSystem(psData({
    looping: 1, EmissionModule: { rateOverTime: mm(30) }, InitialModule: { startSpeed: { minMaxState: 3, minScalar: 1, scalar: 4 }, startLifetime: mm(0.8) },
    ShapeModule: { enabled: 1, type: 0, radius: { value: 1 }, radiusThickness: 1, m_Position: {}, m_Rotation: {}, m_Scale: { x: 1, y: 1, z: 1 } },
  })), { seed: 14 }) }]);
  const a = mk();
  for (let i = 0; i < 40; i++) a.advance(1 / 47);
  const b = mk();
  b.seek(a.time);
  const sa = a.systems[0].sim, sb = b.systems[0].sim;
  assert.equal(sb.count, sa.count);
  assert.deepEqual(Array.from(sb.data.slice(0, sa.count * P_STRIDE)), Array.from(sa.data.slice(0, sa.count * P_STRIDE)));
});

test('packStreams / parseRenderer：顶点流打包进 TEXCOORD（可跨两个）', () => {
  const r = parseRenderer({ m_UseCustomVertexStreams: 1, m_VertexStreams: '000103042226', m_RenderMode: 1, m_Materials: [{ fileID: 2100000, guid: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' }] });
  assert.deepEqual(r.streams, [0, 1, 3, 4, 34, 38]);
  const { slots, used } = packStreams(r.streams);
  assert.deepEqual(used, [4, 4, 2]);
  assert.deepEqual(slots[0].map(s => s.name + s.comp), ['uv0', 'uv1', 'custom10', 'custom11']);
  assert.deepEqual(slots[1].map(s => s.name + s.comp), ['custom12', 'custom13', 'custom20', 'custom21']);
  assert.deepEqual(slots[2].map(s => s.name + s.comp), ['custom22', 'custom23']);
  assert.equal(r.renderMode, 1);
  assert.equal(r.material.guid, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
  assert.deepEqual(parseRenderer({ m_UseCustomVertexStreams: 0, m_VertexStreams: '0001' }).streams, [0, 1, 3, 4]);
});
