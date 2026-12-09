"use client";

import { useCallback, useEffect, useState } from "react";
import { DEFAULT_KB, fileUrl } from "@/lib/rag";
import { KIND_LABEL, KIND_STYLE, LEADS_CHANGED, api, formatTime, type Faq, type FaqInput, type Lead, type ServiceLog } from "@/lib/service";
import { CheckIcon, PlusIcon, RefreshIcon, SearchIcon, ThumbDownIcon, ThumbUpIcon } from "../icons";
import { FaqEditor } from "./FaqEditor";
import { Empty, PageShell, btn } from "./ui";

type Tab = "logs" | "leads";
const PAGE = 30;

const FILTERS = [
  { key: "all", label: "全部" },
  { key: "unresolved", label: "待改进", title: "没答上、出错、或客户点了“没用”的" },
  { key: "down", label: "差评" },
  { key: "faq", label: "问答库回答" },
  { key: "kb", label: "知识库回答" },
] as const;

export function LogsView({ initialTab }: { initialTab: Tab }) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [leadsNew, setLeadsNew] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);
  const [countKey, setCountKey] = useState(0);

  useEffect(() => {
    api<Lead[]>("leads?status=new")
      .then((l) => setLeadsNew(l.length))
      .catch(() => {});
  }, [tab, reloadKey, countKey]);

  return (
    <PageShell
      title="客服记录"
      subtitle="看客户问了什么、答得好不好；没答上的问题加进问答库，下次就能答上"
      actions={
        <button type="button" onClick={() => setReloadKey((k) => k + 1)} className={btn}>
          <RefreshIcon width={14} height={14} />
          刷新
        </button>
      }
    >
      <div className="mx-auto max-w-5xl p-6">
        <div className="mb-4 flex gap-1 border-b border-border">
          {(
            [
              ["logs", "对话记录"],
              ["leads", "客户留言"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm ${
                tab === key ? "border-foreground font-medium" : "border-transparent text-muted hover:text-foreground"
              }`}
            >
              {label}
              {key === "leads" && leadsNew > 0 && <span className="rounded-full bg-red-500 px-1.5 text-[11px] leading-4 text-white">{leadsNew}</span>}
            </button>
          ))}
        </div>
        {tab === "logs" ? (
          <LogList key={reloadKey} />
        ) : (
          // 标记留言只刷新角标，不重新挂载列表（否则"全部"筛选会被重置回"待处理"）
          <LeadList key={reloadKey} onChanged={() => setCountKey((k) => k + 1)} />
        )}
      </div>
    </PageShell>
  );
}

function LogList() {
  const [filter, setFilter] = useState<(typeof FILTERS)[number]["key"]>("all");
  const [q, setQ] = useState("");
  const [data, setData] = useState<{ total: number; items: ServiceLog[] } | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const [adding, setAdding] = useState<{ log: ServiceLog; initial: Partial<FaqInput> } | null>(null);
  const [added, setAdded] = useState<Record<number, number>>({}); // 记录 id -> 新建的问答 id

  const load = useCallback(
    async (offset = 0) => {
      try {
        const page = await api<{ total: number; items: ServiceLog[] }>(
          `logs?filter=${filter}&q=${encodeURIComponent(q.trim())}&limit=${PAGE}&offset=${offset}`,
        );
        setData((prev) => (offset && prev ? { total: page.total, items: [...prev.items, ...page.items] } : page));
        setError("");
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [filter, q],
  );

  useEffect(() => {
    const timer = setTimeout(() => load(0), q ? 300 : 0);
    return () => clearTimeout(timer);
  }, [load, q]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            title={"title" in f ? f.title : undefined}
            onClick={() => setFilter(f.key)}
            className={`rounded-full px-3 py-1 text-xs ${filter === f.key ? "bg-primary text-primary-foreground" : "bg-hover text-muted hover:text-foreground"}`}
          >
            {f.label}
          </button>
        ))}
        <label className="ml-auto flex w-full items-center gap-2 rounded-lg border border-border bg-panel px-3 py-1.5 text-sm focus-within:border-strong sm:w-64">
          <SearchIcon className="text-muted" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索问题或回答" className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted" />
        </label>
      </div>

      {error && <div className="rounded-lg bg-red-500/5 px-3 py-2 text-sm text-red-500">{error}</div>}
      {data && <div className="text-xs text-muted">共 {data.total} 条</div>}

      {data && data.items.length === 0 ? (
        <Empty>{filter === "unresolved" ? "没有待改进的问题 🎉" : "还没有对话记录，去“智能客服”页面问几个问题试试"}</Empty>
      ) : (
        <ul className="divide-y divide-border rounded-xl border border-border bg-panel">
          {data?.items.map((log) => {
            const expanded = open === log.id;
            const canAdd = log.kind !== "faq";
            return (
              <li key={log.id} className="px-4 py-3">
                <div className="flex items-start gap-3">
                  <span className={`mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium ${KIND_STYLE[log.kind]}`}>{KIND_LABEL[log.kind]}</span>
                  <button type="button" onClick={() => setOpen(expanded ? null : log.id)} className="min-w-0 flex-1 text-left">
                    <div className="font-medium break-words">{log.question}</div>
                    {log.query && <div className="text-xs text-muted">改写为：{log.query}</div>}
                    <div className={`mt-1 text-sm whitespace-pre-line text-muted ${expanded ? "" : "line-clamp-2"}`}>{log.answer || "（没有回答）"}</div>
                  </button>
                  <div className="flex shrink-0 flex-col items-end gap-1.5 text-xs text-muted">
                    <span className="tabular-nums">{formatTime(log.created)}</span>
                    <span className="flex items-center gap-1.5">
                      {log.feedback === 1 && <ThumbUpIcon width={13} height={13} className="text-emerald-500" aria-label="有用" />}
                      {log.feedback === -1 && <ThumbDownIcon width={13} height={13} className="text-red-500" aria-label="没用" />}
                      {log.duration_ms != null && <span className="tabular-nums">{(log.duration_ms / 1000).toFixed(1)}s</span>}
                    </span>
                    {canAdd &&
                      (added[log.id] ? (
                        <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                          <CheckIcon width={12} height={12} />
                          已加入 #{added[log.id]}
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() =>
                            setAdding({
                              log,
                              initial: { question: log.query || log.question, similar: log.query ? [log.question] : [], answer: log.kind === "kb" ? log.answer : "" },
                            })
                          }
                          className="flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-foreground hover:bg-hover"
                        >
                          <PlusIcon width={12} height={12} />
                          加入问答库
                        </button>
                      ))}
                  </div>
                </div>
                {expanded && (
                  <div className="mt-2 space-y-1 pl-12 text-xs text-muted">
                    {log.kind === "faq" && log.faq_id != null && (
                      <div>
                        命中问答 #{log.faq_id}，相似度 {log.score != null ? `${Math.round(log.score * 100)}%` : "—"}
                      </div>
                    )}
                    {log.kind !== "faq" && log.sources.length > 0 && (
                      <div className="flex flex-wrap gap-x-3 gap-y-0.5">
                        <span>引用：</span>
                        {log.sources.map((s, i) =>
                          s.source ? (
                            <a key={i} href={fileUrl(s.kb ?? DEFAULT_KB, s.source, s.page)} target="_blank" rel="noreferrer" className="hover:text-accent hover:underline">
                              {s.source}
                              {s.page != null && ` 第${s.page + 1}页`}
                            </a>
                          ) : null,
                        )}
                      </div>
                    )}
                    {log.session && <div>会话：{log.session.slice(0, 8)}</div>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {data && data.items.length < data.total && (
        <div className="text-center">
          <button type="button" onClick={() => load(data.items.length)} className={btn}>
            加载更多
          </button>
        </div>
      )}

      {adding && (
        <FaqEditor
          initial={adding.initial}
          onClose={() => setAdding(null)}
          onSaved={(faq: Faq) => {
            setAdded((m) => ({ ...m, [adding.log.id]: faq.id }));
            setAdding(null);
          }}
        />
      )}
    </div>
  );
}

function LeadList({ onChanged }: { onChanged: () => void }) {
  const [status, setStatus] = useState<"new" | "all">("new");
  const [items, setItems] = useState<Lead[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    api<Lead[]>(status === "new" ? "leads?status=new" : "leads")
      .then((l) => alive && (setItems(l), setError("")))
      .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [status]);

  const mark = async (lead: Lead, next: Lead["status"]) => {
    try {
      await api(`leads/${lead.id}`, { method: "PUT", json: { status: next } });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    setError("");
    setItems((list) => (status === "new" ? list?.filter((x) => x.id !== lead.id) : list?.map((x) => (x.id === lead.id ? { ...x, status: next } : x))) ?? null);
    onChanged();
    window.dispatchEvent(new Event(LEADS_CHANGED)); // 顶部菜单的待处理角标
  };

  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        {(
          [
            ["new", "待处理"],
            ["all", "全部"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setStatus(key)}
            className={`rounded-full px-3 py-1 text-xs ${status === key ? "bg-primary text-primary-foreground" : "bg-hover text-muted hover:text-foreground"}`}
          >
            {label}
          </button>
        ))}
      </div>
      {error && <div className="rounded-lg bg-red-500/5 px-3 py-2 text-sm text-red-500">{error}</div>}
      {items && items.length === 0 ? (
        <Empty>{status === "new" ? "没有待处理的留言" : "还没有客户留言"}</Empty>
      ) : (
        <ul className="divide-y divide-border rounded-xl border border-border bg-panel">
          {items?.map((l) => (
            <li key={l.id} className={`flex gap-4 px-4 py-3 ${l.status === "done" ? "opacity-60" : ""}`}>
              <div className="min-w-0 flex-1 space-y-1 text-sm">
                <div className="flex flex-wrap items-baseline gap-x-3">
                  <span className="font-medium">{l.name || "未留称呼"}</span>
                  <span className="font-mono select-all">{l.contact}</span>
                </div>
                {l.message && <p className="whitespace-pre-line">{l.message}</p>}
                {l.question && <p className="text-xs text-muted">留言前问的问题：{l.question}</p>}
              </div>
              <div className="flex shrink-0 flex-col items-end gap-2 text-xs text-muted">
                <span className="tabular-nums">{formatTime(l.created)}</span>
                {l.status === "new" ? (
                  <button type="button" onClick={() => mark(l, "done")} className="rounded-md border border-border px-2 py-0.5 text-foreground hover:bg-hover">
                    标记已处理
                  </button>
                ) : (
                  <button type="button" onClick={() => mark(l, "new")} className="rounded-md px-2 py-0.5 hover:bg-hover hover:text-foreground" title="改回待处理">
                    已处理
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
