import { Suspense } from "react";
import { LogsView } from "@/components/service/LogsView";

/** 客服记录：对话记录 + 客户留言。/service/logs?tab=leads 直接打开留言 */
export default function LogsPage(props: PageProps<"/service/logs">) {
  // Next 16：读地址参数要放在 Suspense 里，页面外框才能预渲染
  return (
    <Suspense fallback={<div className="p-6 text-sm text-muted">加载中…</div>}>
      <Logs searchParams={props.searchParams} />
    </Suspense>
  );
}

async function Logs({ searchParams }: { searchParams: PageProps<"/service/logs">["searchParams"] }) {
  const { tab } = await searchParams;
  return <LogsView initialTab={tab === "leads" ? "leads" : "logs"} />;
}
