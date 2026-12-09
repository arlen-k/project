"use client";

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Card, PageShell, Toggle, btnPrimary, input } from "@/components/service/ui";
import type { KbInfo } from "@/lib/rag";
import { api, type ServiceSettings } from "@/lib/service";

/** 客服设置（当前选中的客服）：名称、欢迎语、快捷问题、用哪个知识库、回答风格、兜底话术、匹配阈值 */
export default function ServiceSettingsPage() {
  const [s, setS] = useState<ServiceSettings | null>(null);
  const [kbs, setKbs] = useState<KbInfo[] | null>(null);
  const [quick, setQuick] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api<ServiceSettings>("settings")
      .then((v) => {
        setS(v);
        setQuick(v.quick_questions.join("\n"));
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
    fetch("/api/kbs")
      .then((r) => (r.ok ? r.json() : null))
      .then((list: KbInfo[] | null) => list && setKbs(list))
      .catch(() => {});
  }, []);

  const set = <K extends keyof ServiceSettings>(key: K, value: ServiceSettings[K]) => {
    setS((prev) => (prev ? { ...prev, [key]: value } : prev));
    setSaved(false);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!s) return;
    setSaving(true);
    setError("");
    try {
      const body = { ...s, quick_questions: quick.split("\n").map((x) => x.trim()).filter(Boolean) };
      const next = await api<ServiceSettings>("settings", { method: "PUT", json: body });
      setS(next);
      setQuick(next.quick_questions.join("\n"));
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <PageShell title="客服设置" subtitle="保存后立即生效，不用重启">
      {!s ? (
        <div className="p-6 text-sm text-muted">{error || "加载中…"}</div>
      ) : (
        <form onSubmit={save} className="mx-auto max-w-3xl space-y-4 p-6">
          <Card title="基本信息">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="客服名称" hint="显示在对话窗口顶部，也是大模型的自称">
                <input value={s.name} onChange={(e) => set("name", e.target.value)} maxLength={30} required className={input} />
              </Field>
              <Field label="公司 / 品牌名称" hint="选填，回答时会以这家公司的客服身份说话">
                <input value={s.company} onChange={(e) => set("company", e.target.value)} maxLength={50} className={input} />
              </Field>
            </div>
            <Field label="欢迎语" hint="客户打开对话窗口时的第一句话" className="mt-4">
              <textarea value={s.welcome} onChange={(e) => set("welcome", e.target.value)} rows={2} maxLength={500} className={`${input} resize-y`} />
            </Field>
            <Field label="快捷问题" hint="一行一个，最多 6 个，显示在欢迎语下面；留空时自动用问答库里被问得最多的 4 个" className="mt-4">
              <textarea value={quick} onChange={(e) => (setQuick(e.target.value), setSaved(false))} rows={4} className={`${input} resize-y`} />
            </Field>
          </Card>

          <Card title="回答方式">
            <Row label="问答库没命中时，用知识库文档回答" hint="关闭后只回复问答库里的标准答案，其余都走兜底话术">
              <Toggle checked={s.use_kb} onChange={(v) => set("use_kb", v)} />
            </Row>
            {s.use_kb && (
              <Row label="用哪个知识库回答" hint="只在这个知识库的文档里找答案；知识库在“知识库问答”页面左下角新建和上传文档">
                <select
                  value={s.kb}
                  onChange={(e) => set("kb", e.target.value)}
                  aria-label="用哪个知识库回答"
                  className="w-48 shrink-0 rounded-lg border border-border bg-panel px-2.5 py-1.5 text-sm outline-none focus:border-strong"
                >
                  {(kbs?.some((k) => k.id === s.kb) ? kbs : [...(kbs ?? []), { id: s.kb, name: s.kb, chunks: 0 }]).map((k) => (
                    <option key={k.id} value={k.id}>
                      {k.name}
                      {kbs ? `（${k.chunks} 个切片）` : ""}
                    </option>
                  ))}
                </select>
              </Row>
            )}
            <Row label="答不上时请客户留言转人工" hint="客户留下的联系方式在“客服记录 → 客户留言”里">
              <Toggle checked={s.handoff} onChange={(v) => set("handoff", v)} />
            </Row>
            <Field label="回答风格" hint="告诉大模型用什么语气说话（只影响知识库回答，问答库的标准答案原样回复）" className="mt-4">
              <textarea value={s.persona} onChange={(e) => set("persona", e.target.value)} rows={3} maxLength={1000} className={`${input} resize-y`} />
            </Field>
            <Field label="兜底话术" hint="问答库和知识库都答不上时回复这句" className="mt-4">
              <textarea value={s.fallback} onChange={(e) => set("fallback", e.target.value)} rows={2} maxLength={500} required className={`${input} resize-y`} />
            </Field>
          </Card>

          <Card title="匹配严格度">
            <Slider
              label="直接回复问答库答案"
              value={s.faq_threshold}
              min={0.7}
              max={0.98}
              onChange={(v) => set("faq_threshold", v)}
              hint="相似度达到这个值，直接回复标准答案。调高更不容易答非所问，但同一个意思换个说法可能匹配不上（可以多加相似问法）"
            />
            <Slider
              label="推荐“您是不是想问”"
              value={s.suggest_threshold}
              min={0.5}
              max={Math.min(0.95, s.faq_threshold)}
              onChange={(v) => set("suggest_threshold", v)}
              hint="答不上时，把相似度达到这个值的问题推荐给客户"
            />
            <p className="mt-2 text-xs text-muted">可以在“问答库 → 测试匹配”里输入不同问法，看实际相似度再调。</p>
          </Card>

          <div className="sticky bottom-0 flex items-center justify-end gap-3 bg-background/90 py-3 backdrop-blur">
            {error && <span className="text-sm text-red-500">{error}</span>}
            {saved && !error && <span className="text-sm text-emerald-600 dark:text-emerald-400">已保存</span>}
            <button type="submit" disabled={saving} className={btnPrimary}>
              {saving ? "保存中…" : "保存设置"}
            </button>
          </div>
        </form>
      )}
    </PageShell>
  );
}

function Field({ label, hint, className = "", children }: { label: string; hint?: string; className?: string; children: ReactNode }) {
  return (
    <label className={`block space-y-1.5 ${className}`}>
      <span className="text-sm font-medium">{label}</span>
      {children}
      {hint && <span className="block text-xs text-muted">{hint}</span>}
    </label>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-4 py-2">
      <div className="min-w-0 flex-1">
        <div className="text-sm">{label}</div>
        {hint && <div className="text-xs text-muted">{hint}</div>}
      </div>
      {children}
    </div>
  );
}

function Slider({ label, value, min, max, onChange, hint }: { label: string; value: number; min: number; max: number; onChange: (v: number) => void; hint: string }) {
  return (
    <div className="py-2">
      <div className="flex items-center gap-3">
        <span className="w-40 shrink-0 text-sm">{label}</span>
        <input type="range" min={min} max={max} step={0.01} value={value} onChange={(e) => onChange(Number(e.target.value))} className="flex-1 accent-current" />
        <span className="w-12 shrink-0 text-right text-sm font-medium tabular-nums">{Math.round(value * 100)}%</span>
      </div>
      <p className="mt-1 text-xs text-muted">{hint}</p>
    </div>
  );
}
