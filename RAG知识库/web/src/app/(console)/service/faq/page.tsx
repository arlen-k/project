"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { DownloadIcon, PencilIcon, PlusIcon, SearchIcon, Spinner, TrashIcon, UploadIcon } from "@/components/icons";
import { FaqEditor } from "@/components/service/FaqEditor";
import { Card, Empty, PageShell, Toggle, btn, btnPrimary, input } from "@/components/service/ui";
import { api, formatTime, type Faq, type FaqMatch } from "@/lib/service";

type TestResult = { matches: FaqMatch[]; faq_threshold: number; suggest_threshold: number };

/** 问答库：常见问题 + 标准答案 + 相似问法 */
export default function FaqPage() {
  const [items, setItems] = useState<Faq[] | null>(null);
  const [error, setError] = useState("");
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState<Faq | "new" | null>(null);
  const [notice, setNotice] = useState("");
  const [importing, setImporting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async (query = "") => {
    try {
      setItems(await api<Faq[]>(`faq?q=${encodeURIComponent(query)}`));
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  // 打开页面立即加载；搜索时输入停顿 300ms 再查
  useEffect(() => {
    const timer = setTimeout(() => load(q.trim()), q ? 300 : 0);
    return () => clearTimeout(timer);
  }, [q, load]);

  const toggle = async (f: Faq) => {
    const saved = await api<Faq>(`faq/${f.id}`, { method: "PUT", json: { question: f.question, answer: f.answer, similar: f.similar, enabled: !f.enabled } });
    setItems((list) => list?.map((x) => (x.id === f.id ? saved : x)) ?? null);
  };

  const remove = async (f: Faq) => {
    if (!confirm(`删除问答「${f.question}」？`)) return;
    await api(`faq/${f.id}`, { method: "DELETE" });
    setItems((list) => list?.filter((x) => x.id !== f.id) ?? null);
  };

  const importFile = async (file: File | undefined) => {
    if (!file) return;
    setImporting(true);
    const form = new FormData();
    form.append("file", file);
    try {
      const r = await api<{ added: number; updated: number; skipped: number }>("faq/import", { method: "POST", body: form });
      setNotice(`导入完成：新增 ${r.added} 条，更新 ${r.updated} 条${r.skipped ? `，跳过 ${r.skipped} 行（问题或答案为空）` : ""}`);
      load(q.trim());
    } catch (e) {
      setNotice(`导入失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setImporting(false);
    }
  };

  const enabled = items?.filter((f) => f.enabled).length ?? 0;

  return (
    <PageShell
      title="问答库"
      subtitle={items ? `${items.length} 条${q ? "匹配" : ""}，启用 ${enabled} 条 · 客户问到相似的问题时直接回复标准答案` : "加载中…"}
      actions={
        <>
          <a href="/api/service/faq/template" download className={btn} title="Excel 打开，按格式填好再导入">
            <DownloadIcon width={14} height={14} />
            下载模板
          </a>
          <button type="button" onClick={() => fileRef.current?.click()} disabled={importing} className={btn}>
            {importing ? <Spinner /> : <UploadIcon width={14} height={14} />}
            导入 Excel / CSV
          </button>
          <button type="button" onClick={() => setEditing("new")} className={btnPrimary}>
            <PlusIcon width={14} height={14} />
            新增问答
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx,.csv"
            className="hidden"
            onChange={(e) => {
              importFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </>
      }
    >
      <div className="mx-auto max-w-5xl space-y-4 p-6">
        {notice && (
          <div className="flex items-center rounded-lg bg-hover px-3 py-2 text-sm">
            {notice}
            <button type="button" onClick={() => setNotice("")} className="ml-auto text-xs text-muted hover:text-foreground">
              知道了
            </button>
          </div>
        )}

        <MatchTester />

        <label className="flex items-center gap-2 rounded-lg border border-border bg-panel px-3 py-2 text-sm focus-within:border-strong">
          <SearchIcon className="text-muted" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索问题、相似问法或答案" className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted" />
        </label>

        {error && <div className="rounded-lg bg-red-500/5 px-3 py-2 text-sm text-red-500">{error}</div>}

        {items && items.length === 0 ? (
          <Empty>
            {q ? (
              "没有匹配的问答"
            ) : (
              <>
                问答库是空的。点右上角“新增问答”，或下载模板批量导入。
                <br />
                建议先把客户最常问的 20~50 个问题加进来。
              </>
            )}
          </Empty>
        ) : (
          <ul className="divide-y divide-border rounded-xl border border-border bg-panel">
            {items?.map((f) => (
              <li key={f.id} className={`group flex gap-4 px-4 py-3 ${f.enabled ? "" : "opacity-55"}`}>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-baseline gap-2">
                    <span className="text-xs text-muted tabular-nums">#{f.id}</span>
                    <span className="font-medium">{f.question}</span>
                  </div>
                  {f.similar.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {f.similar.map((s) => (
                        <span key={s} className="rounded bg-hover px-1.5 py-0.5 text-xs text-muted">
                          {s}
                        </span>
                      ))}
                    </div>
                  )}
                  <p className="line-clamp-2 text-sm whitespace-pre-line text-muted">{f.answer}</p>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-2">
                  <div className="flex items-center gap-1">
                    <button type="button" onClick={() => setEditing(f)} title="编辑" aria-label="编辑" className="rounded-md p-1.5 text-muted hover:bg-hover hover:text-foreground">
                      <PencilIcon width={14} height={14} />
                    </button>
                    <button type="button" onClick={() => remove(f)} title="删除" aria-label="删除" className="rounded-md p-1.5 text-muted hover:bg-hover hover:text-red-500">
                      <TrashIcon width={14} height={14} />
                    </button>
                    <Toggle checked={f.enabled} onChange={() => toggle(f)} label={f.enabled ? "已启用，点击停用" : "已停用，点击启用"} />
                  </div>
                  <span className="text-xs text-muted" title={`更新于 ${formatTime(f.updated)}`}>
                    命中 {f.hits} 次
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {editing && (
        <FaqEditor
          faq={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            setEditing(null);
            setNotice(editing === "new" ? `已新增「${saved.question}」` : `已保存「${saved.question}」`);
            load(q.trim());
          }}
        />
      )}
    </PageShell>
  );
}

/** 输入一个问题，看会匹配到问答库的哪几条、相似度多少 */
function MatchTester() {
  const [question, setQuestion] = useState("");
  const [result, setResult] = useState<TestResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const test = async (e: FormEvent) => {
    e.preventDefault();
    if (!question.trim()) return;
    setBusy(true);
    setError("");
    try {
      setResult(await api<TestResult>("faq/test", { method: "POST", json: { question } }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="测试匹配" extra={<span className="text-xs text-muted">换一种说法问问看，确认能匹配上</span>}>
      <form onSubmit={test} className="flex gap-2">
        <input value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="输入客户可能的问法，比如：东西不想要了能退吗" className={input} />
        <button type="submit" disabled={busy || !question.trim()} className={btnPrimary}>
          {busy ? <Spinner /> : <SearchIcon width={14} height={14} />}
          测试
        </button>
      </form>
      {error && <div className="mt-2 text-sm text-red-500">{error}</div>}
      {result && (
        <div className="mt-3 space-y-2">
          {result.matches.length === 0 && <div className="text-sm text-muted">问答库里没有启用的问答</div>}
          {result.matches.map((m, i) => {
            const hit = m.score >= result.faq_threshold;
            const near = !hit && m.score >= result.suggest_threshold;
            return (
              <div key={m.faq.id} className="flex items-center gap-3 text-sm">
                <div className="w-14 shrink-0 text-right font-medium tabular-nums">{Math.round(m.score * 100)}%</div>
                <div className="h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-hover">
                  <div className={`h-full ${hit ? "bg-emerald-500" : near ? "bg-amber-500" : "bg-strong"}`} style={{ width: `${Math.round(m.score * 100)}%` }} />
                </div>
                <div className="min-w-0 flex-1 truncate">
                  <span className="text-muted">#{m.faq.id}</span> {m.faq.question}
                </div>
                {i === 0 && (
                  <span className={`shrink-0 text-xs ${hit ? "text-emerald-600 dark:text-emerald-400" : near ? "text-amber-600 dark:text-amber-400" : "text-muted"}`}>
                    {hit ? "会直接回复这条" : near ? "不够像，转知识库回答；答不上时推荐它" : "不会命中"}
                  </span>
                )}
              </div>
            );
          })}
          <p className="text-xs text-muted">
            相似度 ≥ {Math.round(result.faq_threshold * 100)}% 直接回复，≥ {Math.round(result.suggest_threshold * 100)}% 在答不上时作为“您是不是想问”。阈值可以在客服设置里调整。
          </p>
        </div>
      )}
    </Card>
  );
}
