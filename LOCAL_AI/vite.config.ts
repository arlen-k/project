import fs from 'node:fs'
import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const root = import.meta.dirname

/**
 * 把 pdf.js 解析中文 PDF 所需的 CMap 字符映射表和标准字体，
 * 从 node_modules 直接托管到 /vendor/ 下：
 * - 开发时：中间件直接读文件返回
 * - 构建时：作为静态资源输出到 dist/vendor/
 * 这样不依赖 jsDelivr 等外部 CDN，国内网络和断网离线都能用。
 */
const VENDOR_DIRS: Record<string, { dir: string; filter?: (f: string) => boolean }> = {
  'pdfjs/cmaps': { dir: path.join(root, 'node_modules/pdfjs-dist/cmaps') },
  'pdfjs/standard_fonts': { dir: path.join(root, 'node_modules/pdfjs-dist/standard_fonts') },
  // 图片解码器（JBIG2 / JPEG2000 / 色彩管理）；配上 wasmUrl 后 pdf.js 的 Worker 会自己取资源
  'pdfjs/wasm': { dir: path.join(root, 'node_modules/pdfjs-dist/wasm') },
}

const MIME: Record<string, string> = {
  '.wasm': 'application/wasm',
  '.mjs': 'text/javascript',
  '.js': 'text/javascript',
}

function vendorAssets(): Plugin {
  return {
    name: 'localmind-vendor-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = decodeURIComponent((req.url ?? '').split('?')[0])
        const m = url.match(/^\/vendor\/(.+)\/([^/]+)$/)
        const entry = m && VENDOR_DIRS[m[1]]
        if (!m || !entry || (entry.filter && !entry.filter(m[2]))) return next()
        const file = path.join(entry.dir, m[2])
        if (!file.startsWith(entry.dir) || !fs.existsSync(file)) return next()
        res.setHeader('Content-Type', MIME[path.extname(file)] ?? 'application/octet-stream')
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
        fs.createReadStream(file).pipe(res)
      })
    },
    generateBundle() {
      for (const [prefix, { dir, filter }] of Object.entries(VENDOR_DIRS)) {
        for (const f of fs.readdirSync(dir)) {
          if (filter && !filter(f)) continue
          this.emitFile({ type: 'asset', fileName: `vendor/${prefix}/${f}`, source: fs.readFileSync(path.join(dir, f)) })
        }
      }
    },
  }
}

// 跨源隔离：开启后 SharedArrayBuffer 可用，ONNX Runtime 的 WASM 才能多线程推理
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
}

export default defineConfig({
  plugins: [react(), tailwindcss(), vendorAssets()],
  // strictPort：端口被占用时直接报错，而不是悄悄换成别的端口
  server: { headers: isolationHeaders, port: 5200, strictPort: true },
  preview: { headers: isolationHeaders, port: 4173 },
  worker: { format: 'es' },
  optimizeDeps: {
    // 这两个包内部用 import.meta.url 定位 wasm，预构建会破坏路径
    exclude: ['@huggingface/transformers', 'onnxruntime-web'],
  },
  build: {
    chunkSizeWarningLimit: 8000,
  },
})
