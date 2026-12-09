import type { UIMessage } from "ai";

/** Python 后端地址（只在服务端使用，浏览器不直接访问后端） */
export const RAG_SERVER_URL = process.env.RAG_SERVER_URL ?? "http://127.0.0.1:8000";

/** 默认知识库的 id（不能删除） */
export const DEFAULT_KB = "default";

/** 知识库列表的一项（GET /api/kbs） */
export type KbInfo = { id: string; name: string; description: string; created: number; chunks: number };

/** 知识库的接口地址前缀 */
export function kbApi(kb: string): string {
  return `/api/kbs/${encodeURIComponent(kb)}`;
}

/** 查看原文件的地址；PDF 带上页码（page 从 0 开始），浏览器自带的 PDF 阅读器会直接跳到那一页 */
export function fileUrl(kb: string, name: string, page?: number | null): string {
  const url = `${kbApi(kb)}/documents/${encodeURIComponent(name)}/file`;
  return page != null && /\.pdf$/i.test(name) ? `${url}#page=${page + 1}` : url;
}

export type RagSource = {
  /** 片段所在的知识库（老版本记录里没有，按 default 处理） */
  kb?: string;
  source: string | null;
  page: number | null;
  /** 片段所在章节，如 "员工手册 > 第二章 > 2.2 请假制度" */
  section?: string | null;
  /** 重排模型给的相关度 0~1（关闭重排时没有） */
  score?: number | null;
  text: string;
};

/** 每条回答附带的元信息：用的模型、知识库、检索范围、耗时、改写后的检索问题 */
export type RagMetadata = {
  model?: string;
  /** 在哪个知识库里检索（老版本的消息里没有，按 default 处理） */
  kb?: string;
  scope?: string[];
  startedAt?: number;
  durationMs?: number;
  query?: string;
};

/** 带自定义 data-sources 部件的消息类型：答案引用了哪些知识库片段 */
export type RagUIMessage = UIMessage<RagMetadata, { sources: RagSource[] }>;

/** 前端每次提问额外带给 /api/chat 的参数 */
export type ChatBody = { model?: string; sources?: string[]; kb?: string };

/** 后端 /chat/stream 返回的 NDJSON 事件 */
export type RagEvent =
  | { type: "sources"; sources: RagSource[]; query?: string | null }
  | { type: "delta"; text: string }
  | { type: "error"; message: string };

/** GET /api/health；文档数、切片数按知识库从文档列表算 */
export type Health = {
  ok: boolean;
  provider?: string;
  llm?: string;
  models?: string[];
};

export type KbDocument = {
  name: string;
  chunks: number;
  size: number | null;
  updated: number | null;
};

/** 消息里的纯文本 */
export function textOf(message: RagUIMessage): string {
  return message.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
}
