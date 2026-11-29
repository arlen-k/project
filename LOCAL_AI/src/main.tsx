import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import 'katex/dist/katex.min.css'
import './index.css'
import App from './App'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// 生产环境注册 Service Worker：缓存应用外壳实现离线秒开，并为静态托管补上 COOP/COEP 响应头。
// 桌面版（Electron，app:// 协议）不需要：文件本来就在本地，隔离响应头由主进程直接加上
const isDesktopApp = location.protocol === 'app:'
if (import.meta.env.PROD && !isDesktopApp && 'serviceWorker' in navigator) {
  window.addEventListener('load', async () => {
    try {
      await navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`)
      await navigator.serviceWorker.ready
      // 首次安装后，页面需要由 SW 接管才能拿到跨源隔离头，刷新一次即可
      if (!self.crossOriginIsolated && !sessionStorage.getItem('localmind.coi-reload')) {
        sessionStorage.setItem('localmind.coi-reload', '1')
        location.reload()
      }
    } catch (e) {
      console.warn('Service Worker 注册失败', e)
    }
  })
}
