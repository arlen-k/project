import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { readUnityPackage, normalizePathname, classifyAsset, PackageError } from '../src/package.js';
import { makeTar, gzip, chunkedStream, unityEntries, bytes } from './helpers.mjs';

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function samplePackage() {
  return makeTar(unityEntries([
    { guid: 'aaaa0000000000000000000000000001', pathname: 'Assets/Pack', meta: 'fileFormatVersion: 2\nguid: aaaa0000000000000000000000000001\nfolderAsset: yes\n' },
    { guid: 'aaaa0000000000000000000000000002', pathname: 'Assets/Pack/Models/Hero.FBX\n00', asset: 'Kaydara FBX Binary  \0', meta: 'guid: aaaa0000000000000000000000000002\nModelImporter:\n  globalScale: 0.01\n', preview: PNG_SIG },
    { guid: 'aaaa0000000000000000000000000003', pathname: 'Assets/Pack/Models/Hero@Idle.FBX\r\n', asset: 'anim' },
    { guid: 'aaaa0000000000000000000000000004', pathname: '  Assets\\Pack\\Mat.mat  ', asset: '%YAML 1.1\n' },
    { guid: 'aaaa0000000000000000000000000005', pathname: 'Assets/Pack/<img src=x onerror=alert(1)>.txt', asset: 'evil name' },
  ]));
}

test('normalizePathname 取第一行并规范化', () => {
  assert.equal(normalizePathname('Assets/A.png\n00'), 'Assets/A.png');
  assert.equal(normalizePathname('Assets/A.png\r\n00\r\n'), 'Assets/A.png');
  assert.equal(normalizePathname('\\Assets\\\\B.mat  '), 'Assets/B.mat');
  assert.equal(normalizePathname('Assets/Dir/'), 'Assets/Dir');
});

test('classifyAsset', () => {
  assert.deepEqual(classifyAsset('A/b.FBX', true), { ext: 'fbx', kind: 'model' });
  assert.deepEqual(classifyAsset('A/b.psd', true), { ext: 'psd', kind: 'texture' });
  assert.deepEqual(classifyAsset('A/Folder', false), { ext: '', kind: 'folder' });
  assert.deepEqual(classifyAsset('A/x.weird', true), { ext: 'weird', kind: 'other' });
});

test('读取 gzip(FEXTRA) + tar 的资源包，任意分块', async () => {
  const gz = gzip(samplePackage(), { extra: '{"link":"https://example.invalid/"}' });
  assert.equal(gz[3] & 0x04, 0x04);
  for (const seed of [1, 7, 42]) {
    const progress = [];
    const res = await readUnityPackage(chunkedStream(gz, { seed, max: 300 }), { totalBytes: gz.length, onProgress: p => progress.push(p) });
    assert.equal(res.compressed, true);
    assert.equal(res.read, gz.length);
    const byPath = Object.fromEntries(res.assets.map(a => [a.path, a]));
    assert.deepEqual(Object.keys(byPath).sort(), [
      'Assets/Pack', 'Assets/Pack/<img src=x onerror=alert(1)>.txt', 'Assets/Pack/Mat.mat', 'Assets/Pack/Models/Hero.FBX', 'Assets/Pack/Models/Hero@Idle.FBX',
    ]);
    assert.equal(byPath['Assets/Pack'].kind, 'folder');
    assert.equal(byPath['Assets/Pack'].blob, null);
    const hero = byPath['Assets/Pack/Models/Hero.FBX'];
    assert.equal(hero.kind, 'model');
    assert.equal(hero.isAnimFbx, false);
    assert.ok(hero.preview instanceof Blob);
    assert.equal(hero.preview.type, 'image/png');
    assert.match(hero.meta, /globalScale: 0.01/);
    assert.equal(await hero.blob.text(), 'Kaydara FBX Binary  \0');
    assert.equal(byPath['Assets/Pack/Models/Hero@Idle.FBX'].isAnimFbx, true);
    assert.equal(byPath['Assets/Pack/Mat.mat'].kind, 'material');
    assert.ok(progress.length >= 1);
  }
});

test('未压缩的 tar 也能读取', async () => {
  const tar = samplePackage();
  const res = await readUnityPackage(chunkedStream(tar, { seed: 3, max: 777 }));
  assert.equal(res.compressed, false);
  assert.equal(res.assets.length, 5);
});

test('非资源包给出中文错误', async () => {
  const rnd = new Uint8Array(4096).map((_, i) => (i * 7919) & 0xff);
  await assert.rejects(readUnityPackage(chunkedStream(rnd)), e => e instanceof PackageError && e.code === 'format' && /不是有效的 Unity 资源包/.test(e.message));
  await assert.rejects(readUnityPackage(chunkedStream(new Uint8Array(0))), e => e.code === 'empty');
  // gzip 但内容不是 tar
  await assert.rejects(readUnityPackage(chunkedStream(gzip(bytes('hello world '.repeat(100))))), e => e.code === 'tar' && /不是 tar/.test(e.message));
  // 损坏的 gzip
  const gz = gzip(samplePackage());
  const broken = gz.slice(0, 40);
  await assert.rejects(readUnityPackage(chunkedStream(broken)), e => e instanceof PackageError);
  // tar 但没有 pathname
  const plain = makeTar([{ name: 'readme.txt', data: 'hi' }]);
  await assert.rejects(readUnityPackage(chunkedStream(gzip(plain))), e => e.code === 'nounity');
});

test('截断的资源包返回已解析部分并给出警告', async () => {
  const tar = samplePackage();
  for (const cutAt of [Math.floor(tar.length * 0.6), tar.length - 1024 - 300, tar.length - 1024]) {
    const res = await readUnityPackage(chunkedStream(gzip(tar.subarray(0, cutAt))));
    assert.ok(res.warning && /不完整|中断/.test(res.warning), 'cut ' + cutAt + ': ' + res.warning);
    assert.ok(res.assets.length >= 1);
  }
  // gzip 本身被截断（下载中断）：用不易压缩的较大数据，保证截断前已有条目解出
  let s = 12345;
  const noise = () => Uint8Array.from({ length: 20000 }, () => { s = (s * 1103515245 + 12345) >>> 0; return s >>> 24; });
  const big = makeTar(unityEntries(Array.from({ length: 30 }, (_, i) => ({
    guid: 'c'.repeat(28) + String(i).padStart(4, '0'), pathname: 'Assets/N' + i + '.bin', asset: noise(),
  }))));
  const gz = gzip(big);
  const res = await readUnityPackage(chunkedStream(gz.subarray(0, gz.length - 20), { max: 8192 }));
  assert.ok(res.warning, 'gzip 截断应给出警告');
  assert.ok(res.assets.length > 10 && res.assets.length < 30, String(res.assets.length));
});

test('可取消', async () => {
  const big = makeTar(unityEntries(Array.from({ length: 200 }, (_, i) => ({
    guid: 'b'.repeat(28) + String(i).padStart(4, '0'), pathname: 'Assets/F' + i + '.txt', asset: 'z'.repeat(5000),
  }))));
  const ctrl = new AbortController();
  const p = readUnityPackage(chunkedStream(gzip(big), { max: 64 }), { signal: ctrl.signal, onProgress: () => ctrl.abort() });
  await assert.rejects(p, e => e.name === 'AbortError');
});

// 可选：用真实资源包做集成测试（只读，不复制）：
//   set UPV_PACKAGE=F:\...\xxx.unitypackage && node --test test/
const REAL = process.env.UPV_PACKAGE;
test('真实资源包（UPV_PACKAGE）', { skip: !REAL && '未设置 UPV_PACKAGE' }, async () => {
  const st = fs.statSync(REAL);
  const res = await readUnityPackage(Readable.toWeb(fs.createReadStream(REAL, { highWaterMark: 1 << 20 })), { totalBytes: st.size });
  assert.ok(res.entries > 0);
  assert.ok(res.assets.length > 0);
  assert.equal(res.read, st.size);
  console.log('entries', res.entries, 'assets', res.assets.length, 'previews', res.assets.filter(a => a.preview).length, 'unpacked MB', (res.unpackedBytes / 1048576).toFixed(1));
});
