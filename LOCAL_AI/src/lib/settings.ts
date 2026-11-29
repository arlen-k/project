import { useSyncExternalStore } from 'react'
import { DEFAULT_ORT_MODEL, DEFAULT_WASM_MODEL, DEFAULT_WEBLLM_MODEL } from './models'
import { EMBED_MODELS } from './embed-models'
import { DEFAULT_ASR_MODEL, type AsrLanguage } from './asr-models'
import type { BackendKind } from './llm/types'

export type BackendPref = 'auto' | BackendKind

export interface Settings {
  backend: BackendPref
  webllmModel: string
  ortModel: string
  wasmModel: string
  embedModel: string
  useMirror: boolean
  contextWindow: number
  temperature: number
  maxTokens: number
  systemPrompt: string
  enableThinking: boolean
  ragEnabled: boolean
  ragTopK: number
  /** 语音输入（Whisper）模型与识别语言 */
  asrModel: string
  asrLanguage: AsrLanguage
  /** 刷新页面后，自动从本地缓存加载上次成功加载的模型 */
  autoLoad: boolean
  /** 上次加载成功且自检通过的模型；手动卸载后清空 */
  lastModel: { kind: BackendKind; id: string } | null
}

export const DEFAULT_SETTINGS: Settings = {
  backend: 'auto',
  webllmModel: DEFAULT_WEBLLM_MODEL,
  ortModel: DEFAULT_ORT_MODEL,
  wasmModel: DEFAULT_WASM_MODEL,
  embedModel: EMBED_MODELS[0].id,
  useMirror: false,
  contextWindow: 4096,
  temperature: 0.7,
  maxTokens: 1024,
  systemPrompt: '你是一个运行在用户电脑本地的 AI 助手，所有计算都在用户设备上完成，不会上传任何数据。请用简洁、准确的中文回答，必要时使用 Markdown。',
  enableThinking: false,
  ragEnabled: true,
  ragTopK: 4,
  asrModel: DEFAULT_ASR_MODEL,
  asrLanguage: 'zh',
  autoLoad: true,
  lastModel: null,
}

const KEY = 'localmind.settings.v1'
const listeners = new Set<() => void>()

function read(): Settings {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) {
      const saved = { ...DEFAULT_SETTINGS, ...JSON.parse(raw) }
      // 旧版本的 'webgpu' 指的就是 web-llm
      if ((saved.backend as string) === 'webgpu') saved.backend = 'webllm'
      return saved
    }
  } catch {
    /* 隐私模式等场景下 localStorage 不可用，使用默认值 */
  }
  return DEFAULT_SETTINGS
}

let current = read()

export function getSettings(): Settings {
  return current
}

export function updateSettings(patch: Partial<Settings>): void {
  current = { ...current, ...patch }
  try {
    localStorage.setItem(KEY, JSON.stringify(current))
  } catch {
    /* ignore */
  }
  listeners.forEach((l) => l())
}

/** 只有记录的正是这个模型时才清除，避免误删别的模型的记录 */
export function forgetLastModel(kind: BackendKind, id: string): void {
  const last = current.lastModel
  if (last && last.kind === kind && last.id === id) updateSettings({ lastModel: null })
}

// 其他标签页改了设置时同步过来；否则本页保存设置时会把旧值（比如已经清除的 lastModel）写回去
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY) return
    current = read()
    listeners.forEach((l) => l())
  })
}

export function subscribeSettings(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export function useSettings(): Settings {
  return useSyncExternalStore(subscribeSettings, () => current)
}
