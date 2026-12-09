"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { KbDocument } from "@/lib/rag";
import { ACCEPT, uploadFile } from "@/lib/upload";
import {
  ArrowUpIcon,
  AtIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  FileIcon,
  PencilIcon,
  PlusIcon,
  SlashIcon,
  SparkIcon,
  Spinner,
  StopIcon,
  TrashIcon,
  UploadIcon,
  XIcon,
} from "./icons";

export const MODEL_INFO: Record<string, { label: string; desc: string; icon: ReactNode }> = {
  "deepseek-chat": { label: "DeepSeek Chat", desc: "快速回答，适合日常问答", icon: <SparkIcon /> },
  "deepseek-reasoner": { label: "DeepSeek Reasoner", desc: "先推理再回答，更准但更慢", icon: <BrainIcon /> },
};

type CommandId = "new" | "clear" | "upload" | "docs" | "model";
const COMMANDS: { id: CommandId; hint: string; icon: ReactNode }[] = [
  { id: "new", hint: "开始新对话", icon: <PencilIcon /> },
  { id: "clear", hint: "清空当前对话", icon: <TrashIcon /> },
  { id: "upload", hint: "上传文档到知识库", icon: <UploadIcon /> },
  { id: "docs", hint: "只在指定文档里检索", icon: <AtIcon /> },
  { id: "model", hint: "切换回答模型", icon: <SparkIcon /> },
];

type Attachment = { id: string; name: string; status: "uploading" | "done" | "error"; chunks?: number; error?: string };
type Menu =
  | { kind: "slash"; query: string; index: number }
  | { kind: "mention"; query: string; index: number; start: number }
  | { kind: "model"; index: number };
type MenuItem = { key: string; title: string; desc?: string; icon?: ReactNode; checked?: boolean };

type Props = {
  variant: "hero" | "docked";
  busy: boolean;
  onSubmit: (text: string, scope: string[]) => void;
  onStop: () => void;
  onCommand: (cmd: "new" | "clear") => void;
  model: string;
  models: string[];
  onModelChange: (model: string) => void;
  /** 附件上传到哪个知识库（当前会话的知识库） */
  kb: string;
  docs: KbDocument[];
  onUploaded: () => void;
  scope: string[];
  onScopeChange: (scope: string[]) => void;
  lastQuestion?: string;
};

export function Composer(props: Props) {
  const { variant, busy, model, models, docs, scope, onScopeChange } = props;
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const uploading = attachments.some((a) => a.status === "uploading");
  const canSend = !!text.trim() && !busy && !uploading;

  // 输入框随内容自动长高，最多 240px；宽度变化（窗口缩放、侧栏开关）时重新计算
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (el) fitHeight(el);
  }, [text]);
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    let width = el.offsetWidth;
    const ro = new ResizeObserver(() => {
      if (el.offsetWidth === width) return;
      width = el.offsetWidth;
      fitHeight(el);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 点击输入区外面时关掉弹出菜单
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setMenu(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [menu]);

  // ---------- 菜单项 ----------
  let items: MenuItem[] = [];
  let menuTitle = "";
  if (menu?.kind === "slash") {
    menuTitle = "命令";
    items = COMMANDS.filter((c) => c.id.startsWith(menu.query.toLowerCase())).map((c) => ({
      key: c.id,
      title: `/${c.id}`,
      desc: c.hint,
      icon: c.icon,
    }));
  } else if (menu?.kind === "mention") {
    menuTitle = "只在这些文档里检索";
    const q = menu.query.toLowerCase();
    items = docs
      .filter((d) => d.name.toLowerCase().includes(q))
      .map((d) => ({ key: d.name, title: d.name, desc: `${d.chunks} 个切片`, icon: <FileIcon />, checked: scope.includes(d.name) }));
  } else if (menu?.kind === "model") {
    menuTitle = "回答模型";
    items = models.map((m) => ({
      key: m,
      title: MODEL_INFO[m]?.label ?? m,
      desc: MODEL_INFO[m]?.desc,
      icon: MODEL_INFO[m]?.icon ?? <SparkIcon />,
      checked: m === model,
    }));
  }

  // 根据光标前的文字判断要不要弹 / 命令 或 @ 文档菜单
  const detectMenu = (value: string, caret: number) => {
    const slash = /^\/(\S*)$/.exec(value);
    if (slash) return setMenu({ kind: "slash", query: slash[1], index: 0 });
    const at = /(?:^|\s)@([^\s@]*)$/.exec(value.slice(0, caret));
    if (at) return setMenu({ kind: "mention", query: at[1], index: 0, start: caret - at[1].length - 1 });
    setMenu((m) => (m?.kind === "model" ? m : null));
  };

  const focus = () => requestAnimationFrame(() => inputRef.current?.focus());

  const select = (i: number) => {
    const item = items[i];
    if (!menu || !item) return;
    if (menu.kind === "slash") {
      setText("");
      setMenu(null);
      const id = item.key as CommandId;
      if (id === "new" || id === "clear") props.onCommand(id);
      else if (id === "upload") fileRef.current?.click();
      else if (id === "docs") {
        setText("@");
        setMenu({ kind: "mention", query: "", index: 0, start: 0 });
      } else if (id === "model") setMenu({ kind: "model", index: Math.max(0, models.indexOf(model)) });
      focus();
    } else if (menu.kind === "mention") {
      const caret = inputRef.current?.selectionStart ?? text.length;
      setText(text.slice(0, menu.start) + text.slice(caret));
      onScopeChange(scope.includes(item.key) ? scope.filter((s) => s !== item.key) : [...scope, item.key]);
      setMenu(null);
      focus();
    } else {
      props.onModelChange(item.key);
      setMenu(null);
      focus();
    }
  };

  // ---------- 发送 ----------
  const submit = () => {
    if (!canSend) return;
    const fromAttachments = attachments.filter((a) => a.status === "done").map((a) => a.name);
    props.onSubmit(text.trim(), [...new Set([...scope, ...fromAttachments])]);
    setText("");
    setAttachments([]);
    setMenu(null);
  };

  // ---------- 上传（附件即入库，提问时自动限定在这些文件里检索） ----------
  const addFiles = async (files: FileList | File[] | null) => {
    const list = Array.from(files ?? []);
    if (!list.length) return;
    const queued = list.map((f) => ({ file: f, id: `${f.name}-${Date.now()}-${Math.random()}` }));
    setAttachments((prev) => [...prev, ...queued.map(({ file, id }) => ({ id, name: file.name, status: "uploading" as const }))]);
    for (const { file, id } of queued) {
      const r = await uploadFile(props.kb, file);
      setAttachments((prev) =>
        prev.map((a) =>
          a.id === id
            ? r.ok
              ? { ...a, name: r.file ?? a.name, status: "done", chunks: r.chunks }
              : { ...a, status: "error", error: r.detail }
            : a,
        ),
      );
    }
    props.onUploaded();
    focus();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return; // 中文输入法选词时的回车不发送
    if (menu && items.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        setMenu({ ...menu, index: (menu.index + delta + items.length) % items.length });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        select(menu.index);
        return;
      }
    }
    if (e.key === "Escape") {
      if (menu) setMenu(null);
      else if (busy) props.onStop();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
      return;
    }
    if (e.key === "ArrowUp" && !text && props.lastQuestion) {
      e.preventDefault();
      setText(props.lastQuestion);
    }
  };

  const scopeLabel = scope.length || attachments.length
    ? `仅检索 ${new Set([...scope, ...attachments.filter((a) => a.status !== "error").map((a) => a.name)]).size} 个文档`
    : `检索全部 ${docs.length} 个文档`;

  return (
    <div ref={rootRef} className="relative w-full">
      {menu && (
        <div
          role="listbox"
          className={`absolute bottom-full z-30 mb-2 max-h-72 overflow-y-auto rounded-xl border border-border bg-panel p-1 shadow-xl ${
            menu.kind === "model" ? "right-0 w-72" : "left-0 w-full max-w-md"
          }`}
        >
          <div className="px-2.5 pt-1.5 pb-1 text-xs text-muted">{menuTitle}</div>
          {items.length === 0 && (
            <div className="px-2.5 py-2 text-sm text-muted">{menu.kind === "mention" ? "知识库里没有匹配的文档" : "没有匹配的命令"}</div>
          )}
          {items.map((it, i) => (
            <button
              key={it.key}
              type="button"
              role="option"
              aria-selected={i === menu.index}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setMenu({ ...menu, index: i })}
              onClick={() => select(i)}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm ${i === menu.index ? "bg-hover" : ""}`}
            >
              <span className="text-muted">{it.icon}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate">{it.title}</span>
                {it.desc && <span className="block truncate text-xs text-muted">{it.desc}</span>}
              </span>
              {it.checked && <CheckIcon className="text-foreground" />}
            </button>
          ))}
        </div>
      )}

      <div
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          addFiles(e.dataTransfer.files);
        }}
        className={`relative rounded-3xl border bg-panel shadow-[0_2px_12px_rgba(0,0,0,0.06)] transition-colors focus-within:border-strong ${
          dragOver ? "border-strong" : "border-border"
        }`}
      >
        {dragOver && (
          <div className="pointer-events-none absolute inset-1 z-10 flex items-center justify-center rounded-[20px] border-2 border-dashed border-strong bg-panel/90 text-sm text-muted">
            松开即上传到知识库
          </div>
        )}

        {(scope.length > 0 || attachments.length > 0) && (
          <div className="flex flex-wrap gap-1.5 px-3 pt-3">
            {scope.map((name) => (
              <Chip key={`s-${name}`} icon={<AtIcon />} onRemove={() => onScopeChange(scope.filter((s) => s !== name))} title="只在这个文档里检索">
                {name}
              </Chip>
            ))}
            {attachments.map((a) => (
              <Chip
                key={a.id}
                tone={a.status === "error" ? "error" : "default"}
                icon={a.status === "uploading" ? <Spinner /> : a.status === "done" ? <FileIcon /> : <XIcon />}
                onRemove={() => setAttachments((prev) => prev.filter((x) => x.id !== a.id))}
                title={
                  a.status === "uploading" ? "正在入库…" : a.status === "done" ? `已入库：${a.chunks} 个切片` : `上传失败：${a.error}`
                }
              >
                {a.name}
                {a.status === "done" && <span className="text-muted"> · {a.chunks} 片</span>}
                {a.status === "error" && <span> · 失败</span>}
              </Chip>
            ))}
          </div>
        )}

        <textarea
          ref={inputRef}
          value={text}
          rows={variant === "hero" ? 2 : 1}
          autoFocus
          placeholder="向知识库提问，输入 / 使用命令，@ 指定文档"
          onChange={(e) => {
            setText(e.target.value);
            detectMenu(e.target.value, e.target.selectionStart);
          }}
          onKeyDown={onKeyDown}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              addFiles(e.clipboardData.files);
            }
          }}
          className="block max-h-60 w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[15px] leading-6 outline-none placeholder:text-muted"
        />

        <div className="flex items-center gap-1 px-2.5 pb-2.5">
          <ToolButton label="上传文档（也可拖拽或粘贴文件）" onClick={() => fileRef.current?.click()}>
            <PlusIcon width={18} height={18} />
          </ToolButton>
          <ToolButton
            label="指定只在某些文档里检索"
            onClick={() => {
              setMenu(menu?.kind === "mention" ? null : { kind: "mention", query: "", index: 0, start: inputRef.current?.selectionStart ?? text.length });
              focus();
            }}
          >
            <AtIcon width={17} height={17} />
          </ToolButton>
          <ToolButton
            label="命令"
            onClick={() => {
              setText("/");
              setMenu({ kind: "slash", query: "", index: 0 });
              focus();
            }}
          >
            <SlashIcon width={17} height={17} />
          </ToolButton>
          <span className="ml-1 hidden truncate text-xs text-muted sm:inline">{scopeLabel}</span>

          <div className="ml-auto flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setMenu(menu?.kind === "model" ? null : { kind: "model", index: Math.max(0, models.indexOf(model)) })}
              className="flex items-center gap-1 rounded-full px-2.5 py-1.5 text-sm text-muted hover:bg-hover hover:text-foreground"
            >
              {MODEL_INFO[model]?.label ?? model}
              <ChevronDownIcon width={14} height={14} />
            </button>
            {busy ? (
              <button
                type="button"
                onClick={props.onStop}
                aria-label="停止生成"
                title="停止生成（Esc）"
                className="flex h-9 w-9 items-center justify-center rounded-full bg-primary text-primary-foreground"
              >
                <StopIcon />
              </button>
            ) : (
              <button
                type="button"
                onClick={submit}
                disabled={!canSend}
                aria-label="发送"
                title={uploading ? "等文件入库完成后再发送" : "发送（Enter）"}
                className="flex h-9 w-9 items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity disabled:opacity-30"
              >
                <ArrowUpIcon width={18} height={18} />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="mt-2 flex justify-between gap-3 px-2 text-xs text-muted">
        <span className="truncate sm:hidden">{scopeLabel}</span>
        <span className="ml-auto hidden sm:inline">Enter 发送 · Shift+Enter 换行 · ↑ 上一个问题 · Esc 停止</span>
      </div>

      <input
        ref={fileRef}
        type="file"
        multiple
        accept={ACCEPT.join(",")}
        className="hidden"
        onChange={(e) => {
          addFiles(e.target.files);
          e.target.value = "";
        }}
      />
    </div>
  );
}

function fitHeight(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
}

function ToolButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex h-8 w-8 items-center justify-center rounded-full text-muted hover:bg-hover hover:text-foreground"
    >
      {children}
    </button>
  );
}

function Chip({
  icon,
  children,
  onRemove,
  title,
  tone = "default",
}: {
  icon: ReactNode;
  children: ReactNode;
  onRemove: () => void;
  title?: string;
  tone?: "default" | "error";
}) {
  return (
    <span
      title={title}
      className={`flex max-w-full items-center gap-1.5 rounded-lg border py-1 pr-1 pl-2 text-xs ${
        tone === "error" ? "border-red-400/50 bg-red-500/10 text-red-500" : "border-border bg-hover"
      }`}
    >
      <span className="shrink-0 opacity-70">{icon}</span>
      <span className="truncate">{children}</span>
      <button type="button" onClick={onRemove} aria-label="移除" className="rounded p-0.5 opacity-60 hover:opacity-100">
        <XIcon width={12} height={12} />
      </button>
    </span>
  );
}
