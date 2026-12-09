import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { DEFAULT_KB, RAG_SERVER_URL, textOf, type ChatBody, type RagEvent, type RagUIMessage } from "@/lib/rag";

/** 把后端的 NDJSON 流按行解析成事件 */
async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<RagEvent> {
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
      if (line) yield JSON.parse(line) as RagEvent;
    }
    if (done) break;
  }
  if (buffer.trim()) yield JSON.parse(buffer) as RagEvent;
}

/**
 * useChat 的后端：接收 UIMessage[]，转发给 Python 的 /chat/stream，
 * 再把 NDJSON 事件翻译成 AI SDK 的 UI Message Stream（SSE）。
 */
export async function POST(req: Request) {
  const { messages, model, sources = [], kb = DEFAULT_KB }: { messages: RagUIMessage[] } & ChatBody = await req.json();
  const last = messages.at(-1);
  const question = last ? textOf(last).trim() : "";
  const history = messages
    .slice(0, -1)
    .map((m) => ({ role: m.role, content: textOf(m) }))
    .filter((m) => (m.role === "user" || m.role === "assistant") && m.content);

  const stream = createUIMessageStream<RagUIMessage>({
    execute: async ({ writer }) => {
      const startedAt = Date.now();
      writer.write({ type: "start", messageMetadata: { model, kb, scope: sources, startedAt } });

      const res = await fetch(`${RAG_SERVER_URL}/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, history, kb, model, sources }),
        signal: req.signal,
      });
      if (!res.ok || !res.body) {
        const detail = await res.json().then((j) => j.detail).catch(() => res.statusText);
        throw new Error(`后端错误 ${res.status}：${detail}`);
      }

      const textId = "answer";
      let started = false;
      for await (const event of readEvents(res.body)) {
        if (event.type === "sources") {
          if (event.query) writer.write({ type: "message-metadata", messageMetadata: { query: event.query } });
          writer.write({ type: "data-sources", id: "sources", data: event.sources });
        } else if (event.type === "delta") {
          if (!started) {
            writer.write({ type: "text-start", id: textId });
            started = true;
          }
          writer.write({ type: "text-delta", id: textId, delta: event.text });
        } else {
          throw new Error(event.message);
        }
      }
      if (started) writer.write({ type: "text-end", id: textId });
      writer.write({ type: "finish", messageMetadata: { durationMs: Date.now() - startedAt } });
    },
    onError: (error) => {
      if (error instanceof TypeError) return `连不上 Python 后端（${RAG_SERVER_URL}），请先启动 server`;
      return error instanceof Error ? error.message : String(error);
    },
  });

  return createUIMessageStreamResponse({ stream });
}
