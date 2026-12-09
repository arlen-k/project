/**
 * ASCII FBX 6.x → FBXTree 转换（fbx6.js）的测试。合成数据；端到端（经 three 的 FBXLoader）的测试在 fbx.test.mjs。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize, parseAsciiNodes, parseKeys, fbx6ToTree, asciiFbxVersion } from '../src/fbx6.js';
import { sampleFbx6, FBX6_FRAME as K } from './helpers.mjs';

test('tokenize：字符串、数字、裸字母、空值、Max 的 1.#INF', () => {
  assert.deepEqual(tokenize('"Model::Hips", "Limb"'), ['Model::Hips', 'Limb']);
  assert.deepEqual(tokenize('"Lcl Translation", "Lcl Translation", "A+",0,-1.5e2,3'), ['Lcl Translation', 'Lcl Translation', 'A+', 0, -150, 3]);
  assert.deepEqual(tokenize('0,1.5,U,a,n'), [0, 1.5, 'U', 'a', 'n']);
  assert.deepEqual(tokenize('"DefaultCamera", "KString", "", "Producer, Perspective"'), ['DefaultCamera', 'KString', '', 'Producer, Perspective']);
  assert.deepEqual(tokenize('1.#INF,-1.#IND'), [0, 0]);
  assert.deepEqual(tokenize(''), []);
});

test('parseAsciiNodes：嵌套、注释、逗号开头的续行', () => {
  const root = parseAsciiNodes('; comment\nA:  {\n\tB: 1,2\n        ,3,4\n\tC: "x" {\n\t\tD: 5\n\t}\n}\nE: 6\n');
  assert.deepEqual(root.children.map(c => c.name), ['A', 'E']);
  const a = root.children[0];
  assert.equal(a.children[0].raw, '1,2,3,4');
  assert.equal(a.children[1].raw, '"x"');
  assert.equal(a.children[1].children[0].raw, '5');
  assert.equal(asciiFbxVersion('FBXVersion: 6100'), 6100);
});

test('parseKeys：L / C / U（自动、带斜率、带权重）', () => {
  assert.deepEqual(parseKeys(tokenize(`0,100,U,a,n,${K},95.5,U,s,0.25,-0.5,n,${2 * K},90,U,s,0,0,a,0.333,0.333`), 3),
    { times: [0, K, 2 * K], values: [100, 95.5, 90] });
  assert.deepEqual(parseKeys(tokenize(`0,0,C,n,${K},45,L,${2 * K},1,U,t,0.1,0.2,0.3,n`), 3), { times: [0, K, 2 * K], values: [0, 45, 1] });
  // 未知写法导致数目不符时，退回宽松规则（时间是不递减的整数，且前一项是字母）
  const odd = parseKeys(tokenize(`0,1,U,s,5,a,${K},2,U,s,5,a`), 2);
  assert.deepEqual(odd, { times: [0, K], values: [1, 2] });
});

test('fbx6ToTree：对象改用数字 id，网格拆出 Geometry，Skin 改连到 Geometry，顶层连到 0', () => {
  const tree = fbx6ToTree(sampleFbx6());
  const O = tree.Objects;
  const models = Object.values(O.Model);
  const byName = Object.fromEntries(models.map(m => [m.attrName, m]));
  assert.deepEqual(models.map(m => [m.attrName, m.attrType]), [['Hips', 'LimbNode'], ['Spine', 'LimbNode'], ['Body', 'Mesh']]);
  // Properties60 → 与 TextParser 一致的属性对象（名字中的第一个空白换成 _）
  assert.deepEqual(byName.Hips.Lcl_Translation, { type: 'Lcl_Translation', type2: '', flag: 'A+', value: [0, 100, 0] });
  assert.deepEqual(byName.Hips.PreRotation.value, [-90, 0, 0]);
  assert.equal(byName.Hips.RotationOrder.value, 0);

  const geos = Object.values(O.Geometry);
  assert.equal(geos.length, 1);
  const geo = geos[0];
  assert.equal(geo.attrType, 'Mesh');
  assert.deepEqual(geo.Vertices.a, [0, 100, 0, 10, 100, 0, 0, 120, 0]);
  assert.deepEqual(geo.PolygonVertexIndex.a, [0, 1, -3]);
  assert.deepEqual(geo.LayerElementNormal[0].Normals.a, [0, 0, 1, 0, 0, 1, 0, 0, 1]);
  assert.equal(geo.LayerElementUV[0].ReferenceInformationType, 'IndexToDirect'); // 6.x 的 "Index"
  assert.deepEqual(geo.LayerElementMaterial[0].Materials.a, [0]);

  const mat = Object.values(O.Material)[0];
  assert.equal(mat.ShadingModel, 'unknown');
  assert.deepEqual(mat.Diffuse.value, [0.5, 0.5, 0.5]);
  const deformers = Object.values(O.Deformer);
  assert.deepEqual(deformers.map(d => d.attrType), ['Skin', 'Cluster', 'Cluster']);
  assert.deepEqual(deformers[1].Indexes.a, [0, 1]);
  assert.equal(deformers[1].TransformLink.a.length, 16);

  const pose = Object.values(O.Pose)[0];
  assert.equal(pose.attrType, 'BindPose');
  assert.equal(pose.NbPoseNodes, 2);
  assert.deepEqual(pose.PoseNode.map(p => p.Node), [byName.Hips.id, byName.Spine.id]);

  assert.equal(tree.GlobalSettings.UpAxis.value, 1);
  assert.equal(tree.GlobalSettings.UnitScaleFactor.value, 2.54);

  const has = (from, to, rel) => tree.Connections.connections.some(c => c[0] === from && c[1] === to && c[2] === rel);
  assert.ok(has(byName.Hips.id, 0, undefined), '顶层节点连到 0');
  assert.ok(has(byName.Spine.id, byName.Hips.id, undefined));
  assert.ok(has(geo.id, byName.Body.id, undefined), 'Geometry → Model');
  assert.ok(has(deformers[0].id, geo.id, undefined), 'Skin → Geometry（不是 Model）');
  assert.ok(has(deformers[1].id, deformers[0].id, undefined));
  assert.ok(has(byName.Hips.id, deformers[1].id, undefined), '骨骼 → Cluster');
  assert.ok(has(mat.id, byName.Body.id, undefined));
  // 未转换的对象（贴图）的连接被丢弃
  assert.equal(tree.Connections.connections.filter(c => c[1] === mat.id).length, 0);
  assert.equal(tree.upvLegacy.version, 6100);
  assert.equal(tree.upvLegacy.fps, 30);
});

test('fbx6ToTree：Takes → AnimationStack / Layer / CurveNode / Curve', () => {
  const tree = fbx6ToTree(sampleFbx6());
  const O = tree.Objects;
  const conns = tree.Connections.connections;
  const byName = Object.fromEntries(Object.values(O.Model).map(m => [m.attrName, m]));
  assert.deepEqual(Object.values(O.AnimationStack).map(s => s.attrName), ['Take 001']);
  const layer = Object.values(O.AnimationLayer)[0];
  const stack = Object.values(O.AnimationStack)[0];
  assert.ok(conns.some(c => c[0] === layer.id && c[1] === stack.id));
  // Hips 的 T（X 有 1 个关键帧、Y 有 3 个、Z 没有）与 Spine 的 R；Visibility 通道与不存在的节点被忽略
  const nodes = Object.values(O.AnimationCurveNode);
  assert.deepEqual(nodes.map(n => n.attrName), ['T', 'R']);
  const target = (cn) => conns.find(c => c[0] === cn.id && c[2] !== undefined);
  assert.deepEqual(target(nodes[0]).slice(1), [byName.Hips.id, 'Lcl Translation']);
  assert.deepEqual(target(nodes[1]).slice(1), [byName.Spine.id, 'Lcl Rotation']);
  assert.ok(conns.some(c => c[0] === nodes[0].id && c[1] === layer.id && c[2] === undefined));
  const curvesOf = (cn) => conns.filter(c => c[1] === cn.id && String(c[2]).startsWith('d|')).map(c => [c[2], O.AnimationCurve[c[0]]]);
  const t = curvesOf(nodes[0]);
  assert.deepEqual(t.map(([rel]) => rel), ['d|X', 'd|Y']);
  assert.deepEqual(t[1][1].KeyTime.a, [0, K, 2 * K]);
  assert.deepEqual(t[1][1].KeyValueFloat.a, [100, 95.5, 90]);
  assert.deepEqual(curvesOf(nodes[1])[0][1].KeyValueFloat.a, [0, 45]);
  assert.deepEqual(tree.upvLegacy.warnings, []);
});

test('fbx6ToTree：缺少 Objects 段时报错；没有动画时不生成动画对象', () => {
  assert.throws(() => fbx6ToTree('; FBX 6.1.0 project file\nFBXHeaderExtension:  {\n\tFBXVersion: 6100\n}\n'), /Objects/);
  const tree = fbx6ToTree('FBXHeaderExtension:  {\n\tFBXVersion: 6100\n}\nObjects:  {\n\tModel: "Model::A", "Null" {\n\t}\n}\n');
  assert.equal(tree.Objects.AnimationCurve, undefined);
  assert.equal(Object.values(tree.Objects.Model)[0].attrType, 'Null');
});
