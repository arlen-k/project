import * as Comlink from 'comlink'
import type { TjsLLMApi } from '../../workers/tjs-llm.worker'
import { hfHost } from '../hf'
import { findOnnxModel } from '../models'
import { SELF_TEST_PASS, SELF_TEST_PROMPT } from './selftest'
import { Aborter, settleWithin } from './teardown'
import type { ChatBackend, GenParams, GenStats, LLMMessage, LoadOptions, LoadProgress, SelfTestResult } from './types'

/**
 * Transformers.js 后端（ONNX Runtime），通过 Comlink 调用 Worker。
 * kind = 'ort-webgpu' 用显卡，kind = 'wasm' 用 CPU。
 */
export class TransformersBackend implements ChatBackend {
  private worker: Worker | null = null
  private api: Comlink.Remote<TjsLLMApi> | null = null
  private thinking = false
  private aborter = new Aborter()
  /** 销毁后不再悄悄新建 Worker（否则会留下没人管理的 Worker 占着显存） */
  private disposed = false

  readonly kind: 'ort-webgpu' | 'wasm'

  constructor(kind: 'ort-webgpu' | 'wasm') {
    this.kind = kind
  }

  private get device(): 'webgpu' | 'wasm' {
    return this.kind === 'ort-webgpu' ? 'webgpu' : 'wasm'
  }

  private ensureWorker() {
    if (this.disposed) throw new Error('模型已卸载')
    if (!this.api) {
      this.worker = new Worker(new URL('../../workers/tjs-llm.worker.ts', import.meta.url), {
        type: 'module',
        name: `tjs-${this.device}`,
      })
      this.api = Comlink.wrap<TjsLLMApi>(this.worker)
    }
    return this.api
  }

  async load(modelId: string, opts: LoadOptions, onProgress: (p: LoadProgress) => void) {
    const api = this.ensureWorker()
    const model = findOnnxModel(modelId, this.device)
    this.thinking = !!model?.thinking
    onProgress({ progress: 0, text: `初始化推理引擎（${this.device === 'webgpu' ? '显卡' : 'CPU'}）…` })
    await this.aborter.race(
      api.load(
        {
          modelId,
          dtype: model?.dtype ?? (this.device === 'webgpu' ? 'q4f16' : 'q4'),
          device: this.device,
          remoteHost: hfHost(opts.useMirror),
        },
        Comlink.proxy(onProgress),
      ),
    )
  }

  async generate(messages: LLMMessage[], params: GenParams, onDelta: (text: string) => void): Promise<GenStats> {
    const api = this.ensureWorker()
    const r = await this.aborter.race(
      api.generate(
        messages,
        {
          temperature: params.temperature,
          maxTokens: params.maxTokens,
          enableThinking: this.thinking ? !!params.enableThinking : undefined,
        },
        Comlink.proxy(onDelta),
      ),
    )
    return { tokens: r.tokens, decodeTps: r.decodeTps, ttft: r.ttft }
  }

  async countTokens(texts: string[]): Promise<number[]> {
    return this.aborter.race(this.ensureWorker().countTokens(texts))
  }

  /** 与 web-llm 用同一个测试问题，结果可以横向比较 */
  async selfTest(): Promise<SelfTestResult> {
    let text = ''
    await this.aborter.race(
      this.ensureWorker().generate(
        [{ role: 'user', content: SELF_TEST_PROMPT }],
        { temperature: 0, maxTokens: 24, enableThinking: this.thinking ? false : undefined },
        Comlink.proxy((d: string) => {
          text += d
        }),
      ),
    )
    return { ok: SELF_TEST_PASS.test(text), sample: text.trim().slice(0, 80) }
  }

  async stop() {
    await this.api?.stop()
  }

  async dispose() {
    this.disposed = true
    // 先让进行中的调用以错误结束（releaseProxy 会丢掉它们的回调，否则会永远挂起），再卸载
    this.aborter.abortAll()
    await settleWithin(this.api?.unload(), 3000)
    this.api?.[Comlink.releaseProxy]()
    this.worker?.terminate()
    this.api = null
    this.worker = null
  }
}
