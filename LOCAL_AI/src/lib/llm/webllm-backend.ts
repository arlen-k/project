import { CreateWebWorkerMLCEngine, type WebWorkerMLCEngine } from '@mlc-ai/web-llm'
import { buildAppConfig, supportsThinkingToggle } from '../models'
import { SELF_TEST_PASS, SELF_TEST_PROMPT } from './selftest'
import { Aborter, settleWithin } from './teardown'
import type { ChatBackend, GenParams, GenStats, LLMMessage, LoadOptions, LoadProgress, SelfTestResult } from './types'

/** WebGPU 推理：@mlc-ai/web-llm，模型跑在独立 Web Worker 中 */
export class WebLLMBackend implements ChatBackend {
  readonly kind = 'webllm' as const
  /** 加载时传给 web-llm 的上下文窗口；KV 缓存按它预分配，之后改设置不会生效 */
  contextWindow?: number
  private engine: WebWorkerMLCEngine | null = null
  private worker: Worker | null = null
  private modelId = ''
  private aborter = new Aborter()

  async load(modelId: string, opts: LoadOptions, onProgress: (p: LoadProgress) => void) {
    // 切换模型时直接销毁旧 Worker，确保显存被完整释放
    await this.dispose()
    this.worker = new Worker(new URL('../../workers/webllm.worker.ts', import.meta.url), {
      type: 'module',
      name: 'webllm',
    })
    this.engine = await CreateWebWorkerMLCEngine(
      this.worker,
      modelId,
      {
        appConfig: buildAppConfig(opts.useMirror),
        initProgressCallback: (r) => onProgress({ progress: r.progress, text: r.text }),
      },
      { context_window_size: opts.contextWindow },
    )
    this.modelId = modelId
    this.contextWindow = opts.contextWindow
  }

  private thinkingBody(enable: boolean) {
    return supportsThinkingToggle(this.modelId) ? { extra_body: { enable_thinking: enable } } : {}
  }

  async generate(messages: LLMMessage[], params: GenParams, onDelta: (text: string) => void): Promise<GenStats> {
    if (!this.engine) throw new Error('模型尚未加载')
    const stream = await this.aborter.race(
      this.engine.chat.completions.create({
        messages,
        stream: true,
        stream_options: { include_usage: true },
        temperature: params.temperature,
        max_tokens: params.maxTokens,
        // 小模型量化后容易陷入复读：用 presence_penalty（只统计已生成的 token）。
        // 不用 repetition_penalty：它会连 prompt 里的 token 一起惩罚，RAG 资料中的关键词反而无法输出。
        top_p: 0.9,
        presence_penalty: 0.5,
        ...this.thinkingBody(!!params.enableThinking),
      }),
    )
    let stats: GenStats = {}
    // 手动迭代：每一步都可以被 dispose() 中止（Worker 被终止后，for await 会永远等下去）
    const it = stream[Symbol.asyncIterator]()
    while (true) {
      const step = await this.aborter.race(it.next())
      if (step.done) break
      const chunk = step.value
      const delta = chunk.choices[0]?.delta?.content
      if (delta) onDelta(delta)
      if (chunk.usage) {
        stats = {
          tokens: chunk.usage.completion_tokens,
          promptTokens: chunk.usage.prompt_tokens,
          decodeTps: chunk.usage.extra?.decode_tokens_per_s,
          prefillTps: chunk.usage.extra?.prefill_tokens_per_s,
        }
      }
    }
    return stats
  }

  async selfTest(): Promise<SelfTestResult> {
    if (!this.engine) throw new Error('模型尚未加载')
    // DeepSeek-R1 蒸馏模型必定先输出 <think>，需要多给一些 token
    const maxTokens = /DeepSeek-R1/i.test(this.modelId) ? 256 : 24
    const r = await this.engine.chat.completions.create({
      messages: [{ role: 'user', content: SELF_TEST_PROMPT }],
      temperature: 0,
      max_tokens: maxTokens,
      ...this.thinkingBody(false),
    })
    await this.engine.resetChat()
    const text = r.choices[0]?.message?.content ?? ''
    return { ok: SELF_TEST_PASS.test(text), sample: text.replace(/<\/?think>/g, '').trim().slice(0, 80) }
  }

  async stop() {
    this.engine?.interruptGenerate()
  }

  /** web-llm 会为多轮对话保留 KV 缓存以复用前缀；换会话时清掉，避免无谓占用和错误复用 */
  async resetContext() {
    await this.engine?.resetChat()
  }

  async dispose() {
    // 先让进行中的生成以错误结束，再卸载；Worker 卡死时最多等 3 秒就强制终止
    this.aborter.abortAll()
    await settleWithin(this.engine?.unload(), 3000)
    this.worker?.terminate()
    this.engine = null
    this.worker = null
    this.modelId = ''
    this.contextWindow = undefined
  }
}
