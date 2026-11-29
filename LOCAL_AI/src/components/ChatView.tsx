import { Brain, CircleAlert, Database, LoaderCircle, Mic, Send, Sparkles, Square } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { BusyState } from '../hooks/useChat'
import type { EngineState } from '../hooks/useEngine'
import { claimFor } from '../lib/citations'
import type { Conversation } from '../lib/conversations'
import { onKBEvent } from '../lib/kb'
import { supportsThinkingToggle } from '../lib/models'
import { splitThinking } from '../lib/prompt'
import { updateSettings, useSettings } from '../lib/settings'
import { ensureAsr, micErrorMessage, transcribe, VoiceRecorder } from '../lib/asr'
import { CitationDrawer } from './CitationDrawer'
import { MessageItem } from './MessageItem'
import { ProgressBar } from './ui'

const MAX_RECORD_SECONDS = 60

const EXAMPLES = [
  '用三句话解释什么是大语言模型，它和搜索引擎有什么区别？',
  '写一个 TypeScript 防抖函数，并给出使用示例',
  '证明 √2 是无理数，用 LaTeX 写出关键步骤',
  '根据知识库里的资料，总结一下核心要点',
]

export function ChatView({
  conv,
  engine,
  busy,
  kbDocs,
  onSend,
  onStop,
  onRegenerate,
  onOpenModels,
  onQuickLoad,
  quickLoadLabel,
  onSwitchToOrt,
}: {
  conv: Conversation | null
  engine: EngineState
  busy: BusyState
  kbDocs: number
  onSend: (text: string) => void
  onStop: () => void
  onRegenerate: () => void
  onOpenModels: () => void
  onQuickLoad: () => void
  quickLoadLabel: string
  onSwitchToOrt: () => void
}) {
  const settings = useSettings()
  const [input, setInput] = useState('')
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const ready = engine.status === 'ready'
  const messages = conv?.messages ?? []

  // 引用溯源侧边栏：记录打开的是哪条消息的第几个来源
  const [cite, setCite] = useState<{ msgId: string; n: number; fromChip: boolean } | null>(null)
  const openCite = useCallback((msgId: string, n: number, fromChip: boolean) => setCite({ msgId, n, fromChip }), [])
  const closeCite = useCallback(() => setCite(null), [])
  useEffect(() => setCite(null), [conv?.id])
  const citeMsg = cite ? messages.find((m) => m.id === cite.msgId) : undefined
  const citeHit = cite && citeMsg?.sources?.[cite.n - 1]
  const citeAnswer = citeMsg ? splitThinking(citeMsg.content).answer : ''

  // 只有用户停留在底部时才自动滚动，向上翻阅历史时不打扰
  const onScroll = () => {
    const el = scrollRef.current
    if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && stickRef.current) el.scrollTop = el.scrollHeight
  })
  useEffect(() => {
    stickRef.current = true
  }, [conv?.id])

  // 检索时向量模型还没加载（或被「释放显存」卸载了）：显示下载 / 加载进度，而不是只转圈
  const [kbLoad, setKbLoad] = useState<{ text: string; progress: number } | null>(null)
  useEffect(() => {
    if (busy !== 'retrieving') {
      setKbLoad(null)
      return
    }
    return onKBEvent((e) => {
      if (e.type === 'model-progress') setKbLoad({ text: e.text, progress: e.progress })
      else if (e.type === 'model-ready' || e.type === 'model-released') setKbLoad(null)
    })
  }, [busy])

  useEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = `${Math.min(ta.scrollHeight, 220)}px`
  }, [input])

  const submit = () => {
    if (!input.trim() || busy || !ready) return
    stickRef.current = true
    onSend(input)
    setInput('')
  }

  // ---------------- 语音输入：本地 Whisper，识别结果填进输入框，由用户确认后再发送
  const [voice, setVoiceState] = useState<'idle' | 'starting' | 'recording' | 'transcribing'>('idle')
  const voiceRef = useRef(voice)
  const setVoice = (v: typeof voice) => {
    voiceRef.current = v
    setVoiceState(v)
  }
  const [voiceNote, setVoiceNote] = useState<{ text: string; error?: boolean } | null>(null)
  const [recSec, setRecSec] = useState(0)
  const recorderRef = useRef<VoiceRecorder | null>(null)
  const asrLoadRef = useRef<Promise<void> | null>(null)
  /** 每次开始录音加 1；取消或卸载后，迟到的识别结果凭这个编号被丢弃 */
  const voiceRunRef = useRef(0)
  /** 模型下载进度只在录音 / 识别期间显示，取消后不再冒出来 */
  const showProgress = (text: string) => voiceRef.current !== 'idle' && setVoiceNote({ text })

  const startVoice = async () => {
    // 正在请求麦克风权限时再点一次：忽略，避免开出两个录音器、麦克风关不掉
    if (voiceRef.current !== 'idle') return
    setVoice('starting')
    setVoiceNote(null)
    const run = ++voiceRunRef.current
    const rec = new VoiceRecorder()
    try {
      await rec.start()
    } catch (e) {
      if (run === voiceRunRef.current) {
        setVoice('idle')
        setVoiceNote({ text: micErrorMessage(e), error: true })
      }
      return
    }
    // 等待权限期间被取消或组件已卸载：立刻关掉麦克风
    if (run !== voiceRunRef.current) return rec.cancel()
    recorderRef.current = rec
    setRecSec(0)
    setVoice('recording')
    // 一边录音一边加载语音模型，说完话就能直接识别
    asrLoadRef.current = ensureAsr(settings.asrModel, settings.useMirror, showProgress)
    asrLoadRef.current.catch(() => {})
  }

  const stopVoice = async () => {
    const rec = recorderRef.current
    if (!rec) return
    recorderRef.current = null
    const run = voiceRunRef.current
    setVoice('transcribing')
    try {
      const audio = await rec.stop()
      await (asrLoadRef.current ?? ensureAsr(settings.asrModel, settings.useMirror, showProgress))
      if (run !== voiceRunRef.current) return
      setVoiceNote({ text: '识别中…（Esc 取消）' })
      const r = await transcribe(audio, settings.asrLanguage)
      if (run !== voiceRunRef.current) return
      if (r.silent || !r.text) {
        setVoiceNote({ text: '没有识别到语音（录音太短或音量太小），请靠近麦克风再试一次', error: true })
      } else {
        const sep = settings.asrLanguage === 'en' ? ' ' : ''
        setInput((prev) => (prev ? `${prev}${sep}${r.text}` : r.text))
        setVoiceNote(null)
        taRef.current?.focus()
      }
    } catch (e) {
      if (run === voiceRunRef.current) setVoiceNote({ text: `语音识别失败：${e instanceof Error ? e.message : String(e)}`, error: true })
    } finally {
      if (run === voiceRunRef.current) setVoice('idle')
    }
  }
  const stopVoiceRef = useRef(stopVoice)
  stopVoiceRef.current = stopVoice

  /** 取消录音或丢弃进行中的识别结果 */
  const cancelVoice = () => {
    voiceRunRef.current++
    recorderRef.current?.cancel()
    recorderRef.current = null
    setVoice('idle')
    setVoiceNote(null)
  }
  const cancelVoiceRef = useRef(cancelVoice)
  cancelVoiceRef.current = cancelVoice

  // 录音计时，最长 60 秒自动结束
  useEffect(() => {
    if (voice !== 'recording') return
    const t0 = Date.now()
    const id = setInterval(() => {
      const s = Math.floor((Date.now() - t0) / 1000)
      setRecSec(s)
      if (s >= MAX_RECORD_SECONDS) stopVoiceRef.current()
    }, 250)
    return () => clearInterval(id)
  }, [voice])
  // Esc：录音中取消录音，识别中丢弃结果。引用侧边栏开着时，Esc 只关侧边栏
  useEffect(() => {
    if (voice !== 'recording' && voice !== 'transcribing') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('[data-citation-drawer]')) return
      cancelVoiceRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [voice])
  // 组件卸载时关掉麦克风，并让进行中的识别结果作废
  useEffect(
    () => () => {
      voiceRunRef.current++
      recorderRef.current?.cancel()
    },
    [],
  )

  const thinkingCapable = ready && supportsThinkingToggle(engine.modelId)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-6">
          {messages.length === 0 ? (
            <div className="flex flex-col items-center pt-10 text-center sm:pt-20">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-500 to-violet-600 text-white shadow-lg shadow-indigo-500/20">
                <Sparkles size={26} />
              </div>
              <h1 className="text-2xl font-semibold tracking-tight">LocalMind 端侧 AI</h1>
              <p className="mt-2 max-w-md text-sm leading-6 text-zinc-500">
                大模型、知识库和语音识别都在你的电脑上运行。用显卡推理，数据不出本机，首次下载模型后可以离线使用。
              </p>
              {engine.status === 'idle' || engine.status === 'error' ? (
                <div className="mt-6 flex flex-col items-center gap-2">
                  <button
                    onClick={onQuickLoad}
                    className="rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-medium text-white shadow-sm hover:bg-indigo-500"
                  >
                    加载 {quickLoadLabel}
                  </button>
                  <button onClick={onOpenModels} className="text-xs text-zinc-500 underline-offset-2 hover:underline">
                    选择其他模型
                  </button>
                  {engine.status === 'error' && (
                    <p className="mt-2 max-w-md whitespace-pre-wrap text-left text-xs text-red-500">{engine.error}</p>
                  )}
                </div>
              ) : engine.status === 'loading' ? (
                <div className="mt-6 w-full max-w-md">
                  <ProgressBar value={engine.progress.progress} />
                  <p className="mt-2 line-clamp-2 text-xs text-zinc-500">{engine.progress.text}</p>
                  <p className="mt-1 text-xs text-zinc-400">首次加载需要下载模型，之后从本机缓存几秒就能打开</p>
                </div>
              ) : (
                <div className="mt-8 grid w-full max-w-xl gap-2 sm:grid-cols-2">
                  {EXAMPLES.map((e) => (
                    <button
                      key={e}
                      onClick={() => onSend(e)}
                      className="rounded-xl border border-zinc-200 px-3.5 py-3 text-left text-sm text-zinc-600 transition hover:border-indigo-300 hover:bg-indigo-50/50 dark:border-zinc-800 dark:text-zinc-400 dark:hover:border-indigo-800 dark:hover:bg-indigo-950/30"
                    >
                      {e}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            messages.map((m, i) => (
              <MessageItem
                key={m.id}
                msg={m}
                isLast={i === messages.length - 1}
                streaming={!!busy && i === messages.length - 1 && m.role === 'assistant'}
                onRegenerate={ready && !busy ? onRegenerate : undefined}
                onCite={openCite}
                activeCite={cite?.msgId === m.id ? cite.n : null}
              />
            ))
          )}
          {busy === 'retrieving' && (
            <div className="-mt-3 text-xs text-zinc-500">
              <div className="flex items-center gap-2">
                <LoaderCircle size={13} className="animate-spin" />
                {kbLoad ? `首次检索需要加载向量模型：${kbLoad.text}` : '正在检索本地知识库…'}
              </div>
              {kbLoad && <ProgressBar value={kbLoad.progress} className="mt-1.5 max-w-xs" />}
            </div>
          )}
        </div>
      </div>

      <div className="border-t border-zinc-200 bg-white/80 px-4 pb-4 pt-3 backdrop-blur dark:border-zinc-800 dark:bg-zinc-950/80">
        <div className="mx-auto max-w-3xl">
          {ready && engine.selfTest && !engine.selfTest.ok && (
            <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-5 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
              <CircleAlert size={15} className="shrink-0" />
              <span className="min-w-0 flex-1">
                自检未通过：{engine.kind === 'webllm' ? '实验引擎在这块显卡上算出的结果不正确，' : ''}
                回答很可能是乱码（测试回答：「{engine.selfTest.sample || '空'}」）。
              </span>
              {engine.kind === 'webllm' && (
                <button
                  onClick={onSwitchToOrt}
                  className="shrink-0 rounded-lg bg-amber-600 px-3 py-1.5 font-medium text-white hover:bg-amber-500"
                >
                  改用「显卡」推理
                </button>
              )}
            </div>
          )}
          {(voice === 'recording' || voiceNote) && (
            <div
              className={`mb-2 flex items-center gap-2 text-xs ${
                voice === 'recording' ? 'text-red-600 dark:text-red-400' : voiceNote?.error ? 'text-amber-600 dark:text-amber-400' : 'text-zinc-500'
              }`}
            >
              {voice === 'recording' ? (
                <>
                  <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
                  正在录音 {Math.floor(recSec / 60)}:{String(recSec % 60).padStart(2, '0')} · 再次点击麦克风结束，Esc 取消（最长 {MAX_RECORD_SECONDS} 秒）
                  {voiceNote && !voiceNote.error && <span className="text-zinc-500">· {voiceNote.text}</span>}
                </>
              ) : (
                <>
                  {voice === 'transcribing' && <LoaderCircle size={12} className="animate-spin" />}
                  {voiceNote?.text}
                </>
              )}
            </div>
          )}
          <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
            <Toggle
              on={settings.ragEnabled}
              onClick={() => updateSettings({ ragEnabled: !settings.ragEnabled })}
              icon={<Database size={12} />}
              label={`知识库${kbDocs ? ` · ${kbDocs} 篇` : ''}`}
            />
            {thinkingCapable && (
              <Toggle
                on={settings.enableThinking}
                onClick={() => updateSettings({ enableThinking: !settings.enableThinking })}
                icon={<Brain size={12} />}
                label="深度思考"
              />
            )}
          </div>
          <div className="flex items-end gap-2 rounded-2xl border border-zinc-300 bg-white p-2 shadow-sm focus-within:border-indigo-400 focus-within:ring-2 focus-within:ring-indigo-500/15 dark:border-zinc-700 dark:bg-zinc-900">
            <textarea
              ref={taRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  submit()
                }
              }}
              rows={1}
              placeholder={ready ? '输入消息，Enter 发送，Shift+Enter 换行' : '请先加载模型'}
              className="max-h-[220px] min-h-[40px] flex-1 resize-none bg-transparent px-2 py-2 text-[15px] outline-none placeholder:text-zinc-400"
            />
            <button
              onClick={voice === 'recording' ? stopVoice : startVoice}
              disabled={voice === 'transcribing' || voice === 'starting'}
              title={voice === 'recording' ? '结束录音并识别' : '语音输入（在本机识别，不上传）'}
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition disabled:cursor-wait ${
                voice === 'recording'
                  ? 'animate-pulse bg-red-500 text-white hover:bg-red-600'
                  : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-200'
              }`}
            >
              {voice === 'transcribing' || voice === 'starting' ? <LoaderCircle size={17} className="animate-spin" /> : <Mic size={17} />}
            </button>
            {busy ? (
              <button
                onClick={onStop}
                title="停止生成"
                className="flex h-10 w-10 items-center justify-center rounded-xl bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
              >
                <Square size={15} fill="currentColor" />
              </button>
            ) : (
              <button
                onClick={submit}
                disabled={!ready || !input.trim()}
                title="发送"
                className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-600 text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Send size={16} />
              </button>
            )}
          </div>
          <p className="mt-2 text-center text-[11px] text-zinc-400">所有推理均在本地完成 · 模型可能出错，请核实重要信息</p>
        </div>
      </div>
      {cite && citeHit && (
        <CitationDrawer
          key={`${cite.msgId}:${cite.n}`}
          hit={citeHit}
          index={cite.n}
          claim={cite.fromChip ? null : claimFor(citeAnswer, cite.n)}
          fallbackClaim={citeAnswer}
          onClose={closeCite}
        />
      )}
    </div>
  )
}

function Toggle({ on, onClick, icon, label }: { on: boolean; onClick: () => void; icon: React.ReactNode; label: string }) {
  return (
    <button
      onClick={onClick}
      className={`flex items-center gap-1 rounded-full border px-2.5 py-1 transition ${
        on
          ? 'border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
          : 'border-zinc-200 text-zinc-500 hover:border-zinc-300 dark:border-zinc-700'
      }`}
    >
      {icon}
      {label}
    </button>
  )
}
