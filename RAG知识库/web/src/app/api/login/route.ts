import { cookies } from "next/headers";
import { ADMIN_COOKIE, ADMIN_COOKIE_MAX_AGE, adminPassword, adminToken, safeEqual } from "@/lib/auth";

/** 后台登录：{ password } → 写入登录 cookie */
export async function POST(req: Request) {
  const password = adminPassword();
  if (!password) {
    return Response.json({ detail: "后台还没设置密码：在 web/.env.local 里填写 ADMIN_PASSWORD 后重启前端" }, { status: 503 });
  }
  const body = (await req.json().catch(() => null)) as { password?: unknown } | null;
  const input = typeof body?.password === "string" ? body.password : "";
  if (!safeEqual(await adminToken(input), await adminToken(password))) {
    await new Promise((r) => setTimeout(r, 800)); // 拖慢暴力猜密码
    return Response.json({ detail: "密码不对" }, { status: 401 });
  }
  (await cookies()).set(ADMIN_COOKIE, await adminToken(password), {
    httpOnly: true,
    sameSite: "lax", // 别的网站发起的跨站 POST 不带这个 cookie，防 CSRF
    secure: new URL(req.url).protocol === "https:",
    path: "/",
    maxAge: ADMIN_COOKIE_MAX_AGE,
  });
  return Response.json({ ok: true });
}

/** 退出登录 */
export async function DELETE() {
  (await cookies()).delete(ADMIN_COOKIE);
  return Response.json({ ok: true });
}
