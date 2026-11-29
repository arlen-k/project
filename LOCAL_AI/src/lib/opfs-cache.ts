/**
 * 基于 OPFS（Origin Private File System）的模型缓存，供 Transformers.js 使用（env.customCache）。
 *
 * 为什么不用默认的 Cache API：Transformers.js 会把整个模型文件（几百 MB 到 2 GB）作为单个条目写入，
 * Chromium 会报 "Failed to execute 'put' on 'Cache': Unexpected internal error"，导致每次打开都要重新下载。
 * （web-llm 把模型切成约 30 MB 的分片，所以它用 Cache API 没问题。）
 * OPFS 是浏览器给每个站点的私有磁盘目录，写入走流式，读取返回磁盘上的 File，不会把大文件重复读进内存。
 */

const DIR = 'transformers-cache'

async function cacheDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory()
  return root.getDirectoryHandle(DIR, { create: true })
}

const toName = (key: string) => encodeURIComponent(key)
const fromName = (name: string) => decodeURIComponent(name)

export const opfsCache = {
  async match(key: string): Promise<Response | undefined> {
    try {
      const file = await (await (await cacheDir()).getFileHandle(toName(key))).getFile()
      // 写入中途中断会留下空文件，当作未命中
      if (file.size === 0) return undefined
      return new Response(file, { headers: { 'content-length': String(file.size) } })
    } catch {
      return undefined
    }
  },

  async put(key: string, response: Response): Promise<void> {
    const dir = await cacheDir()
    const handle = await dir.getFileHandle(toName(key), { create: true })
    // 另一个标签页可能已经把同一个文件写完了，直接复用，不重复写
    if ((await fileSize(handle)) > 0) return
    // createWritable 先写临时交换文件，close 时才原子提交，所以文件要么为空、要么完整
    const writable = await handle.createWritable()
    try {
      if (response.body) await response.body.pipeTo(writable)
      else {
        await writable.write(await response.arrayBuffer())
        await writable.close()
      }
    } catch (e) {
      await writable.abort().catch(() => {})
      // 故意不删除文件：失败留下的只会是 0 字节文件，match / put / isOnnxCached 都把它当作「不存在」。
      // 如果在这里 removeEntry，另一个标签页可能正处在 getFileHandle 和 createWritable 之间，
      // 它的 createWritable 会因为文件被删而失败，导致那份下载存不进缓存。
      throw e
    }
  },
}

/**
 * 导入用户手动下载的文件：总是覆盖已有内容（和 put 不同，put 遇到已有文件会跳过）。
 * createWritable 写的是临时文件，成功关闭时才替换原文件；中途失败则原文件不变（新建的则留下 0 字节，等同于不存在）。
 */
export async function importToOpfs(key: string, file: Blob, onBytes?: (written: number) => void): Promise<void> {
  const dir = await cacheDir()
  const handle = await dir.getFileHandle(toName(key), { create: true })
  const writable = await handle.createWritable()
  let written = 0
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      written += chunk.byteLength
      onBytes?.(written)
      controller.enqueue(chunk)
    },
  })
  try {
    await file.stream().pipeThrough(counter).pipeTo(writable)
  } catch (e) {
    await writable.abort().catch(() => {})
    throw e
  }
}

async function fileSize(handle: FileSystemFileHandle): Promise<number> {
  try {
    return (await handle.getFile()).size
  } catch {
    return 0
  }
}

export interface CachedFile {
  key: string
  size: number
}

export async function listOpfsCache(): Promise<CachedFile[]> {
  const out: CachedFile[] = []
  try {
    for await (const [name, handle] of (await cacheDir()).entries()) {
      if (handle.kind !== 'file') continue
      // 单个条目出错（比如枚举后被其他标签页删掉、或文件名不是本模块写的）只跳过它，不影响其余条目
      try {
        const file = await (handle as FileSystemFileHandle).getFile()
        out.push({ key: fromName(name), size: file.size })
      } catch {
        continue
      }
    }
  } catch {
    /* OPFS 不可用 */
  }
  return out
}

export async function deleteOpfsWhere(pred: (key: string) => boolean): Promise<number> {
  const dir = await cacheDir()
  let n = 0
  for (const f of await listOpfsCache()) {
    if (!pred(f.key)) continue
    await dir.removeEntry(toName(f.key)).catch(() => {})
    n++
  }
  return n
}

/** 清空整个 OPFS（包括本缓存目录） */
export async function clearOpfs(): Promise<void> {
  const root = await navigator.storage.getDirectory()
  for await (const name of root.keys()) await root.removeEntry(name, { recursive: true }).catch(() => {})
}

/**
 * 某个 ONNX 模型（指定精度）的权重文件，包括外部数据分片 model_q4f16.onnx_data、_data_1…
 * 不区分下载域名：删除缓存时，官方源和镜像源下载的副本一起删掉。
 */
export function isOnnxWeightOf(key: string, modelId: string, dtype: string): boolean {
  return key.includes(`/${modelId}/`) && key.includes(`/onnx/model_${dtype}.onnx`)
}

/**
 * 判断某个 ONNX 模型是否已经「完整」缓存，可以不联网直接加载：
 * - 必须是从当前下载源（host）下载的。Transformers.js 用完整 URL 作为缓存键，换了下载源就找不到旧文件
 * - 主文件 model_<dtype>.onnx 和全部外部数据分片都在，并且大小都大于 0（0 字节表示没写完）
 * - 加载必需的配置和分词器文件也在（generation_config.json 缺了也能加载，不检查）
 * 外部数据分片的命名规则：第 1 个是 .onnx_data，之后是 .onnx_data_1、.onnx_data_2…
 */
export function isOnnxCached(
  files: CachedFile[],
  host: string,
  modelId: string,
  dtype: string,
  dataFiles = 0,
): boolean {
  const repo = `${host}${modelId}/resolve/main/`
  const base = `${repo}onnx/model_${dtype}.onnx`
  const needed = [
    base,
    ...Array.from({ length: dataFiles }, (_, i) => `${base}_data${i === 0 ? '' : `_${i}`}`),
    `${repo}config.json`,
    `${repo}tokenizer.json`,
    `${repo}tokenizer_config.json`,
  ]
  const sizes = new Map(files.map((f) => [f.key, f.size]))
  return needed.every((k) => (sizes.get(k) ?? 0) > 0)
}
