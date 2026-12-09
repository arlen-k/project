import test from 'node:test';
import assert from 'node:assert/strict';
import { ByteLru } from '../src/textures.js';

const tick = () => new Promise(r => setTimeout(r, 5));

test('ByteLru：按字节预算淘汰最久未用的项，跳过使用中与未完成的项', async () => {
  const evicted = [];
  const pinned = new Set();
  const lru = new ByteLru(100, {
    sizeOf: v => v.bytes,
    onEvict: p => p.then(v => evicted.push(v.id)),
    isPinned: k => pinned.has(k),
  });
  lru.set('a', Promise.resolve({ id: 'a', bytes: 40 }));
  lru.set('b', Promise.resolve({ id: 'b', bytes: 40 }));
  await tick();
  assert.equal(lru.bytes, 80);
  assert.equal(evicted.length, 0);
  lru.get('a'); // a 变成最近使用
  pinned.add('b');
  let resolveC;
  lru.set('c', new Promise(r => { resolveC = r; })); // 未完成：不计字节、不被淘汰
  lru.set('d', Promise.resolve({ id: 'd', bytes: 40 }));
  await tick();
  // 120 > 100：b 使用中被跳过，c 未完成被跳过，淘汰 a
  assert.deepEqual(evicted, ['a']);
  assert.equal(lru.has('b') && lru.has('c') && lru.has('d'), true);
  assert.equal(lru.bytes, 80);
  resolveC({ id: 'c', bytes: 50 });
  await tick();
  // 130 > 100：b 仍在使用被跳过；c 比 d 先插入（更久未用），淘汰 c 后回到预算内
  assert.deepEqual(evicted, ['a', 'c']);
  pinned.clear();
  lru.trim();
  assert.ok(lru.bytes <= 100);
  lru.clear();
  await tick();
  assert.equal(lru.size, 0);
  assert.equal(lru.bytes, 0);
  assert.deepEqual(evicted.sort(), ['a', 'b', 'c', 'd']);
});

test('ByteLru：失败的结果保留（0 字节），delete(k, false) 不调用 onEvict', async () => {
  let n = 0;
  const lru = new ByteLru(10, { sizeOf: v => v.bytes, onEvict: () => { n++; } });
  const bad = Promise.reject(new Error('坏文件'));
  bad.catch(() => {});
  lru.set('bad', bad);
  lru.set('x', Promise.resolve({ bytes: 5 }));
  await tick();
  assert.equal(lru.get('bad'), bad);
  assert.equal(lru.bytes, 5);
  assert.equal(lru.delete('x', false), true);
  assert.equal(n, 0);
  assert.equal(lru.bytes, 0);
  assert.equal(lru.delete('nope'), false);
});
