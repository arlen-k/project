/** 后台登录：密码放在 web/.env.local 的 ADMIN_PASSWORD；登录后 cookie 里存 HMAC(密码)，改密码后旧 cookie 自动失效 */

export const ADMIN_COOKIE = "rag_admin";
export const ADMIN_COOKIE_MAX_AGE = 30 * 24 * 3600; // 30 天

export function adminPassword(): string {
  return (process.env.ADMIN_PASSWORD ?? "").trim();
}

/** 由密码算出的登录凭证（不在 cookie 里存明文密码） */
export async function adminToken(password: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(password), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode("rag-admin-v1"));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 长度相同时逐字比较完，避免按耗时猜出前缀 */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function isAdmin(cookieValue: string | undefined): Promise<boolean> {
  const password = adminPassword();
  if (!password || !cookieValue) return false;
  return safeEqual(cookieValue, await adminToken(password));
}
