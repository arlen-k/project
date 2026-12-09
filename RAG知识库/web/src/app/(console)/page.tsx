"use client";

import dynamic from "next/dynamic";

// 会话记录存在 localStorage，只在浏览器里渲染，避免服务端/客户端不一致
const App = dynamic(() => import("@/components/App"), {
  ssr: false,
  loading: () => <div className="flex h-full items-center justify-center text-sm text-muted">加载中…</div>,
});

export default function Page() {
  return <App />;
}
