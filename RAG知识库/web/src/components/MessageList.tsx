"use client";

import { useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import { fileUrl, textOf, type RagSource, type RagUIMessage } from "@/lib/rag";
import { MODEL_INFO } from "./Composer";
import { AtIcon, CheckIcon, ChevronRightIcon, CopyIcon, FileIcon, RefreshIcon, SearchIcon, Spinner } from "./icons";

type Props = {
  messages: RagUIMessage[];
  /** 会话的知识库：老消息的引用里没记录知识库时，用它拼"查看原文"的地址 */
  kb: string;
  status: "submitted" | "streaming" | "ready" | "error";
  error?: Error;
  onRegenerate: () => void;
};

export function MessageList({ messages, kb, status, error, onRegenerate }: Props) {
  const busy = status === "submitted" || status === "streaming";
  const last = messages.at(-1);
  return (
    <div className="space-y-8">
      {messages.map((m, i) =>
        m.role === "user" ? (
          <UserMessage key={m.id} message={m} />
        ) : (
          <AssistantMessage
            key={m.id}
            message={m}
            kb={m.metadata?.kb ?? kb}
            isLast={i === messages.length - 1}
            streaming={busy && i === messages.length - 1}
            onRegenerate={onRegenerate}
          />
        ),
      )}

      {status === "submitted" && last?.role === "user" && (
        <Step icon={<Spinner />} active>
          正在检索知识库…
        </Step>
      )}

      {error && (
        <div className="flex items-start gap-3 rounded-xl border border-red-400/40 bg-red-500/5 px-4 py-3 text-sm">
          <span className="min-w-0 flex-1 break-words text-red-500">{error.message}</span>
          <button onClick={onRegenerate} className="shrink-0 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-hover">
            重试
          </button>
        </div>
      )}
    </div>
  );
}

function UserMessage({ message }: { message: RagUIMessage }) {
  const text = textOf(message);
  const scope = message.metadata?.scope ?? [];
  return (
    <div className="group flex flex-col items-end gap-1.5">
      <div className="max-w-[85%] rounded-3xl bg-bubble-user px-4 py-2.5 whitespace-pre-wrap break-words">{text}</div>
      {scope.length > 0 && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-1">
          {scope.map((s) => (
            <span key={s} className="flex items-center gap-1 rounded-md bg-hover px-1.5 py-0.5 text-xs text-muted">
              <AtIcon width={11} height={11} />
              {s}
            </span>
          ))}
        </div>
      )}
      <div className="opacity-0 transition-opacity group-hover:opacity-100">
        <CopyButton text={text} />
      </div>
    </div>
  );
}

function AssistantMessage({
  message,
  kb,
  isLast,
  streaming,
  onRegenerate,
}: {
  message: RagUIMessage;
  kb: string;
  isLast: boolean;
  streaming: boolean;
  onRegenerate: () => void;
}) {
  const text = textOf(message);
  const sources = message.parts.find((p) => p.type === "data-sources")?.data ?? null;
  const meta = message.metadata;
  const modelLabel = meta?.model ? (MODEL_INFO[meta.model]?.label ?? meta.model) : null;

  return (
    <div className="group space-y-3">
      {sources && <SourcesStep sources={sources} kb={kb} scope={meta?.scope ?? []} query={meta?.query} />}
      {streaming && sources && !text && (
        <Step icon={<Spinner />} active>
          正在生成回答…
        </Step>
      )}
      {text && (
        <div className={`prose-answer leading-7 ${streaming ? "is-streaming" : ""}`}>
          <ReactMarkdown>{text}</ReactMarkdown>
          {streaming && <span className="caret" />}
        </div>
      )}
      {!streaming && text && (
        <div className="flex items-center gap-1 text-xs text-muted">
          <CopyButton text={text} />
          {isLast && (
            <IconButton label="重新生成" onClick={onRegenerate}>
              <RefreshIcon width={14} height={14} />
            </IconButton>
          )}
          <span className="ml-1 opacity-0 transition-opacity group-hover:opacity-100">
            {[modelLabel, meta?.durationMs != null ? `${(meta.durationMs / 1000).toFixed(1)} 秒` : null].filter(Boolean).join(" · ")}
          </span>
        </div>
      )}
    </div>
  );
}

/** 类似 Codex 的"执行步骤"行：检索了哪些片段，点开看详情 */
function SourcesStep({ sources, kb, scope, query }: { sources: RagSource[]; kb: string; scope: string[]; query?: string }) {
  const [open, setOpen] = useState(false);
  const files = [...new Set(sources.map((s) => s.source ?? "?"))];
  const label = sources.length
    ? `检索知识库${scope.length ? `（限定 ${scope.length} 个文档）` : ""} · ${sources.length} 个片段，来自 ${files.length} 个文件`
    : "检索知识库 · 没有找到相关片段";
  return (
    <div className="text-sm">
      {query && (
        <div className="mb-1 flex items-center gap-2 text-xs text-muted" title="追问已结合上下文改写成完整问题再检索">
          <RefreshIcon width={12} height={12} />
          <span className="truncate">检索问题已改写为：{query}</span>
        </div>
      )}
      <button
        type="button"
        onClick={() => setOpen(!open)}
        disabled={!sources.length}
        className="flex items-center gap-2 text-muted hover:text-foreground disabled:hover:text-muted"
      >
        <SearchIcon width={14} height={14} />
        <span>{label}</span>
        {sources.length > 0 && <ChevronRightIcon width={14} height={14} className={`transition-transform ${open ? "rotate-90" : ""}`} />}
      </button>
      {open && (
        <ol className="mt-2 ml-1.5 space-y-2 border-l border-border pl-4">
          {sources.map((s, i) => (
            <li key={i} className="rounded-lg bg-hover px-3 py-2">
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <span className="text-muted">[{i + 1}]</span>
                {s.source ? (
                  <a
                    href={fileUrl(s.kb ?? kb, s.source, s.page)}
                    target="_blank"
                    rel="noreferrer"
                    title={`查看原文件${s.page != null && /\.pdf$/i.test(s.source) ? `（第 ${s.page + 1} 页）` : ""}`}
                    className="flex min-w-0 items-center gap-1.5 hover:text-accent hover:underline"
                  >
                    <FileIcon width={12} height={12} className="shrink-0 text-muted" />
                    <span className="truncate">{s.source}</span>
                    {s.page != null && <span className="shrink-0 text-muted">· 第 {s.page + 1} 页</span>}
                  </a>
                ) : (
                  <span className="text-muted">未知来源</span>
                )}
                {s.score != null && (
                  <span className="ml-auto shrink-0 font-normal text-muted" title="重排模型给出的相关度（0~1）">
                    相关度 {Math.round(s.score * 100)}%
                  </span>
                )}
              </div>
              {s.section && <div className="mt-0.5 truncate text-xs text-muted">{s.section}</div>}
              <div className="mt-1 line-clamp-3 text-xs leading-5 text-muted">{s.text}</div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function Step({ icon, children, active }: { icon: ReactNode; children: ReactNode; active?: boolean }) {
  return (
    <div className={`flex items-center gap-2 text-sm text-muted ${active ? "shimmer" : ""}`}>
      {icon}
      <span>{children}</span>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <IconButton
      label={copied ? "已复制" : "复制"}
      onClick={() => {
        navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <CheckIcon width={14} height={14} /> : <CopyIcon width={14} height={14} />}
    </IconButton>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex h-7 w-7 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-foreground"
    >
      {children}
    </button>
  );
}
