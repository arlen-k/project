import { BookOpen, LoaderCircle, Quote, X } from 'lucide-react'
import { Fragment, useEffect, useMemo, useState } from 'react'
import { matchSentences, splitSentences, trimOverlap } from '../lib/citations'
import { kb, type DocMeta, type SearchHit } from '../lib/kb'

interface Context {
  doc: DocMeta | null
  prev: string
  current: string
  next: string
}

/** 按原文原样渲染（保留换行和空白），只把命中的句子包上 <mark> 高亮 */
function Highlighted({ text, claim }: { text: string; claim: string }) {
  const parts = useMemo(() => {
    const sentences = splitSentences(text)
    const marked = matchSentences(sentences, claim)
    const out: { text: string; mark: boolean }[] = []
    let cursor = 0
    sentences.forEach((s, i) => {
      const at = text.indexOf(s, cursor)
      if (at === -1) return
      if (at > cursor) out.push({ text: text.slice(cursor, at), mark: false })
      out.push({ text: s, mark: marked.has(i) })
      cursor = at + s.length
    })
    if (cursor < text.length) out.push({ text: text.slice(cursor), mark: false })
    return out
  }, [text, claim])
  return (
    <>
      {parts.map((p, i) => (
        <Fragment key={i}>
          {p.mark ? (
            <mark className="rounded bg-amber-200/80 px-0.5 text-zinc-900 dark:bg-amber-400/30 dark:text-amber-100">{p.text}</mark>
          ) : (
            p.text
          )}
        </Fragment>
      ))}
    </>
  )
}

/**
 * 引用溯源侧边栏：点击回答里的 [n] 或下方的来源标签后打开。
 * 显示被引用的分块（高亮与回答最匹配的句子），以及前后相邻分块作为上下文。
 */
export function CitationDrawer({
  hit,
  index,
  claim,
  fallbackClaim,
  onClose,
}: {
  hit: SearchHit
  index: number
  /** 回答中引用这个来源的句子；从来源标签打开时为 null */
  claim: string | null
  /** 没有显式引用句时，用整段回答来找匹配句 */
  fallbackClaim: string
  onClose: () => void
}) {
  const [ctx, setCtx] = useState<Context | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let alive = true
    setLoading(true)
    kb()
      .getChunkContext(hit.docId, hit.idx, 1)
      .then((r) => {
        if (!alive) return
        if (!r) return setCtx({ doc: null, prev: '', current: hit.text, next: '' })
        const cur = r.chunks.find((c) => c.idx === hit.idx)?.text ?? hit.text
        const prev = r.chunks.find((c) => c.idx === hit.idx - 1)?.text ?? ''
        const next = r.chunks.find((c) => c.idx === hit.idx + 1)?.text ?? ''
        // 相邻分块有重叠，去掉重复部分后拼成连续文字
        setCtx({
          doc: r.doc,
          prev: prev ? prev.slice(0, prev.length - (cur.length - trimOverlap(prev, cur).length)) : '',
          current: cur,
          next: next ? trimOverlap(cur, next) : '',
        })
      })
      .catch(() => alive && setCtx({ doc: null, prev: '', current: hit.text, next: '' }))
      .finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
  }, [hit])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const matchAgainst = claim || fallbackClaim

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/20 md:hidden" onClick={onClose} />
      <aside data-citation-drawer className="fixed inset-y-0 right-0 z-50 flex w-full max-w-md flex-col border-l border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-950">
        <header className="flex items-start gap-2 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <span className="mt-0.5 flex h-5 min-w-5 items-center justify-center rounded bg-indigo-600 px-1 text-[11px] font-semibold text-white">
            {index}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-sm font-medium">
              <BookOpen size={14} className="shrink-0 text-zinc-400" />
              <span className="truncate">{hit.docName}</span>
            </div>
            <div className="mt-0.5 text-[11px] text-zinc-500">
              片段 #{hit.idx + 1}
              {ctx?.doc ? ` / 共 ${ctx.doc.chunkCount} 段` : ''} · 相似度 {hit.score.toFixed(3)}
            </div>
          </div>
          <button onClick={onClose} title="关闭（Esc）" className="p-1 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200">
            <X size={18} />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {claim && (
            <div className="mb-4 rounded-lg border border-indigo-200 bg-indigo-50/60 p-3 text-xs leading-5 text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-200">
              <div className="mb-1 flex items-center gap-1 font-medium">
                <Quote size={12} /> 回答中引用此来源的内容
              </div>
              {claim}
            </div>
          )}

          {loading ? (
            <div className="flex items-center gap-2 text-sm text-zinc-500">
              <LoaderCircle size={14} className="animate-spin" /> 读取原文…
            </div>
          ) : (
            ctx && (
              <div className="text-sm leading-7">
                {!ctx.doc && (
                  <p className="mb-3 rounded-lg bg-amber-50 p-2 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                    原文档已从知识库删除，只能显示回答时保存的片段。
                  </p>
                )}
                {ctx.prev && <p className="whitespace-pre-wrap text-zinc-400 dark:text-zinc-500">{ctx.prev}</p>}
                <div className="my-1 whitespace-pre-wrap rounded-r-lg border-l-4 border-indigo-500 bg-zinc-50 py-1 pl-3 pr-2 text-zinc-800 dark:bg-zinc-900 dark:text-zinc-200">
                  <Highlighted text={ctx.current} claim={matchAgainst} />
                </div>
                {ctx.next && <p className="whitespace-pre-wrap text-zinc-400 dark:text-zinc-500">{ctx.next}</p>}
              </div>
            )
          )}
        </div>

        <footer className="border-t border-zinc-200 px-4 py-2 text-[11px] text-zinc-400 dark:border-zinc-800">
          <mark className="rounded bg-amber-200/80 px-0.5 text-zinc-900 dark:bg-amber-400/30 dark:text-amber-100">高亮</mark>
          为与回答最匹配的原文句子；灰色为前后相邻段落
        </footer>
      </aside>
    </>
  )
}
