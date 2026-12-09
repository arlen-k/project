import test from 'node:test';
import assert from 'node:assert/strict';
import { readFbxInfo, isBinaryFbx, fpsFromTimeMode, resolveClipRanges, findBinaryProperty } from '../src/fbxinfo.js';
import { buildModelGroups, splitAnimName, variantLabel, groupFolderOf, normName, findGroupFor } from '../src/analyze.js';
import { concat, sampleFbx6 } from './helpers.mjs';

const te = new TextEncoder();
function sProp(s) {
  const b = te.encode(s);
  const out = new Uint8Array(5 + b.length);
  out[0] = 0x53;
  new DataView(out.buffer).setUint32(1, b.length, true);
  out.set(b, 5);
  return out;
}
function iProp(n) { const o = new Uint8Array(5); o[0] = 0x49; new DataView(o.buffer).setInt32(1, n, true); return o; }
function dProp(n) { const o = new Uint8Array(9); o[0] = 0x44; new DataView(o.buffer).setFloat64(1, n, true); return o; }
function lProp(n) { const o = new Uint8Array(9); o[0] = 0x4c; new DataView(o.buffer).setBigInt64(1, BigInt(n), true); return o; }

/** 只包含若干 P 记录的“伪”二进制 FBX（足够测试属性扫描器） */
function fakeBinaryFbx(version, props) {
  const head = new Uint8Array(27);
  head.set(te.encode('Kaydara FBX Binary  \0'), 0);
  head[21] = 0x1a;
  new DataView(head.buffer).setUint32(23, version, true);
  const recs = props.map(([name, type, value]) => concat([sProp(name), sProp(type), sProp(''), sProp('A'), value]));
  return concat([head, new Uint8Array(13), ...recs, new Uint8Array(64)]);
}

test('二进制 FBX：版本、帧率、单位、时间范围', () => {
  const K = 46186158000;
  const fbx = fakeBinaryFbx(7300, [
    ['UnitScaleFactor', 'double', dProp(2.54)],
    ['TimeMode', 'enum', iProp(11)],
    ['TimeSpanStart', 'KTime', lProp(0)],
    ['TimeSpanStop', 'KTime', lProp(K * 2)],
  ]);
  assert.equal(isBinaryFbx(fbx), true);
  const info = readFbxInfo(fbx);
  assert.equal(info.format, 'binary');
  assert.equal(info.version, 7300);
  assert.equal(info.fps, 24);
  assert.equal(info.unitScaleFactor, 2.54);
  assert.deepEqual(info.timeSpan, [0, 2]);
  assert.equal(findBinaryProperty(fbx, 'Missing'), undefined);
});

test('自定义帧率与 ASCII FBX', () => {
  const fbx = fakeBinaryFbx(7400, [['TimeMode', 'enum', iProp(14)], ['CustomFrameRate', 'double', dProp(15)]]);
  assert.equal(readFbxInfo(fbx).fps, 15);
  const ascii = te.encode('; FBX 7.3.0 project file\nFBXHeaderExtension:  {\n FBXVersion: 7300\n}\nP: "TimeMode", "enum", "", "",6\nP: "UnitScaleFactor", "double", "Number", "",1\n');
  const a = readFbxInfo(ascii);
  assert.equal(a.format, 'ascii');
  assert.equal(a.version, 7300);
  assert.equal(a.fps, 30);
  assert.equal(readFbxInfo(te.encode('garbage')).format, 'unknown');
  assert.equal(fpsFromTimeMode(null, null), 30);
});

test('ASCII FBX 6.x：Properties60 的 Property: 行（版本、帧率、单位）', () => {
  const info = readFbxInfo(te.encode(sampleFbx6()));
  assert.equal(info.format, 'ascii');
  assert.equal(info.version, 6100);
  assert.equal(info.timeMode, 6);
  assert.equal(info.fps, 30);
  assert.equal(info.unitScaleFactor, 2.54);
});

test('resolveClipRanges：clipAnimations 帧号 → 秒；无 meta 时用整个 take', () => {
  const takes = [{ name: 'Take 001', duration: 3 }];
  const r = resolveClipRanges([
    { name: 'Idle', takeName: 'Take 001', firstFrame: 0, lastFrame: 40, loopTime: true },
    { name: 'Hit', takeName: 'Other', firstFrame: 45, lastFrame: 60, loopTime: false },
  ], takes, 30, 'x');
  assert.equal(r.length, 2);
  assert.equal(r[0].start, 0);
  assert.ok(Math.abs(r[0].end - 40 / 30) < 1e-9);
  assert.equal(r[0].loop, true);
  assert.equal(r[1].take, 'Take 001'); // 找不到同名 take 时退回第一个
  assert.equal(r[1].start, 1.5);
  const f = resolveClipRanges([], takes, 30, 'Walk');
  assert.deepEqual(f.map(x => [x.name, x.start, x.end, x.loop, x.fromMeta]), [['Walk', 0, 3, true, false]]);
});

test('analyze：名称工具', () => {
  assert.deepEqual(splitAnimName('Forest Hero@Run Forward W Root.FBX'), ['Forest Hero', 'Run Forward W Root']);
  assert.equal(normName('Treant Guard'), normName('TreantGuard'));
  assert.equal(variantLabel('Hero - Blue.prefab', 'Hero', 'Hero'), 'Blue');
  assert.equal(variantLabel('HeroGuard-Red.prefab', 'Hero Guard', 'HeroGuard'), 'Red');
  assert.equal(groupFolderOf({ dir: 'Assets/P/Hero/FBX' }), 'Assets/P/Hero');
});

test('analyze：模型合集（基础模型 + 变体 + 动画 + 特效）', () => {
  const mk = (guid, path, kind, extra = {}) => {
    const parts = path.split('/');
    const name = parts.pop();
    return { guid, path, name, dir: parts.join('/'), ext: name.split('.').pop().toLowerCase(), kind, isAnimFbx: kind === 'model' && name.includes('@'), ...extra };
  };
  const assets = [
    mk('f1', 'Assets/P/Hero Guard/FBX/HeroGuard.FBX', 'model'),
    mk('f2', 'Assets/P/Hero Guard/FBX/HeroGuard@Idle.FBX', 'model'),
    mk('f3', 'Assets/P/Hero Guard/FBX/W Root/HeroGuard@Walk.FBX', 'model'),
    mk('p1', 'Assets/P/Hero Guard/Prefabs/HeroGuard-Blue.prefab', 'prefab'),
    mk('p2', 'Assets/P/Hero Guard/Prefabs/Spark.prefab', 'prefab'),
    mk('f9', 'Assets/P/Other/FBX/Lonely.FBX', 'model'),
  ];
  const prefabInfos = new Map([
    ['p1', { renderers: [{ classId: 137, mesh: { fileID: '4300002', guid: 'f1' }, materials: [] }], animators: [], instances: [], particleSystems: 0 }],
    ['p2', { renderers: [{ classId: 199, mesh: null, materials: [] }], animators: [], instances: [], particleSystems: 2 }],
  ]);
  const groups = buildModelGroups(assets, prefabInfos);
  assert.equal(groups.length, 1); // 没有变体也没有动画的模型不成组
  const g = groups[0];
  assert.equal(g.name, 'Hero Guard');
  assert.deepEqual(g.variants.map(v => v.guid), ['p1']);
  assert.deepEqual(g.clips.map(c => c.guid).sort(), ['f2', 'f3']);
  assert.deepEqual(g.vfx.map(v => v.guid), ['p2']);
  assert.deepEqual(g.variantLabels, ['Blue']);
  assert.equal(findGroupFor(groups, assets[2]), g);
  assert.equal(findGroupFor(groups, assets[5]), null);
});
