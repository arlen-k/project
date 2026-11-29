import { useCallback, useEffect, useRef, useState } from 'react'
import {
  deleteConversation,
  listConversations,
  MAX_TITLE_LENGTH,
  newConversation,
  saveConversation,
  type ChatMessage,
  type Conversation,
} from '../lib/conversations'
import { kb, type SearchHit } from '../lib/kb'
import { estimateCounter, fitMessages, type FitResult, type TokenCounter } from '../lib/prompt'
import { getSettings } from '../lib/settings'
import { shortName } from '../lib/models'
import { BACKEND_LABEL } from '../lib/llm/types'
import { errorMessage, GPU_FAILURE_MESSAGE, isDeviceLost, isGpuFailure, type Engine } from './useEngine'

export type BusyState = false | 'retrieving' | 'generating'

/** 输入超出上下文窗口的报错（WebLLM 抛 ContextWindowSizeExceededError：「Prompt tokens exceed context window size…」） */
function isContextOverflow(e: unknown): boolean {
  const msg = e instanceof Error ? `${e.name} ${e.message}` : String(e)
  return /ContextWindowSizeExceeded|Prompt tokens exceed context window|maximum context length/i.test(msg)
}

export function useChat(engine: Engine) {
  const [convs, setConvs] = useState<Conversation[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [busy, setBusy] = useState<BusyState>(false)
  const convsRef = useRef<Conversation[]>([])
  const stoppedRef = useRef(false)
  /** 已删除的会话 id：正在生成的回答不会再把它写回列表或 IndexedDB */
  const deletedRef = useRef(new Set<string>())
  /** 正在生成回答的会话 id */
  const runningRef = useRef<string | null>(null)
  const engineRef = useRef(engine)
  engineRef.current = engine

  const commit = useCallback((next: Conversation[]) => {
    convsRef.current = next
    setConvs(next)
  }, [])

  const upsert = useCallback(
    (c: Conversation, persist = false) => {
      const rest = convsRef.current.filter((x) => x.id !== c.id)
      const idx = convsRef.current.findIndex((x) => x.id === c.id)
      // 已存在的会话原地更新；新会话放在最前
      const next = idx === -1 ? [c, ...rest] : convsRef.current.map((x) => (x.id === c.id ? c : x))
      commit(next)
      if (persist && c.messages.length) saveConversation(c).catch(console.error)
    },
    [commit],
  )

  useEffect(() => {
    listConversations().then((list) => {
      commit(list)
      if (list[0]) setActiveId(list[0].id)
    })
  }, [commit])

  const active = convs.find((c) => c.id === activeId) ?? null

  // 换到另一个会话（或新对话）时，清掉后端为上一个会话保留的 KV 缓存状态
  useEffect(() => {
    engineRef.current.backendRef.current?.resetContext?.().catch(() => {})
  }, [activeId])

  /** history 的最后一条必须是 user 消息 */
  const run = useCallback(
    async (base: Conversation, history: ChatMessage[]) => {
      const { state, backendRef } = engineRef.current
      const backend = backendRef.current
      if (!backend || state.status !== 'ready') return
      const s = getSettings()
      const question = history[history.length - 1].content
      const assistant: ChatMessage = { id: crypto.randomUUID(), role: 'assistant', content: '' }
      const title = base.title === '新对话' ? question.replace(/\s+/g, ' ').slice(0, 28) : base.title
      let conv: Conversation = { ...base, title, messages: [...history, assistant], updatedAt: Date.now() }
      // 把当前会话挪到列表最前
      commit([conv, ...convsRef.current.filter((x) => x.id !== conv.id)])
      setActiveId(conv.id)
      stoppedRef.current = false
      runningRef.current = conv.id

      const setAssistant = (patch: Partial<ChatMessage>, persist = false) => {
        // 生成过程中会话被删掉了：不再更新，也不再写回 IndexedDB（否则被删的会话会「复活」）
        if (deletedRef.current.has(conv.id)) return
        // 生成过程中用户可能改了名，以列表里的最新标题为准
        const title = convsRef.current.find((x) => x.id === conv.id)?.title ?? conv.title
        conv = { ...conv, title, messages: conv.messages.map((m) => (m.id === assistant.id ? { ...m, ...patch } : m)) }
        upsert(conv, persist)
      }

      let content = ''
      let frame = 0
      const flush = () => {
        frame = 0
        setAssistant({ content })
      }
      const onDelta = (delta: string) => {
        content += delta
        if (!frame) frame = requestAnimationFrame(flush)
      }
      // 检索、计数、生成全部放在同一个 try/finally 里：任何一步出错，忙碌状态都会被复位
      setBusy(s.ragEnabled ? 'retrieving' : 'generating')
      try {
        // 1. 本地知识库检索（RAG）
        let hits: SearchHit[] = []
        if (s.ragEnabled) {
          try {
            const st = await kb().status()
            if (st.docs > 0) hits = await kb().search(question, s.ragTopK)
          } catch (e) {
            console.warn('知识库检索失败', e)
          }
          if (hits.length) setAssistant({ sources: hits })
        }
        if (stoppedRef.current) return setAssistant({ stopped: true }, true)

        // 2. 按 token 组装上下文（滑动窗口）。有分词器的后端精确统计，WebLLM 用保守估算
        setBusy('generating')
        // WebLLM 的窗口在加载时就固定了，以加载时的值为准；其他后端用当前设置作为截断预算
        const contextWindow = backend.contextWindow ?? s.contextWindow
        // 生成长度最多占窗口的一半，否则留给提问和历史的空间太少
        const maxTokens = Math.min(s.maxTokens, Math.floor(contextWindow / 2))
        const count: TokenCounter = backend.countTokens ? (t) => backend.countTokens!(t) : estimateCounter
        const fit = (cw: number) => fitMessages({ systemPrompt: s.systemPrompt, history, hits, contextWindow: cw, maxTokens, count })
        // 检索资料太长时可能去掉了几条，回答里的 [n] 以实际放进上下文的为准
        const syncSources = (f: FitResult) => {
          if (f.hitsUsed.length !== hits.length) setAssistant({ sources: f.hitsUsed.length ? f.hitsUsed : undefined })
        }
        let fitted = await fit(contextWindow)
        syncSources(fitted)
        if (stoppedRef.current) return setAssistant({ stopped: true }, true)

        // 3. 流式生成：token 先攒在变量里，每帧最多刷新一次 UI，避免长回答卡顿
        const t0 = performance.now()
        const params = { temperature: s.temperature, maxTokens, enableThinking: s.enableThinking }
        let stats
        try {
          stats = await backend.generate(fitted.messages, params, onDelta)
        } catch (e) {
          // 估算偏小导致超出上下文窗口（WebLLM 会直接报错）：缩小预算重试一次
          if (content || !isContextOverflow(e)) throw e
          fitted = await fit(Math.floor(contextWindow * 0.7))
          syncSources(fitted)
          stats = await backend.generate(fitted.messages, params, onDelta)
        }
        cancelAnimationFrame(frame)
        setAssistant(
          {
            content,
            stopped: stoppedRef.current || undefined,
            stats: {
              ...stats,
              model: shortName(state.modelId),
              backend: BACKEND_LABEL[backend.kind],
              seconds: (performance.now() - t0) / 1000,
              contextTokens: stats.promptTokens ?? fitted.promptTokens,
              droppedMessages: fitted.droppedMessages || undefined,
            },
          },
          true,
        )
      } catch (e) {
        cancelAnimationFrame(frame)
        console.error(e)
        setAssistant({ content, error: errorMessage(e) }, true)
        // 显卡设备丢失 / 显存不足导致的计算失败：模型已经不可靠，销毁出错的后端并提示重新加载。
        // 不等待它完成：Worker 可能已经卡死，不能拖住下面的 finally
        if (isDeviceLost(e)) void engineRef.current.recoverFromDeviceLoss(backend)
        else if (isGpuFailure(e)) void engineRef.current.recoverFromDeviceLoss(backend, GPU_FAILURE_MESSAGE)
      } finally {
        runningRef.current = null
        setBusy(false)
      }
    },
    [commit, upsert],
  )

  const send = useCallback(
    async (text: string) => {
      const q = text.trim()
      if (!q || busy) return
      const base = convsRef.current.find((c) => c.id === activeId) ?? newConversation()
      const user: ChatMessage = { id: crypto.randomUUID(), role: 'user', content: q }
      await run(base, [...base.messages, user])
    },
    [activeId, busy, run],
  )

  const regenerate = useCallback(async () => {
    const base = convsRef.current.find((c) => c.id === activeId)
    if (!base || busy) return
    const lastUser = base.messages.map((m) => m.role).lastIndexOf('user')
    if (lastUser === -1) return
    await run(base, base.messages.slice(0, lastUser + 1))
  }, [activeId, busy, run])

  const stop = useCallback(async () => {
    stoppedRef.current = true
    await engineRef.current.backendRef.current?.stop()
  }, [])

  const newChat = useCallback(() => {
    if (busy) return
    setActiveId(null)
  }, [busy])

  const remove = useCallback(
    async (id: string) => {
      deletedRef.current.add(id)
      await deleteConversation(id)
      const next = convsRef.current.filter((c) => c.id !== id)
      commit(next)
      if (id === activeId) setActiveId(next[0]?.id ?? null)
    },
    [activeId, commit],
  )

  /** 改名：不改 updatedAt，列表顺序不变 */
  const rename = useCallback(
    (id: string, title: string) => {
      const t = title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH)
      const c = convsRef.current.find((x) => x.id === id)
      if (!c || !t || t === c.title) return
      const next = { ...c, title: t }
      commit(convsRef.current.map((x) => (x.id === id ? next : x)))
      // 正在生成的会话不在这里写库（否则会把写到一半的回答存进去），生成结束时会连同新名字一起保存
      if (runningRef.current !== id && next.messages.length) saveConversation(next).catch(console.error)
    },
    [commit],
  )

  return { convs, active, activeId, setActiveId, busy, send, stop, regenerate, newChat, remove, rename }
}
