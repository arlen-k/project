// @ts-check
// LocalMind 桌面版主进程（Electron）。
//
// 前端代码和网页版完全相同，这里只做三件事：
// 1. 用自定义协议 app://localmind/ 托管 dist 里的构建产物，并加上跨源隔离响应头（COOP/COEP），
//    这样 SharedArrayBuffer 可用，ONNX Runtime 的 WASM 才能多线程推理。用固定的协议和主机名，
//    是为了让 IndexedDB、OPFS（模型缓存）和 localStorage 的来源（origin）每次启动都一样，数据不会丢
// 2. 安全加固：页面不能使用 Node.js，只能访问本应用的页面，只允许使用麦克风、剪贴板写入和持久化存储
// 3. 只允许运行一个实例：同时开两个窗口会各加载一份模型，容易把显存占满
import { app, BrowserWindow, dialog, Menu, nativeTheme, net, protocol, session, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCHEME = 'app'
const HOST = 'localmind'
const ORIGIN = `${SCHEME}://${HOST}`
const here = path.dirname(fileURLToPath(import.meta.url))
const DIST = path.join(here, 'dist')

/**
 * 开发模式：直接加载 Vite 开发服务器（由 scripts/electron-dev.mjs 设置）。
 * 打包后的程序忽略这个环境变量，而且只接受本机地址，免得被环境变量指向别的网站并获得本应用的权限
 */
function readDevUrl() {
  const raw = app.isPackaged ? '' : process.env.LOCALMIND_DEV_URL || ''
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return u.origin
  } catch {
    /* 非法地址 */
  }
  console.error(`[LocalMind] 忽略非本机的 LOCALMIND_DEV_URL：${raw}`)
  return ''
}
const DEV_URL = readDevUrl()

// 未打包运行（pnpm electron:dev / electron:preview）时用单独的名字，数据目录和单实例锁都与安装版分开，
// 安装版开着的时候也能调试
if (!app.isPackaged) app.setName(DEV_URL ? 'LocalMind Dev' : 'LocalMind Preview')

// 浏览器存储（OPFS 里的模型缓存可能有好几 GB、IndexedDB、localStorage）放到 %LOCALAPPDATA%，
// 默认位置 %APPDATA% 是「漫游」目录，在公司域环境里可能随账号同步，不适合放大文件。必须在 ready 之前设置
{
  const base = process.env.LOCALAPPDATA || app.getPath('appData')
  const sessionDir = path.join(base, app.getName(), 'Session')
  fs.mkdirSync(sessionDir, { recursive: true })
  app.setPath('sessionData', sessionDir)
}

// 所有页面都运行在沙箱里
app.enableSandbox()

// 必须在 app ready 之前注册。standard + secure：让 app:// 像 https 一样拥有稳定的 origin、
// 安全上下文（WebGPU、OPFS、剪贴板都要求），并能使用 fetch、模块 Worker 和流式 WASM 编译
protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true },
  },
])

// 笔记本双显卡时让 Chromium 选用独立显卡（WebGPU 推理快得多）
app.commandLine.appendSwitch('force_high_performance_gpu')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
}

/**
 * 内容安全策略：脚本只能来自本应用（允许 WebAssembly 编译），模型文件可以从任意 https 地址下载
 * （Hugging Face 会跳转到多个 CDN 域名），禁止插件和被嵌入。即使模型输出里混进了恶意内容，也执行不了脚本。
 * script-src 里的 blob:：ONNX Runtime 会把自己的 WebGPU 胶水代码转成 blob: 地址再动态 import（实测不放行就加载失败）。
 * blob: 地址只能由本应用自己的脚本创建，放行它不会让外部代码进来
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' blob:",
  "worker-src 'self' blob:",
  "connect-src 'self' https: data: blob:",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ')

const SECURITY_HEADERS = {
  // 跨源隔离（与网页版的 Vite 配置一致）
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  // 每次都读磁盘上的最新文件：升级安装后不会用到旧版本的缓存
  'Cache-Control': 'no-cache',
}

/** 把 app://localmind/<path> 映射到 dist 里的文件；越出 dist 目录的路径一律拒绝 */
function resolveAppFile(requestUrl) {
  const url = new URL(requestUrl)
  if (url.host !== HOST) return null
  let rel
  try {
    rel = decodeURIComponent(url.pathname)
  } catch {
    return null
  }
  if (rel === '/' || rel === '') rel = '/index.html'
  const file = path.normalize(path.join(DIST, rel))
  if (file !== DIST && !file.startsWith(DIST + path.sep)) return null
  return file
}

async function handleAppRequest(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 })
  const file = resolveAppFile(request.url)
  if (!file) return new Response('Forbidden', { status: 403 })
  try {
    const stat = await fs.promises.stat(file)
    if (!stat.isFile()) return new Response('Not found', { status: 404 })
  } catch {
    return new Response('Not found', { status: 404 })
  }
  const res = await net.fetch(pathToFileURL(file).toString())
  if (!res.ok) return new Response('Not found', { status: 404 })
  const type = MIME[/** @type {keyof typeof MIME} */ (path.extname(file).toLowerCase())] ?? 'application/octet-stream'
  return new Response(request.method === 'HEAD' ? null : res.body, {
    status: 200,
    headers: { ...SECURITY_HEADERS, 'Content-Type': type },
  })
}

/**
 * 本应用自己的页面（打包版是 app://localmind，开发模式是 Vite 开发服务器）。
 * 注意不能比较 URL.origin：Node 里自定义协议的 origin 是字符串 'null'，要比较协议和主机名
 */
function isAppUrl(raw) {
  try {
    const u = new URL(raw)
    if (u.protocol === `${SCHEME}:` && u.host === HOST) return true
    return !!DEV_URL && u.origin === new URL(DEV_URL).origin
  } catch {
    return false
  }
}

/**
 * 页面里的外部链接（例如回答里的网址）用系统默认浏览器打开。只放行 http/https，
 * 其他协议（file:、ms-msdt: 等）在 Windows 上可能被利用来执行程序
 */
function openExternal(raw) {
  try {
    const u = new URL(raw)
    if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) void shell.openExternal(u.toString())
  } catch {
    /* 非法地址，忽略 */
  }
}

/**
 * 只允许本应用的页面使用：麦克风（语音输入）、写剪贴板（复制按钮）、持久化存储（防止模型缓存被浏览器自动清理）。
 * 其他权限一律拒绝（Electron 默认是全部允许）
 */
function setupPermissions() {
  const ses = session.defaultSession
  const ALLOWED = new Set(['media', 'clipboard-sanitized-write', 'persistent-storage'])
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    if (!isAppUrl(details.requestingUrl) || !ALLOWED.has(permission)) return callback(false)
    if (permission === 'media') {
      // 只要声音，不要摄像头
      const types = /** @type {{ mediaTypes?: string[] }} */ (details).mediaTypes ?? []
      return callback(types.length > 0 && types.every((t) => t === 'audio'))
    }
    callback(true)
  })
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => isAppUrl(requestingOrigin) && ALLOWED.has(permission))
}

/** @type {BrowserWindow | null} */
let mainWindow = null

function createWindow() {
  const win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 900,
    minHeight: 600,
    title: 'LocalMind 端侧 AI',
    show: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#09090b' : '#ffffff',
    icon: fs.existsSync(path.join(here, 'icon.png')) ? path.join(here, 'icon.png') : undefined,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      spellcheck: false,
    },
  })
  mainWindow = win
  // 等第一次绘制完成再显示，避免白屏闪一下；万一页面一直没画出来（加载失败、启动时崩溃），8 秒后也要把窗口显示出来，
  // 否则窗口一直隐藏，而单实例锁又会让之后的每次启动都「没反应」
  const showFallback = setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) win.show()
  }, 8000)
  win.once('ready-to-show', () => {
    clearTimeout(showFallback)
    win.show()
  })
  win.on('closed', () => {
    clearTimeout(showFallback)
    if (mainWindow === win) mainWindow = null
  })

  const wc = win.webContents
  wc.on('did-fail-load', (_e, _code, _desc, _url, isMainFrame) => {
    if (isMainFrame && !win.isDestroyed() && !win.isVisible()) win.show()
  })

  // 页面进程崩溃（比如加载大模型时内存不足）：浏览器会显示「喔唷，崩溃啦」和重新加载按钮，桌面版没有菜单栏，
  // 这里弹窗让用户选择重新加载或退出。连续崩溃 3 次以上就不再提供重新加载，免得陷入崩溃循环
  let crashCount = 0
  let dialogOpen = false
  wc.on('render-process-gone', async (_e, details) => {
    if (details.reason === 'clean-exit' || win.isDestroyed() || dialogOpen) return
    crashCount++
    if (!win.isVisible()) win.show()
    const oom = details.reason === 'oom'
    const canRetry = crashCount <= 3
    dialogOpen = true
    const { response } = await dialog.showMessageBox(win, {
      type: 'error',
      title: 'LocalMind',
      message: oom ? '页面因内存不足崩溃了' : `页面崩溃了（${details.reason}）`,
      detail: oom
        ? '通常是模型或文档太大。重新加载后可以换更小的模型，或者在「系统」页释放显存。'
        : canRetry
          ? '可以重新加载页面继续使用，对话记录和已下载的模型不会丢失。'
          : '已经连续崩溃多次，请退出后重新打开；如果仍然出现，请换更小的模型。',
      buttons: canRetry ? ['重新加载', '退出'] : ['退出'],
      defaultId: 0,
      cancelId: canRetry ? 1 : 0,
      noLink: true,
    })
    dialogOpen = false
    if (win.isDestroyed()) return
    if (canRetry && response === 0) wc.reload()
    else app.quit()
  })
  // 页面卡死（主线程长时间无响应）：可以继续等，也可以强制重新加载
  win.on('unresponsive', async () => {
    if (win.isDestroyed() || dialogOpen) return
    dialogOpen = true
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'LocalMind',
      message: '页面没有响应',
      detail: '可能正在处理很大的文档或模型。可以继续等待，也可以重新加载页面（对话记录和已下载的模型不会丢失）。',
      buttons: ['继续等待', '重新加载'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    dialogOpen = false
    if (response === 1 && !win.isDestroyed()) {
      wc.forcefullyCrashRenderer()
      wc.reload()
    }
  })

  // 右键菜单：Electron 没有自带的右键菜单，输入框里的剪切 / 复制 / 粘贴和选中文字的复制都靠它
  wc.on('context-menu', (_e, params) => {
    const f = params.editFlags
    /** @type {Electron.MenuItemConstructorOptions[]} */
    const items = params.isEditable
      ? [
          { role: 'undo', label: '撤销', enabled: f.canUndo },
          { role: 'redo', label: '重做', enabled: f.canRedo },
          { type: 'separator' },
          { role: 'cut', label: '剪切', enabled: f.canCut },
          { role: 'copy', label: '复制', enabled: f.canCopy },
          { role: 'paste', label: '粘贴', enabled: f.canPaste },
          { type: 'separator' },
          { role: 'selectAll', label: '全选', enabled: f.canSelectAll },
        ]
      : params.selectionText.trim()
        ? [{ role: 'copy', label: '复制', enabled: f.canCopy }]
        : []
    if (params.linkURL && /^https?:/i.test(params.linkURL)) {
      if (items.length) items.push({ type: 'separator' })
      items.push({ label: '在浏览器中打开链接', click: () => openExternal(params.linkURL) })
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win })
  })
  // 主窗口只能停留在本应用的页面；其他地址交给系统浏览器
  wc.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return
    event.preventDefault()
    openExternal(url)
  })
  wc.on('will-redirect', (event, url) => {
    if (!isAppUrl(url)) event.preventDefault()
  })
  wc.setWindowOpenHandler(({ url }) => {
    openExternal(url)
    return { action: 'deny' }
  })
  wc.on('will-attach-webview', (event) => event.preventDefault())

  // 去掉了菜单栏，常用快捷键在这里补上：F5/Ctrl+R 刷新，F12/Ctrl+Shift+I 开发者工具，Ctrl+=/-/0 缩放
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const ctrl = input.control || input.meta
    const key = input.key.toLowerCase()
    if (input.key === 'F5' || (ctrl && !input.shift && key === 'r')) {
      wc.reload()
    } else if (input.key === 'F12' || (ctrl && input.shift && key === 'i')) {
      wc.toggleDevTools()
    } else if (ctrl && (key === '=' || key === '+')) {
      wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 5))
    } else if (ctrl && key === '-') {
      wc.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -3))
    } else if (ctrl && key === '0') {
      wc.setZoomLevel(0)
    } else {
      return
    }
    event.preventDefault()
  })

  void win.loadURL(DEV_URL || `${ORIGIN}/`)
}

if (!app.requestSingleInstanceLock()) {
  if (!app.isPackaged) {
    console.error(`[LocalMind] 已有一个「${app.getName()}」在运行（数据目录 ${app.getPath('userData')}），已切换到那个窗口。`)
  }
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (!mainWindow.isVisible()) mainWindow.show()
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  // 任何窗口（包括开发者工具以外的意外创建）都不允许加载 webview 或跳出本应用
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault())
  })

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null)
    protocol.handle(SCHEME, handleAppRequest)
    setupPermissions()
    createWindow()
  })

  app.on('window-all-closed', () => app.quit())
}
