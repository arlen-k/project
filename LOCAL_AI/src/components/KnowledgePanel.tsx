import { CircleAlert, FileText, LoaderCircle, RotateCcw, Search, Trash2, Upload } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { formatBytes } from '../lib/capabilities'
import { EMBED_MODELS } from '../lib/embed-models'
import { kb, onKBEvent, type DocMeta, type SearchHit } from '../lib/kb'
import { ACCEPTED_FILES, parseFile } from '../lib/parsers'
import { updateSettings, useSettings } from '../lib/settings'
import { Badge, Field, ProgressBar, Section, btnDanger, btnGhost, inputCls } from './ui'

interface Job {
  name: string
  stage: string
  progress: number
  error?: string
}

export function KnowledgePanel({ onChanged }: { onChanged: () => void }) {
  const s = useSettings()
  const [docs, setDocs] = useState<(DocMeta & { stale: boolean })[]>([])
  const [model, setModel] = useState<{ status: 'idle' | 'loading' | 'ready'; text?: string; progress?: number; device?: string; dims?: number }>({
    status: 'idle',
  })
  const [jobs, setJobs] = useState<Job[]>([])
  const [dragging, setDragging] = useState(false)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [reindexing, setReindexing] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const refresh = useCallback(async () => {
    setDocs(await kb().listDocuments())
    const st = await kb().status()
    if (st.ready) setModel({ status: 'ready', device: st.device, dims: st.dims })
    onChanged()
  }, [onChanged])

  useEffect(() => {
    refresh()
    return onKBEvent((e) => {
      if (e.type === 'model-progress') setModel({ status: 'loading', text: e.text, progress: e.progress })
      if (e.type === 'model-ready') setModel({ status: 'ready', device: e.device, dims: e.dims })
      if (e.type === 'model-released') setModel({ status: 'idle' })
      if (e.type === 'index-progress') {
        setJobs((js) =>
          js.map((j) =>
            j.name === e.docName && !j.error ? { ...j, stage: `向量化 ${e.done}/${e.total} 块`, progress: 0.2 + 0.8 * (e.done / e.total) } : j,
          ),
        )
      }
    })
  }, [refresh])

  // 切换向量模型后，状态需要重新获取
  useEffect(() => {
    setModel({ status: 'idle' })
    setHits(null)
    refresh()
  }, [s.embedModel, refresh])

  const addFiles = async (files: FileList | File[]) => {
    const list = Array.from(files)
    if (!list.length) return
    setJobs((js) => [...js, ...list.map((f) => ({ name: f.name, stage: '排队中', progress: 0 }))])
    if (model.status === 'idle') setModel({ status: 'loading', text: '加载向量模型…', progress: 0 })
    for (const f of list) {
      const patch = (p: Partial<Job>) => setJobs((js) => js.map((j) => (j.name === f.name ? { ...j, ...p } : j)))
      try {
        patch({ stage: '解析文本', progress: 0.05 })
        // 解析占进度条的前 20%，PDF 会逐页汇报
        const text = await parseFile(f, ({ done, total, unit }) =>
          patch({ stage: `解析 ${done}/${total} ${unit}`, progress: 0.05 + 0.15 * (done / Math.max(1, total)) }),
        )
        if (!text.trim()) throw new Error(`「${f.name}」没有可提取的文字`)
        patch({ stage: '切分与向量化', progress: 0.2 })
        await kb().addDocument({ name: f.name, size: f.size, text })
        setJobs((js) => js.filter((j) => j.name !== f.name))
        await refresh()
      } catch (e) {
        patch({ error: e instanceof Error ? e.message : String(e), stage: '失败' })
      }
    }
  }

  const remove = async (id: string) => {
    await kb().removeDocument(id)
    refresh()
  }

  const runSearch = async () => {
    if (!query.trim()) return
    setSearching(true)
    try {
      setHits(await kb().search(query, s.ragTopK))
    } finally {
      setSearching(false)
    }
  }

  const reindex = async () => {
    setReindexing(true)
    try {
      await kb().reindexStale()
      await refresh()
    } finally {
      setReindexing(false)
    }
  }

  const clearAll = async () => {
    if (!confirm('清空整个本地知识库？此操作不可撤销。')) return
    await kb().clearAll()
    setHits(null)
    refresh()
  }

  const staleCount = docs.filter((d) => d.stale).length
  const totalChunks = docs.reduce((n, d) => n + d.chunkCount, 0)

  return (
    <div>
      <Section title="向量模型">
        <Field label="模型">
          <select value={s.embedModel} onChange={(e) => updateSettings({ embedModel: e.target.value })} className={inputCls}>
            {EMBED_MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </Field>
        <div className="text-xs text-zinc-500">
          {model.status === 'ready' && (
            <span>
              已就绪 · 用<b className="text-zinc-700 dark:text-zinc-300">{model.device === 'webgpu' ? '显卡' : 'CPU'}</b>运行
            </span>
          )}
          {model.status === 'idle' && <span>首次上传文档或检索时自动加载</span>}
          {model.status === 'loading' && (
            <div>
              <ProgressBar value={model.progress ?? 0} />
              <p className="mt-1">{model.text}</p>
            </div>
          )}
        </div>
        {staleCount > 0 && (
          <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
            有 {staleCount} 篇文档是用其他向量模型建立的索引，当前不会被检索到。
            <button onClick={reindex} disabled={reindexing} className="ml-1 inline-flex items-center gap-1 font-medium underline">
              {reindexing ? <LoaderCircle size={12} className="animate-spin" /> : <RotateCcw size={12} />}
              重新向量化
            </button>
          </div>
        )}
      </Section>

      <Section title={`文档 · ${docs.length} 篇 · ${totalChunks} 块`}>
        <div
          onDragOver={(e) => {
            e.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragging(false)
            addFiles(e.dataTransfer.files)
          }}
          onClick={() => fileRef.current?.click()}
          className={`flex cursor-pointer flex-col items-center rounded-xl border-2 border-dashed px-4 py-5 text-center transition ${
            dragging
              ? 'border-indigo-400 bg-indigo-50 dark:bg-indigo-950/30'
              : 'border-zinc-300 hover:border-indigo-300 dark:border-zinc-700 dark:hover:border-indigo-800'
          }`}
        >
          <Upload size={20} className="mb-1.5 text-zinc-400" />
          <p className="text-sm text-zinc-600 dark:text-zinc-400">拖入或点击上传文档</p>
          <p className="mt-0.5 text-[11px] text-zinc-400">PDF / Word / Markdown / TXT / 代码等，文件不会离开本机</p>
          <input
            ref={fileRef}
            type="file"
            multiple
            accept={ACCEPTED_FILES}
            hidden
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files)
              e.target.value = ''
            }}
          />
        </div>

        {jobs.length > 0 && (
          <div className="mt-3 flex flex-col gap-2">
            {jobs.map((j) => (
              <div key={j.name} className="rounded-lg border border-zinc-200 p-2 text-xs dark:border-zinc-800">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium">{j.name}</span>
                  {j.error ? (
                    <button onClick={() => setJobs((js) => js.filter((x) => x !== j))} className="text-zinc-400 hover:text-zinc-600">
                      关闭
                    </button>
                  ) : (
                    <span className="shrink-0 text-zinc-500">{j.stage}</span>
                  )}
                </div>
                {j.error ? (
                  <p className="mt-1 flex gap-1 text-red-500">
                    <CircleAlert size={12} className="mt-0.5 shrink-0" />
                    {j.error}
                  </p>
                ) : (
                  <ProgressBar value={j.progress} className="mt-1.5" />
                )}
              </div>
            ))}
          </div>
        )}

        <div className="mt-3 flex flex-col gap-1">
          {docs.map((d) => (
            <div key={d.id} className="group flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800/60">
              <FileText size={14} className="shrink-0 text-zinc-400" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-sm">{d.name}</span>
                  {d.stale && <Badge tone="amber">待重建</Badge>}
                </div>
                <div className="text-[11px] text-zinc-400">
                  {formatBytes(d.size)} · {d.chars.toLocaleString()} 字 · {d.chunkCount} 块
                </div>
              </div>
              <button
                onClick={() => remove(d.id)}
                title="删除"
                className="hidden text-zinc-400 hover:text-red-500 group-hover:block"
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
        {docs.length > 0 && (
          <button onClick={clearAll} className={`${btnDanger} mt-3 w-full`}>
            <Trash2 size={14} /> 清空知识库
          </button>
        )}
      </Section>

      <Section title="检索设置与测试">
        <Field label="每次检索返回片段数 Top-K" hint={s.ragTopK}>
          <input
            type="range"
            min={1}
            max={8}
            value={s.ragTopK}
            onChange={(e) => updateSettings({ ragTopK: +e.target.value })}
            className="w-full accent-indigo-600"
          />
        </Field>
        <div className="flex gap-2">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && runSearch()}
            placeholder="输入问题，测试检索效果"
            className={inputCls}
          />
          <button onClick={runSearch} disabled={searching || !docs.length} className={btnGhost}>
            {searching ? <LoaderCircle size={14} className="animate-spin" /> : <Search size={14} />}
          </button>
        </div>
        {hits && (
          <div className="mt-3 flex flex-col gap-2">
            {hits.length === 0 && <p className="text-xs text-zinc-500">没有找到相关片段</p>}
            {hits.map((h, i) => (
              <div key={`${h.docId}:${h.idx}`} className="rounded-lg border border-zinc-200 p-2 text-xs dark:border-zinc-800">
                <div className="mb-1 flex justify-between text-zinc-500">
                  <span className="truncate">
                    [{i + 1}] {h.docName} #{h.idx + 1}
                  </span>
                  <span className="font-mono">{h.score.toFixed(3)}</span>
                </div>
                <p className="line-clamp-4 leading-5 text-zinc-600 dark:text-zinc-400">{h.text}</p>
              </div>
            ))}
          </div>
        )}
      </Section>
    </div>
  )
}
