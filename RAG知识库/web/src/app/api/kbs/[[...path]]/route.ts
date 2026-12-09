import { forward } from "@/lib/backend";

/**
 * 知识库接口：原样转发到 Python 后端的 /kbs/*
 *   /api/kbs                                 知识库列表 / 新建
 *   /api/kbs/{kb}                            改名称、说明 / 删除
 *   /api/kbs/{kb}/documents                  文档列表 / 上传
 *   /api/kbs/{kb}/documents/{name}/file      原文件（PDF、图片、文本在浏览器里打开，Office 文件会下载）
 *   /api/kbs/{kb}/documents/{name}           删除文档
 */
async function handler(req: Request, ctx: RouteContext<"/api/kbs/[[...path]]">) {
  const { path = [] } = await ctx.params;
  const target = ["/kbs", ...path.map(encodeURIComponent)].join("/");
  const res = await forward(req, target);
  // 原文件是在新标签页里直接打开的：出错时显示一句文字，而不是一段 JSON
  if (!res.ok && target.endsWith("/file")) {
    const { detail } = await res.json().catch(() => ({ detail: `打开失败（${res.status}）` }));
    return new Response(String(detail), { status: res.status, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  return res;
}

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const DELETE = handler;
