import { RAG_SERVER_URL } from "@/lib/rag";

export async function GET() {
  try {
    const res = await fetch(`${RAG_SERVER_URL}/health`, { cache: "no-store" });
    return Response.json(await res.json(), { status: res.status });
  } catch {
    return Response.json({ ok: false }, { status: 502 });
  }
}
