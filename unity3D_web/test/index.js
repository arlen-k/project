/**
 * 让 `node --test test/` 也能运行全部测试。
 *
 * Node 22+ 的 `--test` 参数是 glob 模式，传入目录时会把它当成一个模块来运行，
 * 按 CommonJS 规则解析到 test/index.js（也就是本文件）。这里把同目录下的 *.test.mjs 全部导入，
 * 它们注册的测试会在本进程里执行并汇报。
 *
 * 直接运行 `node --test`（默认模式会匹配 test/ 下所有 .js/.mjs）或
 * `node --test "test/*.test.mjs"` 时，各测试文件已经被单独运行，本文件什么也不做，避免重复。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';

if (entry === here) {
  const files = fs.readdirSync(here).filter(f => f.endsWith('.test.mjs')).sort();
  for (const f of files) await import(pathToFileURL(path.join(here, f)).href);
}
