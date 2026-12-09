import type { ReactNode } from "react";
import { TopNav } from "@/components/TopNav";

/** 后台各页面共用：顶部功能菜单 + 下面的页面内容。客户用的 /kefu 不在这个分组里，没有菜单 */
export default function ConsoleLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full flex-col">
      <TopNav />
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}
