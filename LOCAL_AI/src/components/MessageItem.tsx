import { BookOpen, Brain, Check, ChevronDown, ChevronRight, CircleAlert, Copy, RotateCcw } from 'lucide-react'
import { memo, useCallback, useState } from 'react'
import type { ChatMessage } from '../lib/conversations'
import { displayBackend } from '../lib/llm/types'
import { splitThinking } from '../lib/prompt'
import { Markdown } from './Markdown'

function Thinking({ text, done }: { text: string; done: boolean }) {
  const [open, setOpen] = useState(false)
  const show = open || !done
  return (
    <div className="mb-3 rounded-lg border border-zinc-200 bg-zinc-50/60 text-sm dark:border-zinc-800 dark:bg-zinc-900/60">
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 px-3 py-2 text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300"
      >
        <Brain size={14} className={done ? '' : 'animate-pulse text-indigo-500'} />
        {done ? '思考过程' : '思考中…'}
        {show ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {show && text && (
        <div className="whitespace-pre-wrap border-t border-zinc-200 px-3 py-2 text-[13px] leading-6 text-zinc-500 dark:border-zinc-800">
          {text}
        </div>
      )}
    </div>
  )
}

function Sources({ msg, activeIndex, onOpen }: { msg: ChatMessage; activeIndex: number | null; onOpen?: (n: number) => void }) {
  if (!msg.sources?.length) return null
  return (
    <div className="mt-3">
      <div className="mb-1.5 flex items-center gap-1 text-xs text-zinc-500">
        <BookOpen size={12} /> 引用自本地知识库（点击查看原文）
      </div>
      <div className="flex flex-wrap gap-1.5">
        {msg.sources.map((s, i) => (
          <button
            key={`${s.docId}:${s.idx}`}
            onClick={() => onOpen?.(i + 1)}
            className={`max-w-[16rem] truncate rounded-md border px-2 py-0.5 text-xs transition ${
              activeIndex === i + 1
                ? 'border-indigo-400 bg-indigo-50 text-indigo-700 dark:border-indigo-500 dark:bg-indigo-950 dark:text-indigo-300'
                : 'border-zinc-200 text-zinc-600 hover:border-zinc-300 dark:border-zinc-700 dark:text-zinc-400'
            }`}
            title={`${s.docName} · 片段 #${s.idx + 1} · 相似度 ${s.score.toFixed(3)}`}
          >
            [{i + 1}] {s.docName}
          </button>
        ))}
      </div>
    </div>
  )
}

export const MessageItem = memo(function MessageItem({
  msg,
  streaming,
  isLast,
  onRegenerate,
  onCite,
  activeCite,
}: {
  msg: ChatMessage
  streaming: boolean
  isLast: boolean
  onRegenerate?: () => void
  /** 打开引用溯源侧边栏；fromChip 表示从回答下方的来源标签打开（没有对应的引用句） */
  onCite?: (msgId: string, n: number, fromChip: boolean) => void
  /** 当前侧边栏打开的是本条消息的第几个来源 */
  activeCite?: number | null
}) {
  const [copied, setCopied] = useState(false)
  const citeInline = useCallback((n: number) => onCite?.(msg.id, n, false), [onCite, msg.id])
  const citeChip = useCallback((n: number) => onCite?.(msg.id, n, true), [onCite, msg.id])

  if (msg.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-indigo-600 px-4 py-2.5 text-[15px] leading-7 text-white">
          {msg.content}
        </div>
      </div>
    )
  }

  const { thinking, answer, thinkingDone } = splitThinking(msg.content)
  const copy = async () => {
    await navigator.clipboard.writeText(answer)
    setCopied(true)
    setTimeout(() => setCopied(false), 1200)
  }
  const s = msg.stats

  return (
    <div className="group">
      {thinking !== null && <Thinking text={thinking} done={thinkingDone} />}
      {answer ? (
        <Markdown text={answer} citeCount={msg.sources?.length ?? 0} onCite={onCite ? citeInline : undefined} />
      ) : (
        streaming &&
        thinking === null && (
          <div className="flex gap-1 py-3">
            {[0, 1, 2].map((i) => (
              <span
                key={i}
                className="h-2 w-2 animate-bounce rounded-full bg-zinc-400"
                style={{ animationDelay: `${i * 120}ms` }}
              />
            ))}
          </div>
        )
      )}
      {msg.error && (
        <div className="mt-2 flex gap-2 whitespace-pre-wrap rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300">
          <CircleAlert size={16} className="mt-0.5 shrink-0" />
          {msg.error}
        </div>
      )}
      <Sources msg={msg} activeIndex={activeCite ?? null} onOpen={onCite ? citeChip : undefined} />
      {!streaming && (
        <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-zinc-400">
          <button onClick={copy} className="flex items-center gap-1 hover:text-zinc-600 dark:hover:text-zinc-300">
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? '已复制' : '复制'}
          </button>
          {isLast && onRegenerate && (
            <button onClick={onRegenerate} className="flex items-center gap-1 hover:text-zinc-600 dark:hover:text-zinc-300">
              <RotateCcw size={13} /> 重新生成
            </button>
          )}
          {msg.stopped && <span className="text-amber-500">已手动停止</span>}
          {s && (
            <span className="font-mono">
              {s.model} · {displayBackend(s.backend)}
              {s.tokens ? ` · ${s.tokens} tokens` : ''}
              {s.decodeTps ? ` · ${s.decodeTps.toFixed(1)} tok/s` : ''}
              {s.prefillTps ? ` · 预填充 ${s.prefillTps.toFixed(0)} tok/s` : ''}
              {s.ttft ? ` · 首字 ${s.ttft.toFixed(2)}s` : ''}
              {s.seconds ? ` · ${s.seconds.toFixed(1)}s` : ''}
              {s.contextTokens ? ` · 上下文 ${s.contextTokens} tok` : ''}
            </span>
          )}
          {s?.droppedMessages && (
            <span className="text-amber-500" title="对话太长，超出上下文窗口的早期消息没有发给模型">
              已省略早期 {s.droppedMessages} 条消息
            </span>
          )}
        </div>
      )}
    </div>
  )
})
