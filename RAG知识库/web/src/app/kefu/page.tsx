import { ServiceChat } from "@/components/service/ServiceChat";

/** 给客户用的客服页面：没有后台菜单；手机上全屏，电脑上居中显示成一个对话窗口。可以直接发链接或用 iframe 嵌到官网 */
export default function KefuPage() {
  return (
    <div className="flex h-full items-center justify-center sm:bg-sidebar sm:p-6">
      <ServiceChat className="h-full w-full sm:h-[min(760px,100%)] sm:max-w-md sm:rounded-2xl sm:border sm:border-border sm:shadow-xl" />
    </div>
  );
}
