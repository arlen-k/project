"use client";

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { BOT_STORAGE_KEY, DEFAULT_BOT, api, currentBot, setCurrentBot, storedBot, type BotInfo } from "@/lib/service";
import { CheckIcon, ChevronDownIcon, HeadsetIcon, PencilIcon, PlusIcon, TrashIcon, XIcon } from "../icons";
import { Modal, btn, btnPrimary, input } from "./ui";

/** 切换要管理的客服：存下选择后整页刷新，各页面按新的客服重新加载数据 */
function switchTo(id: string) {
  setCurrentBot(id);
  window.location.reload();
}

/** 顶部菜单里的客服切换器：选择当前管理哪个客服实例，新建 / 改名 / 删除 */
export function BotSwitcher() {
  const [bots, setBots] = useState<BotInfo[] | null>(null);
  const [current, setCurrent] = useState(DEFAULT_BOT);
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<"create" | "rename" | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const id = currentBot();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 上次选的客服存在 localStorage，只能在浏览器里读
    setCurrent(id);
    let alive = true;
    api<BotInfo[]>("bots")
      .then((list) => {
        if (!alive) return;
        setBots(list);
        // 选的客服已经被删了（比如在别的窗口删的）：改回默认客服
        if (id !== DEFAULT_BOT && !list.some((b) => b.id === id)) switchTo(DEFAULT_BOT);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // 别的标签页切换 / 删除了客服：本页继续管理原来的客服（请求也一直发给它），只提示一下，
  // 不自动刷新（会丢掉本页没保存的修改）
  const [elsewhere, setElsewhere] = useState<{ to: string; gone: boolean } | null>(null);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== BOT_STORAGE_KEY) return;
      const to = storedBot();
      api<BotInfo[]>("bots")
        .then((list) => {
          setBots(list);
          const gone = current !== DEFAULT_BOT && !list.some((b) => b.id === current);
          setElsewhere(gone || to !== current ? { to, gone } : null);
        })
        .catch(() => setElsewhere(to !== current ? { to, gone: false } : null));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [current]);

  const me = bots?.find((b) => b.id === current);
  const label = me?.name ?? (current === DEFAULT_BOT ? "默认客服" : current);
  const nameOf = (id: string) => bots?.find((b) => b.id === id)?.name ?? (id === DEFAULT_BOT ? "默认客服" : id);

  const remove = async () => {
    setOpen(false);
    if (!me) return;
    const msg = `删除客服「${me.name}」？\n会同时删除它的问答库、对话记录和客户留言，不能恢复；发出去的客户链接也会失效。`;
    if (!confirm(msg)) return;
    try {
      await api(`bots/${encodeURIComponent(me.id)}`, { method: "DELETE" });
      switchTo(DEFAULT_BOT);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setOpen(true);
    }
  };

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        title="切换要管理的客服"
        className="flex max-w-44 items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs hover:bg-hover"
      >
        <HeadsetIcon width={13} height={13} className="shrink-0 text-muted" />
        <span className="truncate">{label}</span>
        <ChevronDownIcon width={12} height={12} className="shrink-0 text-muted" />
      </button>

      {elsewhere && (
        <div
          role="status"
          className="absolute right-0 z-30 mt-1 flex w-72 items-start gap-2 rounded-lg border border-amber-500/40 bg-background px-3 py-2 text-xs shadow-lg"
        >
          <p className="min-w-0 flex-1 leading-5">
            {elsewhere.gone
              ? `本页管理的客服「${label}」已在其他标签页被删除，这里的修改保存不了，请刷新页面。`
              : `其他标签页切换到了「${nameOf(elsewhere.to)}」，本页仍在管理「${label}」。`}
            <button type="button" onClick={() => window.location.reload()} className="ml-1 text-accent hover:underline" title="刷新会丢掉本页没保存的修改">
              {elsewhere.gone ? "刷新" : "刷新后切换"}
            </button>
          </p>
          <button type="button" onClick={() => setElsewhere(null)} aria-label="关闭提示" className="shrink-0 rounded p-0.5 text-muted hover:text-foreground">
            <XIcon width={12} height={12} />
          </button>
        </div>
      )}

      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div role="menu" className="absolute right-0 z-50 mt-1 w-64 rounded-xl border border-border bg-background p-1 shadow-xl">
            <div className="px-2.5 pt-1.5 pb-1 text-[11px] text-muted">每个客服的设置、问答库、记录、留言各自独立</div>
            <ul className="max-h-72 overflow-y-auto">
              {(bots ?? []).map((b) => (
                <li key={b.id}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={b.id === current}
                    onClick={() => (b.id === current ? setOpen(false) : switchTo(b.id))}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm hover:bg-hover"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{b.name}</span>
                      {b.display_name !== b.name && <span className="block truncate text-xs text-muted">客户看到的名称：{b.display_name}</span>}
                    </span>
                    {b.id === current && <CheckIcon width={14} height={14} className="shrink-0" />}
                  </button>
                </li>
              ))}
            </ul>
            <div className="my-1 border-t border-border" />
            <MenuItem icon={<PlusIcon width={14} height={14} />} onClick={() => (setOpen(false), setDialog("create"))}>
              新建客服
            </MenuItem>
            <MenuItem icon={<PencilIcon width={13} height={13} />} onClick={() => (setOpen(false), setDialog("rename"))} disabled={!me}>
              重命名当前客服
            </MenuItem>
            {current !== DEFAULT_BOT && (
              <MenuItem icon={<TrashIcon width={13} height={13} />} onClick={remove} disabled={!me} danger>
                删除当前客服
              </MenuItem>
            )}
            {error && <p className="px-2.5 py-1 text-xs text-red-500">{error}</p>}
          </div>
        </>
      )}

      {dialog && (
        <BotDialog
          mode={dialog}
          current={me}
          currentLabel={label}
          onClose={() => setDialog(null)}
          onRenamed={(saved) => {
            setBots((list) => list?.map((b) => (b.id === saved.id ? saved : b)) ?? null);
            setDialog(null);
          }}
        />
      )}
    </div>
  );
}

function MenuItem({ icon, onClick, disabled, danger, children }: { icon: ReactNode; onClick: () => void; disabled?: boolean; danger?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      disabled={disabled}
      className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm hover:bg-hover disabled:opacity-40 ${danger ? "text-red-500" : ""}`}
    >
      <span className="flex w-4 shrink-0 justify-center text-muted">{icon}</span>
      {children}
    </button>
  );
}

/** 新建客服（默认复制当前客服的设置）/ 重命名当前客服 */
function BotDialog({
  mode,
  current,
  currentLabel,
  onClose,
  onRenamed,
}: {
  mode: "create" | "rename";
  current?: BotInfo;
  currentLabel: string;
  onClose: () => void;
  onRenamed: (bot: BotInfo) => void;
}) {
  const [name, setName] = useState(mode === "rename" ? (current?.name ?? "") : "");
  const [copy, setCopy] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError("名称不能为空");
    setSaving(true);
    setError("");
    try {
      if (mode === "create") {
        const created = await api<BotInfo>("bots", { method: "POST", json: { name: name.trim(), copy_from: copy ? current?.id : undefined } });
        switchTo(created.id);
      } else if (current) {
        onRenamed(await api<BotInfo>(`bots/${encodeURIComponent(current.id)}`, { method: "PUT", json: { name: name.trim() } }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  return (
    <Modal title={mode === "create" ? "新建客服" : "重命名客服"} onClose={onClose}>
      <form onSubmit={save} className="space-y-4">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">后台名称</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={30} required autoFocus placeholder="比如：售前咨询、售后服务" className={input} />
          <span className="block text-xs text-muted">只在后台里区分用；客户看到的名称、欢迎语在“客服设置”里改</span>
        </label>
        {mode === "create" && (
          <>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} className="mt-0.5" />
              <span>
                复制「{currentLabel}」的设置
                <span className="block text-xs text-muted">名称、欢迎语、用哪个知识库、回答风格、阈值等；不复制问答库、记录和留言</span>
              </span>
            </label>
            <p className="text-xs text-muted">新客服有自己的问答库、对话记录和留言，客户访问地址是 /kefu?bot=&lt;客服 id&gt;，建好后在“智能客服”页面复制。</p>
          </>
        )}
        {error && <div className="text-sm text-red-500">{error}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btn}>
            取消
          </button>
          <button type="submit" disabled={saving} className={btnPrimary}>
            {saving ? "保存中…" : mode === "create" ? "新建并切换过去" : "保存"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
