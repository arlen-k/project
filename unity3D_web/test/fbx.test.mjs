/**
 * three.js 相关模块的测试：FBXLoader 构建补丁、动画重新绑定、子片段截取、原地播放（去根运动）。
 *
 * src/fbx.js 依赖 three（不在本工具目录内），所以先用 esbuild 把它和 three 一起打包到临时目录再导入；
 * 依赖目录与 build.mjs 相同（D:/project/alren/three/web 或环境变量 THREE_WEB_DIR），找不到时跳过。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { patchFbxLoader } from '../build.mjs';
import { sampleFbx6, FBX6_FRAME } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const THREE_WEB = process.env.THREE_WEB_DIR || 'D:/project/alren/three/web';
const NODE_MODULES = path.join(THREE_WEB, 'node_modules');
const FBX_LOADER = path.join(NODE_MODULES, 'three', 'examples', 'jsm', 'loaders', 'FBXLoader.js');
const HAVE_DEPS = fs.existsSync(FBX_LOADER) && fs.existsSync(path.join(NODE_MODULES, 'esbuild'));
const skip = !HAVE_DEPS && '找不到 ' + NODE_MODULES + '（three / esbuild）';

let modP = null;
/** 打包 src/fbx.js + three（FBXLoader 与正式构建一样打上补丁），返回 { ...fbx 导出, THREE } */
function loadFbxModule() {
  if (!modP) {
    modP = (async () => {
      const esbuild = createRequire(path.join(THREE_WEB, 'package.json'))('esbuild');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upv-fbx-test-'));
      const outfile = path.join(dir, 'fbx.bundle.mjs');
      const fbxPatch = {
        name: 'fbx-patch',
        setup(b) {
          b.onLoad({ filter: /FBXLoader\.js$/ }, async (args) => ({
            contents: patchFbxLoader(await fs.promises.readFile(args.path, 'utf8')), loader: 'js', resolveDir: path.dirname(args.path),
          }));
        },
      };
      await esbuild.build({
        stdin: { contents: "export * from './src/fbx.js'; export * as THREE from 'three';", resolveDir: ROOT, loader: 'js' },
        bundle: true, format: 'esm', platform: 'node', outfile, nodePaths: [NODE_MODULES], logLevel: 'silent', plugins: [fbxPatch],
      });
      try {
        return await import(pathToFileURL(outfile).href);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })();
  }
  return modP;
}

test('patchFbxLoader 能套用到当前 three 的 FBXLoader（各 1 处）', { skip }, () => {
  const src = fs.readFileSync(FBX_LOADER, 'utf8');
  const out = patchFbxLoader(src);
  assert.ok(out.includes('FBXLoader.beforeAnimations( sceneGraph )'));
  assert.ok(out.includes('node.modelName = child.name;'));
  assert.ok(out.includes('geo.userData.fbxControlPoints = geoInfo.vertexPositions'));
  assert.ok(out.includes('FBXLoader.parseLegacyText( FBXText )'));
  assert.throws(() => patchFbxLoader('// 不含目标代码'), /补丁匹配失败/);
});

/**
 * 构造一个“Unity 导入”的模型：container（缩放 0.01）→ root → Hips(Bone) → Spine(Bone)，
 * 外加一个 100×200×100（FBX 单位 = 厘米）的网格用于测量模型尺寸。
 */
function makeModel(THREE, uniquify) {
  const container = new THREE.Group();
  container.scale.setScalar(0.01);
  const root = new THREE.Group();
  container.add(root);
  const hips = new THREE.Bone();
  hips.name = 'Hips';
  hips.position.set(0, 100, 0);
  const spine = new THREE.Bone();
  spine.name = 'Spine';
  spine.position.set(0, 20, 0);
  hips.add(spine);
  root.add(hips);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(100, 200, 100));
  mesh.name = 'Body';
  mesh.position.y = 100;
  root.add(mesh);
  if (uniquify) uniquify(root);
  container.updateMatrixWorld(true);
  return { container, root, hips, spine };
}

function posTrack(THREE, name, times, xyz) {
  return new THREE.VectorKeyframeTrack(name + '.position', times, xyz.flat());
}

test('makeInPlace：按模型空间尺寸判断根运动（不受 Unity 导入缩放影响）', { skip }, async () => {
  const { THREE, makeInPlace, findRootMotionTrack, uniquifyNodeNames } = await loadFbxModule();
  const { root } = makeModel(THREE, uniquifyNodeNames);
  // 向前走 300 厘米（约为模型对角线 245 厘米的 1.2 倍）
  const walk = new THREE.AnimationClip('Walk W Root', 1, [
    posTrack(THREE, 'Hips', [0, 0.5, 1], [[0, 100, 0], [5, 104, 150], [0, 100, 300]]),
  ]);
  const found = findRootMotionTrack(walk, root);
  assert.ok(found, '应找到根运动轨道');
  assert.equal(found.node.name, 'Hips');
  assert.ok(Math.abs(found.ratio - 300 / Math.hypot(100, 200, 100)) < 1e-6, 'ratio 应为 净位移 / 模型对角线：' + found.ratio);
  const r = makeInPlace(walk, root);
  assert.equal(r.stripped, true);
  const v = r.clip.tracks[0].values;
  assert.deepEqual([...v.slice(0, 3)], [0, 100, 0]);
  // 中间帧去掉一半的线性漂移，保留上下起伏与左右摆动
  assert.ok(Math.abs(v[3] - 5) < 1e-6 && Math.abs(v[4] - 104) < 1e-6 && Math.abs(v[5]) < 1e-6);
  assert.ok(Math.abs(v[8]) < 1e-6, '末帧 z 应回到 0');
  assert.equal(walk.tracks[0].values[8], 300, '原片段不被修改');

  // 原地循环：首尾相同 → 不处理；轻微漂移（1 厘米，约 0.4%）→ 不处理
  const idle = new THREE.AnimationClip('Idle', 1, [posTrack(THREE, 'Hips', [0, 0.5, 1], [[0, 100, 0], [0, 95, 30], [0, 100, 0]])]);
  assert.equal(makeInPlace(idle, root).stripped, false);
  const sway = new THREE.AnimationClip('Sway', 1, [posTrack(THREE, 'Hips', [0, 1], [[0, 100, 0], [1, 100, 0]])]);
  assert.equal(findRootMotionTrack(sway, root), null);
  // 横移 15 厘米（约 6%，与本包巨龙横移相当）→ 处理
  const strafe = new THREE.AnimationClip('Strafe Left W Root', 1, [posTrack(THREE, 'Hips', [0, 1], [[0, 100, 0], [-15, 100, 0]])]);
  assert.equal(makeInPlace(strafe, root).stripped, true);
});

test('makeInPlace：只处理层级最浅的骨骼位置轨道', { skip }, async () => {
  const { THREE, makeInPlace, uniquifyNodeNames } = await loadFbxModule();
  const { root } = makeModel(THREE, uniquifyNodeNames);
  const clip = new THREE.AnimationClip('Run', 1, [
    posTrack(THREE, 'Spine', [0, 1], [[0, 20, 0], [0, 20, 80]]),
    posTrack(THREE, 'Hips', [0, 1], [[0, 100, 0], [0, 100, 200]]),
  ]);
  const r = makeInPlace(clip, root);
  assert.equal(r.stripped, true);
  assert.equal(r.node, 'Hips');
  assert.equal(r.clip.tracks[0].values[5], 80, 'Spine 轨道保持不变');
  assert.ok(Math.abs(r.clip.tracks[1].values[5]) < 1e-6);
});

test('retargetTake + subclip：按结构（路径 + 子节点签名）重新绑定、截取并包含终点帧', { skip }, async () => {
  const { THREE, extractTakes, buildBindingIndex, retargetTake, subclip, uniquifyNodeNames } = await loadFbxModule();
  const named = (o, n) => { o.name = n; return o; };
  // 动画文件：骨骼 Hips 与辅助物体 Hips 同名（本包真实情况），另有一个模型里不存在的 Prop
  const animRoot = new THREE.Group();
  const aHips = named(new THREE.Bone(), 'Hips');
  aHips.add(named(new THREE.Bone(), 'Spine'));
  const aHelper = named(new THREE.Object3D(), 'Hips');
  animRoot.add(aHips, aHelper, named(new THREE.Object3D(), 'Prop'));
  uniquifyNodeNames(animRoot);
  assert.equal(aHips.name, 'Hips', '骨骼保留原名');
  assert.equal(aHelper.name, 'Hips__2', '重名的辅助物体加后缀');
  animRoot.animations = [new THREE.AnimationClip('Take 001', 2, [
    new THREE.NumberKeyframeTrack('Spine.scale[x]', [0, 1, 2], [1, 2, 3]),
    new THREE.NumberKeyframeTrack('Hips__2.scale[x]', [0, 2], [5, 5]),
    new THREE.NumberKeyframeTrack('Prop.scale[x]', [0, 2], [7, 7]),
  ])];
  const [take] = extractTakes(animRoot);
  assert.equal(take.name, 'Take 001');

  // 模型文件：节点顺序不同（辅助物体在前），没有 Prop
  const modelRoot = new THREE.Group();
  const mHelper = named(new THREE.Object3D(), 'Hips');
  const mHips = named(new THREE.Bone(), 'Hips');
  const mSpine = named(new THREE.Bone(), 'Spine');
  mHips.add(mSpine);
  modelRoot.add(mHelper, mHips);
  uniquifyNodeNames(modelRoot);
  const rt = retargetTake(take, buildBindingIndex(modelRoot));
  assert.equal(rt.total, 3);
  assert.equal(rt.bound, 2, 'Prop 在模型中不存在，轨道被丢弃');
  const target = t => THREE.PropertyBinding.findNode(modelRoot, THREE.PropertyBinding.parseTrackName(t.name).nodeName);
  assert.equal(target(rt.clip.tracks[0]), mSpine);
  assert.equal(target(rt.clip.tracks[1]), mHelper, '辅助物体的轨道绑定到模型里的辅助物体，而不是同名骨骼');

  const sc = subclip(rt.clip, 'Part', 0.5, 1.5);
  assert.ok(Math.abs(sc.duration - 1) < 1e-9);
  assert.deepEqual([...sc.tracks[0].times], [0, 0.5, 1]);
  assert.deepEqual([...sc.tracks[0].values], [1.5, 2, 2.5]);
});

test('geometryCounts：不同位置数、按全部属性合并后的顶点数、缓冲区顶点数', { skip }, async () => {
  const { THREE, geometryCounts } = await loadFbxModule();
  // 两个三角形共用一条边（非索引，6 个缓冲区顶点，4 个不同位置）；
  // 共用边上的一个顶点在两个三角形里 UV 不同（UV 接缝），所以合并后是 5 个顶点
  const pos = [0, 0, 0, 1, 0, 0, 0, 1, 0, /* 第二个三角形 */ 1, 0, 0, 1, 1, 0, 0, 1, 0];
  const uv = [0, 0, 1, 0, 0, 1, /* */ 0.5, 0, 1, 1, 0, 1];
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  const c = geometryCounts(g);
  assert.deepEqual(c, { count: 6, triangles: 2, positions: 4, welded: 5, vertices: 4 });
  assert.equal(geometryCounts(g), c, '结果被缓存');
  // 索引几何体
  const box = new THREE.BoxGeometry(1, 1, 1);
  const cb = geometryCounts(box);
  assert.equal(cb.triangles, 12);
  assert.equal(cb.positions, 8);
  assert.equal(cb.welded, 24);
  // FBX 控制点数（构建补丁写入）优先：两个控制点位置重合时也分别计数
  const g2 = new THREE.BufferGeometry();
  g2.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g2.userData.fbxControlPoints = 5;
  assert.equal(geometryCounts(g2).vertices, 5);
  assert.equal(geometryCounts(g2).positions, 4);
});

test('ASCII FBX 6.x 经转换后由 FBXLoader 解析：蒙皮网格、骨骼、绑定姿态、动画', { skip }, async () => {
  const { THREE, parseFbx } = await loadFbxModule();
  const root = parseFbx(new TextEncoder().encode(sampleFbx6()).buffer);
  const byName = {};
  root.traverse(o => { byName[o.name] = o; });
  const body = byName.Body;
  assert.ok(body && body.isSkinnedMesh, '应生成蒙皮网格');
  assert.deepEqual(body.skeleton.bones.map(b => b.name), ['Hips', 'Spine']);
  assert.ok(byName.Hips.isBone && byName.Spine.isBone);
  assert.equal(byName.Spine.parent, byName.Hips);
  assert.equal(body.geometry.attributes.position.count, 3);
  assert.equal(body.geometry.userData.fbxControlPoints, 3);
  // 绑定姿态下蒙皮不改变顶点（Spine 在 Hips 的 -90° 预旋转下位于 (0,120,0)，与 TransformLink 一致）
  root.updateMatrixWorld(true);
  const v = new THREE.Vector3();
  const rest = [[0, 100, 0], [10, 100, 0], [0, 120, 0]];
  rest.forEach((p, i) => {
    body.getVertexPosition(i, v);
    assert.ok(v.distanceTo(new THREE.Vector3(...p)) < 1e-3, '顶点 ' + i + ' 静止时应在 ' + p + '，实际 ' + v.toArray());
  });
  // 动画：Hips 的 T.Y 关键帧 100 → 95.5 → 90
  assert.equal(root.animations.length, 1);
  const clip = root.animations[0];
  assert.equal(clip.name, 'Take 001');
  assert.ok(Math.abs(clip.duration - 2 * FBX6_FRAME / 46186158000) < 1e-6, String(clip.duration)); // 关键帧时间是 Float32
  const names = clip.tracks.map(t => t.name);
  assert.ok(names.includes('Hips.position') && names.includes('Spine.quaternion'), names.join(','));
  const mixer = new THREE.AnimationMixer(root);
  mixer.clipAction(clip).play();
  mixer.setTime(clip.tracks.find(t => t.name === 'Hips.position').times[1]); // 第 1 帧（循环播放时 t = 时长会回到第 0 帧）
  root.updateMatrixWorld(true);
  body.getVertexPosition(0, v);
  assert.ok(Math.abs(v.y - 95.5) < 1e-3, '第 1 帧 Hips 在 95.5：' + v.y);
});

test('buildSkeletonFigure：为只有骨骼的模型生成随骨骼运动的骨架网格，跳过 IK 辅助骨骼和脚下的根骨骼连线', { skip }, async () => {
  const { THREE, buildSkeletonFigure } = await loadFbxModule();
  const bone = (name, x, y, parent) => {
    const b = new THREE.Bone();
    b.name = name;
    b.position.set(x, y, 0);
    if (parent) parent.add(b);
    return b;
  };
  const root = new THREE.Group();
  const r = bone('root', 0, 0, root);
  const pelvis = bone('pelvis', 0, 100, r);
  const spine = bone('spine', 0, 20, pelvis);
  bone('head', 0, 30, spine);
  const ikRoot = bone('ik_foot_root', 0, 0, r);
  bone('ik_foot_l', 10, 0, ikRoot);
  const fig = buildSkeletonFigure(root);
  assert.ok(fig && fig.isSkinnedMesh);
  assert.equal(fig.userData.upvFigure, true);
  assert.equal(fig.parent, root);
  assert.equal(fig.skeleton.bones.length, 6);
  const used = new Set(fig.geometry.attributes.skinIndex.array);
  assert.deepEqual([...used].sort(), [0, 1, 2, 3]); // 0 是补位；1 pelvis、2 spine、3 head；root(0)→pelvis 与 IK 骨骼不画
  const w = fig.geometry.attributes.skinWeight.array;
  for (let i = 0; i < w.length; i += 4) assert.equal(w[i], 1);
  fig.geometry.computeBoundingBox();
  assert.ok(fig.geometry.boundingBox.min.y > 90, '根骨骼到骨盆的长连线不画：' + fig.geometry.boundingBox.min.y);
  // 骨骼转动时网格跟着动：脊椎绕 Z 轴转 90°，头部关节移到 x≈-30
  spine.rotation.z = Math.PI / 2;
  root.updateMatrixWorld(true);
  fig.computeBoundingBox();
  assert.ok(fig.boundingBox.min.x < -25, '头部应随脊椎转到左侧：' + fig.boundingBox.min.x);

  // 骨架由普通节点（Null）组成时也能生成
  const g = new THREE.Group();
  const a = new THREE.Object3D(); a.name = 'A'; g.add(a);
  const b = new THREE.Object3D(); b.name = 'B'; b.position.y = 10; a.add(b);
  const c = new THREE.Object3D(); c.name = 'C'; c.position.y = 10; b.add(c);
  assert.ok(buildSkeletonFigure(g));
  // 不足两个节点：不生成
  assert.equal(buildSkeletonFigure(new THREE.Group()), null);
});
