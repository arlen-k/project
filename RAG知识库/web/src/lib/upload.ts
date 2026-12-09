import { kbApi } from "./rag";

/** 与后端 server/src/parsers.py 的 SUPPORTED 保持一致；图片和扫描版 PDF 会自动 OCR */
export const ACCEPT = [".pdf", ".docx", ".xlsx", ".csv", ".pptx", ".html", ".htm", ".txt", ".md", ".png", ".jpg", ".jpeg", ".bmp", ".webp"];

/**
 * 单个文件的上传上限。前端转发层最多缓存 100MB 的请求体（next.config.ts 的 proxyClientMaxBodySize），
 * 超出的部分会被截掉、后端解析失败，所以上传前先拦下；留 5MB 给表单编码的额外开销
 */
export const MAX_UPLOAD_MB = 95;

export function isSupported(name: string): boolean {
  const lower = name.toLowerCase();
  return ACCEPT.some((ext) => lower.endsWith(ext));
}

/** 后端的报错说明 -> 一句话。FastAPI 的参数校验错误（422）是数组，不能直接显示（会变成 [object Object]） */
function detailText(detail: unknown, status: number): string {
  if (typeof detail === "string" && detail) return detail;
  if (Array.isArray(detail)) {
    const msgs = detail.map((d) => (d && typeof d === "object" && "msg" in d ? String(d.msg) : "")).filter(Boolean);
    if (msgs.length) return msgs.join("；");
  }
  return `上传失败（HTTP ${status}）`;
}

/** 上传一个文件到知识库 kb，返回 {ok, file, chunks, detail} */
export async function uploadFile(kb: string, file: File): Promise<{ ok: boolean; file?: string; chunks?: number; detail?: string }> {
  if (!isSupported(file.name)) return { ok: false, detail: `只支持 ${ACCEPT.join(" / ")}` };
  if (file.size > MAX_UPLOAD_MB * 1024 * 1024) return { ok: false, detail: `文件太大（超过 ${MAX_UPLOAD_MB}MB），请拆分后再上传` };
  const form = new FormData();
  form.append("file", file);
  try {
    const res = await fetch(`${kbApi(kb)}/documents`, { method: "POST", body: form });
    const json = await res.json().catch(() => ({}));
    return res.ok ? { ok: true, file: json.file, chunks: json.chunks } : { ok: false, detail: detailText(json.detail, res.status) };
  } catch {
    return { ok: false, detail: "网络错误" };
  }
}
