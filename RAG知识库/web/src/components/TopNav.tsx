"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Fragment, useEffect, useState, type ComponentType, type SVGProps } from "react";
import { LEADS_CHANGED, api, type Stats } from "@/lib/service";
import { BookIcon, ChatIcon, ClockIcon, GearIcon, HeadsetIcon, ListIcon } from "./icons";
import { BotSwitcher } from "./service/BotSwitcher";

type NavItem = { href: string; label: string; title: string; icon: ComponentType<SVGProps<SVGSVGElement>>; group: "kb" | "service" };

const NAV: NavItem[] = [
  { href: "/", label: "知识库问答", title: "根据知识库文档问答", icon: ChatIcon, group: "kb" },
  { href: "/service", label: "智能客服", title: "客服预览、访问地址和统计", icon: HeadsetIcon, group: "service" },
  { href: "/service/faq", label: "问答库", title: "客服问答库（常见问题）", icon: ListIcon, group: "service" },
  { href: "/service/logs", label: "客服记录", title: "客服对话记录和客户留言", icon: ClockIcon, group: "service" },
  { href: "/service/settings", label: "客服设置", title: "客服名称、欢迎语、回答风格", icon: GearIcon, group: "service" },
];

/** 顶部功能菜单 */
export function TopNav() {
  const pathname = usePathname();
  const [leads, setLeads] = useState(0);

  // 当前客服的待处理留言数（api 会带上当前客服）：切换页面时刷新；客服记录页标记留言后也会通知刷新
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const onChange = () => setRefresh((n) => n + 1);
    window.addEventListener(LEADS_CHANGED, onChange);
    return () => window.removeEventListener(LEADS_CHANGED, onChange);
  }, []);
  useEffect(() => {
    let alive = true;
    api<Stats>("stats?days=1")
      .then((s) => alive && setLeads(s.leads_new))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [pathname, refresh]);

  const logout = async () => {
    await fetch("/api/login", { method: "DELETE" }).catch(() => {});
    window.location.replace("/login");
  };

  return (
    <header className="flex h-12 shrink-0 items-center gap-4 border-b border-border bg-sidebar px-3">
      <Link href="/" className="flex shrink-0 items-center gap-2">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary text-primary-foreground">
          <BookIcon width={15} height={15} />
        </span>
        <span className="hidden font-semibold sm:inline">知识库助手</span>
      </Link>

      <nav className="-mb-px flex h-full min-w-0 flex-1 items-stretch gap-1 no-scrollbar overflow-x-auto">
        {NAV.map(({ href, label, title, icon: Icon, group }, i) => {
          const active = pathname === href;
          return (
            <Fragment key={href}>
              {i > 0 && NAV[i - 1].group !== group && <span className="mx-1 my-3.5 w-px shrink-0 bg-border" aria-hidden />}
              <Link
                href={href}
                title={title}
                aria-current={active ? "page" : undefined}
                className={`relative flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 text-sm whitespace-nowrap transition-colors ${
                  active ? "border-foreground font-medium text-foreground" : "border-transparent text-muted hover:text-foreground"
                }`}
              >
                <Icon width={15} height={15} />
                {label}
                {href === "/service/logs" && leads > 0 && (
                  <span className="min-w-4 rounded-full bg-red-500 px-1 text-center text-[10px] leading-4 font-medium text-white" title={`${leads} 条待处理留言`}>
                    {leads > 99 ? "99+" : leads}
                  </span>
                )}
              </Link>
            </Fragment>
          );
        })}
      </nav>
      {/* 客服后台的几个页面都按当前选中的客服实例显示 */}
      {pathname.startsWith("/service") && <BotSwitcher />}
      <button type="button" onClick={logout} className="shrink-0 rounded-md px-2 py-1 text-xs text-muted hover:bg-hover hover:text-foreground">
        退出
      </button>
    </header>
  );
}
