import { hasModelInCache } from '@mlc-ai/web-llm'
import { hfHost } from './hf'
import type { BackendKind } from './llm/types'
import { buildAppConfig, findOnnxModel } from './models'
import { isOnnxCached, listOpfsCache } from './opfs-cache'

/** 用 caches.match 查询指定 Cache 里有没有这个 URL；不存在的 Cache 不会被顺手创建出来 */
async function inCache(cacheName: string, url: string): Promise<boolean> {
  try {
    return (await caches.match(url, { cacheName })) !== undefined
  } catch {
    return false
  }
}

/**
 * web-llm 加载一个模型需要四样东西，都在 Cache API 里：
 * 权重分片（webllm/model）、tokenizer（webllm/model）、mlc-chat-config.json（webllm/config）、模型运行库 wasm（webllm/wasm）。
 * web-llm 自带的 hasModelInCache 只检查权重分片，这里把其余三样也查一遍。
 */
async function isWebLLMCached(modelId: string, useMirror: boolean): Promise<boolean> {
  const cfg = buildAppConfig(useMirror)
  const rec = cfg.model_list.find((r) => r.model_id === modelId)
  if (!rec) return false
  if (!(await hasModelInCache(modelId, cfg))) return false
  // 与 web-llm 内部的 cleanModelUrl 一致：https://huggingface.co/USER/MODEL → …/USER/MODEL/resolve/main/
  let base = rec.model.endsWith('/') ? rec.model : `${rec.model}/`
  if (!/.+\/resolve\/.+\//.test(base)) base += 'resolve/main/'
  const url = (f: string) => new URL(f, base).href
  const [config, wasm, tokJson, tokModel] = await Promise.all([
    inCache('webllm/config', url('mlc-chat-config.json')),
    // web-llm 不缓存 localhost 上的运行库
    rec.model_lib.includes('localhost') ? Promise.resolve(true) : inCache('webllm/wasm', rec.model_lib),
    inCache('webllm/model', url('tokenizer.json')),
    inCache('webllm/model', url('tokenizer.model')),
  ])
  return config && wasm && (tokJson || tokModel)
}

/**
 * 某个模型是否已经「完整」缓存在本地、可以不联网直接加载。
 * 判断规则和模型面板的「已缓存」标记一致：必须来自当前下载源，且加载所需的文件都在。
 */
export async function isModelCached(kind: BackendKind, modelId: string, useMirror: boolean): Promise<boolean> {
  try {
    if (kind === 'webllm') return await isWebLLMCached(modelId, useMirror)
    const model = findOnnxModel(modelId, kind === 'wasm' ? 'wasm' : 'webgpu')
    if (!model) return false
    return isOnnxCached(await listOpfsCache(), hfHost(useMirror), modelId, model.dtype, model.dataFiles)
  } catch {
    return false
  }
}
