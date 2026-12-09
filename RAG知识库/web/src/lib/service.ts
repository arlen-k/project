/**
 * 智能客服：类型定义和请求工具（浏览器经 /api/service/* 转发到 Python 后端 /service/*）。
 * 可以有多个客服实例（bot），每个有自己的设置、问答库、对话记录和留言；请求都带 ?bot=<id>，不带就是默认客服。
 */

export const DEFAULT_BOT = "default";

/** 客服实例列表的一项（GET /api/service/bots）：name 是后台里的名称，display_name 是客户看到的名称 */
export type BotInfo = { id: string; name: string; created: number; display_name: string; kb: string };

export type Faq = {
  id: number;
  question: string;
  similar: string[];
  answer: string;
  enabled: boolean;
  hits: number;
  created: number;
  updated: number;
};

export type FaqInput = { question: string; answer: string; similar: string[]; enabled: boolean };

export type FaqMatch = { faq: Faq; score: number };

export type ServiceSettings = {
  name: string;
  company: string;
  welcome: string;
  fallback: string;
  persona: string;
  quick_questions: string[];
  use_kb: boolean;
  /** 用哪个知识库回答 */
  kb: string;
  handoff: boolean;
  faq_threshold: number;
  suggest_threshold: number;
};

export type Widget = { name: string; company: string; welcome: string; quick: string[]; handoff: boolean };

export type LogKind = "faq" | "kb" | "none" | "error";

/** kb：片段所在的知识库（老记录里没有，按 default 处理） */
export type BriefSource = { kb?: string | null; source: string | null; page: number | null; section?: string | null; score?: number | null };

export type ServiceLog = {
  id: number;
  session: string | null;
  question: string;
  query: string | null;
  answer: string;
  kind: LogKind;
  faq_id: number | null;
  score: number | null;
  sources: BriefSource[];
  feedback: 1 | -1 | null;
  duration_ms: number | null;
  created: number;
};

export type Lead = {
  id: number;
  session: string | null;
  name: string;
  contact: string;
  message: string;
  question: string;
  status: "new" | "done";
  created: number;
};

export type Stats = {
  days: number;
  questions: number;
  sessions: number;
  faq: number;
  kb: number;
  unresolved: number;
  up: number;
  down: number;
  avg_ms: number | null;
  resolved_rate: number | null;
  faq_total: number;
  faq_enabled: number;
  leads_new: number;
};

/** /service/chat/stream 返回的 NDJSON 事件 */
export type ServiceEvent =
  | {
      type: "meta";
      kind: "faq" | "kb";
      query?: string | null;
      faq?: { id: number; question: string; score: number };
      sources?: BriefSource[];
    }
  | { type: "delta"; text: string }
  | { type: "fallback" }
  | { type: "suggest"; items: { id: number; question: string }[] }
  | { type: "handoff" }
  | { type: "error"; message: string }
  | { type: "done"; log_id: number | null; kind: LogKind };

/** 留言状态变了（window 事件），顶部菜单的待处理角标据此刷新 */
export const LEADS_CHANGED = "kefu:leads-changed";

export const KIND_LABEL: Record<LogKind, string> = { faq: "问答库", kb: "知识库", none: "未解决", error: "出错" };

export const KIND_STYLE: Record<LogKind, string> = {
  faq: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  kb: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
  none: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
  error: "bg-red-500/10 text-red-600 dark:text-red-400",
};

function errorText(data: unknown, status: number): string {
  const detail = (data as { detail?: unknown } | null)?.detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((d) => (d as { msg?: string }).msg ?? "").filter(Boolean).join("；") || `请求失败（${status}）`;
  return `请求失败（${status}）`;
}

/** 客服接口出错：message 是后端给的说明，status 是 HTTP 状态码（按状态码判断，不要按说明文字判断） */
export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** localStorage 里记的"后台上次选的客服"；别的标签页改了它会触发 storage 事件 */
export const BOT_STORAGE_KEY = "service.bot";

/** 这个标签页正在管理的客服：页面加载后第一次用到时读出来，之后固定不变（见 currentBot） */
let pinnedBot: string | null = null;

/** localStorage 里最新的选择（可能已被别的标签页改过，和本页正在管理的不一定相同） */
export function storedBot(): string {
  try {
    return localStorage.getItem(BOT_STORAGE_KEY) || DEFAULT_BOT;
  } catch {
    return DEFAULT_BOT;
  }
}

/**
 * 当前客服实例 id（只在浏览器里调用）。
 * - 客户页面 /kefu：只看地址里的 ?bot=，不带就是默认客服（不受后台选择的影响）
 * - 后台页面：上次在顶部切换器里选的（存在 localStorage），但每个标签页在加载后第一次用到时就固定下来：
 *   别的标签页切换客服时，本页显示的数据、切换器上的名称和发出的请求始终是同一个客服，
 *   不会出现"页面显示 A、保存却写进 B"；本页的客服在别处被删了，请求会返回"没有这个客服"，不会悄悄写进别的客服
 */
export function currentBot(): string {
  if (typeof window === "undefined") return DEFAULT_BOT; // 服务端渲染时不缓存
  if (window.location.pathname.startsWith("/kefu")) {
    return new URLSearchParams(window.location.search).get("bot") || DEFAULT_BOT;
  }
  pinnedBot ??= storedBot();
  return pinnedBot;
}

/** 后台切换客服实例（调用后刷新页面，各页面按新的客服重新加载） */
export function setCurrentBot(id: string): void {
  pinnedBot = id;
  try {
    localStorage.setItem(BOT_STORAGE_KEY, id);
  } catch {}
}

/** 给地址加上 ?bot=<当前客服> */
export function withBot(path: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}bot=${encodeURIComponent(currentBot())}`;
}

/** 客户访问地址（默认客服不带参数） */
export function kefuPath(bot: string): string {
  return bot === DEFAULT_BOT ? "/kefu" : `/kefu?bot=${encodeURIComponent(bot)}`;
}

/** 调用客服接口（自动带上当前客服实例）；出错时抛出 ApiError（带后端说明和 HTTP 状态码） */
export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const res = await fetch(withBot(`/api/service/${path}`), {
    ...rest,
    ...(json !== undefined && { body: JSON.stringify(json), headers: { "Content-Type": "application/json" } }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(errorText(data, res.status), res.status);
  return data as T;
}

/** 按行读 NDJSON 流 */
export async function* readNdjson<T>(body: ReadableStream<Uint8Array>): AsyncGenerator<T> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) yield JSON.parse(line) as T;
    }
    if (done) break;
  }
  if (buffer.trim()) yield JSON.parse(buffer) as T;
}

/** 时间戳（秒）→ 今天显示 "14:03"，今年显示 "11-21 14:03"，更早显示完整日期 */
export function formatTime(ts: number): string {
  const d = new Date(ts * 1000);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return hm;
  const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return d.getFullYear() === now.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}-${md} ${hm}`;
}

const SESSION_KEY = "kefu.session";

/** "重新开始"对话时换一个会话 id */
export function resetSession(): void {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {}
}

/** 浏览器会话 id（同一个标签页里不变）；局域网 http 访问时没有 crypto.randomUUID，退回随机串 */
export function sessionId(): string {
  const key = SESSION_KEY;
  try {
    const saved = sessionStorage.getItem(key);
    if (saved) return saved;
  } catch {}
  const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    sessionStorage.setItem(key, id);
  } catch {}
  return id;
}
