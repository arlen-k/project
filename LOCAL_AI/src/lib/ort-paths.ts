// ONNX Runtime Web 的 wasm 运行时由 Vite 作为静态资源打包（带 hash，同站托管），
// 不走 Transformers.js 默认的 jsDelivr CDN：国内网络更稳，断网也能用。
import ortMjs from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url'
import ortWasm from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url'

export const ORT_WASM_PATHS = {
  mjs: new URL(ortMjs, self.location.href).href,
  wasm: new URL(ortWasm, self.location.href).href,
}
