/// <reference lib="webworker" />
// Transformers.js 推理 Worker（ONNX Runtime），两种设备：
// - webgpu：ONNX Runtime WebGPU EP。在 web-llm 输出异常的显卡上（例如部分 RTX 50 系列）依然能算对
// - wasm：没有 WebGPU 时用 CPU（SIMD + 多线程）跑小模型
// 通过 Comlink 暴露成 Promise 风格的 API。
import * as Comlink from 'comlink'
import {
  InterruptableStoppingCriteria,
  TextStreamer,
  env,
  pipeline,
  type TextGenerationPipeline,
} from '@huggingface/transformers'
import { opfsCache } from '../lib/opfs-cache'
import { ORT_WASM_PATHS } from '../lib/ort-paths'

export interface TjsLoadOptions {
  modelId: string
  dtype: 'q4f16' | 'q4'
  device: 'webgpu' | 'wasm'
  remoteHost: string
}

export interface TjsGenParams {
  temperature: number
  maxTokens: number
  /** 仅对支持思考开关的模型（Qwen3）传入，其他模型为 undefined */
  enableThinking?: boolean
}

export interface TjsGenStats {
  tokens: number
  seconds: number
  ttft: number
  decodeTps: number
}

type ProgressFn = (p: { progress: number; text: string }) => void

let generator: TextGenerationPipeline | null = null
let loadedKey = ''
const stopper = new InterruptableStoppingCriteria()

const api = {
  async load(opts: TjsLoadOptions, onProgress: ProgressFn): Promise<void> {
    env.allowLocalModels = false
    env.remoteHost = opts.remoteHost
    // 大模型文件存 OPFS（Cache API 存不下几百 MB 的单个文件）
    env.useBrowserCache = false
    env.useCustomCache = true
    env.customCache = opfsCache
    const onnx = env.backends.onnx as { wasm?: { wasmPaths?: unknown; numThreads?: number } }
    if (onnx.wasm) {
      onnx.wasm.wasmPaths = ORT_WASM_PATHS
      onnx.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 4) : 1
    }
    const key = `${opts.device}|${opts.modelId}|${opts.dtype}`
    if (generator && loadedKey === key) return
    await generator?.dispose()
    generator = null
    loadedKey = ''

    generator = (await pipeline('text-generation', opts.modelId, {
      device: opts.device,
      dtype: opts.dtype,
      progress_callback: (p) => {
        if (p.status === 'progress_total') {
          onProgress({
            progress: p.progress / 100,
            text: `下载模型 ${(p.loaded / 2 ** 20).toFixed(0)} / ${(p.total / 2 ** 20).toFixed(0)} MB`,
          })
        } else if (p.status === 'ready') {
          onProgress({ progress: 1, text: '编译计算图…' })
        }
      },
    })) as TextGenerationPipeline
    loadedKey = key
  },

  async generate(
    messages: { role: string; content: string }[],
    params: TjsGenParams,
    onDelta: (text: string) => void,
  ): Promise<TjsGenStats> {
    if (!generator) throw new Error('模型尚未加载')
    stopper.reset()
    let tokens = 0
    let firstAt = 0
    const streamer = new TextStreamer(generator.tokenizer, {
      skip_prompt: true,
      skip_special_tokens: true,
      callback_function: (t: string) => onDelta(t),
      token_callback_function: () => {
        tokens++
        if (!firstAt) firstAt = performance.now()
      },
    })
    const start = performance.now()
    await generator(messages, {
      max_new_tokens: params.maxTokens,
      temperature: params.temperature,
      do_sample: params.temperature > 0,
      top_p: 0.9,
      streamer,
      stopping_criteria: stopper,
      // Qwen3 的思考开关通过聊天模板参数传入
      ...(params.enableThinking === undefined ? {} : { tokenizer_encode_kwargs: { enable_thinking: params.enableThinking } }),
    })
    const end = performance.now()
    const decodeSec = firstAt ? (end - firstAt) / 1000 : 0
    return {
      tokens,
      seconds: (end - start) / 1000,
      ttft: firstAt ? (firstAt - start) / 1000 : 0,
      decodeTps: decodeSec > 0 && tokens > 1 ? (tokens - 1) / decodeSec : 0,
    }
  },

  /** 用模型自己的分词器统计 token 数（不含特殊 token；聊天模板的开销由调用方另加） */
  countTokens(texts: string[]): number[] {
    if (!generator) throw new Error('模型尚未加载')
    const tok = generator.tokenizer
    return texts.map((t) => (t ? tok.encode(t, { add_special_tokens: false }).length : 0))
  },

  stop(): void {
    stopper.interrupt()
  },

  async unload(): Promise<void> {
    await generator?.dispose()
    generator = null
    loadedKey = ''
  },
}

export type TjsLLMApi = typeof api
Comlink.expose(api)
