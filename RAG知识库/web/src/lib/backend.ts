/** 服务端转发工具（只在 app/api 里用）：浏览器不直连 Python 后端，都经这里转发 */
import { RAG_SERVER_URL } from "./rag";

export const BACKEND_DOWN = "连不上 Python 后端，请先启动 server";

/**
 * 后端响应里要带回给浏览器的头。
 * content-security-policy：上传的网页原文带 sandbox，打开时里面的脚本不能执行；x-content-type-options 防止浏览器猜类型。
 */
const PASS_HEADERS = [
  "content-type",
  "content-disposition",
  "content-length",
  "last-modified",
  "etag",
  "content-security-policy",
  "x-content-type-options",
];

/**
 * 把请求原样转发到 Python 后端的 path（以 / 开头、已编码，不含查询串；查询串沿用原请求的）。
 * - 透传方法、请求体、content-type；浏览器断开时（req.signal）一起取消后端请求
 * - 后端未捕获的异常返回的是纯文本（"Internal Server Error"），统一包成 {detail}，前端按 JSON 读错误说明
 * - 流式回答（客服对话）不能被压缩或缓冲，否则会憋到最后一次性出来
 */
export async function forward(req: Request, path: string): Promise<Response> {
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  let res: Response;
  try {
    res = await fetch(`${RAG_SERVER_URL}${path}${new URL(req.url).search}`, {
      method: req.method,
      headers: hasBody ? { "content-type": req.headers.get("content-type") ?? "application/json" } : undefined,
      body: hasBody ? await req.arrayBuffer() : undefined,
      signal: req.signal,
      cache: "no-store",
    });
  } catch {
    return Response.json({ detail: BACKEND_DOWN }, { status: 502 });
  }

  if (!res.ok && !(res.headers.get("content-type") ?? "").includes("application/json")) {
    const text = await res.text().catch(() => "");
    return Response.json({ detail: text.trim().slice(0, 300) || `后端出错（${res.status}）` }, { status: res.status });
  }

  const headers = new Headers();
  for (const h of PASS_HEADERS) {
    const v = res.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set("cache-control", "no-cache, no-transform");
  headers.set("x-accel-buffering", "no");
  return new Response(res.body, { status: res.status, headers });
}
