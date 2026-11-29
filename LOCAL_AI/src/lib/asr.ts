import * as Comlink from 'comlink'
import type { AsrApi } from '../workers/asr.worker'
import { ASR_MODELS, type AsrLanguage } from './asr-models'
import { hfHost } from './hf'

let api: Comlink.Remote<AsrApi> | null = null
/** 已确认加载成功的模型；加载开始时先清空，失败后不会误以为旧模型还在 */
let loadedKey = ''
let loading: Promise<void> | null = null
let loadingKey = ''

/** 语音识别 Worker 的 Comlink 客户端（懒加载，第一次用麦克风时才启动） */
function asrApi(): Comlink.Remote<AsrApi> {
  api ??= Comlink.wrap<AsrApi>(new Worker(new URL('../workers/asr.worker.ts', import.meta.url), { type: 'module', name: 'asr' }))
  return api
}

/** 确保模型已加载；同一模型的重复调用复用同一次加载，换模型时等前一次加载结束再开始 */
export function ensureAsr(modelId: string, useMirror: boolean, onProgress?: (text: string) => void): Promise<void> {
  const key = `${modelId}|${useMirror}`
  if (!loading && loadedKey === key) return Promise.resolve()
  if (loading) {
    if (loadingKey === key) return loading
    return loading.catch(() => {}).then(() => ensureAsr(modelId, useMirror, onProgress))
  }
  const m = ASR_MODELS.find((x) => x.id === modelId)
  loadedKey = ''
  loadingKey = key
  loading = asrApi()
    .load(
      { modelId, remoteHost: hfHost(useMirror), expectedMB: m ? { gpu: m.gpuMB, cpu: m.cpuMB } : undefined },
      onProgress ? Comlink.proxy((p: { text: string }) => onProgress(p.text)) : undefined,
    )
    .then(() => {
      loadedKey = key
    })
    .finally(() => {
      loading = null
      loadingKey = ''
    })
  return loading
}

export async function transcribe(audio: Float32Array, language: AsrLanguage) {
  // 音频数组直接转移给 Worker，不复制
  return asrApi().transcribe(Comlink.transfer(audio, [audio.buffer]), language)
}

/** 释放语音模型占用的显存；正在加载时等加载结束再释放；下次使用时自动重新加载 */
export async function releaseAsr(): Promise<boolean> {
  if (!api) return false
  if (loading) await loading.catch(() => {})
  loadedKey = ''
  return api.release()
}

/** 把录音解码并重采样成 Whisper 需要的 16 kHz 单声道 Float32；解码失败（录音太短、为空）返回空数组 */
export async function decodeTo16kMono(buf: ArrayBuffer): Promise<Float32Array> {
  if (buf.byteLength === 0) return new Float32Array(0)
  try {
    // OfflineAudioContext 不需要用户手势，decodeAudioData 会自动重采样到 context 的采样率
    const ctx = new OfflineAudioContext(1, 1, 16000)
    const audio = await ctx.decodeAudioData(buf)
    if (audio.numberOfChannels === 1) return audio.getChannelData(0).slice()
    const out = new Float32Array(audio.length)
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const ch = audio.getChannelData(c)
      for (let i = 0; i < ch.length; i++) out[i] += ch[i] / audio.numberOfChannels
    }
    return out
  } catch {
    return new Float32Array(0)
  }
}

/** 麦克风录音：开始 / 结束（返回 16 kHz 单声道音频）/ 取消 */
export class VoiceRecorder {
  private rec: MediaRecorder | null = null
  private stream: MediaStream | null = null
  private chunks: Blob[] = []
  private stopped: Promise<void> = Promise.resolve()

  async start(): Promise<void> {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    })
    try {
      this.chunks = []
      const rec = new MediaRecorder(this.stream)
      rec.ondataavailable = (e) => e.data.size && this.chunks.push(e.data)
      // 无论是我们主动停止、出错，还是麦克风被拔掉导致录音自己结束，都会走到这里
      this.stopped = new Promise<void>((resolve) => {
        rec.onstop = () => resolve()
        rec.onerror = () => resolve()
      })
      rec.start()
      this.rec = rec
    } catch (e) {
      this.cleanup()
      throw e
    }
  }

  async stop(): Promise<Float32Array> {
    const rec = this.rec
    if (!rec) throw new Error('没有在录音')
    if (rec.state !== 'inactive') rec.stop()
    // 最多等 3 秒：录音器已经自己停了（不会再触发 stop 事件）时不会一直卡住
    await Promise.race([this.stopped, new Promise((r) => setTimeout(r, 3000))])
    this.cleanup()
    const blob = new Blob(this.chunks, { type: rec.mimeType })
    return decodeTo16kMono(await blob.arrayBuffer())
  }

  cancel(): void {
    try {
      if (this.rec && this.rec.state !== 'inactive') this.rec.stop()
    } catch {
      /* ignore */
    }
    this.cleanup()
  }

  private cleanup() {
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    this.rec = null
  }
}

/** 把麦克风权限等错误翻译成用户能看懂的话 */
export function micErrorMessage(e: unknown): string {
  const name = e instanceof DOMException ? e.name : ''
  if (name === 'NotAllowedError') return '没有麦克风权限：请在地址栏左侧的站点设置里允许使用麦克风'
  if (name === 'NotFoundError') return '没有找到麦克风设备'
  if (name === 'NotReadableError') return '麦克风被其他程序占用'
  return e instanceof Error ? e.message : String(e)
}
