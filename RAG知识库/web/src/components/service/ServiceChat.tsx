"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import { DEFAULT_KB, fileUrl } from "@/lib/rag";
import {
  ApiError,
  KIND_LABEL,
  KIND_STYLE,
  api,
  readNdjson,
  resetSession,
  sessionId,
  withBot,
  type BriefSource,
  type LogKind,
  type ServiceEvent,
  type Widget,
} from "@/lib/service";
import { ArrowUpIcon, FileIcon, HeadsetIcon, RefreshIcon, Spinner, ThumbDownIcon, ThumbUpIcon } from "../icons";

type BotMsg = {
  id: string;
  role: "bot";
  text: string;
  kind?: LogKind;
  faq?: { id: number; question: string; score: number };
  sources?: BriefSource[];
  query?: string | null;
  suggest?: { id: number; question: string }[];
  handoff?: boolean;
  logId?: number | null;
  feedback?: 1 | -1 | null;
  streaming?: boolean;
  error?: string;
  /** 系统提示（比如"已收到留言"），不算进对话历史，也不能评价 */
  system?: boolean;
};
type UserMsg = { id: string; role: "user"; text: string };
type Msg = BotMsg | UserMsg;

const uid = () => Math.random().toString(36).slice(2, 10);

type Props = {
  /** 后台预览：显示命中了问答库还是知识库、相似度、引用文件 */
  preview?: boolean;
  className?: string;
  /** 每次回答结束后调用（后台用来刷新统计） */
  onAnswered?: () => void;
};

/** 客服对话窗口：/kefu 给客户用，/service 里是后台预览 */
export function ServiceChat({ preview = false, className = "", onAnswered }: Props) {
  const [widget, setWidget] = useState<Widget | null>(null);
  const [loadError, setLoadError] = useState("");
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  /** 哪条消息下面展开了留言表单；"header" = 点了右上角"转人工" */
  const [leadFor, setLeadFor] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  /** 链接里的客服不存在（?bot= 写错、格式不对或客服已删除）：重试也没用 */
  const [missingBot, setMissingBot] = useState(false);
  /** 加载失败的次数：每次失败都加一，下面的 effect 据此安排下一次重试 */
  const [failures, setFailures] = useState(0);

  const loadWidget = useCallback(async () => {
    try {
      setWidget(await api<Widget>("widget"));
      setLoadError("");
      setMissingBot(false);
    } catch (e) {
      // 404 = 没有这个客服，422 = ?bot= 格式不对（比如太长）：按状态码判断，不依赖报错文字
      const gone = e instanceof ApiError && (e.status === 404 || e.status === 422);
      setLoadError(e instanceof Error ? e.message : String(e));
      setMissingBot(gone);
      if (!gone) setFailures((n) => n + 1);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 首次加载客服配置
    loadWidget();
    return () => abortRef.current?.abort();
  }, [loadWidget]);

  // 后端还没起来（比如重启时在加载模型）时每 3 秒重试，直到成功。
  // 依赖里有 failures：连续失败时报错文字一样、loadError 不变，只靠它让 effect 再次执行
  useEffect(() => {
    if (!loadError || missingBot) return;
    const timer = setTimeout(loadWidget, 3000);
    return () => clearTimeout(timer);
  }, [loadError, missingBot, failures, loadWidget]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, leadFor]);

  const patch = (id: string, f: (m: BotMsg) => Partial<BotMsg>) =>
    setMessages((ms) => ms.map((m) => (m.id === id && m.role === "bot" ? { ...m, ...f(m) } : m)));

  const ask = async (raw: string) => {
    const question = raw.trim();
    if (!question || busy || loadError) return; // 和发送按钮一致：客服配置没加载成功时不发
    const history = messages
      .filter((m) => m.text && !(m.role === "bot" && (m.system || m.error)))
      .slice(-6)
      .map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: m.text }));
    const botId = uid();
    setMessages((ms) => [...ms, { id: uid(), role: "user", text: question }, { id: botId, role: "bot", text: "", streaming: true }]);
    setInput("");
    setBusy(true);
    setLeadFor(null);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      // 后台预览走单独的接口（要登录，多返回命中详情和引用文件）；客户页面的接口不返回这些
      const res = await fetch(withBot(preview ? "/api/service/chat/preview" : "/api/service/chat/stream"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, history, session: sessionId() }),
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => null);
        throw new Error(typeof data?.detail === "string" ? data.detail : `请求失败（${res.status}）`);
      }
      for await (const ev of readNdjson<ServiceEvent>(res.body)) {
        if (ev.type === "meta") patch(botId, () => ({ kind: ev.kind, faq: ev.faq, sources: ev.sources, query: ev.query }));
        else if (ev.type === "delta") patch(botId, (m) => ({ text: m.text + ev.text }));
        else if (ev.type === "fallback") patch(botId, () => ({ kind: "none" }));
        else if (ev.type === "suggest") patch(botId, () => ({ suggest: ev.items }));
        else if (ev.type === "handoff") {
          patch(botId, () => ({ handoff: true }));
          setLeadFor(botId);
        } else if (ev.type === "error") patch(botId, () => ({ error: ev.message, kind: "error" }));
        else if (ev.type === "done") patch(botId, () => ({ logId: ev.log_id, kind: ev.kind }));
      }
    } catch (e) {
      if (!ctrl.signal.aborted) {
        const message = e instanceof TypeError ? "网络连接失败，请稍后再试" : e instanceof Error ? e.message : String(e);
        patch(botId, () => ({ error: message, kind: "error" }));
      }
    } finally {
      patch(botId, () => ({ streaming: false }));
      setBusy(false);
      onAnswered?.();
    }
  };

  const rate = async (m: BotMsg, value: 1 | -1) => {
    if (!m.logId) return;
    const next = m.feedback === value ? null : value;
    patch(m.id, () => ({ feedback: next }));
    if (next === -1 && widget?.handoff) setLeadFor(m.id); // 没解决 → 引导留言
    try {
      await api(`logs/${m.logId}/feedback`, { method: "POST", json: { value: next } });
    } catch {}
  };

  const restart = () => {
    abortRef.current?.abort();
    resetSession();
    setMessages([]);
    setLeadFor(null);
    setInput("");
  };

  // 留言附带的问题：在哪条回答下点的留言，就取那条回答对应的提问；右上角"转人工"取最近一次提问
  const leadIndex = leadFor && leadFor !== "header" ? messages.findIndex((m) => m.id === leadFor) : -1;
  const leadQuestion =
    (leadIndex >= 0 ? messages.slice(0, leadIndex) : [...messages]).reverse().find((m) => m.role === "user")?.text ?? "";
  const onLeadSent = (contact: string) => {
    setLeadFor(null);
    setMessages((ms) => [
      ...ms,
      { id: uid(), role: "bot", system: true, text: `已收到您的留言，人工客服会尽快通过「${contact}」联系您。` },
    ]);
  };
  const leadForm = (
    <LeadForm question={leadQuestion} onSent={onLeadSent} onCancel={() => setLeadFor(null)} />
  );

  const submit = (e: FormEvent) => {
    e.preventDefault();
    ask(input);
  };

  return (
    <div className={`flex min-h-0 flex-col overflow-hidden bg-background ${className}`}>
      <header className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-3">
        <Avatar size={36} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold">{widget?.name ?? "在线客服"}</div>
          <div className="flex items-center gap-1.5 text-xs text-muted">
            <span className={`h-1.5 w-1.5 rounded-full ${missingBot ? "bg-red-500" : loadError ? "bg-amber-500" : "bg-emerald-500"}`} />
            <span className="truncate">{missingBot ? (preview ? "客服不存在" : "链接已失效") : loadError ? "连接中…" : widget?.company || "在线"}</span>
          </div>
        </div>
        {widget?.handoff && (
          <button
            type="button"
            onClick={() => setLeadFor(leadFor === "header" ? null : "header")}
            className="shrink-0 rounded-full border border-border px-3 py-1 text-xs hover:bg-hover"
          >
            转人工
          </button>
        )}
        <button type="button" onClick={restart} title="重新开始对话" aria-label="重新开始对话" className="shrink-0 rounded-md p-1.5 text-muted hover:bg-hover">
          <RefreshIcon width={15} height={15} />
        </button>
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {loadError && (
          <div className="rounded-xl border border-red-400/40 bg-red-500/5 px-3 py-2 text-sm text-red-500">
            {missingBot
              ? preview
                ? "这个客服已被删除，请刷新页面后重新选择"
                : "这个客服链接已失效，请向商家确认最新的链接"
              : `${loadError}，正在重试…`}
          </div>
        )}
        {widget?.welcome && <BotRow>{<Bubble text={widget.welcome} />}</BotRow>}
        {widget && widget.quick.length > 0 && messages.length === 0 && (
          <div className="flex flex-wrap gap-2 pl-10">
            {widget.quick.map((q) => (
              <button key={q} type="button" onClick={() => ask(q)} className="rounded-full border border-border bg-panel px-3 py-1.5 text-xs hover:border-strong hover:bg-hover">
                {q}
              </button>
            ))}
          </div>
        )}

        {messages.map((m) =>
          m.role === "user" ? (
            <div key={m.id} className="flex justify-end">
              <div className="max-w-[80%] rounded-2xl rounded-tr-sm bg-primary px-3.5 py-2 text-sm whitespace-pre-wrap break-words text-primary-foreground">{m.text}</div>
            </div>
          ) : (
            <BotRow key={m.id}>
              {preview && !m.system && m.kind && <PreviewMeta m={m} />}
              <Bubble text={m.text} typing={m.streaming && !m.text} error={m.error} />
              {m.suggest && m.suggest.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs text-muted">您是不是想问：</div>
                  <div className="flex flex-wrap gap-1.5">
                    {m.suggest.map((s) => (
                      <button key={s.id} type="button" onClick={() => ask(s.question)} disabled={busy} className="rounded-full border border-border bg-panel px-3 py-1 text-xs text-accent hover:bg-hover disabled:opacity-50">
                        {s.question}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {!m.streaming && !m.system && m.logId != null && (
                <div className="flex items-center gap-1 text-xs text-muted">
                  <RateButton active={m.feedback === 1} onClick={() => rate(m, 1)} label="有用">
                    <ThumbUpIcon width={13} height={13} />
                  </RateButton>
                  <RateButton active={m.feedback === -1} onClick={() => rate(m, -1)} label="没用">
                    <ThumbDownIcon width={13} height={13} />
                  </RateButton>
                  {widget?.handoff && m.kind !== "none" && leadFor !== m.id && (
                    <button type="button" onClick={() => setLeadFor(m.id)} className="ml-1 rounded px-1.5 py-0.5 hover:bg-hover hover:text-foreground">
                      没解决？留言给人工
                    </button>
                  )}
                </div>
              )}
              {leadFor === m.id && leadForm}
            </BotRow>
          ),
        )}
        {leadFor === "header" && <BotRow>{leadForm}</BotRow>}
      </div>

      <form onSubmit={submit} className="shrink-0 border-t border-border px-3 pt-3 pb-2">
        <div className="flex items-end gap-2 rounded-2xl border border-border bg-panel py-1.5 pr-1.5 pl-3.5 focus-within:border-strong">
          <textarea
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) submit(e);
            }}
            placeholder="请输入您的问题"
            maxLength={1000}
            className="field-sizing-content max-h-32 min-h-8 flex-1 resize-none bg-transparent py-1.5 text-sm outline-none placeholder:text-muted"
          />
          <button
            type="submit"
            disabled={!input.trim() || busy || !!loadError}
            aria-label="发送"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground disabled:opacity-30"
          >
            {busy ? <Spinner /> : <ArrowUpIcon width={15} height={15} />}
          </button>
        </div>
        <p className="mt-1.5 text-center text-[11px] text-muted">智能客服的回答仅供参考，具体以人工客服答复为准</p>
      </form>
    </div>
  );
}

function Avatar({ size = 28 }: { size?: number }) {
  return (
    <span className="flex shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground" style={{ width: size, height: size }}>
      <HeadsetIcon width={size * 0.5} height={size * 0.5} />
    </span>
  );
}

function BotRow({ children }: { children: ReactNode }) {
  return (
    <div className="flex gap-2.5">
      <Avatar />
      <div className="min-w-0 max-w-[85%] space-y-2">{children}</div>
    </div>
  );
}

function Bubble({ text, typing, error }: { text: string; typing?: boolean; error?: string }) {
  if (!text && !typing && !error) return null;
  return (
    <div className="rounded-2xl rounded-tl-sm bg-hover px-3.5 py-2 text-sm">
      {text && (
        <div className="prose-answer leading-6">
          <ReactMarkdown>{text}</ReactMarkdown>
        </div>
      )}
      {typing && (
        <span className="typing-dots" aria-label="正在输入">
          <span />
          <span />
          <span />
        </span>
      )}
      {error && <div className="text-red-500">{error}</div>}
    </div>
  );
}

function RateButton({ active, onClick, label, children }: { active: boolean; onClick: () => void; label: string; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={active}
      className={`flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-hover ${active ? "text-foreground" : "hover:text-foreground"}`}
    >
      {children}
      {label}
    </button>
  );
}

/** 后台预览才显示：这条回答是怎么来的 */
function PreviewMeta({ m }: { m: BotMsg }) {
  const kind = m.kind ?? "kb";
  return (
    <div className="space-y-1 rounded-lg border border-dashed border-border px-2.5 py-1.5 text-xs text-muted">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`rounded px-1.5 py-0.5 font-medium ${KIND_STYLE[kind]}`}>{KIND_LABEL[kind]}</span>
        {kind === "faq" && m.faq && (
          <span>
            命中 #{m.faq.id}「{m.faq.question}」· 相似度 {Math.round(m.faq.score * 100)}%
          </span>
        )}
        {kind !== "faq" && m.faq && (
          <span>
            问答库最接近「{m.faq.question}」{Math.round(m.faq.score * 100)}%，未达到直接回复的阈值
          </span>
        )}
        {kind !== "faq" && !m.faq && <span>问答库没有相近的问题</span>}
      </div>
      {m.query && <div>追问已改写为：{m.query}</div>}
      {kind !== "faq" && m.sources && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span>知识库 {m.sources.length} 个片段{m.sources.length ? "：" : ""}</span>
          {m.sources.map((s, i) =>
            s.source ? (
              <a key={i} href={fileUrl(s.kb ?? DEFAULT_KB, s.source, s.page)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-accent hover:underline">
                <FileIcon width={11} height={11} />
                {s.source}
                {s.page != null && ` 第${s.page + 1}页`}
                {s.score != null && ` ${Math.round(s.score * 100)}%`}
              </a>
            ) : null,
          )}
        </div>
      )}
    </div>
  );
}

function LeadForm({ question, onSent, onCancel }: { question: string; onSent: (contact: string) => void; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [contact, setContact] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (contact.trim().length < 3) {
      setError("请填写手机号、微信或邮箱，方便人工客服联系您");
      return;
    }
    setSending(true);
    setError("");
    try {
      await api("leads", { method: "POST", json: { name, contact, message, question, session: sessionId() } });
      onSent(contact.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSending(false);
    }
  };

  const field = "w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-sm outline-none focus:border-strong";
  return (
    <form onSubmit={send} className="space-y-2 rounded-2xl border border-border bg-panel p-3 text-sm">
      <div className="font-medium">留言给人工客服</div>
      <div className="flex gap-2">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="称呼（选填）" maxLength={50} className={`${field} w-2/5`} />
        <input value={contact} onChange={(e) => setContact(e.target.value)} placeholder="手机 / 微信 / 邮箱" maxLength={100} className={field} />
      </div>
      <textarea
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        placeholder={question ? `补充说明（会附上您刚才的问题：${question.slice(0, 30)}）` : "请描述您的问题"}
        rows={2}
        maxLength={1000}
        className={`${field} resize-none`}
      />
      {error && <div className="text-xs text-red-500">{error}</div>}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="rounded-lg px-3 py-1.5 text-xs text-muted hover:bg-hover">
          取消
        </button>
        <button type="submit" disabled={sending} className="rounded-lg bg-primary px-3 py-1.5 text-xs text-primary-foreground disabled:opacity-50">
          {sending ? "提交中…" : "提交留言"}
        </button>
      </div>
    </form>
  );
}
