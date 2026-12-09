"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { groupByDate, type ConversationSummary } from "@/lib/conversations";
import { DEFAULT_KB, fileUrl, kbApi, type Health, type KbDocument, type KbInfo } from "@/lib/rag";
import { ACCEPT, uploadFile } from "@/lib/upload";
import {
  BookIcon,
  ChevronRightIcon,
  FileIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  SidebarIcon,
  Spinner,
  TrashIcon,
  UploadIcon,
} from "./icons";
import { Modal, btn, btnPrimary, input } from "./service/ui";

type Props = {
  open: boolean;
  onToggle: () => void;
  conversations: ConversationSummary[];
  activeId: string;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  onRename: (id: string, title: string) => void;
  health: Health | null;
  /** 全部知识库（还没加载时为 null） */
  kbs: KbInfo[] | null;
  /** 当前知识库 id */
  kb: string;
  /** 切换知识库；info 是刚新建的知识库 */
  onKbSwitch: (id: string, info?: KbInfo) => void;
  /** 当前知识库的文档 */
  docs: KbDocument[];
  /** 文档或知识库有变化，需要刷新 */
  onKbChanged: () => void;
};

export function Sidebar(props: Props) {
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const q = query.trim().toLowerCase();
  const filtered = q ? props.conversations.filter((c) => c.title.toLowerCase().includes(q)) : props.conversations;
  /** 不在当前知识库里的会话，标出它的知识库（点开时会切过去）；已删除的知识库按默认知识库算 */
  const otherKb = (c: ConversationSummary): string | null => {
    if (!props.kbs || props.kbs.length < 2) return null;
    const id = props.kbs.some((k) => k.id === c.kb) ? c.kb! : DEFAULT_KB;
    return id === props.kb ? null : (props.kbs.find((k) => k.id === id)?.name ?? null);
  };

  return (
    <>
      {props.open && <div className="fixed inset-0 z-30 bg-black/30 md:hidden" onClick={props.onToggle} />}
      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-72 flex-col border-r border-border bg-sidebar transition-transform md:static md:z-auto ${
          props.open ? "translate-x-0" : "-translate-x-full md:hidden"
        }`}
      >
        {/* 应用名称和功能菜单在顶部导航里，这里只放对话相关的操作 */}
        <div className="flex items-center gap-1 px-2 pt-2">
          <button onClick={props.onNew} className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm hover:bg-hover">
            <PencilIcon />
            新对话
          </button>
          <button onClick={props.onToggle} aria-label="收起侧栏" title="收起侧栏" className="rounded-md p-1.5 text-muted hover:bg-hover">
            <SidebarIcon />
          </button>
        </div>

        <div className="px-2">
          <label className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-muted focus-within:bg-hover">
            <SearchIcon />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索对话"
              className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted"
            />
          </label>
        </div>

        <nav className="mt-2 flex-1 overflow-y-auto px-2 pb-2">
          {filtered.length === 0 && (
            <p className="px-2.5 py-6 text-center text-xs text-muted">{q ? "没有匹配的对话" : "还没有对话，问点什么开始吧"}</p>
          )}
          {groupByDate(filtered).map(([label, items]) => (
            <div key={label} className="mb-3">
              <div className="px-2.5 pt-2 pb-1 text-xs text-muted">{label}</div>
              {items.map((c) =>
                editing === c.id ? (
                  <input
                    key={c.id}
                    autoFocus
                    defaultValue={c.title}
                    onBlur={(e) => {
                      if (e.target.value.trim()) props.onRename(c.id, e.target.value.trim());
                      setEditing(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur();
                      if (e.key === "Escape") setEditing(null);
                    }}
                    className="w-full rounded-lg border border-strong bg-panel px-2.5 py-1.5 text-sm outline-none"
                  />
                ) : (
                  <div
                    key={c.id}
                    className={`group flex items-center rounded-lg text-sm ${c.id === props.activeId ? "bg-hover" : "hover:bg-hover"}`}
                  >
                    <button onClick={() => props.onSelect(c.id)} className="min-w-0 flex-1 truncate px-2.5 py-2 text-left">
                      {c.title}
                    </button>
                    {otherKb(c) && (
                      <span className="max-w-20 shrink-0 truncate pr-2 text-[11px] text-muted group-hover:hidden" title={`知识库：${otherKb(c)}`}>
                        {otherKb(c)}
                      </span>
                    )}
                    <span className="hidden shrink-0 pr-1 group-hover:flex">
                      <button onClick={() => setEditing(c.id)} aria-label="重命名" title="重命名" className="rounded p-1 text-muted hover:text-foreground">
                        <PencilIcon width={13} height={13} />
                      </button>
                      <button
                        onClick={() => {
                          if (confirm(`删除对话「${c.title}」？`)) props.onDelete(c.id);
                        }}
                        aria-label="删除"
                        title="删除"
                        className="rounded p-1 text-muted hover:text-red-500"
                      >
                        <TrashIcon width={13} height={13} />
                      </button>
                    </span>
                  </div>
                ),
              )}
            </div>
          ))}
        </nav>

        <KnowledgePanel
          health={props.health}
          kbs={props.kbs}
          kb={props.kb}
          onKbSwitch={props.onKbSwitch}
          docs={props.docs}
          onChanged={props.onKbChanged}
        />
      </aside>
    </>
  );
}

type PanelProps = {
  health: Health | null;
  kbs: KbInfo[] | null;
  kb: string;
  onKbSwitch: (id: string, info?: KbInfo) => void;
  docs: KbDocument[];
  onChanged: () => void;
};

/** 侧栏底部：切换 / 管理知识库，当前知识库的文档列表、上传、删除 */
function KnowledgePanel({ health, kbs, kb, onKbSwitch, docs, onChanged }: PanelProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [dialog, setDialog] = useState<"create" | "edit" | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const current = kbs?.find((k) => k.id === kb);
  const name = current?.name ?? (kb === DEFAULT_KB ? "默认知识库" : kb);
  const chunks = docs.reduce((n, d) => n + d.chunks, 0);

  const upload = async (files: FileList | null) => {
    const ok: string[] = [];
    const failed: string[] = [];
    let added = 0;
    for (const file of Array.from(files ?? [])) {
      setBusy(`正在导入 ${file.name}…`);
      const r = await uploadFile(kb, file);
      if (r.ok) {
        ok.push(r.file ?? file.name);
        added += r.chunks ?? 0;
      } else failed.push(`${file.name}（${r.detail}）`);
    }
    setNotice(
      [ok.length ? `已导入 ${ok.length === 1 ? ok[0] : `${ok.length} 个文件`}：${added} 个切片` : "", failed.length ? `导入失败：${failed.join("；")}` : ""]
        .filter(Boolean)
        .join("。"),
    );
    setBusy(null);
    setOpen(true);
    onChanged();
  };

  const remove = async (doc: string) => {
    if (!confirm(`从知识库「${name}」删除「${doc}」？\n会同时删除它的所有切片和原文件。`)) return;
    setBusy(`正在删除 ${doc}…`);
    const res = await fetch(`${kbApi(kb)}/documents/${encodeURIComponent(doc)}`, { method: "DELETE" }).catch(() => null);
    const json = res ? await res.json().catch(() => ({})) : {};
    setNotice(res?.ok ? `已删除 ${doc}（${json.deleted} 个切片）` : `删除失败：${json.detail ?? (res ? res.status : "网络错误")}`);
    setBusy(null);
    onChanged();
  };

  const removeKb = async () => {
    if (!confirm(`删除知识库「${name}」？\n会同时删除里面的 ${docs.length} 个文档（切片和原文件），不能恢复。`)) return;
    setBusy(`正在删除知识库 ${name}…`);
    const res = await fetch(kbApi(kb), { method: "DELETE" }).catch(() => null);
    const json = res ? await res.json().catch(() => ({})) : {};
    setBusy(null);
    if (res?.ok) {
      setNotice(`已删除知识库「${name}」`);
      onKbSwitch(DEFAULT_KB);
    } else setNotice(`删除失败：${json.detail ?? (res ? res.status : "网络错误")}`);
    onChanged();
  };

  return (
    <div className="border-t border-border p-2">
      <button onClick={() => setOpen(!open)} className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm hover:bg-hover" title={`当前知识库：${name}`}>
        <BookIcon className="shrink-0" />
        <span className="min-w-0 truncate">{name}</span>
        <span className="ml-auto shrink-0 text-xs text-muted">{health?.ok ? `${docs.length} 文档 · ${chunks} 切片` : "离线"}</span>
        <ChevronRightIcon width={14} height={14} className={`shrink-0 text-muted transition-transform ${open ? "-rotate-90" : ""}`} />
      </button>

      {open && (
        <div className="mt-1 space-y-1">
          <div className="flex items-center gap-1 px-1">
            <select
              value={kb}
              onChange={(e) => onKbSwitch(e.target.value)}
              aria-label="切换知识库"
              title="切换知识库（会开一个新对话）"
              className="min-w-0 flex-1 rounded-md border border-border bg-panel px-2 py-1 text-sm outline-none focus:border-strong"
            >
              {(kbs ?? [{ id: kb, name }]).map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name}
                </option>
              ))}
            </select>
            <PanelButton label="新建知识库" onClick={() => setDialog("create")} disabled={!health?.ok}>
              <PlusIcon width={14} height={14} />
            </PanelButton>
            <PanelButton label="改名称 / 说明" onClick={() => setDialog("edit")} disabled={!health?.ok || !current}>
              <PencilIcon width={13} height={13} />
            </PanelButton>
            {kb !== DEFAULT_KB && (
              <PanelButton label="删除这个知识库" onClick={removeKb} disabled={!!busy} danger>
                <TrashIcon width={13} height={13} />
              </PanelButton>
            )}
          </div>
          {current?.description && <p className="px-2.5 text-xs text-muted">{current.description}</p>}

          <ul className="max-h-56 overflow-y-auto">
            {docs.length === 0 && <li className="px-2.5 py-2 text-xs text-muted">这个知识库是空的，先上传文档</li>}
            {docs.map((d) => (
              <li key={d.name} className="group flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm hover:bg-hover">
                <FileIcon width={14} height={14} className="shrink-0 text-muted" />
                <a
                  href={fileUrl(kb, d.name)}
                  target="_blank"
                  rel="noreferrer"
                  className="min-w-0 flex-1 truncate hover:text-accent hover:underline"
                  title={`查看原文件：${d.name}`}
                >
                  {d.name}
                </a>
                <span className="text-xs text-muted group-hover:hidden">{d.chunks} 片</span>
                <button
                  onClick={() => remove(d.name)}
                  aria-label={`删除 ${d.name}`}
                  title="从知识库删除"
                  className="hidden rounded p-0.5 text-muted hover:text-red-500 group-hover:block"
                >
                  <TrashIcon width={13} height={13} />
                </button>
              </li>
            ))}
          </ul>
          <button
            onClick={() => fileRef.current?.click()}
            disabled={!!busy}
            className="flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-border px-2.5 py-2 text-sm text-muted hover:border-strong hover:text-foreground"
          >
            {busy ? <Spinner /> : <UploadIcon />}
            {busy ?? `上传到「${name}」`}
          </button>
          {notice && !busy && <p className="px-1 text-xs text-muted">{notice}</p>}
          <input
            ref={fileRef}
            type="file"
            multiple
            accept={ACCEPT.join(",")}
            className="hidden"
            onChange={(e) => {
              upload(e.target.files);
              e.target.value = "";
            }}
          />
        </div>
      )}

      {dialog && (
        <KbDialog
          kb={dialog === "edit" ? current : undefined}
          onClose={() => setDialog(null)}
          onSaved={(saved) => {
            setDialog(null);
            setNotice(dialog === "create" ? `已新建知识库「${saved.name}」，上传文档后就能问答了` : `已保存「${saved.name}」`);
            if (dialog === "create") {
              setOpen(true);
              onKbSwitch(saved.id, saved);
            }
            onChanged();
          }}
        />
      )}
    </div>
  );
}

function PanelButton({ label, onClick, disabled, danger, children }: { label: string; onClick: () => void; disabled?: boolean; danger?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={`shrink-0 rounded-md p-1.5 text-muted hover:bg-hover disabled:opacity-40 ${danger ? "hover:text-red-500" : "hover:text-foreground"}`}
    >
      {children}
    </button>
  );
}

/** 新建知识库（kb 不传）/ 修改名称和说明 */
function KbDialog({ kb, onClose, onSaved }: { kb?: KbInfo; onClose: () => void; onSaved: (kb: KbInfo) => void }) {
  const [name, setName] = useState(kb?.name ?? "");
  const [description, setDescription] = useState(kb?.description ?? "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError("名称不能为空");
    setSaving(true);
    setError("");
    try {
      const res = await fetch(kb ? kbApi(kb.id) : "/api/kbs", {
        method: kb ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim(), description: description.trim() }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof json.detail === "string" ? json.detail : `保存失败（${res.status}）`);
      onSaved(json as KbInfo);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  // 侧栏带 translate（移动端滑入），里面的 fixed 元素会被限制在侧栏里，所以弹窗挂到 body 上
  return createPortal(
    <Modal title={kb ? "修改知识库" : "新建知识库"} onClose={onClose}>
      <form onSubmit={save} className="space-y-4">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">名称</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={50} required autoFocus placeholder="比如：产品手册、人事制度" className={input} />
        </label>
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">说明</span>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={2}
            maxLength={500}
            placeholder="选填：放了哪些文档、给谁用"
            className={`${input} resize-y`}
          />
        </label>
        {!kb && <p className="text-xs text-muted">每个知识库的文档相互独立：问答只在当前知识库里检索；智能客服可以在设置里选用哪个知识库。</p>}
        {error && <div className="text-sm text-red-500">{error}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btn}>
            取消
          </button>
          <button type="submit" disabled={saving} className={btnPrimary}>
            {saving ? "保存中…" : kb ? "保存" : "新建"}
          </button>
        </div>
      </form>
    </Modal>,
    document.body,
  );
}
