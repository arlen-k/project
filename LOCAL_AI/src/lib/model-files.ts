import { importToOpfs, type CachedFile } from './opfs-cache'
import type { OnnxModel } from './models'

/**
 * 手动下载 + 导入模型：用户在任意浏览器里下载模型文件，再选中这些文件导入本地缓存。
 * 导入后的缓存和应用自己下载的完全一样（键都是下载地址），加载时不再联网。
 */

/** 文本生成模型加载时读取的配置和分词器文件；generation_config.json 缺了也能加载 */
const CONFIG_FILES = ['config.json', 'generation_config.json', 'tokenizer.json', 'tokenizer_config.json']
const OPTIONAL = new Set(['generation_config.json'])

/**
 * 各仓库里这些文件的大小（字节），取自 Hugging Face。两个用途：
 * - 下载列表里显示每个文件多大
 * - 导入时从同名文件里挑出正确的那个：不同模型的文件同名，下载到同一个文件夹时浏览器会改名成「config (1).json」
 * 仓库更新后大小可能变，所以对不上时只提醒、由用户决定是否继续。
 */
const FILE_SIZES: Record<string, Record<string, number>> = {
  'onnx-community/Qwen3-1.7B-ONNX': {
    'config.json': 943,
    'generation_config.json': 219,
    'tokenizer.json': 9117040,
    'tokenizer_config.json': 10369,
    'onnx/model_q4f16.onnx': 1426069098,
    'onnx/model_q4.onnx': 2147212861,
  },
  'onnx-community/Qwen3-4B-ONNX': {
    'config.json': 1780,
    'generation_config.json': 219,
    'tokenizer.json': 9117040,
    'tokenizer_config.json': 10425,
    'onnx/model_q4f16.onnx': 59762833,
    'onnx/model_q4f16.onnx_data': 2096005120,
    'onnx/model_q4f16.onnx_data_1': 677150720,
  },
  'onnx-community/Qwen3-0.6B-ONNX': {
    'config.json': 912,
    'generation_config.json': 219,
    'tokenizer.json': 9117040,
    'tokenizer_config.json': 10369,
    'onnx/model_q4f16.onnx': 569789750,
    'onnx/model_q4.onnx': 919096585,
  },
  'onnx-community/Qwen2.5-1.5B-Instruct': {
    'config.json': 809,
    'generation_config.json': 242,
    'tokenizer.json': 7031673,
    'tokenizer_config.json': 7849,
    'onnx/model_q4f16.onnx': 1221878940,
    'onnx/model_q4.onnx': 1787566590,
  },
  'onnx-community/Qwen2.5-0.5B-Instruct': {
    'config.json': 678,
    'generation_config.json': 242,
    'tokenizer.json': 7031673,
    'tokenizer_config.json': 7849,
    'onnx/model_q4f16.onnx': 483003582,
    'onnx/model_q4.onnx': 786156820,
  },
}

export interface ModelFile {
  /** 仓库内的相对路径，例如 onnx/model_q4f16.onnx */
  path: string
  /** 下载后的文件名 */
  name: string
  size?: number
  optional: boolean
}

/** 加载这个模型（指定精度）需要的全部文件 */
export function onnxModelFiles(m: OnnxModel): ModelFile[] {
  const sizes = FILE_SIZES[m.id] ?? {}
  const weight = `onnx/model_${m.dtype}.onnx`
  const data = Array.from({ length: m.dataFiles ?? 0 }, (_, i) => `${weight}_data${i === 0 ? '' : `_${i}`}`)
  return [...CONFIG_FILES, weight, ...data].map((path) => ({
    path,
    name: path.split('/').pop()!,
    size: sizes[path],
    optional: OPTIONAL.has(path),
  }))
}

/** 文件的下载地址，同时也是它在本地缓存里的键（和加载模型时用的地址一致） */
export function onnxFileUrl(host: string, modelId: string, path: string): string {
  return `${host}${modelId}/resolve/main/${path}`
}

/** 本地缓存里已经有、且不是空文件（空文件表示没写完） */
export function isFileCached(files: CachedFile[], host: string, modelId: string, path: string): boolean {
  const key = onnxFileUrl(host, modelId, path)
  return files.some((f) => f.key === key && f.size > 0)
}

/** 浏览器给重名文件加的序号：「config (1).json」（Chrome / Edge）、「config(1).json」（Firefox） */
function normalizeName(name: string): string {
  return name.replace(/\s*\(\d+\)/g, '')
}

export interface ImportItem {
  file: ModelFile
  picked: File
  /** 大小和预期一致（不知道预期大小时为 true） */
  sizeOk: boolean
}

export interface ImportPlan {
  items: ImportItem[]
  /** 没有选到的文件 */
  missing: ModelFile[]
  /** 选了但用不上的文件（文件名对不上） */
  unused: File[]
}

/**
 * 把用户选中的文件对应到模型需要的文件：先按文件名（去掉浏览器加的序号），同名的有好几个时挑大小一致的。
 * 用户可以一次选中下载文件夹里的一堆文件，不属于这个模型的会被忽略。
 */
export function planImport(needed: ModelFile[], picked: File[]): ImportPlan {
  const used = new Set<File>()
  const items: ImportItem[] = []
  const missing: ModelFile[] = []
  for (const f of needed) {
    const candidates = picked.filter((p) => !used.has(p) && p.size > 0 && normalizeName(p.name) === f.name)
    const exact = f.size === undefined ? candidates[0] : candidates.find((p) => p.size === f.size)
    const chosen = exact ?? candidates[0]
    if (!chosen) {
      missing.push(f)
      continue
    }
    used.add(chosen)
    items.push({ file: f, picked: chosen, sizeOk: f.size === undefined || chosen.size === f.size })
  }
  return { items, missing, unused: picked.filter((p) => !used.has(p)) }
}

export interface ImportProgress {
  done: number
  total: number
  name: string
}

/** 把选中的文件写入本地缓存。JSON 文件先检查能否解析，避免导入一个打不开的配置 */
export async function runImport(
  items: ImportItem[],
  host: string,
  modelId: string,
  onProgress: (p: ImportProgress) => void,
): Promise<void> {
  for (const it of items) {
    if (!it.file.name.endsWith('.json')) continue
    try {
      JSON.parse(await it.picked.text())
    } catch {
      throw new Error(`「${it.picked.name}」不是有效的 JSON 文件，可能下载成了网页。请重新下载这个文件。`)
    }
  }
  const total = items.reduce((n, it) => n + it.picked.size, 0)
  let done = 0
  for (const it of items) {
    await importToOpfs(onnxFileUrl(host, modelId, it.file.path), it.picked, (n) =>
      onProgress({ done: done + n, total, name: it.file.name }),
    )
    done += it.picked.size
  }
  onProgress({ done: total, total, name: '' })
}
