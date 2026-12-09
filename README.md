# 有软件开发需求，可以联系作者：935567738@qq.com

#  AI 与全栈应用平台

> 面向知识管理、端侧智能、数据平台与互联网应用场景的工程化项目集合。

本仓库围绕企业实际问题构建了三类核心能力：  
**RAG 知识库问答与智能客服、本地端侧 AI 推理、影视数据平台与自动化工程**。项目覆盖后端服务、前端交互、模型调用、向量检索、数据解析、浏览器推理及桌面端交付，兼顾工程落地与技术探索。

## 核心能力

| 能力域 | 核心能力 | 工程价值 |
|---|---|---|
| 企业知识库 | 多知识库、文档解析、OCR、结构化切片、混合检索、重排序、流式问答 | 将非结构化资料转化为可检索、可引用、可持续更新的知识资产 |
| 智能客服 | 多客服实例、语义问答库、知识库问答、对话记录、留言与人工转接 | 降低重复咨询成本，并支持业务知识的集中治理 |
| 端侧 AI | 浏览器端大模型推理、Web Worker、WebGPU、本地向量检索、离线缓存 | 实现低延迟、隐私友好的浏览器端智能应用 |
| 全栈数据平台 | 前后端分离、后台管理、爬虫采集、数据统计、自动化部署 | 打通数据采集、处理、展示与运维交付链路 |

## 系统架构

```mermaid
flowchart LR
    A["用户与业务端"] --> B["Next.js / React / Vue"]
    B --> C["FastAPI / Flask 服务层"]
    C --> D["文档解析与结构化切片"]
    D --> E["Embedding 与向量化"]
    E --> F["Chroma / BM25 混合检索"]
    F --> G["Reranker 重排序"]
    G --> H["大模型流式回答"]
    H --> I["引用、客服、会话与反馈"]

    J["浏览器端应用"] --> K["Web Worker"]
    K --> L["WebGPU / WebAssembly"]
    L --> M["本地模型与 Orama"]
```

## 项目组成

| 项目 | 技术栈 | 定位与亮点 |
|---|---|---|
| [`RAG知识库/`](RAG知识库/) | Python、FastAPI、LangChain、BGE-M3、Chroma、BM25、Next.js、React | 企业级知识问答系统；支持多知识库、多客服、混合检索、重排序、流式响应及可量化评估 |
| [`LOCAL_AI/`](LOCAL_AI/) | React 19、TypeScript、Vite、WebLLM、Transformers.js、WebGPU、Electron | 浏览器端本地 AI 平台；支持模型加速、离线缓存、文档处理、RAG 与桌面端封装 |
| [`电影网前后端一套/`](电影网前后端一套/) | Python、Flask、Vue、MySQL、Selenium、Nginx | 完整影视数据平台；覆盖展示端、后台管理、接口服务、爬虫采集与自动化部署 |

## 核心亮点

### RAG 检索与知识治理

- 支持 PDF、Word、Excel、CSV、PPT、HTML、文本及图片等多类型资料。
- 自动处理页眉页脚、章节层级、表格结构与扫描件 OCR。
- 采用“向量检索 + BM25 + RRF 融合 + 重排序”的多阶段检索链路。
- 支持追问改写、指定文档检索、低相关度过滤和检索结果来源回溯。
- 提供知识库隔离、后端数据迁移、临时文件保护及自动化测试。
- 基于当前评估集完成检索效果量化：MRR 从 **0.848** 提升至 **0.977**，24 道测试题全部回答正确。

### 智能客服与业务落地

- 支持多个独立客服实例，隔离欢迎语、知识库、问答库与业务记录。
- 问答库命中后直接响应，未命中问题由知识库检索与大模型回答。
- 无可靠答案时提供兜底话术、相似问题推荐和客户留言转人工能力。
- 后台页面与接口采用登录控制；客户侧仅开放必要的聊天与留言接口。

### 浏览器端与桌面端 AI

- 通过 WebGPU 调动设备 GPU，通过 WebAssembly 与 SIMD 提供兼容降级能力。
- 使用 Web Worker 隔离模型加载、文档解析、向量计算与推理任务。
- 模型与数据可通过 Cache API、IndexedDB 和 OPFS 持久化缓存。
- 支持 Markdown、代码高亮、数学公式、流式交互及 Electron 桌面封装。

### 全栈工程能力

- 前后端职责清晰，接口、数据模型、配置与业务逻辑分层管理。
- 支持本地模型与 OpenAI 兼容接口切换，降低供应商绑定风险。
- 提供一键启动脚本、数据库迁移、部署配置和接口文档。
- 多项目采用独立配置与依赖，能够按需启动或二次开发。

## 快速入口

- [`RAG 知识库说明`](RAG知识库/README.md)
- [`RAG 后端说明`](RAG知识库/server/README.md)
- [`RAG 前端说明`](RAG知识库/web/README.md)
- [`本地 AI 使用说明`](LOCAL_AI/readme.md)
- [`本地 AI 打包指南`](LOCAL_AI/GUIDE.md)
- [`电影网站系统说明`](电影网前后端一套/README.md)

## 技术选型

| 层级 | 技术 |
|---|---|
| 前端应用 | Next.js、React、Vue、TypeScript、Vite、Tailwind CSS、Electron |
| 后端服务 | Python、FastAPI、Flask、LangChain、LangChain LCEL |
| 检索与存储 | BGE-M3、Chroma、BM25、RRF、bge-reranker、SQLite、MySQL、IndexedDB、Orama |
| 模型与推理 | DeepSeek、OpenAI 兼容接口、WebLLM、Transformers.js、ONNX Runtime Web |
| 浏览器能力 | WebGPU、WebAssembly、SIMD、Web Worker、Comlink、Cache API、OPFS |
| 工程与部署 | Vite、pytest、Node.js、Selenium、Nginx、Docker Compose |

## 运行方式

### RAG 知识库

```bash
cd RAG知识库/server
.venv\Scripts\python -m uvicorn api:app --app-dir src --port 8000

cd ../web
npm install
npm run dev
```

详细启动、环境变量、模型切换和评估方式请查看 [`RAG知识库/README.md`](RAG知识库/README.md)。

### 本地端侧 AI

```bash
cd LOCAL_AI
pnpm install
pnpm dev
```

### 电影网站系统

后端、前端与爬虫的安装和启动方式请查看 [`电影网前后端一套/README.md`](电影网前后端一套/README.md)。

## 工程规划

- 引入统一可观测性平台，完善调用耗时、检索命中率、拒答率和成本统计。
- 为 RAG 接入更多向量数据库与分布式部署能力。
- 增加端侧模型自动量化、模型分片下载与断点续传。
- 增强权限体系、审计日志、数据脱敏与多租户隔离。
- 建立长期回归评估集，持续优化检索、答案忠实度与业务意图识别。