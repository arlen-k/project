// 文本向量化（Embedding）模型。单独成文件，避免 RAG Worker 把 web-llm 也打包进去。

export interface EmbedModel {
  id: string
  label: string
  pooling: 'mean' | 'cls'
  /** 检索查询前缀（e5 / bge 等模型要求区分 query 与 passage） */
  queryPrefix: string
  passagePrefix: string
}

export const EMBED_MODELS: EmbedModel[] = [
  {
    id: 'Xenova/multilingual-e5-small',
    label: 'multilingual-e5-small · 多语言（推荐）',
    pooling: 'mean',
    queryPrefix: 'query: ',
    passagePrefix: 'passage: ',
  },
  {
    id: 'Xenova/bge-small-zh-v1.5',
    label: 'bge-small-zh-v1.5 · 中文专精',
    pooling: 'cls',
    queryPrefix: '为这个句子生成表示以用于检索相关文章：',
    passagePrefix: '',
  },
  {
    id: 'Xenova/all-MiniLM-L6-v2',
    label: 'all-MiniLM-L6-v2 · 英文 · 最快',
    pooling: 'mean',
    queryPrefix: '',
    passagePrefix: '',
  },
]

export function getEmbedModel(id: string): EmbedModel {
  return EMBED_MODELS.find((m) => m.id === id) ?? EMBED_MODELS[0]
}
