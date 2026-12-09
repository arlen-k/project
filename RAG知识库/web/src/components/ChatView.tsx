"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { textOf, type ChatBody, type Health, type KbDocument, type RagUIMessage } from "@/lib/rag";
import { Composer } from "./Composer";
import { MessageList } from "./MessageList";
import { ArrowUpIcon, BookIcon } from "./icons";

const EXAMPLES = [
  { title: "入职三年有几天年假？", desc: "休假制度" },
  { title: "出差去北京住酒店能报多少钱？", desc: "差旅标准" },
  { title: "请假 5 天需要谁审批？", desc: "审批流程" },
];

type Props = {
  id: string;
  initialMessages: RagUIMessage[];
  title: string;
  headerLeft: ReactNode;
  health: Health | null;
  /** 这个会话在哪个知识库里问答（检索、引用原文都用它） */
  kb: string;
  /** 保存会话时记下的知识库：会话原本的知识库，不受本页知识库列表是否过期的影响（通常和 kb 相同） */
  saveKb: string;
  kbName: string;
  /** 这个知识库的文档 */
  docs: KbDocument[];
  model: string;
  models: string[];
  onModelChange: (model: string) => void;
  onPersist: (id: string, messages: RagUIMessage[], kb: string) => void;
  onNewChat: () => void;
  onKbChanged: () => void;
};

/** 消息内容的简短签名：用来判断是否需要保存，避免仅仅打开会话就刷新"最近更新"时间 */
const signature = (messages: RagUIMessage[]) => {
  const last = messages.at(-1);
  return `${messages.length}:${last?.id ?? ""}:${last ? textOf(last).length : 0}`;
};

export function ChatView(props: Props) {
  const { id, initialMessages, kb, saveKb, model, onPersist } = props;
  const transport = useMemo(() => new DefaultChatTransport<RagUIMessage>({ api: "/api/chat" }), []);
  const { messages, sendMessage, regenerate, status, error, stop, setMessages, clearError } = useChat<RagUIMessage>({
    id,
    messages: initialMessages,
    transport,
  });
  const busy = status === "submitted" || status === "streaming";

  // 当前会话"固定"的检索范围（@ 选的文档），沿用最近一次提问的范围
  const [scope, setScope] = useState<string[]>(
    () => [...initialMessages].reverse().find((m) => m.role === "user")?.metadata?.scope ?? [],
  );

  // 回答结束（或出错、清空）后保存到 localStorage
  const savedSig = useRef(signature(initialMessages));
  useEffect(() => {
    if (status !== "ready" && status !== "error") return;
    const sig = signature(messages);
    if (sig === savedSig.current) return;
    savedSig.current = sig;
    onPersist(id, messages, saveKb);
  }, [status, messages, id, saveKb, onPersist]);

  // 回答还在输出时切换会话 / 新建对话，这个组件会被卸载（useChat 随之停止），上面的 effect 等不到 ready，
  // 卸载时把已有的提问和半截回答也存下来，否则这一轮问答会整个丢失
  const latest = useRef({ id, messages, saveKb, onPersist });
  useEffect(() => {
    latest.current = { id, messages, saveKb, onPersist };
  });
  useEffect(
    () => () => {
      const { id, messages, saveKb, onPersist } = latest.current;
      if (messages.length && signature(messages) !== savedSig.current) onPersist(id, messages, saveKb);
    },
    [],
  );

  // ---------- 自动滚动：在底部时跟随新内容，用户往上翻时不打扰 ----------
  const scrollRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  useEffect(() => {
    const el = scrollRef.current;
    if (el && atBottom) el.scrollTop = el.scrollHeight;
  }, [messages, status, atBottom]);

  const docNames = useMemo(() => new Set(props.docs.map((d) => d.name)), [props.docs]);

  const ask = (text: string, askScope: string[]) => {
    if (error) clearError();
    // 已从知识库删掉的文档不再作为检索范围（刚上传还没刷新列表的附件保留）
    const valid = props.docs.length ? askScope.filter((s) => docNames.has(s) || !scope.includes(s)) : askScope;
    const body: ChatBody = { model, sources: valid, kb };
    setAtBottom(true);
    sendMessage({ text, metadata: { scope: valid, kb } }, { body });
  };

  const regenerateLast = () => {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    if (!lastUser) return;
    if (error) clearError();
    regenerate({ body: { model, sources: lastUser.metadata?.scope ?? [], kb } satisfies ChatBody });
  };

  const onCommand = (cmd: "new" | "clear") => {
    if (cmd === "new") props.onNewChat();
    else {
      stop();
      setMessages([]);
      setScope([]);
    }
  };

  const lastQuestion = [...messages].reverse().find((m) => m.role === "user");

  const composer = (variant: "hero" | "docked") => (
    <Composer
      variant={variant}
      busy={busy}
      onSubmit={ask}
      onStop={stop}
      onCommand={onCommand}
      model={model}
      models={props.models}
      onModelChange={props.onModelChange}
      kb={kb}
      docs={props.docs}
      onUploaded={props.onKbChanged}
      scope={scope}
      onScopeChange={setScope}
      lastQuestion={lastQuestion ? textOf(lastQuestion) : undefined}
    />
  );

  const health = props.health;
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 px-3">
        {props.headerLeft}
        <h1 className="min-w-0 truncate text-sm font-medium">{messages.length ? props.title : "新对话"}</h1>
        <span className="ml-auto flex items-center gap-1.5 text-xs text-muted">
          <span
            className={`h-2 w-2 rounded-full ${health === null ? "bg-gray-400" : health.ok ? "bg-emerald-500" : "animate-pulse bg-amber-500"}`}
          />
          {health === null ? "检查后端…" : health.ok ? "后端在线" : "后端未就绪，自动重试中"}
        </span>
      </header>

      {messages.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 pb-16">
          <div className="w-full max-w-2xl">
            <h2 className="mb-2 text-center text-3xl font-semibold tracking-tight">今天想查点什么？</h2>
            <p className="mb-8 flex items-center justify-center gap-1.5 text-center text-sm text-muted">
              <BookIcon width={14} height={14} />
              {health?.ok
                ? `回答只依据知识库「${props.kbName}」里的 ${props.docs.length} 个文档、${props.docs.reduce((n, d) => n + d.chunks, 0)} 个切片`
                : "回答只依据知识库里的文档"}
            </p>
            {composer("hero")}
            <div className="mt-6 grid gap-2 sm:grid-cols-3">
              {EXAMPLES.map((ex) => (
                <button
                  key={ex.title}
                  onClick={() => ask(ex.title, scope)}
                  disabled={busy}
                  className="group rounded-2xl border border-border p-3 text-left text-sm transition-colors hover:bg-hover"
                >
                  <div className="text-xs text-muted">{ex.desc}</div>
                  <div className="mt-1 flex items-end justify-between gap-2">
                    <span>{ex.title}</span>
                    <ArrowUpIcon width={14} height={14} className="shrink-0 rotate-45 text-muted opacity-0 transition-opacity group-hover:opacity-100" />
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <>
          <div
            ref={scrollRef}
            onScroll={(e) => {
              const el = e.currentTarget;
              setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
            }}
            className="relative flex-1 overflow-y-auto"
          >
            <div className="mx-auto max-w-3xl px-4 pt-4 pb-8">
              <MessageList messages={messages} kb={kb} status={status} error={error} onRegenerate={regenerateLast} />
            </div>
          </div>
          <div className="relative mx-auto w-full max-w-3xl shrink-0 px-4 pb-4">
            {!atBottom && (
              <button
                onClick={() => setAtBottom(true)}
                aria-label="回到底部"
                className="absolute -top-12 left-1/2 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border border-border bg-panel shadow-md"
              >
                <ArrowUpIcon width={14} height={14} className="rotate-180" />
              </button>
            )}
            {composer("docked")}
          </div>
        </>
      )}
    </div>
  );
}
