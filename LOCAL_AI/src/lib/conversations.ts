import { createStore, del, get, set, values } from 'idb-keyval'
import type { SearchHit } from './kb'

export interface MessageStats {
  model: string
  backend: string
  tokens?: number
  decodeTps?: number
  prefillTps?: number
  ttft?: number
  seconds?: number
  /** 本次输入占用的 token 数 */
  contextTokens?: number
  /** 超出上下文窗口、没有放进本次输入的早期消息条数 */
  droppedMessages?: number
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  sources?: SearchHit[]
  stats?: MessageStats
  error?: string
  stopped?: boolean
}

export interface Conversation {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messages: ChatMessage[]
}

const store = createStore('localmind-chat', 'conversations')

export async function listConversations(): Promise<Conversation[]> {
  try {
    return (await values<Conversation>(store)).sort((a, b) => b.updatedAt - a.updatedAt)
  } catch {
    return []
  }
}

export async function saveConversation(c: Conversation): Promise<void> {
  await set(c.id, c, store)
}

export async function deleteConversation(id: string): Promise<void> {
  await del(id, store)
}

export async function getConversation(id: string): Promise<Conversation | undefined> {
  return get<Conversation>(id, store)
}

/** 对话名称的最大长度（手动改名） */
export const MAX_TITLE_LENGTH = 60

export function newConversation(): Conversation {
  const now = Date.now()
  return { id: crypto.randomUUID(), title: '新对话', createdAt: now, updatedAt: now, messages: [] }
}
