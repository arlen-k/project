/** 本地语音识别（Whisper，Transformers.js）可选的模型；体积为首次下载量 */
export interface AsrModel {
  id: string
  label: string
  /** WebGPU（fp16 编码器 + fp16 解码器）下载量 */
  gpuMB: number
  /** WASM / CPU（int8 量化）下载量 */
  cpuMB: number
}

export const ASR_MODELS: AsrModel[] = [
  { id: 'onnx-community/whisper-small', label: 'Whisper Small · 中文更准（推荐）', gpuMB: 463, cpuMB: 238 },
  { id: 'onnx-community/whisper-base', label: 'Whisper Base · 更快更小', gpuMB: 139, cpuMB: 73 },
]

export const DEFAULT_ASR_MODEL = ASR_MODELS[0].id

export type AsrLanguage = 'zh' | 'en'
