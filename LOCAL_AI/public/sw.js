// LocalMind Service Worker
// 1. 缓存应用外壳（HTML/JS/CSS/wasm），断网也能打开页面；模型文件由 WebLLM / Transformers.js 自己缓存在 Cache API
// 2. 给同源响应补上 COOP/COEP 头，让部署在 GitHub Pages 等无法配置响应头的静态托管上也能开启 WASM 多线程
const CACHE = 'localmind-shell-v1'

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k.startsWith('localmind-shell-') && k !== CACHE) await caches.delete(k)
      await self.clients.claim()
    })(),
  )
})

function withIsolation(res) {
  if (!res || res.status === 0 || res.type === 'opaque') return res
  const headers = new Headers(res.headers)
  headers.set('Cross-Origin-Opener-Policy', 'same-origin')
  headers.set('Cross-Origin-Embedder-Policy', 'credentialless')
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

self.addEventListener('fetch', (event) => {
  const req = event.request
  const url = new URL(req.url)
  if (req.method !== 'GET' || url.origin !== self.location.origin) return

  if (req.mode === 'navigate') {
    // 页面：网络优先，失败回退缓存
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req)
          const cache = await caches.open(CACHE)
          cache.put(req, res.clone())
          return withIsolation(res)
        } catch {
          const hit = (await caches.match(req)) || (await caches.match(self.registration.scope))
          return withIsolation(hit) || new Response('offline', { status: 503 })
        }
      })(),
    )
    return
  }

  // 静态资源（文件名带 hash）：缓存优先
  event.respondWith(
    (async () => {
      const hit = await caches.match(req)
      if (hit) return withIsolation(hit)
      const res = await fetch(req)
      if (res.ok) {
        const cache = await caches.open(CACHE)
        cache.put(req, res.clone())
      }
      return withIsolation(res)
    })(),
  )
})
