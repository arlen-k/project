"use client";

import { useState, type FormEvent } from "react";
import { api, type Faq, type FaqInput } from "@/lib/service";
import { Modal, Toggle, btn, btnPrimary, input } from "./ui";

type Props = {
  /** 编辑已有的；不传就是新增 */
  faq?: Faq | null;
  /** 新增时预填（比如从对话记录"加入问答库"） */
  initial?: Partial<FaqInput>;
  onClose: () => void;
  onSaved: (faq: Faq) => void;
};

/** 新增 / 编辑一条问答 */
export function FaqEditor({ faq, initial, onClose, onSaved }: Props) {
  const [question, setQuestion] = useState(faq?.question ?? initial?.question ?? "");
  const [similar, setSimilar] = useState((faq?.similar ?? initial?.similar ?? []).join("\n"));
  const [answer, setAnswer] = useState(faq?.answer ?? initial?.answer ?? "");
  const [enabled, setEnabled] = useState(faq?.enabled ?? true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!question.trim() || !answer.trim()) {
      setError("问题和答案都要填");
      return;
    }
    setSaving(true);
    setError("");
    const body: FaqInput = {
      question: question.trim(),
      answer: answer.trim(),
      similar: similar.split("\n").map((s) => s.trim()).filter(Boolean),
      enabled,
    };
    try {
      const saved = await api<Faq>(faq ? `faq/${faq.id}` : "faq", { method: faq ? "PUT" : "POST", json: body });
      onSaved(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  return (
    <Modal title={faq ? `编辑问答 #${faq.id}` : "新增问答"} onClose={onClose}>
      <form onSubmit={save} className="space-y-4">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">标准问题</span>
          <input autoFocus value={question} onChange={(e) => setQuestion(e.target.value)} maxLength={500} placeholder="例如：怎么申请退货？" className={input} />
        </label>
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">
            相似问法 <span className="font-normal text-muted">（选填，一行一个；客户常见的不同说法，越多越容易匹配上）</span>
          </span>
          <textarea value={similar} onChange={(e) => setSimilar(e.target.value)} rows={3} placeholder={"如何退货\n不想要了能退吗"} className={`${input} resize-y`} />
        </label>
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">标准答案</span>
          <textarea value={answer} onChange={(e) => setAnswer(e.target.value)} rows={6} maxLength={5000} placeholder="客户问到时直接回复这段话，支持 Markdown（列表、加粗、链接）" className={`${input} resize-y`} />
        </label>
        <div className="flex items-center gap-2 text-sm">
          <Toggle checked={enabled} onChange={setEnabled} label="启用" />
          <span>{enabled ? "已启用" : "已停用（不参与匹配）"}</span>
        </div>
        {error && <div className="rounded-lg bg-red-500/5 px-3 py-2 text-sm text-red-500">{error}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btn}>
            取消
          </button>
          <button type="submit" disabled={saving} className={btnPrimary}>
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
