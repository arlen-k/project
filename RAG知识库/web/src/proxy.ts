import { NextResponse, type NextRequest } from "next/server";
import { isPublic } from "@/lib/access";
import { ADMIN_COOKIE, adminPassword, isAdmin } from "@/lib/auth";

/** 访问控制：客户页面 /kefu 和它用到的几个接口公开（规则见 lib/access.ts），其余都要先登录 */
export async function proxy(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  if (isPublic(req.method, pathname)) return NextResponse.next();
  if (await isAdmin(req.cookies.get(ADMIN_COOKIE)?.value)) return NextResponse.next();

  if (pathname.startsWith("/api/")) {
    const detail = adminPassword() ? "请先登录后台" : "后台还没设置密码：在 web/.env.local 里填写 ADMIN_PASSWORD 后重启前端";
    return NextResponse.json({ detail }, { status: 401 });
  }
  const login = new URL("/login", req.url);
  login.searchParams.set("next", pathname + search);
  return NextResponse.redirect(login);
}

export const config = {
  // 静态资源、开发时的热更新 / 报错浮层不经过这里
  matcher: ["/((?!_next/|__nextjs|favicon\\.ico).*)"],
};
