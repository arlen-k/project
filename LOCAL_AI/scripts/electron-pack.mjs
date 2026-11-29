// 打包桌面版：构建前端 → 整理 .electron-app/ → electron-builder 生成 Windows 安装包，输出到 release/。
//   pnpm electron:pack            生成安装包 release/LocalMind-Setup-<版本>.exe
//   pnpm electron:pack --portable 生成免安装的单文件 release/LocalMind-Portable-<版本>.exe
//   pnpm electron:pack --dir      只生成未打包的目录 release/win-unpacked/（调试用，最快）
//   加 --skip-build               跳过前端构建，直接用现有的 dist/
//
// electron-builder 需要从 GitHub 下载 Electron、NSIS 等打包工具，默认改用 npmmirror 镜像（见 electron-common.mjs）
import { applyMirrorDefaults, runNode, runPnpm } from './electron-common.mjs'

const args = process.argv.slice(2)
const target = args.includes('--dir') ? ['--dir'] : args.includes('--portable') ? ['--win', 'portable'] : ['--win', 'nsis']
const env = applyMirrorDefaults({ ...process.env })

if (!args.includes('--skip-build')) runPnpm(['build'], env)
runNode('scripts/electron-stage.mjs', [], env)
runPnpm(['exec', 'electron-builder', ...target, '--x64', '--publish', 'never'], env)
