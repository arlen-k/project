import { useCallback, useRef, useState } from 'react'
import { holdModelLock } from '../lib/autoload'
import { recordWebLLMHealth } from '../lib/llm/selftest'
import { forgetLastModel, updateSettings } from '../lib/settings'
import { TransformersBackend } from '../lib/llm/tjs-backend'
import { WebLLMBackend } from '../lib/llm/webllm-backend'
import type { BackendKind, ChatBackend, LoadOptions, LoadProgress, SelfTestResult } from '../lib/llm/types'

export interface EngineState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  kind: BackendKind | null
  modelId: string
  progress: LoadProgress
  error?: string
  loadSeconds?: number
  selfTest?: SelfTestResult
}

const IDLE: EngineState = { status: 'idle', kind: null, modelId: '', progress: { progress: 0, text: '' } }

/**
 * 显卡设备丢失：显存耗尽、驱动重置（Windows TDR）或浏览器回收 GPU 进程都会导致。
 * web-llm 检测到后会自行卸载模型，之后的调用报「Model not loaded」；ORT 则在推理时报错。
 */
export function isDeviceLost(e: unknown): boolean {
  const msg = e instanceof Error ? `${e.name} ${e.message}` : String(e)
  return /device (was )?lost|DeviceLostError|Model not loaded before|GPUDevice.*(lost|destroyed)|DXGI_ERROR_DEVICE|D3D12.*remov|device is lost/i.test(
    msg,
  )
}

export const DEVICE_LOST_MESSAGE =
  '显卡设备丢失（通常是显存不足，或显卡驱动重置）。已释放该模型占用的资源，请重新加载；如果反复出现，请换更小的模型或调小上下文窗口。'

/**
 * 显卡计算失败但设备还在：最常见的是显存分配失败（显存不足），之后 ONNX Runtime 读结果时报
 * 「failed to call OrtRun … mapAsync … Invalid Buffer … is invalid due to a previous error」。
 * 这种情况下模型内部缓存的显存块可能已经无效，继续用只会接着报错，必须卸载后重新加载。
 */
export function isGpuFailure(e: unknown): boolean {
  const msg = e instanceof Error ? `${e.name} ${e.message}` : String(e)
  return (
    isDeviceLost(e) ||
    /failed to call OrtRun|mapAsync|Invalid Buffer|invalid due to a previous error|Out ?of ?memory|GPUOutOfMemory|createBuffer/i.test(msg)
  )
}

export const GPU_FAILURE_MESSAGE =
  '显卡计算出错，通常是显存不足：可能同时打开了多个加载了模型的标签页，或者其他程序占用了大量显存。已释放这个模型占用的资源。请关闭不用的标签页（或在「系统」页点「释放显存」），然后重新加载模型；如果仍然出现，请换更小的模型或调小上下文窗口。'

export function errorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  if (isDeviceLost(e)) return DEVICE_LOST_MESSAGE
  if (isGpuFailure(e)) return `${GPU_FAILURE_MESSAGE}\n（原始错误：${msg.slice(0, 160)}）`
  if (/shader-f16/i.test(msg)) return `${msg}\n（这块显卡不支持该模型需要的半精度计算，请换一个模型，或改用「显卡」推理方式）`
  if (/out of memory|OOM|allocate/i.test(msg)) return `${msg}\n（显存不足，请换更小的模型或调小上下文窗口）`
  // 「Failed to fetch dynamically imported module」是脚本模块加载失败（程序问题），不是下载模型时的网络错误
  if (/dynamically imported module|Importing a module script failed/i.test(msg)) return `${msg}\n（程序模块加载失败，请刷新后重试；如果反复出现，请反馈这条错误）`
  if (/Failed to fetch|NetworkError|network/i.test(msg)) return `${msg}\n（网络错误：可在「模型」页把下载源切换到国内镜像后重试）`
  return msg
}

function createBackend(kind: BackendKind): ChatBackend {
  return kind === 'webllm' ? new WebLLMBackend() : new TransformersBackend(kind)
}

/** 管理当前推理后端的生命周期：加载 / 自检 / 切换 / 卸载 */
export function useEngine() {
  const backendRef = useRef<ChatBackend | null>(null)
  const [state, setState] = useState<EngineState>(IDLE)
  /** 当前（正在）加载的模型，卸载时用来判断要不要清除「上次的模型」记录 */
  const loadedRef = useRef<{ kind: BackendKind; id: string } | null>(null)
  /** 释放跨标签页模型锁的函数（见 lib/autoload.ts） */
  const releaseLockRef = useRef<() => void>(() => {})

  /** gpuSig：显卡标识，用于记录 web-llm 在这块显卡上是否正常 */
  const load = useCallback(async (kind: BackendKind, modelId: string, opts: LoadOptions, gpuSig = '') => {
    const t0 = performance.now()
    setState({ status: 'loading', kind, modelId, progress: { progress: 0, text: '准备中…' } })
    // 从开始加载起就持有锁，这样同时打开的其他标签页不会再自动加载一份
    releaseLockRef.current()
    releaseLockRef.current = holdModelLock()
    loadedRef.current = { kind, id: modelId }
    try {
      if (backendRef.current && backendRef.current.kind !== kind) {
        await backendRef.current.dispose()
        backendRef.current = null
      }
      backendRef.current ??= createBackend(kind)
      const backend = backendRef.current
      await backend.load(modelId, opts, (p) => setState((s) => ({ ...s, progress: p })))

      // 自检：web-llm 在部分显卡上会输出乱码，加载完先确认能正常作答
      let selfTest: SelfTestResult | undefined
      if (backend.selfTest) {
        setState((s) => ({ ...s, progress: { progress: 1, text: '自检中：确认模型输出正常…' } }))
        selfTest = await backend.selfTest().catch((e) => ({ ok: false, sample: errorMessage(e) }))
        if (kind === 'webllm' && gpuSig) recordWebLLMHealth(gpuSig, selfTest.ok)
      }
      // 记住自检通过的模型，刷新页面后自动加载；自检失败的不记，免得每次打开都加载一个会输出乱码的模型
      if (!selfTest || selfTest.ok) updateSettings({ lastModel: { kind, id: modelId } })
      else forgetLastModel(kind, modelId)
      setState((s) => ({
        ...s,
        status: 'ready',
        selfTest,
        progress: { progress: 1, text: '模型已就绪' },
        loadSeconds: (performance.now() - t0) / 1000,
      }))
    } catch (e) {
      console.error(e)
      // 加载失败的模型不再自动加载，否则每次打开页面都会重复失败
      forgetLastModel(kind, modelId)
      // 加载到一半失败的 Worker 状态不可靠（尤其是显卡设备丢失时），直接销毁，下次加载重新创建
      await disposeBackend()
      setState((s) => ({ ...s, status: 'error', error: errorMessage(e) }))
    }
  }, [])

  /** 销毁当前后端：终止 Worker，释放显存和跨标签页的模型锁 */
  async function disposeBackend() {
    try {
      await backendRef.current?.dispose()
    } catch {
      /* Worker 可能已经崩溃 */
    }
    backendRef.current = null
    loadedRef.current = null
    releaseLockRef.current()
    releaseLockRef.current = () => {}
  }

  /**
   * 用户手动卸载（或删除当前模型的缓存）时调用。
   * 只清除与当前已加载模型一致的记录：如果记录的是另一个模型（比如当前模型自检失败、记录仍是之前那个好模型），保留它。
   */
  const unload = useCallback(async () => {
    if (loadedRef.current) forgetLastModel(loadedRef.current.kind, loadedRef.current.id)
    await disposeBackend()
    setState(IDLE)
  }, [])

  /** 「释放显存」：卸载模型但保留记录，刷新页面后仍会自动加载 */
  const release = useCallback(async () => {
    await disposeBackend()
    setState(IDLE)
  }, [])

  /**
   * 生成过程中发现显卡设备丢失：销毁出错的后端，提示用户重新加载（保留记录，问题多半是暂时的）。
   * 如果期间用户已经加载了新模型（backendRef 不再是出错的那个），什么都不做
   */
  const recoverFromDeviceLoss = useCallback(async (failed?: ChatBackend, message = DEVICE_LOST_MESSAGE) => {
    if (failed && backendRef.current !== failed) return
    setState((s) => ({ ...s, status: 'error', error: message }))
    await disposeBackend()
  }, [])

  return { state, backendRef, load, unload, release, recoverFromDeviceLoss }
}

export type Engine = ReturnType<typeof useEngine>
