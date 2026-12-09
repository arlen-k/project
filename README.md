# 项目集合说明

本目录是一个包含多个独立子项目的开发与学习仓库，主要涵盖本地 AI 知识库、纯浏览器端侧 AI 应用，以及电影网站前后端系统。

## 子项目概览

| 子项目 | 类型 | 功能 |
|---|---|---|
| [`RAG知识库/`](RAG知识库/) | Python + Next.js 知识库系统 | 支持多知识库、文档解析与 OCR、结构化切片、混合检索、重排序、流式问答及智能客服 |
| [`LOCAL_AI/`](LOCAL_AI/) | React + WebAssembly + WebGPU 应用 | 在浏览器中运行本地大模型与向量检索，支持文档处理、RAG 和 Electron 桌面端 |
| [`电影网前后端一套/`](电影网前后端一套/) | Flask + Vue 电影站系统 | 包含电影展示端、后台管理端、Python 后端接口、爬虫及自动化部署脚本 |

## RAG 知识库

`RAG知识库/` 是分为前后端的智能问答与客服系统：

- 后端使用 FastAPI、LangChain LCEL、Chroma、BM25 和 BGE-M3。
- 支持 PDF、Word、Excel、CSV、PPT、HTML、文本及图片等资料导入。
- 提供向量检索、关键词检索、问题改写、重排序和流式回答。
- 支持多知识库、多客服实例、问答库、客服记录、留言及后台登录。
- 前端使用 Next.js 16、React 19、Vercel AI SDK 和 Tailwind CSS。

启动入口与详细说明见 [`RAG知识库/README.md`](RAG知识库/README.md)。

## 本地端侧 AI

`LOCAL_AI/` 是面向浏览器的本地 AI 应用：

- 使用 React 19、TypeScript、Vite 和 Tailwind CSS 构建。
- 基于 WebGPU 和 WebLLM 在用户设备上运行量化大模型。
- 使用 Transformers.js、ONNX Runtime Web、Orama 和 IndexedDB 等技术实现嵌入、检索与缓存。
- 支持 Web Worker、文档解析、流式对话、Markdown 和数学公式渲染。
- 可通过 Electron 打包为桌面应用。

启动与环境说明见 [`LOCAL_AI/readme.md`](LOCAL_AI/readme.md)，打包说明见 [`LOCAL_AI/GUIDE.md`](LOCAL_AI/GUIDE.md)。

## 电影网前后端系统

`电影网前后端一套/` 是一个完整的电影网站项目：

- `python-sys/` 提供 Flask 后端、数据库模型、业务接口、模板和爬虫任务。
- `vue-web-sys/` 提供电影数据管理、账号登录和后台可视化界面。
- 包含 Selenium、BeautifulSoup 和 Requests 爬虫脚本。
- 包含数据库脚本、Nginx 配置和前端部署相关工具。

详细说明见 [`电影网前后端一套/README.md`](电影网前后端一套/README.md)。

## 仓库特点

- 覆盖大模型问答、知识库检索、本地端侧推理和传统 Web 全栈开发。
- 服务端与浏览器端方案并存，便于对比云端 API、本地模型和纯前端推理。
- 多个子项目互相独立，可根据实际需求单独运行或二次开发。