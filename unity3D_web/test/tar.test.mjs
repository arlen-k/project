import test from 'node:test';
import assert from 'node:assert/strict';
import { TarParser, TarError, parsePax, readNumber, looksLikeTar } from '../src/tar.js';
import { makeTar, tarHeader, splitRandom, bytes } from './helpers.mjs';

const dec = new TextDecoder();

function parseAll(chunks) {
  const out = [];
  const p = new TarParser(e => {
    let n = 0;
    for (const c of e.chunks) n += c.length;
    const buf = new Uint8Array(n);
    let o = 0;
    for (const c of e.chunks) { buf.set(c, o); o += c.length; }
    out.push({ name: e.name, type: e.type, size: e.size, text: dec.decode(buf) });
  });
  for (const c of chunks) p.push(c);
  p.end();
  return out;
}

const sample = () => makeTar([
  { name: 'dir/', type: '5' },
  { name: 'dir/a.txt', data: 'hello' },
  { name: 'empty', data: '' },
  { name: 'exact512', data: 'x'.repeat(512) },
  { name: 'big', data: 'y'.repeat(70000) },
  { name: 'file.txt', prefix: 'some/long/prefix', data: 'with prefix' },
  { name: 'short', pax: { path: 'pax/' + 'p'.repeat(150) + '/名字.txt' }, data: 'pax data' },
  { name: 'L'.repeat(120) + '/gnu-long.bin', gnuLongName: true, data: 'gnu long' },
]);

test('解析基本条目、ustar prefix、pax 与 GNU 长名', () => {
  const out = parseAll([sample()]);
  assert.deepEqual(out.map(e => e.name), [
    'dir/', 'dir/a.txt', 'empty', 'exact512', 'big', 'some/long/prefix/file.txt',
    'pax/' + 'p'.repeat(150) + '/名字.txt', 'L'.repeat(120) + '/gnu-long.bin',
  ]);
  assert.equal(out[0].type, '5');
  assert.equal(out[1].text, 'hello');
  assert.equal(out[2].text, '');
  assert.equal(out[3].text.length, 512);
  assert.equal(out[4].text.length, 70000);
  assert.equal(out[5].text, 'with prefix');
  assert.equal(out[6].text, 'pax data');
  assert.equal(out[7].text, 'gnu long');
});

test('任意分块边界（逐字节、随机块）结果一致', () => {
  const tar = sample();
  const ref = parseAll([tar]);
  const single = [];
  for (let i = 0; i < tar.length; i++) single.push(tar.subarray(i, i + 1));
  assert.deepEqual(parseAll(single), ref);
  for (let seed = 1; seed <= 30; seed++) {
    assert.deepEqual(parseAll(splitRandom(tar, seed, 1 + seed * 97)), ref, 'seed ' + seed);
  }
});

test('pax 全局头 (g) 与单条 size 覆盖', () => {
  const tar = makeTar([
    { globalPax: { comment: 'x' } },
    { name: 'a', pax: { size: '3' }, headerSize: 0, data: 'abc' },
    { name: 'b', data: 'zz' },
  ]);
  const out = parseAll([tar]);
  assert.deepEqual(out.map(e => [e.name, e.text]), [['a', 'abc'], ['b', 'zz']]);
});

test('GNU 头部（ustar 空格魔数）不使用 prefix 区', () => {
  const h = tarHeader({ name: 'gnu.txt', size: 0, gnu: true });
  const tar = new Uint8Array(512 * 3);
  tar.set(h, 0);
  assert.deepEqual(parseAll([tar]).map(e => e.name), ['gnu.txt']);
});

test('校验和错误 / 截断 / 空输入', () => {
  const bad = sample();
  bad[10] ^= 0xff; // 破坏第一个头
  assert.throws(() => parseAll([bad]), e => e instanceof TarError && e.code === 'checksum');
  const tar = sample();
  assert.throws(() => parseAll([tar.subarray(0, 1028)]), e => e instanceof TarError && e.code === 'truncated'); // 数据中间
  assert.throws(() => parseAll([tar.subarray(0, 1500)]), e => e instanceof TarError && e.code === 'truncated'); // 填充中间
  assert.throws(() => parseAll([tar.subarray(0, 1600)]), e => e instanceof TarError && e.code === 'truncated'); // 头部中间
  // 恰好停在条目边界：不抛错，但 complete=false
  const p = new TarParser(() => {});
  p.push(tar.subarray(0, 1536));
  p.end();
  assert.equal(p.complete, false);
  const q = new TarParser(() => {});
  q.push(tar);
  q.end();
  assert.equal(q.complete, true);
  assert.throws(() => parseAll([new Uint8Array(1024)]), e => e instanceof TarError && e.code === 'empty');
  assert.throws(() => parseAll([bytes('this is not a tar archive at all '.repeat(40))]), TarError);
});

test('归档结束后的填充被忽略', () => {
  const tar = makeTar([{ name: 'a', data: '1' }]);
  const withJunk = new Uint8Array(tar.length + 4096);
  withJunk.set(tar);
  withJunk.fill(0x41, tar.length);
  assert.equal(parseAll([withJunk]).length, 1);
});

test('readNumber：八进制、空格、base-256', () => {
  assert.equal(readNumber(bytes('0000644\0'), 0, 8), 0o644);
  assert.equal(readNumber(bytes('  755 \0\0'), 0, 8), 0o755);
  const b = new Uint8Array(12);
  b[0] = 0x80; b[10] = 0x01; b[11] = 0x02;
  assert.equal(readNumber(b, 0, 12), 258);
  assert.ok(Number.isNaN(readNumber(bytes('12x45678'), 0, 8)));
});

test('parsePax 处理多字节字符与多条记录', () => {
  const r = parsePax(bytes('15 path=名字\n13 mtime=1.5\n'));
  assert.equal(r.path, '名字');
  assert.equal(r.mtime, '1.5');
});

test('looksLikeTar', () => {
  assert.equal(looksLikeTar(sample().subarray(0, 512)), true);
  assert.equal(looksLikeTar(new Uint8Array(512)), false);
  assert.equal(looksLikeTar(bytes('x'.repeat(512))), false);
});
