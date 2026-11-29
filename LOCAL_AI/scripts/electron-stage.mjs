// 把桌面版需要的文件整理到 .electron-app/：主进程 main.js、前端构建产物 dist/、图标，和一个精简的 package.json。
//
// 为什么单独整理一个目录：前端依赖（React、ONNX Runtime、Transformers.js 等）已经被 Vite 打包进 dist，
// 如果直接让 electron-builder 打包项目根目录，它会把 package.json 里的 dependencies 连同 node_modules
// 一起塞进安装包（几百 MB）。精简的 package.json 没有任何依赖，安装包里只有真正用到的文件。
import fs from 'node:fs'
import path from 'node:path'

const root = path.join(import.meta.dirname, '..')
const stage = path.join(root, '.electron-app')
const dist = path.join(root, 'dist')

if (!fs.existsSync(path.join(dist, 'index.html'))) {
  console.error('找不到 dist/index.html，请先运行 pnpm build')
  process.exit(1)
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

fs.rmSync(stage, { recursive: true, force: true })
fs.mkdirSync(stage, { recursive: true })
fs.cpSync(dist, path.join(stage, 'dist'), { recursive: true })
// 网页版的 Service Worker 在桌面版里用不到
fs.rmSync(path.join(stage, 'dist', 'sw.js'), { force: true })
fs.copyFileSync(path.join(root, 'electron', 'main.js'), path.join(stage, 'main.js'))
const icon = path.join(root, 'build', 'icon.png')
if (fs.existsSync(icon)) fs.copyFileSync(icon, path.join(stage, 'icon.png'))

fs.writeFileSync(
  path.join(stage, 'package.json'),
  JSON.stringify(
    {
      name: 'localmind',
      productName: 'LocalMind',
      version: pkg.version,
      description: '本地运行的 AI 助手：大模型推理、知识库和语音识别全部在本机完成',
      author: 'LocalMind',
      license: 'UNLICENSED',
      type: 'module',
      main: 'main.js',
    },
    null,
    2,
  ),
)

let bytes = 0
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name)
    if (e.isDirectory()) walk(p)
    else bytes += fs.statSync(p).size
  }
}
walk(stage)
console.log(`桌面版文件已整理到 .electron-app/（${(bytes / 2 ** 20).toFixed(1)} MB）`)
