import { CircleCheck, CircleX, Cpu, LoaderCircle, RotateCcw, ShieldCheck, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { formatBytes, storageInfo, type Capabilities } from '../lib/capabilities'
import { clearOpfs, listOpfsCache, type CachedFile } from '../lib/opfs-cache'
import { ProgressBar, Section, btnDanger, btnGhost } from './ui'

function Row({ ok, label, value }: { ok?: boolean; label: string; value?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 py-1 text-sm">
      {ok === undefined ? (
        <span className="w-[14px]" />
      ) : ok ? (
        <CircleCheck size={14} className="text-emerald-500" />
      ) : (
        <CircleX size={14} className="text-zinc-400" />
      )}
      <span className="text-zinc-600 dark:text-zinc-400">{label}</span>
      <span className="ml-auto truncate pl-2 text-right font-mono text-xs text-zinc-500">{value}</span>
    </div>
  )
}

/** 实验引擎的模型缓存（名称来自所用的库），显示成用户看得懂的说明 */
function cacheLabel(name: string): string {
  if (/model/i.test(name)) return '实验引擎 · 模型文件'
  if (/config/i.test(name)) return '实验引擎 · 模型配置'
  if (/wasm/i.test(name)) return '实验引擎 · 运行文件'
  return name
}

/** 本地数据库，显示成用户看得懂的说明 */
function dbLabel(name: string): string {
  if (/chat/i.test(name)) return '对话记录'
  if (/kb-docs/i.test(name)) return '知识库 · 文档'
  if (/kb-chunks/i.test(name)) return '知识库 · 段落索引'
  if (/kb|rag|knowledge/i.test(name)) return '知识库'
  if (/webllm/i.test(name)) return '实验引擎数据'
  return name
}

export function SystemPanel({
  caps,
  onRefresh,
  onReleaseGpu,
  releaseBlocked,
}: {
  caps: Capabilities | null
  onRefresh: () => void
  /** 释放所有模型占用的显存，返回给用户看的结果说明 */
  onReleaseGpu: () => Promise<string>
  /** 不为空时禁用「释放显存」，并显示原因（生成中、加载中） */
  releaseBlocked: string
}) {
  const [storage, setStorage] = useState(caps?.storage)
  const [cacheNames, setCacheNames] = useState<string[]>([])
  const [dbNames, setDbNames] = useState<string[]>([])
  const [opfs, setOpfs] = useState<CachedFile[]>([])

  const refresh = useCallback(async () => {
    setStorage(await storageInfo())
    setOpfs(await listOpfsCache())
    try {
      setCacheNames(await caches.keys())
    } catch {
      setCacheNames([])
    }
    try {
      setDbNames(((await indexedDB.databases?.()) ?? []).map((d) => d.name ?? '').filter(Boolean))
    } catch {
      setDbNames([])
    }
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  const persist = async () => {
    const ok = await navigator.storage.persist?.()
    if (!ok) alert('浏览器拒绝了持久化请求（通常需要将站点加入书签或多次访问后才会批准）')
    refresh()
  }

  const deleteCache = async (name: string) => {
    if (!confirm(`删除「${cacheLabel(name)}」？其中的模型文件需要重新下载。`)) return
    await caches.delete(name)
    refresh()
  }

  const wipeAll = async () => {
    if (!confirm('清空所有本地数据（模型缓存、知识库、聊天记录、设置）？此操作不可撤销，页面将刷新。')) return
    for (const n of await caches.keys()) await caches.delete(n)
    await clearOpfs().catch(() => {})
    for (const n of dbNames) indexedDB.deleteDatabase(n)
    try {
      localStorage.clear()
    } catch {
      /* ignore */
    }
    location.reload()
  }

  const [releasing, setReleasing] = useState(false)
  const [releaseResult, setReleaseResult] = useState('')
  const releaseGpu = async () => {
    setReleasing(true)
    try {
      setReleaseResult(await onReleaseGpu())
    } finally {
      setReleasing(false)
    }
  }

  if (!caps) return <p className="p-4 text-sm text-zinc-500">正在检测设备能力…</p>

  return (
    <div>
      <Section title="显存">
        <p className="text-xs leading-5 text-zinc-500">
          切换模型、刷新页面时显存会自动释放。长时间使用后如果浏览器变卡，可以手动释放：对话模型需要重新加载（已缓存，几秒即可），向量模型和语音模型下次用到时会自动加载。
        </p>
        <button onClick={releaseGpu} disabled={releasing || !!releaseBlocked} title={releaseBlocked} className={`${btnGhost} mt-2 w-full`}>
          {releasing ? <LoaderCircle size={14} className="animate-spin" /> : <Cpu size={14} />}
          释放显存
        </button>
        {releaseBlocked && <p className="mt-2 text-xs text-amber-600 dark:text-amber-400">{releaseBlocked}</p>}
        {releaseResult && <p className="mt-2 text-xs text-zinc-500">{releaseResult}</p>}
      </Section>

      <Section
        title="硬件加速"
        extra={
          <button onClick={onRefresh} title="重新检测" className="text-zinc-400 hover:text-zinc-600">
            <RotateCcw size={13} />
          </button>
        }
      >
        <Row ok={caps.webgpu} label="显卡加速" value={caps.webgpu ? '可用' : caps.webgpuError} />
        {caps.adapter && (
          <Row
            label="显卡"
            value={[caps.adapter.vendor, caps.adapter.architecture, caps.adapter.description].filter(Boolean).join(' · ') || '未知'}
          />
        )}
        {caps.webgpu && <Row ok={caps.shaderF16} label="半精度计算" value={caps.shaderF16 ? '支持' : '不支持'} />}
        <Row ok={caps.wasm && caps.wasmSimd} label="CPU 加速" value={caps.wasm && caps.wasmSimd ? '支持' : '不支持'} />
        <Row ok={caps.wasmThreads} label="CPU 多线程" value={caps.wasmThreads ? `${caps.cores} 线程` : '未开启'} />
        <Row label="CPU 逻辑核心" value={caps.cores} />
        {caps.deviceMemoryGB && <Row label="设备内存" value={`≥ ${caps.deviceMemoryGB} GB`} />}
      </Section>

      <Section title="本地存储">
        {storage && (
          <>
            <div className="mb-1 flex justify-between text-xs text-zinc-500">
              <span>已用 {formatBytes(storage.usage)}</span>
              <span>配额 {formatBytes(storage.quota)}</span>
            </div>
            <ProgressBar value={storage.quota ? storage.usage / storage.quota : 0} />
            <div className="mt-3 flex items-center gap-2 text-xs">
              <ShieldCheck size={14} className={storage.persisted ? 'text-emerald-500' : 'text-zinc-400'} />
              <span className="text-zinc-600 dark:text-zinc-400">
                {storage.persisted ? '已启用持久化存储，浏览器不会自动清理模型' : '未持久化：磁盘紧张时浏览器可能清理模型缓存'}
              </span>
            </div>
            {!storage.persisted && (
              <button onClick={persist} className={`${btnGhost} mt-2 w-full`}>
                申请持久化存储
              </button>
            )}
          </>
        )}
        <div className="mt-4 text-xs font-medium text-zinc-500">模型文件</div>
        {opfs.length === 0 ? (
          <p className="mt-1 text-xs text-zinc-400">暂无</p>
        ) : (
          <div className="py-1 text-xs">
            {opfs.length} 个文件 · {formatBytes(opfs.reduce((n, f) => n + f.size, 0))}
          </div>
        )}
        {cacheNames.map((n) => (
          <div key={n} className="group flex items-center py-1 text-sm">
            <span className="text-xs">{cacheLabel(n)}</span>
            <button
              onClick={() => deleteCache(n)}
              title="删除"
              className="ml-auto hidden text-zinc-400 hover:text-red-500 group-hover:block"
            >
              <Trash2 size={13} />
            </button>
          </div>
        ))}
        <div className="mt-3 text-xs font-medium text-zinc-500">对话与知识库</div>
        {dbNames.length === 0 && <p className="mt-1 text-xs text-zinc-400">暂无</p>}
        {dbNames.map((n) => (
          <div key={n} className="py-1 text-xs">
            {dbLabel(n)}
          </div>
        ))}
        <button onClick={wipeAll} className={`${btnDanger} mt-4 w-full`}>
          <Trash2 size={14} /> 清空所有本地数据
        </button>
      </Section>
    </div>
  )
}
