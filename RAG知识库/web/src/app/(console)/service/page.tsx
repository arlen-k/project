"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { CheckIcon, CopyIcon, ExternalIcon } from "@/components/icons";
import { ServiceChat } from "@/components/service/ServiceChat";
import { Card, PageShell, btn } from "@/components/service/ui";
import { DEFAULT_BOT, api, currentBot, kefuPath, type Stats } from "@/lib/service";

/** 智能客服：左边是客户看到的对话窗口（预览模式会显示命中详情），右边是访问地址、统计和处理流程（都是当前选中的客服） */
export default function ServicePage() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [origin, setOrigin] = useState("");
  const [bot, setBot] = useState(DEFAULT_BOT);
  const [copied, setCopied] = useState<string | null>(null);

  const loadStats = useCallback(() => {
    api<Stats>("stats?days=7").then(setStats).catch(() => {});
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 只能在浏览器里拿到当前访问地址和选中的客服
    setOrigin(window.location.origin);
    setBot(currentBot());
    loadStats();
  }, [loadStats]);

  const path = kefuPath(bot);
  const link = `${origin}${path}`;
  const iframe = `<iframe src="${link}" style="width:400px;height:640px;border:0;border-radius:16px"></iframe>`;
  const copy = (key: string, text: string) => {
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(key);
      setTimeout(() => setCopied(null), 1500);
    });
  };

  const pct = (n: number) => (stats && stats.questions ? `${Math.round((n / stats.questions) * 100)}%` : "—");

  return (
    <PageShell
      title="智能客服"
      subtitle="客户提问先查问答库，没有再用知识库文档回答，都答不上就引导留言转人工"
      actions={
        <a href={path} target="_blank" rel="noreferrer" className={btn}>
          <ExternalIcon width={14} height={14} />
          打开客户页面
        </a>
      }
    >
      <div className="grid gap-6 p-6 lg:grid-cols-[minmax(340px,420px)_1fr]">
        <div className="space-y-2">
          <div className="text-xs text-muted">预览：和客户看到的一样，额外显示每条回答是怎么来的</div>
          <ServiceChat preview onAnswered={loadStats} className="h-[min(680px,calc(100vh-190px))] rounded-2xl border border-border shadow-sm" />
        </div>

        <div className="min-w-0 space-y-4">
          <Card title="近 7 天" extra={<Link href="/service/logs" className="text-xs text-accent hover:underline">查看记录</Link>}>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
              <Stat label="提问" value={stats?.questions ?? "—"} hint={stats ? `${stats.sessions} 位访客` : undefined} />
              <Stat label="解决率" value={stats?.resolved_rate != null ? `${Math.round(stats.resolved_rate * 100)}%` : "—"} hint="没有落到兜底话术的比例" />
              <Stat label="问答库命中" value={stats?.faq ?? "—"} hint={pct(stats?.faq ?? 0)} />
              <Stat label="知识库回答" value={stats?.kb ?? "—"} hint={pct(stats?.kb ?? 0)} />
              <Stat label="未解决" value={stats?.unresolved ?? "—"} hint={stats ? `差评 ${stats.down}` : undefined} warn={!!stats?.unresolved} />
              <Stat
                label="待处理留言"
                value={stats?.leads_new ?? "—"}
                hint={<Link href="/service/logs?tab=leads" className="hover:underline">去处理</Link>}
                warn={!!stats?.leads_new}
              />
            </div>
          </Card>

          {stats && stats.faq_enabled === 0 && (
            <div className="rounded-xl border border-amber-400/50 bg-amber-500/5 px-4 py-3 text-sm">
              问答库还是空的。把最常被问的问题和标准答案加进去，客户问到时会秒回、口径统一。
              <Link href="/service/faq" className="ml-1 text-accent hover:underline">
                去添加
              </Link>
            </div>
          )}

          <Card title="客户访问地址">
            <p className="mb-3 text-xs text-muted">发给客户直接打开，或者嵌到官网、公众号菜单里。手机上会自动全屏。每个客服的地址不同（?bot= 后面是客服 id）。</p>
            <CopyRow label="链接" value={link} copied={copied === "link"} onCopy={() => copy("link", link)} />
            <CopyRow label="嵌入代码" value={iframe} copied={copied === "iframe"} onCopy={() => copy("iframe", iframe)} />
            <p className="mt-2 text-xs text-muted">客户页面不需要登录；后台页面需要登录（密码在 web/.env.local 的 ADMIN_PASSWORD）。</p>
          </Card>

          <Card title="回答流程">
            <ol className="space-y-3 text-sm">
              <Step n={1} title="问答库" href="/service/faq">
                和标准问题、相似问法比语义相似度，够像就直接回复标准答案。不调用大模型，零点几秒出结果。
              </Step>
              <Step n={2} title="知识库" href="/">
                问答库没命中，就从知识库文档里检索，再让大模型用客服的口吻回答，不会把文件名露给客户。
              </Step>
              <Step n={3} title="转人工" href="/service/logs?tab=leads">
                文档里也没有，就回复兜底话术，推荐相近的问题，并请客户留下联系方式。
              </Step>
              <Step n={4} title="持续改进" href="/service/logs">
                在客服记录里看没答上、被点“没用”的问题，一键加进问答库，下次就能答上。
              </Step>
            </ol>
          </Card>
        </div>
      </div>
    </PageShell>
  );
}

function Stat({ label, value, hint, warn }: { label: string; value: number | string; hint?: ReactNode; warn?: boolean }) {
  return (
    <div className="rounded-lg bg-hover px-3 py-2.5">
      <div className="text-xs text-muted">{label}</div>
      <div className={`mt-0.5 text-xl font-semibold tabular-nums ${warn ? "text-amber-600 dark:text-amber-400" : ""}`}>{value}</div>
      {hint && <div className="mt-0.5 truncate text-[11px] text-muted">{hint}</div>}
    </div>
  );
}

function CopyRow({ label, value, copied, onCopy }: { label: string; value: string; copied: boolean; onCopy: () => void }) {
  return (
    <div className="mb-2 flex items-center gap-2">
      <span className="w-16 shrink-0 text-xs text-muted">{label}</span>
      <code className="min-w-0 flex-1 truncate rounded-md bg-hover px-2 py-1.5 font-mono text-xs" title={value}>
        {value}
      </code>
      <button type="button" onClick={onCopy} className="shrink-0 rounded-md p-1.5 text-muted hover:bg-hover hover:text-foreground" title="复制" aria-label={`复制${label}`}>
        {copied ? <CheckIcon width={14} height={14} /> : <CopyIcon width={14} height={14} />}
      </button>
    </div>
  );
}

function Step({ n, title, href, children }: { n: number; title: string; href: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-hover text-xs font-medium">{n}</span>
      <div>
        <Link href={href} className="font-medium hover:underline">
          {title}
        </Link>
        <p className="text-muted">{children}</p>
      </div>
    </li>
  );
}
