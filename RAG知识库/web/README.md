# RAG 知识库前端（Next.js 16 + Vercel AI SDK 7）

```
浏览器 useChat ──/api/chat──> Next.js Route Handler ──/chat/stream (NDJSON)──> Python server(FastAPI)
           <── UI Message Stream (SSE) ──┘   文本 delta + data-sources 引用片段
```

浏览器只访问 Next.js，Python 后端地址只在服务端使用，所以不需要处理 CORS。

| 文件 | 作用 |
|---|---|
| `src/proxy.ts` + `src/lib/access.ts` | 访问控制：后台页面和接口要登录（`ADMIN_PASSWORD`）；客户页面 `/kefu` 和它用的几个接口按"方法 + 路径"放行 |
| `src/app/login/`、`src/app/api/login/` | 登录页和登录接口（cookie 里存密码的 HMAC，改密码后旧 cookie 自动失效） |
| `src/app/(console)/page.tsx` | 知识库问答，只在浏览器渲染 `App`（会话存在 localStorage） |
| `src/components/App.tsx` | 布局：侧栏 + 对话区；当前知识库、会话切换、模型偏好、后端状态轮询 |
| `src/components/Sidebar.tsx` | 会话历史（按日期分组、搜索、重命名、删除）+ 知识库面板（切换 / 新建 / 改名 / 删除知识库，文档列表、上传、删除） |
| `src/components/ChatView.tsx` | 单个会话：`useChat`、自动保存（会话记住自己的知识库）、空状态、跟随滚动 |
| `src/components/Composer.tsx` | 输入框：自动长高、`/` 命令、`@` 指定文档、拖拽/粘贴上传、模型切换、停止 |
| `src/components/MessageList.tsx` | 消息：检索步骤（引用片段，可查看原文）、Markdown 回答、复制、重新生成、耗时 |
| `src/app/(console)/service/**` | 智能客服后台：预览和访问地址、问答库、客服记录和留言、客服设置（含用哪个知识库回答） |
| `src/components/service/BotSwitcher.tsx` | 客服后台右上角的客服实例切换 / 新建 / 改名 / 删除；每个标签页固定管理自己加载时的那个客服 |
| `src/app/kefu/` | 给客户用的客服页面 `/kefu?bot=<客服 id>`（不带参数是默认客服） |
| `src/app/api/chat/route.ts` | 把 `/chat/stream` 的 NDJSON 翻译成 AI SDK 的 UI Message Stream |
| `src/app/api/kbs/[[...path]]/route.ts` | 知识库、文档的接口，原样转发到后端 `/kbs/...` |
| `src/app/api/service/[...path]/route.ts` | 智能客服接口，原样转发到后端 `/service/...` |
| `src/lib/backend.ts` | 上面两个转发共用的 `forward()`：透传方法、请求体、查询串、状态码和必要的响应头 |
| `src/app/api/health/route.ts` | 后端状态（可选模型、检索配置） |
| `src/lib/rag.ts` / `service.ts` | 后端地址、类型；知识库地址（`fileUrl`）；客服接口工具（`api()` 自动带上当前客服） |
| `src/lib/conversations.ts` | 会话的 localStorage 存取（最多保留 50 个） |

输入框快捷操作：`Enter` 发送 · `Shift+Enter` 换行 · `↑` 调出上一个问题 · `Esc` 停止生成 ·
`/new` `/clear` `/upload` `/docs` `/model` 命令 · `@文件名` 只在该文档里检索 · 附件上传后，下一次提问自动只在附件里检索。

## 运行

先在 `../server` 启动后端（端口 8000），然后：

```bash
npm install
npm run dev        # http://localhost:3000
```

- 后台登录密码在 `.env.local` 的 `ADMIN_PASSWORD`（`start.bat` 首次启动时自动生成）；改了要重启前端
- 后端不在 `http://127.0.0.1:8000` 时，在 `.env.local` 里改 `RAG_SERVER_URL`，同时在后端 `.env` 的 `ALLOWED_HOSTS` 里加上这个主机名
- 上传文件上限 100MB（`next.config.ts` 的 `experimental.proxyClientMaxBodySize`；前端在 95MB 时提前拦下）。改了 `next.config.ts` 要重启前端

## 测试

```bash
npm test             # 访问控制规则（node:test，需要 Node 22.18+ / 23.6+，能直接运行 TS）
npx tsc --noEmit     # 类型检查
npm run lint
```
