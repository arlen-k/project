import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePsd, readPsdHeader, PsdError } from '../src/psd.js';
import { decodeTga } from '../src/tga.js';
import { sniffImage, pngInfo } from '../src/imageinfo.js';
import { concat } from './helpers.mjs';

/** PackBits 编码（逐行） */
function packBits(row) {
  const out = [];
  let i = 0;
  while (i < row.length) {
    let run = 1;
    while (i + run < row.length && run < 128 && row[i + run] === row[i]) run++;
    if (run >= 3) { out.push(257 - run, row[i]); i += run; continue; }
    let lit = 0;
    while (i + lit < row.length && lit < 128) {
      if (i + lit + 2 < row.length && row[i + lit] === row[i + lit + 1] && row[i + lit] === row[i + lit + 2]) break;
      lit++;
    }
    out.push(lit - 1, ...row.subarray(i, i + lit));
    i += lit;
  }
  return Uint8Array.from(out);
}

function u16(n) { return new Uint8Array([n >> 8, n & 0xff]); }
function u32(n) { return new Uint8Array([(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]); }

/**
 * 合成 PSD：planes = 通道平面数组（每个 w*h 字节），compression 0/1。
 * layerCount 非 null 时写入一个只含图层计数的“图层与蒙版信息”段。
 */
function makePsd(w, h, planes, { compression = 0, colorMode = 3, layerCount = null } = {}) {
  const head = concat([
    new TextEncoder().encode('8BPS'), u16(1), new Uint8Array(6), u16(planes.length), u32(h), u32(w), u16(8), u16(colorMode),
  ]);
  const colorData = u32(0);
  const resources = concat([u32(4), new Uint8Array([1, 2, 3, 4])]);
  let layers = u32(0);
  if (layerCount != null) {
    const li = concat([u32(2), new Uint8Array(new Int16Array([layerCount]).buffer).reverse()]);
    layers = concat([u32(li.length), li]);
  }
  let image;
  if (compression === 0) {
    image = concat([u16(0), ...planes]);
  } else {
    const counts = [];
    const rows = [];
    for (const p of planes) {
      for (let y = 0; y < h; y++) {
        const r = packBits(p.subarray(y * w, (y + 1) * w));
        counts.push(u16(r.length));
        rows.push(r);
      }
    }
    image = concat([u16(1), ...counts, ...rows]);
  }
  return concat([head, colorData, resources, layers, image]);
}

function gradientPlanes(w, h, n) {
  return Array.from({ length: n }, (_, c) => {
    const p = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p[y * w + x] = c === 3 ? (x < w / 2 ? 0 : 255) : ((x * 16 + y * 3 + c * 50) & 0xff);
    return p;
  });
}

function checkPixels(r, planes, w, h) {
  for (let i = 0; i < w * h; i++) {
    assert.equal(r.data[i * 4], planes[0][i]);
    assert.equal(r.data[i * 4 + 1], planes[1][i]);
    assert.equal(r.data[i * 4 + 2], planes[2][i]);
    assert.equal(r.data[i * 4 + 3], planes[3] ? planes[3][i] : 255);
  }
}

test('PSD RGB 原始数据（3 通道，无 alpha）', () => {
  const w = 37, hh = 11;
  const planes = gradientPlanes(w, hh, 3);
  const r = decodePsd(makePsd(w, hh, planes));
  assert.equal(r.width, w);
  assert.equal(r.height, hh);
  assert.equal(r.hasAlpha, false);
  assert.equal(r.compression, 0);
  checkPixels(r, planes, w, hh);
});

test('PSD RGBA RLE（4 通道）+ 负图层数（合成透明度）', () => {
  const w = 300, hh = 20; // 宽度 > 128 以覆盖多个 PackBits 段
  const planes = gradientPlanes(w, hh, 4);
  planes[1].fill(77, 0, 200); // 长重复段
  const r = decodePsd(makePsd(w, hh, planes, { compression: 1, layerCount: -1 }));
  assert.equal(r.compression, 1);
  assert.equal(r.hasAlpha, true);
  assert.equal(r.layerCount, -1);
  checkPixels(r, planes, w, hh);
});

test('PSD 合成透明度（图层数为负）：去掉白色杂边；用户 alpha 通道不处理', () => {
  // 4 个像素：原色 (200,100,0) 分别以 α = 255 / 128 / 64 / 0 与白色混合后存储
  const c = [200, 100, 0];
  const alphas = [255, 128, 64, 0];
  const planes = [0, 1, 2, 3].map(() => new Uint8Array(4));
  alphas.forEach((a, i) => {
    for (let k = 0; k < 3; k++) planes[k][i] = Math.round(c[k] * a / 255 + 255 * (1 - a / 255));
    planes[3][i] = a;
  });
  for (const compression of [0, 1]) {
    const r = decodePsd(makePsd(4, 1, planes, { compression, layerCount: -1 }));
    assert.equal(r.matteRemoved, true);
    // 不透明与全透明像素保持原样
    assert.deepEqual([...r.data.subarray(0, 4)], [200, 100, 0, 255]);
    assert.deepEqual([...r.data.subarray(12, 16)], [255, 255, 255, 0]);
    // 半透明像素还原成原色（8 位取整误差 ≤ 2）
    for (const i of [1, 2]) {
      for (let k = 0; k < 3; k++) assert.ok(Math.abs(r.data[i * 4 + k] - c[k]) <= 2, 'px' + i + ' ch' + k + ' = ' + r.data[i * 4 + k]);
      assert.equal(r.data[i * 4 + 3], alphas[i]);
    }
  }
  // 没有图层信息 / 图层数为正：第 4 通道是用户 alpha，颜色不做还原
  for (const layerCount of [null, 2]) {
    const r = decodePsd(makePsd(4, 1, planes, { layerCount }));
    assert.equal(r.matteRemoved, false);
    for (let i = 0; i < 4; i++) for (let k = 0; k < 4; k++) assert.equal(r.data[i * 4 + k], planes[k][i]);
  }
  // 灰度 + alpha
  const g = Uint8Array.from([Math.round(40 * 0.5 + 255 * 0.5)]);
  const ga = Uint8Array.from([128]);
  const rg = decodePsd(makePsd(1, 1, [g, ga], { colorMode: 1, layerCount: -1 }));
  assert.ok(Math.abs(rg.data[0] - 40) <= 2 && rg.data[1] === rg.data[0] && rg.data[2] === rg.data[0], String([...rg.data]));
});

test('PSD 5 通道：只用前 4 个，多余通道被忽略', () => {
  const w = 16, hh = 4;
  const planes = gradientPlanes(w, hh, 5);
  const r = decodePsd(makePsd(w, hh, planes, { compression: 1 }));
  checkPixels(r, planes.slice(0, 4), w, hh);
});

test('PSD 灰度', () => {
  const w = 8, hh = 2;
  const g = Uint8Array.from({ length: 16 }, (_, i) => i * 10);
  const r = decodePsd(makePsd(w, hh, [g], { colorMode: 1 }));
  assert.equal(r.data[4 * 5], 50);
  assert.equal(r.data[4 * 5 + 3], 255);
});

test('PSD 错误输入', () => {
  assert.throws(() => readPsdHeader(new Uint8Array(30)), PsdError);
  const ok = makePsd(4, 4, gradientPlanes(4, 4, 3));
  assert.throws(() => decodePsd(ok.subarray(0, ok.length - 10)), PsdError);
  const bad = ok.slice();
  bad[5] = 9; // 版本
  assert.throws(() => decodePsd(bad), /版本/);
});

test('TGA 未压缩 24 位（左下原点）与 RLE 32 位', () => {
  const head = (type, bits, desc) => Uint8Array.from([0, 0, type, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 2, 0, bits, desc]);
  // 2x2，底行先存：BGR
  const raw = concat([head(2, 24, 0), Uint8Array.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255])]);
  const r = decodeTga(raw);
  // 顶行（存储中的第二行）：红、白
  assert.deepEqual([...r.data.subarray(0, 8)], [255, 0, 0, 255, 255, 255, 255, 255]);
  assert.deepEqual([...r.data.subarray(8, 16)], [0, 0, 255, 255, 0, 255, 0, 255]);
  const rle = concat([head(10, 32, 0x28), Uint8Array.from([0x83, 10, 20, 30, 40])]);
  const r2 = decodeTga(rle);
  assert.equal(r2.hasAlpha, true);
  assert.deepEqual([...r2.data.subarray(12, 16)], [30, 20, 10, 40]);
});

test('图片嗅探与 PNG 头信息', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 4, 0, 0, 0, 2, 0, 8, 6, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(sniffImage(png), 'png');
  const info = pngInfo(png);
  assert.equal(info.width, 1024);
  assert.equal(info.height, 512);
  assert.equal(info.hasAlpha, true);
  assert.equal(sniffImage(new TextEncoder().encode('8BPS....')), 'psd');
  assert.equal(sniffImage(new Uint8Array(16)), null);
});
