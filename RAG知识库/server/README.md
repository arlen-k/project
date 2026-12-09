# 本地 RAG 知识库（LangChain + 可切换大模型 + BGE-M3 + Chroma）

```
建库  知识库文件 ──parsers.py 解析(表格/标题/OCR)──> chunking.py 按章节切片 ──BGE-M3──> chroma_db/（每个知识库一个集合）

提问  (追问时)问题改写 ──┬─ 向量检索 Top10 ─┐
                        └─ 关键词 BM25 Top10 ┴─ RRF 融合 ── bge-reranker 重排 ── Top4 ── 大模型(llm.py) ── 流式回答
```

代码都在 `src/`，以下命令都在 `server` 目录下执行。

| 文件 | 作用 |
|---|---|
| `src/config.py` | 配置（模型、切片大小、Top-K、检索开关、数据目录） |
| `src/llm.py` | 大模型配置层：DeepSeek 或任何 OpenAI 兼容接口，业务代码只调 `chat_model()` |
| `src/kb.py` | 多知识库：新建 / 删除知识库（集合 + 原文件目录 + 关键词索引） |
| `src/parsers.py` | 文档解析：各种格式 → 保留标题和表格的 Markdown；扫描件 / 图片 OCR |
| `src/chunking.py` | 结构感知切片：按章节切、表格不拆散、切片带章节路径 |
| `src/store.py` | Embedding 模型 + Chroma 向量库 |
| `src/retrieval.py` | 混合检索（向量 + BM25）+ RRF 融合 + 重排序 |
| `src/ingest.py` | 离线建库 |
| `src/rag_chain.py` | 问题改写 + LCEL 问答链，也可命令行提问 |
| `src/evaluate.py` | 评估：用 `eval/testset.jsonl` 对比各检索配置、给回答打分 |
| `src/api.py` | FastAPI 接口（含流式） |
| `src/service.py` / `service_db.py` / `faq_match.py` | 智能客服：接口 / 数据（SQLite，含表结构迁移）/ 问答库匹配 |
| `src/app.py` | Streamlit 测试界面 |
| `tests/` | 自动化测试（pytest），见下面"测试" |

## 首次使用

1. 复制 `.env.example` 为 `.env`，填入 `DEEPSEEK_API_KEY`（或换成其他大模型，见下面"大模型"）
2. 安装依赖并激活虚拟环境：
   `uv venv --python 3.12 .venv`，`uv pip install --python .venv\Scripts\python.exe -r requirements.txt`，`.venv\Scripts\activate`
   （`requirements.txt` 锁定了直接依赖的版本；要和开发环境完全一致就用 `requirements.lock.txt`）
3. 建库：`python src/ingest.py`（第一次会从 hf-mirror 下载 bge-m3 约 2.3GB；第一次启动服务还会下载重排模型 bge-reranker-v2-m3 约 2.3GB）
4. 三种用法任选：

```bash
python src/rag_chain.py "年假有几天？"   # 命令行
streamlit run src/app.py                  # 网页界面 http://localhost:8501
uvicorn api:app --app-dir src --port 8000 # HTTP 接口，文档见 http://localhost:8000/docs
```

## 接口

完整列表见 `src/api.py`、`src/service.py` 的文件开头，或者启动后看 http://localhost:8000/docs 。知识库 id 不传就是 `default`。

```bash
curl -X POST http://localhost:8000/ask -H "Content-Type: application/json" -d "{\"question\":\"年假有几天\"}"
curl -N -X POST http://localhost:8000/ask/stream -H "Content-Type: application/json" -d "{\"question\":\"年假有几天\"}"
curl -N -X POST http://localhost:8000/chat/stream -H "Content-Type: application/json" -d "{\"question\":\"那五年呢\",\"history\":[{\"role\":\"user\",\"content\":\"三年有几天年假\"}]}"
curl http://localhost:8000/kbs                                        # 知识库列表
curl -X POST http://localhost:8000/kbs -H "Content-Type: application/json" -d "{\"name\":\"产品资料\"}"   # 新建知识库
curl -X POST http://localhost:8000/kbs/default/documents -F "file=@手册.pdf"   # 上传到默认知识库
curl http://localhost:8000/kbs/default/documents                      # 已入库文档列表
curl -X DELETE http://localhost:8000/kbs/default/documents/手册.pdf    # 删除文档（切片 + 原文件）
```

`/chat/stream` 还可以带 `"kb": "知识库 id"`、`"model": "deepseek-reasoner"`（白名单见 `config.LLM_MODELS`）和
`"sources": ["手册.pdf"]`（只在这些文件里检索）。上传时提取不到文字（空文件、OCR 也识别不出）返回 422，不会动已有数据。

`/chat/stream` 是给 `../web`（Next.js）用的，返回 NDJSON，每行一个事件：

```
{"type": "sources", "query": "改写后的问题或 null",
 "sources": [{"kb": "default", "source": "手册.pdf", "page": 0, "section": "第二章 > 2.2 请假制度", "score": 0.93, "text": "..."}]}   先发引用片段
{"type": "delta", "text": "入职"}                                                   再逐段发答案
{"type": "error", "message": "..."}                                                  中途出错
```

其他前端（比如 Vue）直接读纯文本流 `/ask/stream`：

```js
const res = await fetch('http://localhost:8000/ask/stream', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ question }),
})
const reader = res.body.getReader(), dec = new TextDecoder()
for (;;) { const { done, value } = await reader.read(); if (done) break; answer += dec.decode(value, { stream: true }) }
```

## 支持的文件格式

| 格式 | 解析方式 |
|---|---|
| `.pdf` | 文字按行提取，表格还原成 Markdown 表格，自动去掉每页重复的页眉页脚；整页没有文字（扫描件）时自动 OCR |
| `.docx` | 保留标题层级和表格（旧版 `.doc` 请先另存为 `.docx`） |
| `.xlsx` / `.csv` | 每个工作表转成表格；CSV 自动识别 UTF-8 / GBK |
| `.pptx` | 每页一个切片单位，含标题、正文、表格、备注 |
| `.html` / `.htm` | 去掉脚本、导航，保留标题、段落、列表、表格 |
| `.txt` / `.md` | 原样读取，自动识别编码 |
| `.png` `.jpg` `.jpeg` `.bmp` `.webp` | OCR 识别文字（RapidOCR，本地运行） |

看某个文件解析、切片后的样子（不入库）：`python src/ingest.py --preview docs/手册.pdf`

## 多知识库

可以建多个知识库（比如"产品资料""内部制度"），每个知识库的文档、向量、关键词索引互相隔离；
网页侧栏里切换、新建、改名、删除，每个客服实例可以选用不同的知识库。

- 默认知识库 id 是 `default`，沿用原来的 `docs/` 目录和 Chroma 集合 `knowledge`，升级后老数据不用重建
- 其他知识库的原文件在 `kbs/<id>/`，向量在集合 `kb_<id>`，名称和说明在 `data/service.db`
- 命令行：`python src/ingest.py --list-kb` 查看全部；`python src/ingest.py --kb <id>` 导入 `kbs/<id>/` 下的文件
- 默认知识库不能删；有客服在用的知识库要先在客服设置里换掉才能删

## 大模型

业务代码只调 `src/llm.py` 的 `chat_model()`，换模型只改 `.env`（改完重启后端）：

| `LLM_PROVIDER` | 要填的 | 例子 |
|---|---|---|
| `deepseek`（默认） | `DEEPSEEK_API_KEY`，可选 `LLM_MODEL=deepseek-reasoner` | |
| `openai` | `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`，可选 `LLM_MODELS`（前端可切换的模型，逗号分隔） | 通义千问 `https://dashscope.aliyuncs.com/compatible-mode/v1` + `qwen-plus`；本地 Ollama `http://127.0.0.1:11434/v1` + `qwen3:8b` |

`openai` 指任何兼容 OpenAI 接口的服务（通义千问、Kimi、智谱、豆包、硅基流动、vLLM 等）。
追问改写默认用 `deepseek-chat`（DeepSeek）或 `LLM_MODEL`（其他），可以用 `REWRITE_MODEL` 单独指定一个便宜的小模型。
要接不兼容 OpenAI 协议的模型，在 `llm.py` 的 `_PROVIDERS` 里加一个函数即可。

## 检索流程与开关

1. **问题改写**：多轮对话里的追问（"那五年呢"）先结合历史改写成完整问题再检索，前端会显示改写结果
2. **混合检索**：向量检索（懂意思）+ BM25 关键词检索（型号、编号、专有名词准），各取 10 个候选，用 RRF 按排名融合
3. **重排序**：bge-reranker-v2-m3 对候选逐个打相关度（0~1），取前 4 个；前端引用里显示"相关度"

都可以在 `.env` 里调整（改完重启后端）：

```
HYBRID=1              # 混合检索，0 = 只用向量
RERANK=1              # 重排序，0 = 关闭（CPU 上每次提问约多 2 秒，换 GPU 版 torch 后可忽略）
RERANK_MIN_SCORE=0    # 相关度低于它的片段丢掉，默认不过滤（见 config.py 里的说明）
REWRITE=1             # 追问改写，0 = 关闭
CANDIDATES=10         # 每路召回的候选数，越多越全但重排越慢
```

## 小内存服务器：向量和重排改用在线 API

本地的 BGE-M3 和 bge-reranker 加载后后端约占 **4.6GB** 内存，2 核 CPU 上重排一次要十几秒。
服务器只有 2核4G 时，在 `.env` 里加上：

```
MODEL_API_BASE=https://api.siliconflow.cn/v1   # 硅基流动，bge-m3 和 bge-reranker-v2-m3 免费
MODEL_API_KEY=sk-xxx
```

重启后端就切换了：不加载本地模型（也不导入 torch），后端只占约 **250MB** 内存。
模型名还是 `EMBED_MODEL` / `RERANK_MODEL`，默认就是 `BAAI/bge-m3`、`BAAI/bge-reranker-v2-m3`，和本地是同一个模型。
用本地模型对比测过（`evaluate.py`），命中率和 MRR 完全一样。其他兼容 OpenAI 格式的服务（Xinference、vLLM 等）也能用。

- 重排接口临时出错时不影响回答，按融合后的顺序返回（没有相关度分数）
- 向量接口出错时提问会失败，接口返回 503 和原因（比如 key 不对）
- 换了向量模型（和建库时不同）要重建向量库：`python src/ingest.py --reset`；同一个模型从本地换成 API 不用重建
- 建库时文档全文会发给 API 服务商，文档不能出公司时不要用
- `/health` 里的 `retrieval.model_source` 显示当前是 `api` 还是 `local`

## 智能客服

网页左侧菜单的"智能客服 / 问答库 / 客服记录 / 客服设置"，后端代码在 `src/service.py`（接口）、`src/service_db.py`（数据）、
`src/faq_match.py`（问答库匹配），数据存在 `data/service.db`（SQLite，删掉这个文件就清空了客服和知识库列表数据）。
表结构变更写在 `service_db.py` 的 `MIGRATIONS` 里，老数据库启动时自动升级。

可以建多个**客服实例**（比如"售前""售后"，或者给不同客户各一个）：每个有自己的设置（名称、欢迎语、用哪个知识库回答……）、
问答库、对话记录和留言。接口都带 `?bot=<id>`，不带就是默认客服 `default`；客户页面是 `/kefu?bot=<id>`。

客户提问的处理顺序：

1. **问答库**：和标准问题、相似问法比语义相似度（同一个 BGE-M3 模型），≥ 82% 直接回复标准答案，不调用大模型，约 0.3 秒
2. **知识库**：没命中就检索知识库文档，让大模型用客服口吻回答，不暴露文件名，约 3~4 秒
3. **转人工**：资料里也没有，回复兜底话术，推荐相似度 ≥ 70% 的问题，并让客户留下联系方式

客户页面是 `http://localhost:3000/kefu?bot=<id>`（默认客服可以不带参数；没有后台菜单，手机上全屏，可以用 iframe 嵌到官网）。
问答库可以从 Excel / CSV 导入（列：问题、答案、相似问法），模板在问答库页面下载。

**访问控制**（`web/src/proxy.ts`）：后台页面和接口都要先登录，密码是 `web/.env.local` 的 `ADMIN_PASSWORD`。
不登录只能访问客户页面 `/kefu` 和它用到的几个接口，按“方法 + 路径”放行：`GET /api/service/widget`、`POST /api/service/chat/stream`、
`POST /api/service/leads`（只能提交留言，`GET` 留言列表要登录）、`POST /api/service/logs/{id}/feedback`。
后台预览走 `/api/service/chat/preview`，它会多返回命中详情、引用的文件和原始报错，需要登录。
后端（8000）只监听本机，并拒绝带了外站 `Origin` 的请求，所以浏览器只能通过前端访问它。

## 测试

```bash
uv pip install --python .venv\Scripts\python.exe -r requirements-dev.txt   # 第一次装 pytest
.venv\Scripts\python.exe -m pytest                                          # 约 5 秒
```

测试用临时目录和假的向量模型、大模型（`tests/conftest.py`），不联网、不加载本地模型、不会动 `docs/`、`chroma_db/`、`data/` 里的真实数据。
覆盖：文档解析、入库（失败时保留旧数据、分批写入）、多知识库隔离、HTTP 接口（跨站拦截、上传 / 删除、文件被占用）、
多客服隔离、客服对话（问答库命中、中途断开的记录、预览接口）、数据库迁移、大模型配置。改代码后先跑一遍。

## 评估

```bash
python src/evaluate.py            # 对比 4 种检索配置：命中率 Hit@4、MRR、拒答、耗时
python src/evaluate.py --answer   # 再让大模型评判回答是否正确、是否忠于资料
python src/evaluate.py --kb <id> --testset eval/其他.jsonl   # 评估其他知识库
```

测试题在 `eval/testset.jsonl`，一行一题；`evidence` 写文档里能证明答案的原文，`reference` 写参考答案。
换成你自己的文档后，**先补 20~50 道真实问题再调参数**，结果保存在 `eval/results/`。

## 常用调整

- 换推理模型：`.env` 里加 `LLM_MODEL=deepseek-reasoner`；换别家模型见上面"大模型"
- 升级依赖：改 `requirements.txt` 里的版本号，装好后跑一遍 `pytest`，再重新生成 `requirements.lock.txt`
- 重建向量库：`python src/ingest.py --reset`（升级了解析或切片逻辑后需要重建）。后端正在运行时用命令行导入，导入完要重启后端，新内容才会被检索到；通过网页上传不用重启
- 命令行批量导入时，单个文件出错（加密、损坏）只会跳过并在最后列出，不影响其他文件；Office 打开文件时生成的 `~$xxx` 锁文件会自动忽略
- 用 GPU（RTX 5070）加速向量化：
  `uv pip install --python .venv\Scripts\python.exe torch --index-url https://download.pytorch.org/whl/cu128 --reinstall`
  装好后 `src/config.py` 的 `device()` 会自动选 cuda
- 生产环境换 Qdrant：把 `src/store.py` 里的 `Chroma` 换成 `langchain_qdrant.QdrantVectorStore`
