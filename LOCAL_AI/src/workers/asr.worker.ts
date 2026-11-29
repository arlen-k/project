/// <reference lib="webworker" />
// 本地语音识别 Worker：Whisper（Transformers.js + ONNX Runtime），把 16 kHz 单声道音频转成文字，全程不联网。
//
// 要点（来自实测）：
// - 必须指定语言，否则 Transformers.js 默认按英文处理，中文语音会被「翻译」成英文
// - 只指定中文时，输出偶尔是繁体字、而且没有标点；在解码器开头加一句简体中文提示（<|startofprev|> 提示 <|startoftranscript|>…），
//   输出就会变成带标点的简体中文。提示本身会出现在输出开头，需要截掉
// - WebGPU 上用 fp16：RTX 50 系列有 q4/q8 量化模型在 WebGPU 上静默算错的报告，fp16 已在本机的向量模型上验证过
import * as Comlink from 'comlink'
import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from '@huggingface/transformers'
import { opfsCache } from '../lib/opfs-cache'
import { ORT_WASM_PATHS } from '../lib/ort-paths'

type ProgressFn = (p: { progress: number; text: string }) => void

const SAMPLE_RATE = 16000
/** Whisper 一次处理 30 秒 */
const WINDOW = 30 * SAMPLE_RATE
const FRAME = Math.round(SAMPLE_RATE * 0.03) // 30 ms
/** 简体中文提示：引导模型输出简体字和标点 */
const ZH_PROMPT = '以下是普通话的句子，请使用简体中文和标点符号。'

let asr: AutomaticSpeechRecognitionPipeline | null = null
let loadedKey = ''
let device: 'webgpu' | 'wasm' = 'wasm'

interface WhisperGenerationConfig {
  prev_sot_token_id: number
  decoder_start_token_id: number
  no_timestamps_token_id: number
  lang_to_id: Record<string, number>
  task_to_id: Record<string, number>
}

async function pickDevice(): Promise<{ device: 'webgpu' | 'wasm'; f16: boolean }> {
  try {
    const adapter = await navigator.gpu?.requestAdapter()
    if (adapter) return { device: 'webgpu', f16: adapter.features.has('shader-f16') }
  } catch {
    /* ignore */
  }
  return { device: 'wasm', f16: false }
}

/** 中文：带简体提示的手动解码（p 由调用方传入，整个识别过程中使用同一个实例） */
async function transcribeZh(p: AutomaticSpeechRecognitionPipeline, audio: Float32Array): Promise<string> {
  const tok = p.tokenizer
  const gc = p.model.generation_config as unknown as WhisperGenerationConfig
  const promptIds = tok.encode(` ${ZH_PROMPT}`, { add_special_tokens: false })
  const init = [
    gc.prev_sot_token_id,
    ...promptIds,
    gc.decoder_start_token_id,
    gc.lang_to_id['<|zh|>'],
    gc.task_to_id['transcribe'],
    gc.no_timestamps_token_id,
  ]
  const { input_features } = await (p.processor as unknown as (a: Float32Array) => Promise<{ input_features: unknown }>)(audio)
  const out = (await (p.model as unknown as { generate: (o: object) => Promise<{ tolist(): (number | bigint)[][] }> }).generate({
    inputs: input_features,
    decoder_input_ids: init,
    // Whisper 解码器最多 448 个位置，扣掉提示前缀
    max_new_tokens: 440 - init.length,
  })) as { tolist(): (number | bigint)[][] }
  const ids = out.tolist()[0].map(Number)
  return tok.decode(ids.slice(init.length), { skip_special_tokens: true })
}

const CJK = '[\\u4e00-\\u9fff]'
const PUNCT_RULES: [RegExp, string][] = [
  [new RegExp(`(${CJK})\\s*,\\s*`, 'g'), '$1，'],
  [new RegExp(`(${CJK})\\s*\\?`, 'g'), '$1？'],
  [new RegExp(`(${CJK})\\s*!`, 'g'), '$1！'],
  [new RegExp(`(${CJK})\\s*:\\s*`, 'g'), '$1：'],
  [new RegExp(`(${CJK})\\s*;\\s*`, 'g'), '$1；'],
  [new RegExp(`(${CJK})\\.(?=\\s|$)`, 'g'), '$1。'],
]
/** 模型偶尔会把提示语（或它的前半句）复述在开头 */
const PROMPT_ECHO = /^\s*以下是普通话的句子[，,。.]?\s*(请使用简体中文和标点符号[。.]?)?/

/** 中文语境下把半角标点换成全角，并去掉复述的提示语 */
function tidyChinese(text: string): string {
  let out = text
  for (const [re, to] of PUNCT_RULES) out = out.replace(re, to)
  return out.replace(PROMPT_ECHO, '').trim()
}

/** 整段输出只是提示语的一部分（静音段上常见的「脑补」）：丢弃 */
function isPromptEcho(text: string): boolean {
  const norm = (t: string) => t.replace(/[\s，。,.、！？!?]/g, '')
  const t = norm(text)
  return t.length > 0 && norm(ZH_PROMPT).includes(t)
}

function frameRms(audio: Float32Array, start: number): number {
  let sum = 0
  const end = Math.min(audio.length, start + FRAME)
  for (let i = start; i < end; i++) sum += audio[i] * audio[i]
  return Math.sqrt(sum / Math.max(1, end - start))
}

/**
 * 按 30 ms 分帧判断有没有人声：有声帧累计不足 0.3 秒就算静音。
 * 不用整段平均音量——长录音里一小段轻声说话会被大量静音「平均掉」。Whisper 对静音容易「脑补」出不存在的话
 */
function isSilent(audio: Float32Array): boolean {
  const need = Math.ceil(0.3 / 0.03)
  let voiced = 0
  for (let i = 0; i < audio.length; i += FRAME) {
    if (frameRms(audio, i) > 0.008 && ++voiced >= need) return false
  }
  return true
}

/** 超过 30 秒时切段：在每个 30 秒边界之前 3 秒内找最安静的一帧下刀，避免把一个字切成两半 */
function splitAtQuietPoints(audio: Float32Array): Float32Array[] {
  const out: Float32Array[] = []
  let start = 0
  while (audio.length - start > WINDOW) {
    const hardEnd = start + WINDOW
    let cut = hardEnd
    let quietest = Infinity
    for (let i = hardEnd - 3 * SAMPLE_RATE; i + FRAME <= hardEnd; i += FRAME) {
      const r = frameRms(audio, i)
      if (r < quietest) {
        quietest = r
        cut = i + FRAME
      }
    }
    out.push(audio.subarray(start, cut))
    start = cut
  }
  out.push(audio.subarray(start))
  return out
}

/** Worker 内的操作排队执行：释放模型不会打断正在进行的识别，加载也不会和识别同时进行 */
let queue: Promise<unknown> = Promise.resolve()
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn)
  queue = run.catch(() => {})
  return run
}

/**
 * expectedMB：已知的下载量（显卡 fp16 / CPU int8）。Transformers.js 对 Whisper 估算的总量偏大
 * （实测 whisper-small 显示 802 MB，实际下载 463 MB），进度条用已知值
 */
async function loadModel(
  opts: { modelId: string; remoteHost: string; expectedMB?: { gpu: number; cpu: number } },
  onProgress?: ProgressFn,
): Promise<{ device: string }> {
  env.allowLocalModels = false
  env.remoteHost = opts.remoteHost
  env.useBrowserCache = false
  env.useCustomCache = true
  env.customCache = opfsCache
  const onnx = env.backends.onnx as { wasm?: { wasmPaths?: unknown; numThreads?: number } }
  if (onnx.wasm) {
    onnx.wasm.wasmPaths = ORT_WASM_PATHS
    onnx.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1
  }
  const picked = await pickDevice()
  // 没有 shader-f16 的显卡跑 fp32 Whisper 体积太大，改用 CPU 的 int8 版本
  device = picked.device === 'webgpu' && picked.f16 ? 'webgpu' : 'wasm'
  const key = `${opts.modelId}|${device}`
  if (asr && loadedKey === key) return { device }
  await asr?.dispose()
  asr = null
  loadedKey = ''
  const dtype =
    device === 'webgpu'
      ? { encoder_model: 'fp16', decoder_model_merged: 'fp16' }
      : { encoder_model: 'q8', decoder_model_merged: 'q8' }
  const expected = opts.expectedMB ? (device === 'webgpu' ? opts.expectedMB.gpu : opts.expectedMB.cpu) : 0
  asr = (await pipeline('automatic-speech-recognition', opts.modelId, {
    device,
    dtype: dtype as never,
    progress_callback: (p) => {
      if (p.status === 'progress_total') {
        const loaded = p.loaded / 2 ** 20
        const total = expected || p.total / 2 ** 20
        onProgress?.({
          progress: Math.min(1, loaded / total),
          text: `下载语音模型 ${loaded.toFixed(0)} / ${expected ? '约 ' : ''}${total.toFixed(0)} MB`,
        })
      }
    },
  })) as AutomaticSpeechRecognitionPipeline
  loadedKey = key
  return { device }
}

async function transcribeAll(audio: Float32Array, language: 'zh' | 'en') {
  const p = asr
  if (!p) throw new Error('语音模型尚未加载')
  const t0 = performance.now()
  if (isSilent(audio)) return { text: '', seconds: 0, silent: true }
  let text: string
  if (language === 'en') {
    // 英文直接用管道自带的分段（30 秒窗口、5 秒重叠，重复部分会被合并）
    const r = (await p(audio, { language: 'en', task: 'transcribe', chunk_length_s: 30, stride_length_s: 5 })) as { text: string }
    text = r.text.trim()
  } else {
    const parts: string[] = []
    for (const piece of splitAtQuietPoints(audio)) {
      if (isSilent(piece)) continue
      const t = tidyChinese(await transcribeZh(p, piece))
      if (t && !isPromptEcho(t)) parts.push(t)
    }
    text = parts.join('')
  }
  return { text, seconds: (performance.now() - t0) / 1000, silent: !text }
}

const api = {
  load(
    opts: { modelId: string; remoteHost: string; expectedMB?: { gpu: number; cpu: number } },
    onProgress?: ProgressFn,
  ): Promise<{ device: string }> {
    return serial(() => loadModel(opts, onProgress))
  },

  /** audio：16 kHz 单声道 PCM。超过 30 秒时在安静处切段依次识别 */
  transcribe(audio: Float32Array, language: 'zh' | 'en'): Promise<{ text: string; seconds: number; silent: boolean }> {
    return serial(() => transcribeAll(audio, language))
  },

  release(): Promise<boolean> {
    return serial(async () => {
      if (!asr) return false
      await asr.dispose()
      asr = null
      loadedKey = ''
      return true
    })
  },
}

export type AsrApi = typeof api
Comlink.expose(api)
