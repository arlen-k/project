// 桌面版脚本共用的小工具：镜像默认值、运行 pnpm 命令。
import { spawnSync } from 'node:child_process'
import path from 'node:path'

export const root = path.join(import.meta.dirname, '..')

/**
 * 下载 Electron 和打包工具时默认使用 npmmirror 镜像（与本项目 npm 包的下载源一致）。
 * pnpm 11 不再读取 .npmrc 里的 electron_mirror，必须用环境变量；已经设置了的以用户设置为准。
 * Electron 45 没有安装脚本，第一次运行 electron 时才下载可执行文件，所以开发 / 预览脚本也要设置
 */
export function applyMirrorDefaults(env = process.env) {
  env.ELECTRON_MIRROR ??= 'https://npmmirror.com/mirrors/electron/'
  env.ELECTRON_BUILDER_BINARIES_MIRROR ??= 'https://npmmirror.com/mirrors/electron-builder-binaries/'
  return env
}

/**
 * 运行 pnpm 子命令，失败时以同样的退出码结束本脚本。
 * 通过 pnpm 运行脚本时 npm_execpath 指向 pnpm 本身，直接用 node 启动它，不经过命令行外壳（cmd.exe）；
 * 直接用 node 运行本脚本时退回到外壳调用
 */
export function runPnpm(args, env = process.env) {
  console.log(`\n> pnpm ${args.join(' ')}`)
  const execPath = process.env.npm_execpath
  const r =
    execPath && /pnpm/i.test(path.basename(execPath))
      ? spawnSync(process.execPath, [execPath, ...args], { cwd: root, stdio: 'inherit', env })
      : spawnSync('pnpm', args, { cwd: root, stdio: 'inherit', env, shell: process.platform === 'win32' })
  if (r.status !== 0) process.exit(r.status ?? 1)
}

export function runNode(script, args = [], env = process.env) {
  console.log(`\n> node ${script} ${args.join(' ')}`)
  const r = spawnSync(process.execPath, [path.join(root, script), ...args], { cwd: root, stdio: 'inherit', env })
  if (r.status !== 0) process.exit(r.status ?? 1)
}
