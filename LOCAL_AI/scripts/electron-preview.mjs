// 构建前端并用 Electron 直接运行整理好的 .electron-app/，效果和安装版一样，但不用打安装包。
// 未打包运行时程序名是「LocalMind Preview」，数据目录和单实例锁都与安装版分开，安装版开着也能运行。
//   pnpm electron:preview             构建后运行
//   pnpm electron:preview --skip-build 直接用现有的 dist/
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { applyMirrorDefaults, root, runNode, runPnpm } from './electron-common.mjs'

// 必须在 require('electron') 之前设置：第一次运行时 electron 包会在这里下载可执行文件
applyMirrorDefaults()
const args = process.argv.slice(2)
if (!args.includes('--skip-build')) runPnpm(['build'])
runNode('scripts/electron-stage.mjs')

const electronBin = createRequire(import.meta.url)('electron')
const child = spawn(electronBin, [path.join(root, '.electron-app')], { cwd: root, stdio: 'inherit' })
child.on('error', (e) => {
  console.error('无法启动 Electron：', e)
  process.exit(1)
})
child.on('exit', (code) => process.exit(code ?? 0))
