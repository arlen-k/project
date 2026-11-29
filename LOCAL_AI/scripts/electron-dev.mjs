// 开发模式运行桌面版：Electron 窗口直接加载 Vite 开发服务器（http://localhost:5200），改代码会热更新。
// 如果 5200 端口上已经有开发服务器就直接用，否则先启动一个，关闭 Electron 窗口时一并关掉。
//   pnpm electron:dev
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { applyMirrorDefaults, root } from './electron-common.mjs'

const DEV_URL = 'http://localhost:5200'
const require = createRequire(import.meta.url)
// 必须在 require('electron') 之前设置：第一次运行时 electron 包会在这里下载可执行文件
applyMirrorDefaults()
/** electron 包导出的是可执行文件的路径 */
const electronBin = require('electron')

async function isUp() {
  try {
    const res = await fetch(DEV_URL, { signal: AbortSignal.timeout(1500) })
    return res.ok
  } catch {
    return false
  }
}

/** @type {import('node:child_process').ChildProcess | null} */
let vite = null
/** @type {import('node:child_process').ChildProcess | null} */
let child = null

function shutdown(code) {
  child?.kill()
  vite?.kill()
  process.exit(code)
}
process.on('SIGINT', () => shutdown(130))
process.on('SIGTERM', () => shutdown(143))

if (!(await isUp())) {
  console.log('启动 Vite 开发服务器…')
  // 直接用 node 运行 Vite，不经过 pnpm 和 cmd.exe：这样 kill() 结束的就是 Vite 本身。
  // 经过外壳启动时 kill() 只能结束 cmd.exe，Vite 会留在后台继续占着 5200 端口
  const viteBin = path.join(path.dirname(require.resolve('vite/package.json')), 'bin', 'vite.js')
  vite = spawn(process.execPath, [viteBin], { cwd: root, stdio: 'inherit' })
  vite.on('error', (e) => {
    console.error('无法启动 Vite：', e)
    shutdown(1)
  })
  for (let i = 0; i < 60 && !(await isUp()); i++) await new Promise((r) => setTimeout(r, 500))
  if (!(await isUp())) {
    console.error(`Vite 开发服务器没有在 ${DEV_URL} 上启动`)
    shutdown(1)
  }
}

child = spawn(electronBin, [path.join(root, 'electron', 'main.js')], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, LOCALMIND_DEV_URL: DEV_URL },
})
child.on('error', (e) => {
  console.error('无法启动 Electron：', e)
  shutdown(1)
})
child.on('exit', (code) => shutdown(code ?? 0))
