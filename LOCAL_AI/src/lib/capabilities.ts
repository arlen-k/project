export interface Capabilities {
  webgpu: boolean
  webgpuError?: string
  adapter?: { vendor: string; architecture: string; description: string; device: string }
  shaderF16: boolean
  maxBufferMB?: number
  maxStorageBindingMB?: number
  wasm: boolean
  wasmSimd: boolean
  wasmThreads: boolean
  crossOriginIsolated: boolean
  webnn: boolean
  cores: number
  deviceMemoryGB?: number
  storage?: { usage: number; quota: number; persisted: boolean }
}

// 最小 SIMD 模块（来自 wasm-feature-detect）
const SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
])

export async function detectCapabilities(): Promise<Capabilities> {
  const caps: Capabilities = {
    webgpu: false,
    shaderF16: false,
    wasm: typeof WebAssembly === 'object',
    wasmSimd: false,
    wasmThreads: false,
    crossOriginIsolated: self.crossOriginIsolated === true,
    webnn: 'ml' in navigator,
    cores: navigator.hardwareConcurrency ?? 1,
    deviceMemoryGB: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
  }

  if (caps.wasm) {
    try {
      caps.wasmSimd = WebAssembly.validate(SIMD_PROBE)
    } catch {
      /* ignore */
    }
    caps.wasmThreads = caps.crossOriginIsolated && typeof SharedArrayBuffer === 'function'
  }

  if ('gpu' in navigator && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
      if (adapter) {
        caps.webgpu = true
        caps.shaderF16 = adapter.features.has('shader-f16')
        caps.maxBufferMB = Math.round(adapter.limits.maxBufferSize / 2 ** 20)
        caps.maxStorageBindingMB = Math.round(adapter.limits.maxStorageBufferBindingSize / 2 ** 20)
        const info = adapter.info
        caps.adapter = {
          vendor: info?.vendor ?? '',
          architecture: info?.architecture ?? '',
          description: info?.description ?? '',
          device: info?.device ?? '',
        }
      } else {
        caps.webgpuError = '没有找到可用的显卡（可能是显卡驱动太旧或被禁用）'
      }
    } catch (e) {
      caps.webgpuError = String(e)
    }
  } else {
    caps.webgpuError = '当前环境不支持显卡加速'
  }

  caps.storage = await storageInfo()
  return caps
}

export async function storageInfo(): Promise<Capabilities['storage']> {
  try {
    const est = await navigator.storage.estimate()
    const persisted = (await navigator.storage.persisted?.()) ?? false
    return { usage: est.usage ?? 0, quota: est.quota ?? 0, persisted }
  } catch {
    return undefined
  }
}

export function formatBytes(n: number): string {
  if (!n) return '0 B'
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)))
  return `${(n / 1024 ** i).toFixed(i >= 3 ? 2 : i ? 1 : 0)} ${u[i]}`
}
