/**
 * - webllm：@mlc-ai/web-llm（TVM 编译的 WebGPU 内核），速度最快
 * - ort-webgpu：Transformers.js + ONNX Runtime WebGPU EP，兼容性好
 * - wasm：Transformers.js + ONNX Runtime WASM，纯 CPU 兜底
 */
export type BackendKind = 'webllm' | 'ort-webgpu' | 'wasm'

/** 界面上显示的名字：只说用什么硬件推理，不出现技术框架名 */
export const BACKEND_LABEL: Record<BackendKind, string> = {
  webllm: '显卡 · 实验引擎',
  'ort-webgpu': '显卡',
  wasm: 'CPU',
}

/** 旧版本保存在对话记录里的后端名（框架名），显示时换成现在的叫法 */
const LEGACY_BACKEND_LABEL: Record<string, string> = {
  WebLLM: BACKEND_LABEL.webllm,
  'ORT WebGPU': BACKEND_LABEL['ort-webgpu'],
  WASM: BACKEND_LABEL.wasm,
}

export function displayBackend(label: string): string {
  return LEGACY_BACKEND_LABEL[label] ?? label
}

export interface LoadProgress {
  /** 0 ~ 1 */
  progress: number
  text: string
}

export interface LoadOptions {
  useMirror: boolean
  contextWindow: number
}

export interface GenParams {
  temperature: number
  maxTokens: number
  enableThinking?: boolean
}

export interface GenStats {
  tokens?: number
  promptTokens?: number
  decodeTps?: number
  prefillTps?: number
  /** 首字延迟（秒） */
  ttft?: number
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/** 加载后的自检结果：用一个简单问题检查模型输出是否正常 */
export interface SelfTestResult {
  ok: boolean
  sample: string
}

/** 统一的推理后端接口：三种后端都实现它 */
export interface ChatBackend {
  readonly kind: BackendKind
  /** 加载时确定、之后无法更改的上下文窗口（WebLLM 按它预分配 KV 缓存）；没有固定窗口的后端不设置 */
  readonly contextWindow?: number
  load(modelId: string, opts: LoadOptions, onProgress: (p: LoadProgress) => void): Promise<void>
  generate(messages: LLMMessage[], params: GenParams, onDelta: (text: string) => void): Promise<GenStats>
  /** 可选：加载后自检 */
  selfTest?(): Promise<SelfTestResult>
  /** 可选：用模型自己的分词器精确统计 token 数（没有时用保守估算） */
  countTokens?(texts: string[]): Promise<number[]>
  /** 可选：清除为当前会话保留的 KV 缓存状态（换会话时调用） */
  resetContext?(): Promise<void>
  stop(): Promise<void>
  dispose(): Promise<void>
}
