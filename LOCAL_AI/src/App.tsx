import { Cpu, Database, Menu, Monitor, PanelRight, Plus, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ChatView } from './components/ChatView'
import { ConversationItem } from './components/ConversationItem'
import { KnowledgePanel } from './components/KnowledgePanel'
import { ModelPanel, effectiveBackend, selectedModelFor } from './components/ModelPanel'
import { SystemPanel } from './components/SystemPanel'
import { ProgressBar } from './components/ui'
import { useChat } from './hooks/useChat'
import { useEngine } from './hooks/useEngine'
import { detectCapabilities, type Capabilities } from './lib/capabilities'
import { kb } from './lib/kb'
import { gpuSignature, isWebLLMBroken } from './lib/llm/selftest'
import { BACKEND_LABEL } from './lib/llm/types'
import { releaseAsr } from './lib/asr'
import { anotherTabHoldsModel, clearAutoLoadPending, markAutoLoadPending, wasAutoLoadInterrupted } from './lib/autoload'
import { isModelCached } from './lib/model-cache'
import { ortEquivalent, resolveModelForDevice, shortName } from './lib/models'
import { forgetLastModel, getSettings, updateSettings, useSettings } from './lib/settings'

type Tab = 'model' | 'kb' | 'system'

const TABS: { id: Tab; label: string; icon: typeof Cpu }[] = [
  { id: 'model', label: '模型', icon: Cpu },
  { id: 'kb', label: '知识库', icon: Database },
  { id: 'system', label: '系统', icon: Monitor },
]

export default function App() {
  const settings = useSettings()
  const [caps, setCaps] = useState<Capabilities | null>(null)
  const engine = useEngine()
  const chat = useChat(engine)
  const [tab, setTab] = useState<Tab>('model')
  const [leftOpen, setLeftOpen] = useState(false)
  const [rightOpen, setRightOpen] = useState(false)
  const [kbDocs, setKbDocs] = useState(0)

  const refreshCaps = useCallback(() => {
    detectCapabilities().then(setCaps)
  }, [])
  useEffect(refreshCaps, [refreshCaps])

  const refreshKb = useCallback(() => {
    kb()
      .status()
      .then((s) => setKbDocs(s.docs - s.stale))
      .catch(() => setKbDocs(0))
  }, [])
  useEffect(refreshKb, [refreshKb, settings.embedModel])

  const { state } = engine
  const sig = gpuSignature(caps?.adapter)
  // 每次渲染读一次 localStorage：自检结果写入后，引擎状态变化触发的重渲染就能拿到最新值
  const webllmBroken = sig !== '' && isWebLLMBroken(sig)
  const kind = effectiveBackend(settings.backend, caps)
  const selectedModel = selectedModelFor(kind, settings, caps?.shaderF16 ?? true)
  const loadOpts = { useMirror: settings.useMirror, contextWindow: settings.contextWindow }

  const loadSelected = () => {
    if (caps) engine.load(kind, selectedModel, loadOpts, sig)
  }

  // 启动时自动加载上次的模型：只在显卡检测完成后执行一次，并且只加载已经完整缓存的模型，
  // 不会在用户不知情时开始下载几个 GB 的文件
  const autoLoadTried = useRef(false)
  const engineStatusRef = useRef(state.status)
  engineStatusRef.current = state.status
  const { load } = engine
  useEffect(() => {
    if (!caps || autoLoadTried.current) return
    autoLoadTried.current = true
    void (async () => {
      const s = getSettings()
      const last = s.lastModel
      if (!s.autoLoad || !last) return
      // 崩溃保护：上次自动加载没有走完（页面或显卡进程崩溃），这次不再尝试，并清除记录
      if (wasAutoLoadInterrupted()) {
        clearAutoLoadPending()
        forgetLastModel(last.kind, last.id)
        return
      }
      // 尊重当前的后端选择：用户换了后端，就不再自动加载旧后端的模型
      if (last.kind !== effectiveBackend(s.backend, caps)) return
      if (last.kind !== 'wasm' && !caps.webgpu) return
      const gpuSig = gpuSignature(caps.adapter)
      let id = last.id
      if (last.kind === 'webllm') {
        if (gpuSig && isWebLLMBroken(gpuSig)) return
        // 和手动加载一样：显卡不支持 f16 时换成 q4f32 版本
        id = resolveModelForDevice(id, caps.shaderF16)
      }
      // 另一个标签页已经加载了模型：不再加载第二份，避免显存不足
      if (await anotherTabHoldsModel()) return
      if (!(await isModelCached(last.kind, id, s.useMirror))) return
      // 检查期间用户可能已经手动点了加载，此时不要打断
      if (engineStatusRef.current !== 'idle') return
      markAutoLoadPending()
      try {
        await load(last.kind, id, { useMirror: s.useMirror, contextWindow: s.contextWindow }, gpuSig)
      } finally {
        clearAutoLoadPending()
      }
    })()
  }, [caps, load])

  /** 「系统」页的「释放显存」：卸载对话模型（保留自动加载记录）和向量模型 */
  const releaseGpu = async (): Promise<string> => {
    const freed: string[] = []
    if (engine.backendRef.current) {
      await engine.release()
      freed.push('对话模型')
    }
    if (await kb().release().catch(() => false)) freed.push('向量模型')
    if (await releaseAsr().catch(() => false)) freed.push('语音模型')
    return freed.length ? `已释放：${freed.join('、')}` : '当前没有占用显存的模型'
  }

  /** web-llm 自检失败时一键切到 ORT WebGPU，并加载同档位的模型 */
  const switchToOrt = () => {
    const equiv = ortEquivalent(state.modelId)
    updateSettings({ backend: 'auto', ortModel: equiv })
    engine.load('ort-webgpu', equiv, loadOpts, sig)
  }

  const openPanel = (t: Tab) => {
    setTab(t)
    setRightOpen(true)
  }

  return (
    <div className="flex h-dvh overflow-hidden bg-white text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      {/* 左侧：会话列表 */}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-64 flex-col border-r border-zinc-200 bg-zinc-50 transition-transform dark:border-zinc-800 dark:bg-zinc-900 lg:static lg:translate-x-0 ${
          leftOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="flex items-center gap-2 px-3 pb-2 pt-3">
          <button
            onClick={() => {
              chat.newChat()
              setLeftOpen(false)
            }}
            disabled={!!chat.busy}
            className="flex flex-1 items-center gap-2 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
          >
            <Plus size={15} /> 新对话
          </button>
          <button onClick={() => setLeftOpen(false)} className="p-1.5 text-zinc-500 lg:hidden">
            <X size={18} />
          </button>
        </div>
        <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {chat.convs.length === 0 && <p className="px-3 py-6 text-center text-xs text-zinc-400">还没有对话</p>}
          {chat.convs.map((c) => (
            <ConversationItem
              key={c.id}
              conv={c}
              active={c.id === chat.activeId}
              busy={!!chat.busy}
              onSelect={() => {
                if (!chat.busy) chat.setActiveId(c.id)
                setLeftOpen(false)
              }}
              onRename={(title) => chat.rename(c.id, title)}
              onRemove={() => chat.remove(c.id)}
            />
          ))}
        </nav>
        <div className="border-t border-zinc-200 px-3 py-2.5 text-[11px] leading-4 text-zinc-400 dark:border-zinc-800">
          对话只保存在本机
        </div>
      </aside>

      {/* 中间：聊天区 */}
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-200 px-3 dark:border-zinc-800">
          <button onClick={() => setLeftOpen(true)} className="p-1.5 text-zinc-500 lg:hidden">
            <Menu size={18} />
          </button>
          <span className="truncate text-sm font-medium">{chat.active?.title ?? 'LocalMind'}</span>
          <div className="ml-auto flex items-center gap-2">
            <button
              onClick={() => openPanel('model')}
              className="flex items-center gap-2 rounded-lg border border-zinc-200 px-2.5 py-1 text-xs hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  state.status === 'ready'
                    ? 'bg-emerald-500'
                    : state.status === 'loading'
                      ? 'animate-pulse bg-amber-500'
                      : state.status === 'error'
                        ? 'bg-red-500'
                        : 'bg-zinc-300 dark:bg-zinc-600'
                }`}
              />
              <span className="max-w-[10rem] truncate">
                {state.status === 'idle'
                  ? '未加载模型'
                  : state.status === 'loading'
                    ? `加载中 ${Math.round(state.progress.progress * 100)}%`
                    : state.status === 'error'
                      ? '加载失败'
                      : shortName(state.modelId)}
              </span>
              {state.kind && (
                <span className="rounded bg-zinc-100 px-1 font-mono text-[10px] text-zinc-500 dark:bg-zinc-800">
                  {BACKEND_LABEL[state.kind]}
                </span>
              )}
            </button>
            <button onClick={() => setRightOpen(!rightOpen)} className="p-1.5 text-zinc-500 xl:hidden" title="设置面板">
              <PanelRight size={18} />
            </button>
          </div>
        </header>
        {state.status === 'loading' && <ProgressBar value={state.progress.progress} className="rounded-none" />}
        <ChatView
          conv={chat.active}
          engine={state}
          busy={chat.busy}
          kbDocs={kbDocs}
          onSend={chat.send}
          onStop={chat.stop}
          onRegenerate={chat.regenerate}
          onOpenModels={() => openPanel('model')}
          onQuickLoad={loadSelected}
          quickLoadLabel={shortName(selectedModel)}
          onSwitchToOrt={switchToOrt}
        />
      </main>

      {/* 右侧：模型 / 知识库 / 系统 */}
      <aside
        className={`fixed inset-y-0 right-0 z-40 flex w-[22rem] max-w-[92vw] flex-col border-l border-zinc-200 bg-white transition-transform dark:border-zinc-800 dark:bg-zinc-950 xl:static xl:translate-x-0 ${
          rightOpen ? 'translate-x-0' : 'translate-x-full'
        }`}
      >
        <div className="flex h-12 shrink-0 items-center gap-1 border-b border-zinc-200 px-2 dark:border-zinc-800">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm transition ${
                tab === t.id
                  ? 'bg-zinc-100 font-medium text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100'
                  : 'text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300'
              }`}
            >
              <t.icon size={14} />
              {t.label}
            </button>
          ))}
          <button onClick={() => setRightOpen(false)} className="ml-auto p-1.5 text-zinc-500 xl:hidden">
            <X size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {tab === 'model' && (
            <ModelPanel caps={caps} engine={engine} kind={kind} webllmBroken={webllmBroken} busy={!!chat.busy} onLoad={loadSelected} />
          )}
          {tab === 'kb' && <KnowledgePanel onChanged={refreshKb} />}
          {tab === 'system' && (
            <SystemPanel
              caps={caps}
              onRefresh={refreshCaps}
              onReleaseGpu={releaseGpu}
              releaseBlocked={chat.busy ? '正在生成回答，结束后再释放' : state.status === 'loading' ? '模型加载中，完成后再释放' : ''}
            />
          )}
        </div>
      </aside>

      {(leftOpen || rightOpen) && (
        <div
          className="fixed inset-0 z-30 bg-black/30 xl:hidden"
          onClick={() => {
            setLeftOpen(false)
            setRightOpen(false)
          }}
        />
      )}
    </div>
  )
}
