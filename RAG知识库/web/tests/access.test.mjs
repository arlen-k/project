// 后台访问控制规则的测试：node --test tests/（需要 Node 22.18+ / 23.6+，原生支持直接 import .ts）
import assert from "node:assert/strict";
import { test } from "node:test";
import { isPublic } from "../src/lib/access.ts";

const allow = (method, path) => assert.equal(isPublic(method, path), true, `${method} ${path} 应该不用登录`);
const deny = (method, path) => assert.equal(isPublic(method, path), false, `${method} ${path} 应该要登录`);

test("客户页面和登录页不用登录", () => {
  allow("GET", "/kefu");
  allow("GET", "/kefu/");
  allow("HEAD", "/kefu");
  allow("GET", "/login");
  allow("POST", "/api/login");
  allow("DELETE", "/api/login");
});

test("客户页面用到的 4 个接口不用登录", () => {
  allow("GET", "/api/service/widget");
  allow("POST", "/api/service/chat/stream");
  allow("POST", "/api/service/leads");
  allow("POST", "/api/service/logs/123/feedback");
});

test("带 ?bot= 等查询串不影响判断", () => {
  allow("GET", "/kefu?bot=1a2b3c4d");
  allow("GET", "/api/service/widget?bot=1a2b3c4d");
  allow("POST", "/api/service/chat/stream?bot=1a2b3c4d");
  allow("POST", "/api/service/leads?bot=1a2b3c4d");
  allow("POST", "/api/service/logs/7/feedback?bot=1a2b3c4d");
  deny("GET", "/api/service/leads?bot=1a2b3c4d");
  deny("GET", "/api/service/settings?bot=1a2b3c4d");
  // 查询串里写公开路径也骗不过去
  deny("GET", "/api/service/settings?x=/api/service/widget");
  deny("GET", "/api/kbs#/kefu");
});

test("后台接口要登录", () => {
  deny("GET", "/api/service/leads");
  deny("PUT", "/api/service/leads/1");
  deny("GET", "/api/service/logs");
  deny("GET", "/api/service/stats");
  deny("GET", "/api/service/settings");
  deny("PUT", "/api/service/settings");
  deny("POST", "/api/service/chat/preview");
  deny("GET", "/api/service/faq");
  deny("POST", "/api/service/faq/import");
  deny("GET", "/api/service/bots");
  deny("POST", "/api/service/bots");
  deny("DELETE", "/api/service/bots/1a2b3c4d");
  deny("GET", "/api/kbs");
  deny("POST", "/api/kbs");
  deny("DELETE", "/api/kbs/1a2b3c4d");
  deny("GET", "/api/kbs/default/documents");
  deny("POST", "/api/kbs/default/documents");
  deny("GET", "/api/kbs/default/documents/a.pdf/file");
  deny("DELETE", "/api/kbs/default/documents/a.pdf");
  deny("POST", "/api/chat");
  deny("GET", "/api/health");
});

test("后台页面要登录", () => {
  deny("GET", "/");
  deny("GET", "/service");
  deny("GET", "/service/faq");
  deny("GET", "/service/logs?tab=leads");
  deny("GET", "/service/settings");
});

test("方法不对不放行", () => {
  deny("GET", "/api/service/chat/stream");
  deny("POST", "/kefu");
  deny("PUT", "/api/service/leads");
  deny("DELETE", "/api/service/leads");
  deny("GET", "/api/service/logs/1/feedback");
  deny("POST", "/api/service/widget");
  deny("GET", "/api/login");
});

test("相近但不同的路径不放行", () => {
  deny("GET", "/kefu/admin");
  deny("GET", "/kefux");
  deny("GET", "/api/service/widget/extra");
  deny("POST", "/api/service/logs/abc/feedback");
  deny("POST", "/api/service/logs/1/feedback/extra");
  deny("POST", "/api/service/chat/stream/extra");
});

test("方法大小写不敏感", () => {
  allow("get", "/kefu");
  allow("post", "/api/service/leads");
});
