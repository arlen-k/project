import { forward } from "@/lib/backend";

/** 智能客服接口：原样转发到 Python 后端的 /service/*（包括流式对话、文件导入、模板下载；?bot= 选客服实例） */
async function handler(req: Request, ctx: RouteContext<"/api/service/[...path]">) {
  const { path } = await ctx.params;
  return forward(req, `/service/${path.map(encodeURIComponent).join("/")}`);
}

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const DELETE = handler;
