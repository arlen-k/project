/// <reference lib="webworker" />
// 本地知识库 Worker：文本切分 → Embedding 向量化（Transformers.js）→ Orama 向量检索，
// 原文与向量持久化在 IndexedDB 中，刷新/离线后自动重建索引。全程不离开用户设备。
import * as Comlink from 'comlink'
import { env, pipeline, type FeatureExtractionPipeline } from '@huggingface/transformers'
import { create, insertMultiple, removeMultiple, search, type AnyOrama } from '@orama/orama'
import { clear, createStore, del, get, set, values } from 'idb-keyval'
import { chunkText } from '../lib/chunker'
import { getEmbedModel, type EmbedModel } from '../lib/embed-models'
import { opfsCache } from '../lib/opfs-cache'
import { ORT_WASM_PATHS } from '../lib/ort-paths'

export interface RagConfig {
  embedModel: string
  remoteHost: string
}

export interface DocMeta {
  id: string
  name: string
  size: number
  chars: number
  chunkCount: number
  addedAt: number
  embedModel: string
}

export interface SearchHit {
  docId: string
  docName: string
  idx: number
  text: string
  score: number
}

export type RagEvent =
  | { type: 'model-progress'; progress: number; text: string }
  | { type: 'model-ready'; device: string; dims: number; model: string }
  | { type: 'index-progress'; done: number; total: number; docName: string }
  | { type: 'model-released' }
  | { type: 'error'; message: string }

interface StoredChunk {
  idx: number
  text: string
  embedding: Float32Array
}

const docStore = createStore('localmind-kb-docs', 'docs')
const chunkStore = createStore('localmind-kb-chunks', 'chunks')

let config: RagConfig | null = null
let listener: ((e: RagEvent) => void) | null = null
let extractor: FeatureExtractionPipeline | null = null
let model: EmbedModel | null = null
let device: 'webgpu' | 'wasm' | '' = ''
let dims = 0
let db: AnyOrama | null = null
let loading: Promise<void> | null = null
/** 正在进行的向量化 / 检索操作数；有操作在跑时不能释放模型（否则会在推理中途被销毁） */
let active = 0

async function tracked<T>(fn: () => Promise<T>): Promise<T> {
  active++
  try {
    return await fn()
  } finally {
    active--
  }
}

const emit = (e: RagEvent) => listener?.(e)

async function pickDevice(): Promise<{ device: 'webgpu' | 'wasm'; f16: boolean }> {
  try {
    const adapter = await navigator.gpu?.requestAdapter()
    if (adapter) return { device: 'webgpu', f16: adapter.features.has('shader-f16') }
  } catch {
    /* ignore */
  }
  return { device: 'wasm', f16: false }
}

async function loadModel(): Promise<void> {
  if (!config) throw new Error('RAG worker 未配置')
  const cfg = config
  env.allowLocalModels = false
  env.remoteHost = cfg.remoteHost
  // 向量模型（fp16 约 240 MB）同样存 OPFS，Cache API 存不下
  env.useBrowserCache = false
  env.useCustomCache = true
  env.customCache = opfsCache
  const onnx = env.backends.onnx as { wasm?: { wasmPaths?: unknown; numThreads?: number } }
  if (onnx.wasm) {
    onnx.wasm.wasmPaths = ORT_WASM_PATHS
    onnx.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1
  }

  model = getEmbedModel(cfg.embedModel)
  await extractor?.dispose()
  extractor = null

  const progress_callback = (p: { status: string; progress?: number; loaded?: number; total?: number }) => {
    if (p.status === 'progress_total' && p.total) {
      emit({
        type: 'model-progress',
        progress: (p.progress ?? 0) / 100,
        text: `下载向量模型 ${((p.loaded ?? 0) / 2 ** 20).toFixed(1)} / ${(p.total / 2 ** 20).toFixed(1)} MB`,
      })
    }
  }

  const picked = await pickDevice()
  device = picked.device
  try {
    extractor = (await pipeline('feature-extraction', model.id, {
      device: picked.device,
      // GPU 上用 fp16（显卡支持时），CPU 上用 int8 量化，下载量都比 fp32 小一半以上
      dtype: device === 'webgpu' ? (picked.f16 ? 'fp16' : 'fp32') : 'q8',
      progress_callback,
    })) as FeatureExtractionPipeline
  } catch (e) {
    if (device !== 'webgpu') throw e
    // WebGPU 初始化失败时回退到 WASM
    device = 'wasm'
    extractor = (await pipeline('feature-extraction', model.id, { device: 'wasm', dtype: 'q8', progress_callback })) as FeatureExtractionPipeline
  }

  dims = (await embed(['probe'], ''))[0].length
  db = create({
    schema: { docId: 'string', docName: 'string', idx: 'number', text: 'string', embedding: `vector[${dims}]` },
  })

  // 从 IndexedDB 恢复与当前向量模型一致的文档
  for (const doc of await values<DocMeta>(docStore)) {
    if (doc.embedModel !== model.id) continue
    const chunks = (await get<StoredChunk[]>(doc.id, chunkStore)) ?? []
    await indexChunks(doc, chunks)
  }
  emit({ type: 'model-ready', device, dims, model: model.id })
}

function ensureModel(): Promise<void> {
  if (extractor && model?.id === config?.embedModel) return Promise.resolve()
  if (!loading) {
    loading = loadModel().finally(() => {
      loading = null
    })
  }
  return loading
}

async function embed(texts: string[], prefix: string): Promise<Float32Array[]> {
  const out = await extractor!(
    texts.map((t) => prefix + t),
    { pooling: model!.pooling, normalize: true },
  )
  const [n, d] = out.dims as [number, number]
  const data = out.data as Float32Array
  return Array.from({ length: n }, (_, i) => data.slice(i * d, (i + 1) * d))
}

async function indexChunks(doc: DocMeta, chunks: StoredChunk[]) {
  if (!db || chunks.length === 0) return
  await insertMultiple(
    db,
    chunks.map((c) => ({
      id: `${doc.id}:${c.idx}`,
      docId: doc.id,
      docName: doc.name,
      idx: c.idx,
      text: c.text,
      embedding: Array.from(c.embedding),
    })),
  )
}

async function embedChunks(docName: string, texts: string[]): Promise<StoredChunk[]> {
  const BATCH = 8
  const out: StoredChunk[] = []
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH)
    const vecs = await embed(batch, model!.passagePrefix)
    batch.forEach((text, j) => out.push({ idx: i + j, text, embedding: vecs[j] }))
    emit({ type: 'index-progress', done: Math.min(i + BATCH, texts.length), total: texts.length, docName })
  }
  return out
}

const api = {
  configure(cfg: RagConfig, onEvent?: (e: RagEvent) => void) {
    const modelChanged = config && config.embedModel !== cfg.embedModel
    config = cfg
    if (onEvent) listener = onEvent
    if (modelChanged) {
      extractor?.dispose()
      extractor = null
      model = null
      db = null
    }
  },

  async status() {
    const docs = await values<DocMeta>(docStore)
    return {
      ready: !!extractor,
      device,
      dims,
      model: model?.id ?? config?.embedModel ?? '',
      docs: docs.length,
      chunks: docs.reduce((s, d) => s + d.chunkCount, 0),
      stale: docs.filter((d) => d.embedModel !== config?.embedModel).length,
    }
  },

  async warmup() {
    await ensureModel()
  },

  /**
   * 释放向量模型占用的显存（「系统」页的「释放显存」）。
   * 文档和向量都在 IndexedDB 里，下次检索或上传时会自动重新加载模型并重建索引。
   */
  async release(): Promise<boolean> {
    if (loading) await loading.catch(() => {})
    // 正在上传文档或检索：这次不释放，避免推理中途被销毁
    if (active > 0) return false
    if (!extractor) return false
    await extractor.dispose()
    extractor = null
    model = null
    db = null
    emit({ type: 'model-released' })
    return true
  },

  async listDocuments(): Promise<(DocMeta & { stale: boolean })[]> {
    const docs = await values<DocMeta>(docStore)
    return docs
      .sort((a, b) => b.addedAt - a.addedAt)
      .map((d) => ({ ...d, stale: d.embedModel !== config?.embedModel }))
  },

  addDocument(input: { name: string; size: number; text: string }): Promise<DocMeta> {
    return tracked(async () => {
    await ensureModel()
    const texts = chunkText(input.text)
    if (texts.length === 0) throw new Error(`「${input.name}」没有可提取的文本`)
    const doc: DocMeta = {
      id: crypto.randomUUID(),
      name: input.name,
      size: input.size,
      chars: input.text.length,
      chunkCount: texts.length,
      addedAt: Date.now(),
      embedModel: model!.id,
    }
    const chunks = await embedChunks(doc.name, texts)
    await set(doc.id, chunks, chunkStore)
    await set(doc.id, doc, docStore)
    await indexChunks(doc, chunks)
    return doc
    })
  },

  async removeDocument(id: string) {
    const chunks = (await get<StoredChunk[]>(id, chunkStore)) ?? []
    if (db) {
      try {
        await removeMultiple(db, chunks.map((c) => `${id}:${c.idx}`))
      } catch {
        /* 索引里可能本来就没有（例如模型不一致的旧文档） */
      }
    }
    await del(id, chunkStore)
    await del(id, docStore)
  },

  /** 向量模型切换后，用已保存的原文分块重新向量化 */
  reindexStale(): Promise<number> {
    return tracked(async () => {
    await ensureModel()
    let n = 0
    for (const doc of await values<DocMeta>(docStore)) {
      if (doc.embedModel === model!.id) continue
      const old = (await get<StoredChunk[]>(doc.id, chunkStore)) ?? []
      const chunks = await embedChunks(doc.name, old.map((c) => c.text))
      const updated = { ...doc, embedModel: model!.id }
      await set(doc.id, chunks, chunkStore)
      await set(doc.id, updated, docStore)
      await indexChunks(updated, chunks)
      n++
    }
    return n
    })
  },

  search(query: string, topK: number): Promise<SearchHit[]> {
    return tracked(async () => {
    await ensureModel()
    if (!db) return []
    const [vec] = await embed([query], model!.queryPrefix)
    const res = await search(db, {
      mode: 'vector',
      vector: { value: Array.from(vec), property: 'embedding' },
      similarity: 0.25,
      limit: topK,
      includeVectors: false,
    })
    return res.hits.map((h) => {
      const d = h.document as unknown as { docId: string; docName: string; idx: number; text: string }
      return { docId: d.docId, docName: d.docName, idx: d.idx, text: d.text, score: h.score }
    })
    })
  },

  /**
   * 引用溯源用：取某个分块及其前后 radius 个相邻分块的原文。
   * 文档已被删除时返回 null（这时界面只能显示回答当时保存的片段）。
   */
  async getChunkContext(
    docId: string,
    idx: number,
    radius = 1,
  ): Promise<{ doc: DocMeta; chunks: { idx: number; text: string }[] } | null> {
    const doc = await get<DocMeta>(docId, docStore)
    if (!doc) return null
    const chunks = (await get<StoredChunk[]>(docId, chunkStore)) ?? []
    return {
      doc,
      chunks: chunks
        .filter((c) => Math.abs(c.idx - idx) <= radius)
        .sort((a, b) => a.idx - b.idx)
        .map((c) => ({ idx: c.idx, text: c.text })),
    }
  },

  async clearAll() {
    await clear(chunkStore)
    await clear(docStore)
    if (dims) {
      db = create({
        schema: { docId: 'string', docName: 'string', idx: 'number', text: 'string', embedding: `vector[${dims}]` },
      })
    }
  },
}

export type RagApi = typeof api
Comlink.expose(api)
