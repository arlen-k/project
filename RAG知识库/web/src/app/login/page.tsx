"use client";

import { useState, type FormEvent } from "react";
import { BookIcon } from "@/components/icons";
import { btnPrimary, input } from "@/components/service/ui";

/** 只允许跳回本站路径，防止 ?next=https://evil 这种开放重定向 */
function nextPath(): string {
  const next = new URLSearchParams(window.location.search).get("next") ?? "/";
  return next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/";
}

/** 后台登录页（客户页面 /kefu 不需要登录） */
export default function LoginPage() {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(typeof data?.detail === "string" ? data.detail : `登录失败（${res.status}）`);
      window.location.replace(nextPath());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full items-center justify-center bg-sidebar p-6">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-2xl border border-border bg-background p-6 shadow-sm">
        <div className="flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <BookIcon width={16} height={16} />
          </span>
          <div>
            <div className="font-semibold">知识库助手 · 后台</div>
            <div className="text-xs text-muted">客户页面 /kefu 不需要登录</div>
          </div>
        </div>
        <input
          type="password"
          autoFocus
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="后台密码"
          className={input}
        />
        {error && <div className="rounded-lg bg-red-500/5 px-3 py-2 text-sm text-red-500">{error}</div>}
        <button type="submit" disabled={!password || busy} className={`${btnPrimary} w-full justify-center py-2`}>
          {busy ? "登录中…" : "登录"}
        </button>
        <p className="text-xs text-muted">密码在 web/.env.local 的 ADMIN_PASSWORD 里（start.bat 首次启动时自动生成）。</p>
      </form>
    </div>
  );
}
