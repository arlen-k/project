import { prebuiltAppConfig, type AppConfig, type ModelRecord } from '@mlc-ai/web-llm'
import { HF_OFFICIAL, hfHost } from './hf'

/** WebLLM（WebGPU）推荐模型，按推荐顺序排列 */
export const RECOMMENDED_WEBLLM: { id: string; note: string }[] = [
  { id: 'Qwen3-1.7B-q4f16_1-MLC', note: '默认推荐 · 中英均衡 · 支持思考模式' },
  { id: 'Qwen3-4B-q4f16_1-MLC', note: '推理更强 · 中端显卡' },
  { id: 'Qwen3-8B-q4f16_1-MLC', note: '质量最好 · 需 8GB+ 显存' },
  { id: 'Qwen3-0.6B-q4f16_1-MLC', note: '极小 · 核显/低端设备' },
  { id: 'Qwen3.5-2B-q4f16_1-MLC', note: 'Qwen3.5 新版' },
  { id: 'Qwen3.5-4B-q4f16_1-MLC', note: 'Qwen3.5 新版' },
  { id: 'Qwen3.5-9B-q4f16_1-MLC', note: 'Qwen3.5 新版 · 需 8GB+ 显存' },
  { id: 'Qwen2.5-7B-Instruct-q4f16_1-MLC', note: '经典指令模型' },
  { id: 'Qwen2.5-Coder-7B-Instruct-q4f16_1-MLC', note: '代码专精' },
  { id: 'DeepSeek-R1-Distill-Qwen-7B-q4f16_1-MLC', note: 'R1 推理蒸馏' },
  { id: 'Llama-3.2-3B-Instruct-q4f16_1-MLC', note: '英文为主' },
  { id: 'gemma-2-2b-it-q4f16_1-MLC', note: 'Google Gemma' },
  { id: 'Phi-3.5-mini-instruct-q4f16_1-MLC', note: 'Microsoft Phi' },
]

export const DEFAULT_WEBLLM_MODEL = RECOMMENDED_WEBLLM[0].id

/** Transformers.js（ONNX Runtime）跑的 ONNX 模型 */
export interface OnnxModel {
  id: string
  dtype: 'q4f16' | 'q4'
  sizeMB: number
  note: string
  /** 支持 Qwen3 的 enable_thinking 开关 */
  thinking?: boolean
  /**
   * 该精度的外部数据分片数（对应 config.json 里 transformers.js_config.use_external_data_format），
   * 用于判断缓存是否完整。没有分片时省略。
   */
  dataFiles?: number
}

/**
 * ORT WebGPU 后端：Transformers.js + ONNX Runtime WebGPU EP。
 * 速度不如 web-llm，但不依赖 web-llm 的 TVM 内核，在 web-llm 输出异常的显卡上可以正常工作。
 */
export const ORT_WEBGPU_MODELS: OnnxModel[] = [
  { id: 'onnx-community/Qwen3-1.7B-ONNX', dtype: 'q4f16', sizeMB: 1360, note: '默认推荐 · 支持思考模式', thinking: true },
  // 权重拆成 model_q4f16.onnx + model_q4f16.onnx_data + model_q4f16.onnx_data_1
  { id: 'onnx-community/Qwen3-4B-ONNX', dtype: 'q4f16', sizeMB: 2700, note: '质量最好 · 需 4GB+ 显存', thinking: true, dataFiles: 2 },
  { id: 'onnx-community/Qwen3-0.6B-ONNX', dtype: 'q4f16', sizeMB: 543, note: '极小 · 下载快', thinking: true },
  { id: 'onnx-community/Qwen2.5-1.5B-Instruct', dtype: 'q4f16', sizeMB: 1165, note: '无思考模式' },
  { id: 'onnx-community/Qwen2.5-0.5B-Instruct', dtype: 'q4f16', sizeMB: 461, note: '无思考模式 · 最小' },
]

export const DEFAULT_ORT_MODEL = ORT_WEBGPU_MODELS[0].id

/** WebGPU 不可用时的 CPU 兜底模型（Transformers.js + ONNX Runtime WASM） */
export const WASM_MODELS: OnnxModel[] = [
  { id: 'onnx-community/Qwen2.5-0.5B-Instruct', dtype: 'q4', sizeMB: 750, note: 'CPU 可跑' },
  { id: 'onnx-community/Qwen3-0.6B-ONNX', dtype: 'q4', sizeMB: 877, note: 'CPU 可跑 · 带思考', thinking: true },
]

export const DEFAULT_WASM_MODEL = WASM_MODELS[0].id

export function findOnnxModel(id: string, device: 'webgpu' | 'wasm'): OnnxModel | undefined {
  return (device === 'webgpu' ? ORT_WEBGPU_MODELS : WASM_MODELS).find((m) => m.id === id)
}

/** web-llm 模型在 ORT WebGPU 后端里最接近的替代 */
export function ortEquivalent(webllmId: string): string {
  if (/^Qwen3-0\.6B/.test(webllmId)) return 'onnx-community/Qwen3-0.6B-ONNX'
  if (/^Qwen3-1\.7B|^Qwen3\.5-(0\.8|2)B/.test(webllmId)) return 'onnx-community/Qwen3-1.7B-ONNX'
  if (/^Qwen3|^Qwen2\.5-7B|^DeepSeek|-[789]B/.test(webllmId)) return 'onnx-community/Qwen3-4B-ONNX'
  if (/^Qwen2\.5-0\.5B/.test(webllmId)) return 'onnx-community/Qwen2.5-0.5B-Instruct'
  if (/^Qwen2\.5-1\.5B/.test(webllmId)) return 'onnx-community/Qwen2.5-1.5B-Instruct'
  return DEFAULT_ORT_MODEL
}

/** 所有可用的纯文本 LLM（排除 embedding / 多模态） */
export function allLLMRecords(): ModelRecord[] {
  return prebuiltAppConfig.model_list.filter((r) => !r.model_type)
}

export function findRecord(id: string): ModelRecord | undefined {
  return prebuiltAppConfig.model_list.find((r) => r.model_id === id)
}

/** 显卡不支持 shader-f16 时，自动换成 q4f32 版本 */
export function resolveModelForDevice(id: string, hasF16: boolean): string {
  if (hasF16 || !id.includes('q4f16_1')) return id
  const alt = id.replace('q4f16_1', 'q4f32_1')
  return findRecord(alt) ? alt : id
}

/** 根据镜像设置改写模型下载地址 */
export function buildAppConfig(useMirror: boolean): AppConfig {
  const host = hfHost(useMirror)
  return {
    ...prebuiltAppConfig,
    model_list: prebuiltAppConfig.model_list.map((r) => ({
      ...r,
      model: r.model.replace(HF_OFFICIAL, host),
    })),
  }
}

export function supportsThinkingToggle(id: string): boolean {
  return /^Qwen3/i.test(id) || /^onnx-community\/Qwen3-/.test(id)
}

export function shortName(id: string): string {
  return id.replace(/^onnx-community\//, '').replace(/-q4f(16|32)_1-MLC$/, '').replace(/-ONNX$/, '')
}

export function formatSize(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`
}
