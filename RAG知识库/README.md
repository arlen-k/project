# 本地 RAG 知识库

| 目录 | 技术 | 说明 |
|---|---|---|
| [`server/`](server/README.md) | Python · LangChain(LCEL) · DeepSeek / OpenAI 兼容大模型 · BGE-M3 · Chroma · BM25 · bge-reranker · FastAPI · pytest | 后端服务，代码在 `server/src/`：多知识库 + 多客服实例 + 混合检索 + 重排序 + 问题改写 + 表格/OCR 解析 + 评估 + 自动化测试 |
| [`web/`](web/README.md) | Next.js 16 · React 19 · Vercel AI SDK 7 · Tailwind 4 | 前端：知识库问答（可切换知识库）+ 智能客服后台（多个客服、问答库、客服记录、设置），客户页面 `/kefu?bot=<id>`，代码在 `web/src/` |
| `scripts/` | PowerShell | 一键启动 / 停止脚本 |

**测试**：后端 `cd server; .venv\Scripts\python.exe -m pytest`；前端 `cd web; npm test`（放行规则）、`npx tsc --noEmit`、`npm run lint`。

## 一键启动

第一次先把 `server/.env.example` 复制为 `server/.env` 并填写 `DEEPSEEK_API_KEY`。

- **启动**：双击 `start.bat`，会打开 "RAG Server :8000" 和 "RAG Web :3000" 两个窗口，就绪后自动打开浏览器 http://localhost:3000
- **停止**：双击 `stop.bat`（或直接关掉两个服务窗口）

已经在运行的服务会自动跳过；首次运行会自动 `npm install`。

**后台要登录**：密码在 `web/.env.local` 的 `ADMIN_PASSWORD`。第一次用 `start.bat` 启动时，如果还没有密码，会自动生成并打印在窗口里。
想改密码就直接改这个文件，改完重启前端。客户页面 `/kefu` 不需要登录，局域网里用 `http://本机IP:3000/kefu` 访问。

不想自动打开浏览器：

```bash
powershell -ExecutionPolicy Bypass -File scripts\start.ps1 -NoBrowser
```

## 手动启动

```bash
# 后端
cd server
.venv\Scripts\python -m uvicorn api:app --app-dir src --port 8000

# 前端（另开一个终端）
cd web
npm run dev
```


## 1. 文档解析：能读的格式更多，读得更准

| | 升级前 | 现在 |
|---|---|---|
| 支持的格式 | 4 种：pdf、docx、txt、md | 14 种：新增 **Excel、CSV、PPT、HTML、图片**（png、jpg、jpeg、bmp、webp）和 `.htm` |
| PDF 表格 | 变成一串散乱的文字 | **还原成表格**，行列关系保留 |
| PDF 页眉页脚 | 每页重复的公司抬头也会被入库 | **自动识别并去掉** |
| 扫描件、图片 | 读不出文字，上传失败 | **自动 OCR 识别**，在本机运行 |
| Word | 只读正文文字 | 保留**标题层级和表格** |
| 编码 | 只按 UTF-8 读取 | 自动识别 UTF-8 和 GBK |

## 2. 切片：按章节切，不再"每 500 字一刀"

- 按标题分节，一条规定不会被拦腰切断。
- 每个片段都带上所在章节，比如【第二章 > 2.2 请假制度】，检索和回答时都能看到上下文。
- 表格太长时按行切开，每一段都保留表头。

## 3. 问题改写：追问能听懂了

"那病假呢？"、"非研发的呢？"这类追问，会先结合上下文改写成完整的问题再检索。网页上会显示改写结果。

## 4. 混合检索：意思和字面两头都抓

- **向量检索**懂意思，比如"电脑进水坏了谁赔"能找到"人为损坏"那一段。
- **关键词检索（BM25）**字面匹配准，适合型号、编号、专有名词，比如"HD-15B"、"StarSea-Guest"。
- 两种各找 10 个候选，再合并。

## 5. 重排序：最相关的排到最前面

用重排模型 bge-reranker-v2-m3 给每个候选打相关度分，取最好的 4 个交给大模型。网页的引用里会显示"相关度 95%"。

## 6. 评估：效果可以量化了

- 新增 24 道测试题和评估脚本 `evaluate.py`。
- 能逐层对比命中率和 MRR（正确资料排得有多靠前），还能让大模型判断回答对不对、有没有编造。
- 本次结果：MRR 从 0.848 提升到 0.977；24 题全部答对，没有编造。
