import { Check, CircleCheck, Copy, FolderInput, LoaderCircle } from 'lucide-react'
import { useRef, useState } from 'react'
import { formatBytes } from '../lib/capabilities'
import { isFileCached, onnxFileUrl, onnxModelFiles, planImport, runImport, type ImportProgress } from '../lib/model-files'
import type { OnnxModel } from '../lib/models'
import type { CachedFile } from '../lib/opfs-cache'
import { ProgressBar, btnGhost } from './ui'

/** 复制文本，点击后短暂显示「已复制」 */
function useCopy() {
  const [copied, setCopied] = useState('')
  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(key)
      setTimeout(() => setCopied((c) => (c === key ? '' : c)), 1500)
    } catch {
      prompt('复制下面的内容：', text)
    }
  }
  return { copied, copy }
}

/**
 * 模型卡片里展开的「下载地址 / 导入」：列出加载这个模型需要的文件和下载地址，
 * 用户可以复制到其他浏览器或下载工具里下载，再把下载好的文件导入本地缓存。
 */
export function ModelDownload({
  model,
  host,
  cachedFiles,
  disabled,
  onImported,
}: {
  model: OnnxModel
  /** 当前下载源，地址和导入后的缓存都按它来 */
  host: string
  cachedFiles: CachedFile[]
  /** 不为空时禁用导入，并显示原因 */
  disabled: string
  onImported: () => void
}) {
  const files = onnxModelFiles(model)
  const { copied, copy } = useCopy()
  const inputRef = useRef<HTMLInputElement>(null)
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const importing = progress !== null

  const urlOf = (path: string) => onnxFileUrl(host, model.id, path)
  const present = (path: string) => isFileCached(cachedFiles, host, model.id, path)

  const onPick = async (list: FileList | null) => {
    const picked = Array.from(list ?? [])
    if (inputRef.current) inputRef.current.value = ''
    if (!picked.length) return
    setMessage(null)
    const plan = planImport(files, picked)
    if (!plan.items.length) {
      setMessage({ ok: false, text: `选中的文件里没有这个模型需要的文件。需要的文件名：${files.map((f) => f.name).join('、')}` })
      return
    }
    const wrong = plan.items.filter((it) => !it.sizeOk)
    if (
      wrong.length &&
      !confirm(
        `下面的文件大小和预期不一致，可能选成了别的模型的同名文件，或者没有下载完整：\n\n${wrong
          .map((it) => `${it.picked.name}：${formatBytes(it.picked.size)}，应为 ${formatBytes(it.file.size ?? 0)}`)
          .join('\n')}\n\n仍然导入？`,
      )
    )
      return

    setProgress({ done: 0, total: 1, name: '' })
    try {
      await runImport(plan.items, host, model.id, setProgress)
      // 本次没选、之前也没导入过的必需文件，提示用户补上
      const stillMissing = plan.missing.filter((f) => !f.optional && !present(f.path))
      setMessage(
        stillMissing.length
          ? { ok: false, text: `已导入 ${plan.items.length} 个文件，还缺：${stillMissing.map((f) => f.name).join('、')}。下载后再点「导入」补上即可。` }
          : { ok: true, text: `已导入 ${plan.items.length} 个文件。` },
      )
    } catch (e) {
      setMessage({ ok: false, text: `导入失败：${e instanceof Error ? e.message : String(e)}` })
    } finally {
      setProgress(null)
      onImported()
    }
  }

  return (
    // 卡片本身点击是「选中模型」，这里的点击不要冒泡上去
    <div onClick={(e) => e.stopPropagation()} className="mt-2 cursor-default border-t border-zinc-200 pt-2 dark:border-zinc-800">
      <p className="text-[11px] leading-4 text-zinc-500">
        应用里下载慢或失败时，可以复制下面的地址，在其他浏览器或下载工具里下载，再点「导入」选中下载好的文件（可以一次全选，文件名不用改）。
        几 KB 的 json 文件浏览器会直接打开，按 Ctrl+S 保存即可。
      </p>
      <ul className="mt-2 flex flex-col gap-1.5">
        {files.map((f) => {
          const url = urlOf(f.path)
          return (
            <li key={f.path} className="flex items-start gap-1.5">
              {present(f.path) ? (
                <CircleCheck size={13} className="mt-0.5 shrink-0 text-emerald-500" aria-label="已在本地" />
              ) : (
                <span className="mt-1 ml-[3px] size-[7px] shrink-0 rounded-full border border-zinc-400" aria-label="未下载" />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-1.5 text-xs">
                  <span className="font-medium text-zinc-700 dark:text-zinc-300">{f.name}</span>
                  {f.size !== undefined && <span className="text-[11px] text-zinc-400">{formatBytes(f.size)}</span>}
                  {f.optional && <span className="text-[11px] text-zinc-400">可选</span>}
                </div>
                <a
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  className="block break-all font-mono text-[10px] leading-4 text-zinc-500 hover:text-indigo-600 hover:underline"
                >
                  {url}
                </a>
              </div>
              <button
                onClick={() => copy(f.path, url)}
                title="复制地址"
                className="mt-0.5 shrink-0 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
              >
                {copied === f.path ? <Check size={13} className="text-emerald-500" /> : <Copy size={13} />}
              </button>
            </li>
          )
        })}
      </ul>
      <div className="mt-2 flex gap-2">
        <button onClick={() => copy('*', files.map((f) => urlOf(f.path)).join('\n'))} className={`${btnGhost} flex-1 !py-1 text-xs`}>
          {copied === '*' ? <Check size={13} className="text-emerald-500" /> : <Copy size={13} />}
          {copied === '*' ? '已复制' : '复制全部地址'}
        </button>
        <button
          onClick={() => inputRef.current?.click()}
          disabled={importing || !!disabled}
          title={disabled}
          className={`${btnGhost} flex-1 !py-1 text-xs`}
        >
          {importing ? <LoaderCircle size={13} className="animate-spin" /> : <FolderInput size={13} />}
          导入文件
        </button>
        <input ref={inputRef} type="file" multiple hidden onChange={(e) => onPick(e.target.files)} />
      </div>
      {disabled && <p className="mt-1.5 text-[11px] text-amber-600 dark:text-amber-400">{disabled}</p>}
      {progress && (
        <div className="mt-2">
          <ProgressBar value={progress.total ? progress.done / progress.total : 0} />
          <p className="mt-1 text-[11px] text-zinc-500">
            正在导入{progress.name && ` ${progress.name}`}（{formatBytes(progress.done)} / {formatBytes(progress.total)}）
          </p>
        </div>
      )}
      {message && (
        <p className={`mt-1.5 text-[11px] leading-4 ${message.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500'}`}>{message.text}</p>
      )}
      <p className="mt-1.5 text-[11px] leading-4 text-zinc-400">
        地址和导入都对应当前下载源（{host.includes('mirror') ? '国内镜像' : '官方源'}），切换下载源后需要重新导入。
      </p>
    </div>
  )
}
