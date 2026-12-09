import { textOf, type RagUIMessage } from "./rag";

/** 会话保存在浏览器 localStorage：刷新不丢，但只在本机本浏览器可见 */
export type Conversation = {
  id: string;
  title: string;
  /** 在哪个知识库里问答（老版本保存的会话没有，按 default 处理） */
  kb?: string;
  updatedAt: number;
  messages: RagUIMessage[];
};

export type ConversationSummary = Omit<Conversation, "messages">;

const INDEX_KEY = "rag.conversations";
const convKey = (id: string) => `rag.conversation.${id}`;
const MAX_CONVERSATIONS = 50;

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 隐私模式 / 存储已满：静默失败，不影响聊天本身
  }
}

export function listConversations(): ConversationSummary[] {
  return read<ConversationSummary[]>(INDEX_KEY, []).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function loadMessages(id: string): RagUIMessage[] {
  return read<RagUIMessage[]>(convKey(id), []);
}

/** 用第一条提问当标题 */
export function titleOf(messages: RagUIMessage[]): string {
  const first = messages.find((m) => m.role === "user");
  const text = first ? textOf(first).replace(/\s+/g, " ").trim() : "";
  return text ? (text.length > 30 ? `${text.slice(0, 30)}…` : text) : "新对话";
}

export function saveConversation(id: string, messages: RagUIMessage[], kb: string): ConversationSummary[] {
  const all = listConversations();
  const old = all.find((c) => c.id === id);
  const list = all.filter((c) => c.id !== id);
  if (messages.length === 0) {
    removeKey(convKey(id));
    write(INDEX_KEY, list);
    return list;
  }
  // 已有的标题（可能是用户手动改的）保留；第一次保存时用第一条提问当标题
  const next = [{ id, title: old?.title ?? titleOf(messages), kb, updatedAt: Date.now() }, ...list];
  for (const old of next.slice(MAX_CONVERSATIONS)) removeKey(convKey(old.id));
  const kept = next.slice(0, MAX_CONVERSATIONS);
  write(convKey(id), messages);
  write(INDEX_KEY, kept);
  return kept;
}

export function renameConversation(id: string, title: string): ConversationSummary[] {
  const list = listConversations().map((c) => (c.id === id ? { ...c, title } : c));
  write(INDEX_KEY, list);
  return list;
}

export function deleteConversation(id: string): ConversationSummary[] {
  removeKey(convKey(id));
  const list = listConversations().filter((c) => c.id !== id);
  write(INDEX_KEY, list);
  return list;
}

function removeKey(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {}
}

export function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** 侧栏按时间分组 */
export function groupByDate(list: ConversationSummary[]): [string, ConversationSummary[]][] {
  const startOfToday = new Date().setHours(0, 0, 0, 0);
  const day = 86_400_000;
  const groups: Record<string, ConversationSummary[]> = {};
  for (const c of list) {
    const label =
      c.updatedAt >= startOfToday ? "今天" : c.updatedAt >= startOfToday - day ? "昨天" : c.updatedAt >= startOfToday - 7 * day ? "近 7 天" : "更早";
    (groups[label] ??= []).push(c);
  }
  return ["今天", "昨天", "近 7 天", "更早"].filter((k) => groups[k]).map((k) => [k, groups[k]]);
}
