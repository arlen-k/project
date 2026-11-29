import * as Comlink from 'comlink'
import type { RagApi, RagEvent } from '../workers/rag.worker'
import { hfHost } from './hf'
import { getSettings, subscribeSettings } from './settings'

export type { DocMeta, RagEvent, SearchHit } from '../workers/rag.worker'

let api: Comlink.Remote<RagApi> | null = null
let appliedKey = ''
const listeners = new Set<(e: RagEvent) => void>()

/**
 * 同步下发配置：Comlink 消息按发送顺序处理，因此只要 configure 先于其他调用发出，
 * Worker 就一定先拿到配置。设置变化时也在 React 重新渲染之前同步下发。
 */
function applyConfig(first = false) {
  if (!api) return
  const s = getSettings()
  const key = `${s.embedModel}|${s.useMirror}`
  if (key === appliedKey) return
  appliedKey = key
  api.configure(
    { embedModel: s.embedModel, remoteHost: hfHost(s.useMirror) },
    first ? Comlink.proxy((e: RagEvent) => listeners.forEach((l) => l(e))) : undefined,
  )
}

/** 知识库 Worker 的 Comlink 客户端（懒加载，首次使用时才启动 Worker） */
export function kb(): Comlink.Remote<RagApi> {
  if (!api) {
    const worker = new Worker(new URL('../workers/rag.worker.ts', import.meta.url), { type: 'module', name: 'rag' })
    api = Comlink.wrap<RagApi>(worker)
    applyConfig(true)
    subscribeSettings(() => applyConfig())
  }
  return api
}

export function onKBEvent(fn: (e: RagEvent) => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
