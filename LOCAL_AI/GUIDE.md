# LocalMind 端侧 AI：实现说明

按 [readme.md](readme.md) 里的技术方案搭建的纯浏览器端侧 AI 应用。大模型对话、文本向量化、知识库检索都在浏览器里完成，没有后端服务器，数据不出本机。

## 快速开始

```powershell
pnpm install
pnpm dev          # 开发：http://localhost:5200
pnpm build        # 生产构建，输出到 dist/
pnpm preview      # 本地预览生产构建：http://localhost:4173
pnpm electron:pack  # 打包 Windows 桌面版安装包，输出到 release/（见「桌面版（Windows exe）」）
```

浏览器要求：Chrome / Edge 113+（WebGPU）。没有 WebGPU 的设备会自动切换到 WASM（CPU）推理。

## 三种推理后端

| 后端 | 实现 | 特点 |
|---|---|---|
| **ORT GPU（默认）** | Transformers.js + ONNX Runtime WebGPU | 用显卡推理，兼容性最好；可选 Qwen3 0.6B / 1.7B / 4B、Qwen2.5 0.5B / 1.5B |
| WebLLM（手动选择） | @mlc-ai/web-llm，TVM 编译的 WebGPU 内核 | 模型最多（含 7B/8B），在兼容的显卡上速度最快；但在部分显卡上输出乱码（见下文「已知问题」） |
| CPU | Transformers.js + ONNX Runtime WASM | 没有 WebGPU 时的兜底方案，只适合 0.5B 级小模型 |

**「自动」模式**：有 WebGPU 就用 ORT GPU，没有就用 CPU。WebLLM 只在手动选择时才会用到。

**加载自检**：每次加载模型后，先用 temperature 0 问一个测试问题（“法国首都是哪里”），答不出 Paris 就判定这个后端在本机输出异常，弹出提示并提供一键切换到 ORT GPU。

**刷新后自动加载**：刷新页面会释放显存，模型必须重新载入，这一点浏览器无法避免。应用会记住上次加载成功且自检通过的模型，刷新后自动从本地缓存重新加载（Qwen3-0.6B 约 3–5 秒）。「模型」页可以关掉这个功能。为了避免意外，以下情况不会自动加载：

- 模型没有完整缓存在本地（权重、配置、分词器缺一不可）
- 当前选择的后端与记录的模型不一致
- 另一个标签页已经加载了模型（通过 Web Locks 判断，避免同一块显卡上放两份模型）
- 上次自动加载途中页面或显卡进程崩溃（崩溃保护，这时会顺带清除记录）
- WebLLM 模型在这块显卡上被标记为输出异常

加载失败、手动「卸载」、删除该模型的缓存，都会清除对应的记录。多个标签页之间的设置会自动同步。

**ORT GPU 相比 WebLLM 的代价**：没有 7B/8B 级别的千问 ONNX 模型可选；在 WebLLM 正常工作的显卡上，ORT 通常更慢；Transformers.js 不会跨轮复用 KV 缓存，长对话时每轮的首字延迟会随历史长度增加。

第一次使用：

1. 点「加载 Qwen3-1.7B」，或在右侧「模型」页选其他模型（首次需要下载，之后从缓存秒开）。显卡有 8 GB 以上显存时推荐 Qwen3-4B
2. 在「知识库」页拖入 PDF / Markdown / TXT，自动切分并向量化
3. 回到对话，打开输入框上方的「知识库」开关，回答会附带引用来源

## 主要功能

**引用溯源（Citation Grounding）**：开启知识库后，模型在回答里用 [1]、[2] 标注来源。正文里的编号会渲染成可点击的角标，点击后右侧滑出原文：显示被引用的段落及前后相邻段落，并高亮与回答最匹配的句子（按字符二元组重合度匹配，中英文都适用）。回答下方的来源标签也能打开同一个侧边栏。代码块里的 `arr[1]` 这类写法不会被误当成引用。

**多格式文档**：知识库支持 PDF、Word（.docx，保留标题、列表、表格结构）、Markdown、TXT、HTML 和代码文件。PDF 超过 40 页时自动开最多 4 个 pdf.js 线程按页并行解析，上传时按页显示进度。扫描版 PDF（只有图片、没有文字层）和旧版 .doc 文件会给出明确提示。

**本地语音输入**：输入框右侧的麦克风按钮用 Whisper 在本机把语音转成文字，填进输入框，确认后再发送。默认 whisper-small，显卡 fp16 版本首次下载约 463 MB；中文模式通过简体中文提示，输出带标点的简体字。单次录音最长 60 秒，超过 30 秒时在最安静的位置切段。静音不会被「脑补」成文字。第一次在某台电脑上使用时，浏览器要编译显卡着色器，可能多等几十秒；之后从缓存加载约 1–3 秒。

**内存与上下文管理**：
- 按 token 组装上下文（滑动窗口）：ORT 后端用模型自己的分词器精确计数，WebLLM 用偏保守的估算；检索资料过长时先去掉相关度最低的片段。每条回答下方会显示占用的上下文 token 数，以及省略了多少条早期消息
- 换会话时清除 WebLLM 为上一个会话保留的 KV 缓存
- 显卡设备丢失（显存不足、驱动重置），或显存不足导致的计算失败（`failed to call OrtRun … mapAsync … Invalid Buffer`）时，自动销毁对应 Worker、释放资源，并用中文提示原因和处理办法
- 「系统」页的「释放显存」一次卸载对话、向量和语音三个模型（保留自动加载记录）
- 首次检索时如果向量模型还没加载，对话区会显示它的下载 / 加载进度

**会话管理**：左侧对话列表中，鼠标移到某条对话上会出现铅笔和删除图标。点铅笔或双击标题即可改名，Enter 或点别处保存，Esc 取消；改名不改变列表顺序，生成回答时也可以改。新对话默认用第一句提问作为标题。

## 方案落地对照

| 方案层级 | 方案中的选型 | 本项目实现 | 代码位置 |
|---|---|---|---|
| 1. 硬件与浏览器 API | WebGPU / WASM SIMD+Threads / WebNN | 启动时检测全部能力；WebGPU 不可用时自动降级到 WASM；用 COOP/COEP 开启跨源隔离，让 WASM 多线程可用 | `src/lib/capabilities.ts`、`vite.config.ts`、`public/sw.js` |
| 2. 推理引擎 | web-llm / Transformers.js / onnxruntime-web | 对话有三种后端：web-llm（WebGPU）、Transformers.js（ONNX Runtime WebGPU 或 WASM）；Embedding 用 Transformers.js。三种后端实现同一个 `ChatBackend` 接口，加载后自动自检 | `src/lib/llm/` |
| 3. 存储与并发 | Web Worker + Comlink / Cache API / OPFS / IndexedDB / Orama | 3 个独立 Worker（web-llm、Transformers.js 推理、RAG）；web-llm 模型分片存 Cache API，Transformers.js 的大文件存 OPFS；文档、向量、对话存 IndexedDB；Orama 做向量检索，刷新后从 IndexedDB 重建索引 | `src/workers/`、`src/lib/opfs-cache.ts`、`src/lib/kb.ts` |
| 4. 应用框架 | Vite + React + TS + Tailwind；react-markdown + KaTeX + Shiki | React 19 + Vite 8 + Tailwind 4；流式 Markdown、公式、代码高亮（懒加载并做了去抖） | `src/components/` |
| 5. 进阶（Rust/Emscripten/WGSL） | — | 暂未实现，见文末「后续可扩展」 | — |

## 架构

```
主线程 (React UI)
 ├── useEngine ──► ChatBackend
 │                  ├── WebLLMBackend       ──postMessage──► webllm.worker  (web-llm，WebGPU)
 │                  └── TransformersBackend ──Comlink──────► tjs-llm.worker (Transformers.js，ORT WebGPU / WASM)
 ├── useChat ───► 检索 → 组装 prompt → 流式生成 → IndexedDB 保存对话
 └── kb() ──────── Comlink ──────────────────────────► rag.worker
                                                        ├── Transformers.js feature-extraction（WebGPU / WASM）
                                                        ├── Orama 向量索引（内存）
                                                        └── IndexedDB（文档、分块原文、向量）
```

几个关键设计：

- **主线程只负责 UI**。模型加载、推理、向量计算都在 Worker 里进行，下载几 GB 模型时页面也不会卡。流式输出时 token 先在内存里累积，每帧最多刷新一次 React。
- **切换模型时销毁 web-llm Worker**，确保显存被完整释放。
- **ONNX Runtime 的 wasm 文件随项目一起打包**，不依赖 Transformers.js 默认使用的 jsDelivr CDN，国内网络更稳定，断网也能运行。
- **Transformers.js 的模型存 OPFS，不存 Cache API**。Transformers.js 会把整个模型文件作为单个条目写入缓存，Chromium 的 Cache API 写入几百 MB 的单个条目会报 `Unexpected internal error`，结果每次打开都要重新下载。OPFS（浏览器为每个站点提供的私有磁盘目录）能流式写入 GB 级文件。web-llm 把模型切成约 30 MB 的分片，用 Cache API 没问题。
- **显卡不支持 shader-f16 时**，自动把 `q4f16` 模型换成对应的 `q4f32` 版本。
- **思考模型**（Qwen3、DeepSeek-R1）的 `<think>` 段落单独折叠显示；放回上下文时会去掉，以节省窗口。
- **RAG**：中英文按句子切分，每块约 500 字、相邻块重叠 80 字；multilingual-e5 / bge 会自动加上各自要求的 query / passage 前缀；切换向量模型后，旧文档会被标记为「待重建」，可一键重新向量化。

## 目录结构

```
src/
  App.tsx                  三栏布局：会话列表 / 对话 / 设置面板
  hooks/useEngine.ts       推理后端生命周期（加载、自检、切换、卸载）
  hooks/useChat.ts         会话、RAG 检索、流式生成、持久化
  lib/llm/                 ChatBackend 接口、WebLLM 与 Transformers.js 两种实现、加载自检
  lib/models.ts            三种后端的模型清单、镜像改写、f16 降级
  lib/opfs-cache.ts        Transformers.js 用的 OPFS 模型缓存
  lib/embed-models.ts      向量模型清单
  lib/prompt.ts            prompt 组装（上下文预算截断、思考段落处理）
  lib/chunker.ts           文本切分
  lib/parsers.ts           文件解析（pdf.js 多线程 / mammoth 解析 Word / HTML / 纯文本）
  lib/citations.ts         引用角标转换、引用句提取、原文高亮匹配
  lib/asr.ts               录音（16 kHz 单声道）和语音识别 Worker 的客户端
  lib/autoload.ts          刷新后自动加载的崩溃保护与跨标签页锁
  lib/model-cache.ts       判断模型是否已完整缓存
  lib/kb.ts                RAG Worker 的 Comlink 客户端
  lib/capabilities.ts      WebGPU / WASM / WebNN / 存储能力检测
  workers/                 webllm / tjs-llm / rag / asr 四个 Worker
  components/              ChatView、MessageItem、Markdown、CodeBlock、CitationDrawer、三个设置面板
public/sw.js               Service Worker：离线缓存应用外壳 + 补充 COOP/COEP 响应头（桌面版不用）
vite.config.ts             跨源隔离响应头、pdf.js CMap 托管、Worker ES 格式
electron/main.js           桌面版主进程：app:// 协议托管 dist、安全响应头、权限、单实例
electron-builder.yml       桌面版打包配置（NSIS 安装包、图标、安全开关）
build/                     桌面版图标 icon.png、安装程序脚本 installer.nsh
scripts/electron-*.mjs     桌面版开发 / 整理文件 / 打包脚本；make-icon.mjs 生成图标
```

## 部署

`pnpm build` 后把 `dist/` 放到任意静态服务器即可。建议在服务器上配置下面两个响应头，开启 WASM 多线程：

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: credentialless
```

如果托管平台不能配置响应头（例如 GitHub Pages），`public/sw.js` 会在首次访问后自动补上这两个响应头，并刷新一次页面。

## 桌面版（Windows exe）

用 Electron 把同一份前端打包成 Windows 程序。网页版的代码和用法不变，桌面版只是多了一个外壳。

```powershell
pnpm electron:pack              # 生成安装包 release/LocalMind-Setup-<版本>.exe（约 118 MB）
pnpm electron:pack --portable   # 生成免安装的单文件 exe（每次启动都要先解压，打开慢一些）
pnpm electron:pack --dir        # 只生成 release/win-unpacked/，直接运行里面的 LocalMind.exe（调试用，最快）
pnpm electron:dev               # 开发：Electron 窗口加载 Vite 开发服务器，改代码热更新（关窗口时一并关掉它启动的 Vite）
pnpm electron:preview           # 构建后直接用 Electron 运行，不打安装包（--skip-build 跳过构建）
pnpm electron:icon              # 修改 scripts/make-icon.mjs 里的图案后重新生成 build/icon.png
```

**安装和使用**
- 安装包是中文界面，装在当前用户目录下（`%LOCALAPPDATA%\Programs\LocalMind`），不需要管理员权限，会创建桌面和开始菜单快捷方式
- 安装包里不含模型：第一次使用时从网上下载，之后离线可用。模型缓存、对话记录、知识库存在 `%LOCALAPPDATA%\LocalMind\Session`（不放在会随账号漫游同步的 `%APPDATA%`）。卸载时保留这些数据，重装后不用重新下载
- 对方电脑要求：Windows 10/11 64 位；有支持 WebGPU 的显卡才能用显卡推理（跑 1.7B 建议 4 GB 以上显存），否则自动改用 CPU，速度慢很多
- 没有代码签名证书，别人第一次运行时 Windows 会提示「已保护你的电脑 / 未知发布者」，点「更多信息 → 仍要运行」即可。正式对外分发建议购买代码签名证书，在打包时用 `CSC_LINK` / `CSC_KEY_PASSWORD` 环境变量提供
- 只能同时运行一个窗口：再次打开时会切换到已经打开的窗口（两个窗口各加载一份模型容易把显存占满）
- 快捷键：F5 / Ctrl+R 刷新，F12 开发者工具（排查问题用），Ctrl+= / Ctrl+- / Ctrl+0 缩放；右键菜单提供剪切 / 复制 / 粘贴 / 全选，链接可以「在浏览器中打开」
- 页面崩溃（比如内存不足）或卡死时会弹窗，可以重新加载或退出，对话记录和已下载的模型不受影响
- `electron:dev` 和 `electron:preview` 未打包运行时分别叫「LocalMind Dev」「LocalMind Preview」，数据目录和单实例锁与安装版分开，安装版开着也能调试（模型需要在各自的数据目录里下载一次）

**实现要点**（`electron/main.js`）
- 用自定义协议 `app://localmind/` 托管 `dist`，每个响应都带 COOP / COEP（跨源隔离，WASM 多线程需要）、内容安全策略和正确的 MIME 类型。不用 `file://`，因为 `file://` 页面无法开启跨源隔离
- **不要修改协议名、主机名 `localmind` 和产品名 `LocalMind`**：浏览器存储按来源（origin）隔离，存储目录按产品名区分，改了之后用户已下载的模型和对话记录都会「丢失」
- 安全：页面里不能使用 Node.js（沙箱 + 上下文隔离，没有 preload）；主窗口只能停留在本应用页面，外部链接用系统浏览器打开（只放行 http/https）；只允许麦克风、剪贴板写入和持久化存储三种权限，摄像头、定位、通知等一律拒绝；内容安全策略禁止外来脚本（`script-src` 里的 `blob:` 是 ONNX Runtime 加载显卡模块必需的）；打包时打开了 Electron 的安全开关（禁止当作 Node.js 运行、只从 app.asar 加载并校验完整性等）
- `scripts/electron-stage.mjs` 把 `main.js`、`dist/`、图标和一个没有依赖的 `package.json` 整理到 `.electron-app/`，electron-builder 只打包这个目录

**打包时踩过的坑**
- electron-builder 会顺着 `pnpm-lock.yaml` 找到项目根目录，把前端依赖整个塞进 `app.asar`（实测 271 MB）。这些依赖已经被 Vite 打包进 `dist`，所以在 `electron-builder.yml` 的 `files` 里显式排除了 `node_modules`，现在 `app.asar` 是 53 MB
- electron-builder 26.18 声明依赖 `@electron/get ^3.0.0`，实际用到了 3.1.0 才有的接口，pnpm 解析成 3.0.0 时会报 `Cannot read properties of undefined (reading 'ReadWrite')`。`pnpm-workspace.yaml` 里用 `overrides` 固定为 3.1.0
- 打包需要从 GitHub 下载 Electron、NSIS 等工具。桌面版脚本默认使用 npmmirror 镜像（`scripts/electron-common.mjs`；pnpm 11 不再读取 `.npmrc` 里的 `electron_mirror`，必须用环境变量）；设置了 `ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR` 环境变量时以环境变量为准。Electron 45 没有安装脚本，第一次运行 `electron:dev` / `electron:preview` 时才下载可执行文件，同样走镜像
- 打包后的程序忽略开发用的环境变量 `LOCALMIND_DEV_URL`，开发模式也只接受本机地址，防止被环境变量指向别的网站
- 旧版 winCodeSign 工具包里有 macOS 符号链接，非管理员账号解压会失败，配置里改用了新版（`toolsets.winCodeSign: "1.1.0"`）
- Electron 和 electron-builder 都固定了精确版本（45.3.2 / 26.18.1），升级前先用 `--dir` 打包测一遍

**在打包后的 LocalMind.exe 上实测通过**（RTX 5070）：跨源隔离已开启；WebGPU 识别为 nvidia / blackwell 且支持 shader-f16；OPFS、IndexedDB、Cache API、Web Locks 可用；Qwen3-0.6B 从 Hugging Face 下载后在 ORT GPU 上加载并通过自检，对话约 125 tok/s、首字 0.07 秒；上传 PDF 能解析并完成向量化；麦克风权限放行、摄像头 / 定位 / 通知被拒绝；持久化存储和复制按钮正常；页面无法打开本地文件；第二次启动会退出并保留第一个窗口。未实测：安装包的安装 / 卸载流程、真实麦克风录音、其他电脑（没有独立显卡、Windows 10）。

## 国内网络

模型默认从 `huggingface.co` 下载。下载慢或失败时，可以在「模型」页把下载源切换为 `hf-mirror.com`。注意：web-llm 的模型运行库（`.wasm`）托管在 `raw.githubusercontent.com`，这个地址没有走镜像。

2026-11-26 实测：在本机网络下，`hf-mirror.com` 对模型文件的请求一律返回 308，跳转回 `huggingface.co`，而且跳转响应没有 CORS 头，浏览器里的下载因此失败（网页版和桌面版都一样，与来源无关）。遇到这种情况请改回官方源。在中国大陆直连的网络下镜像可能正常，未验证。

## 已验证

- `tsc -b` 类型检查和 `vite build` 构建都能通过
- 测试环境：RTX 5070（驱动 610.88）+ Claude 桌面版内置浏览器（Chromium 156）
- ORT GPU 后端（Qwen3-0.6B）：自检通过，约 100–125 tok/s，首字 0.1–0.4 秒；刷新后从 OPFS 缓存加载只要 2.4 秒；深度思考模式能正确显示思考过程；知识库问答能检索到正确片段并带引用作答
- ORT GPU 后端（Qwen3-4B，用户在 Chrome 中实测）：约 74–77 tok/s，首字 1.7–2.5 秒；由 3 个文件组成的权重能正确加载
- 刷新后自动加载：有记录时自动加载；点「卸载」或关闭开关后不再自动加载
- 引用溯源：[1] 和【1】都会渲染成角标，代码里的 arr[1] 不受影响；侧边栏能正确读取原文并只高亮相关句子（标题行不高亮）
- Word：表格转成「单元格 | 单元格」，列表转成「- 项目」；旧版 .doc 给出提示
- PDF：14 页、1 MB 的论文，单线程和多线程抽取的文字完全一致（82,817 字）；这份小文档强制 4 线程反而更慢（741 ms 对 558 ms），所以只对 40 页以上的文档启用
- 语音（whisper-small，WebGPU fp16）：英文样例逐字正确；中文样例输出带标点的简体字（例如「重点想谈三个问题。首先就是这一轮全球金融动荡的表现。」），5 秒语音约 1 秒识别完；静音返回空
- 独立代码审查（只读）提出的 32 个问题已全部处理，包括：[1][2] 相邻引用只识别第一个、句末标点后的引用对应错句子、WebLLM 上下文窗口以加载时为准、生成中卸载 / 释放显存 / 删除会话导致界面卡在「生成中」、Word 脚注重复和软换行粘连、语音按钮连点导致麦克风关不掉等
- 未验证：真实麦克风录音（测试用的内置浏览器没有麦克风，只验证了「没有找到麦克风设备」的提示）；扫描版 PDF 的检测；PDF 多线程在大文档上的实际加速

## 模型文件存在哪里

模型文件存在浏览器为本站分配的私有存储里，按「网址 + 端口」隔离，不是可以直接打开的普通文件。以 Windows 上的 Chrome 为例（`<配置>` 通常是 `Default` 或 `Profile 1`）：

| 内容 | 浏览器存储 | 磁盘位置 |
|---|---|---|
| WebLLM 模型（MLC 格式） | Cache API | `%LOCALAPPDATA%\Google\Chrome\User Data\<配置>\Service Worker\CacheStorage` |
| ORT GPU / CPU 模型、向量模型（ONNX 格式） | OPFS | `%LOCALAPPDATA%\Google\Chrome\User Data\<配置>\File System` |
| 聊天记录、知识库 | IndexedDB | 同一个配置目录下 |

桌面版的这些数据都在 `%LOCALAPPDATA%\LocalMind\Session` 下，与浏览器里的网页版互不共享（模型需要在桌面版里重新下载一次）。

查看或删除的方法：在应用的「系统」页查看；打开 DevTools → Application → Storage；或者打开 `chrome://settings/content/all` 搜索 `localhost`。不要直接在磁盘上删除这些目录里的文件，否则 Chrome 的存储索引会损坏。
- WebLLM 后端：自检能识别出乱码，并提示一键切换到 ORT GPU

## 已知问题：Claude 桌面版内置浏览器的 OPFS 文件会丢失

在 Claude 桌面版的内置浏览器里测试时，OPFS 里的模型文件多次整体消失：目录变空，但「已用空间」没有减少（数据还在磁盘上，只是索引丢了）。localStorage 和 IndexedDB 不受影响。代码里所有删除都通过 `removeEntry`，会同时释放空间，不会出现这种「文件没了、空间还占着」的情况，所以判断是内置浏览器在进程重启时回滚了文件系统索引。用户自己的 Chrome 里没有发现这个问题（`File System` 目录大小和已下载的模型一致）。如果在 Chrome 里也遇到模型反复重新下载，请到「系统」页查看「已用空间」是否远大于模型文件总和。

## 常见问题：回答时报 `failed to call OrtRun()… mapAsync… Invalid Buffer`

这是显卡计算失败，几乎都是显存不足：显存分配失败之后，ONNX Runtime 读取结果时才报出来，所以错误信息里看不到 "out of memory"。实测出错时 12 GB 显存已用掉约 10.5 GB。浏览器里的每个标签页都会各自加载一份模型，对话模型、向量模型（约 0.6 GB）和语音模型（约 0.5 GB）也会同时占用显存。

现在应用会识别这类错误，自动卸载出错的模型并给出中文提示。处理办法：

1. 关闭其他打开了 LocalMind 的标签页，或者其他占显存的程序（游戏、视频剪辑、其他 AI 工具）
2. 在「系统」页点「释放显存」，再重新加载模型
3. 仍然出错时，换更小的模型（Qwen3-4B → Qwen3-1.7B），或者调小上下文窗口；关闭「深度思考」也能缩短生成长度
4. 在命令行运行 `nvidia-smi` 可以查看显存实际用量

## 已知问题：WebLLM 在 RTX 5070 上输出乱码

- 现象：所有测试过的模型（Qwen3-0.6B 的 q4f16 和 q4f32 版本、Qwen2.5-0.5B、Qwen3-4B）都输出乱码，例如从 7 一直数到 212、重复标点，temperature=0 也一样。内置浏览器（Chromium 156）和正式版 Chrome 都能复现。
- 已排除：采样参数、prompt 写法、半精度（q4f32 一样）、GPU 的 subgroups 特性（屏蔽后一样）。web-llm 默认的 `base` 库本身不含 subgroup 指令，所以屏蔽它没有效果是预期内的。
- web-llm 的两套库都不行：默认的 `v0_2_87/base`（用 shared memory 做归约）是乱码；改用 `v0_2_87/sg32`（用 subgroup shuffle 做归约，本机 subgroup size 正好是 32）更糟，从第一个 token 就是随机字符。所以没法在代码里通过换库修好。
- 对照组：同一块显卡、同一个浏览器上，Transformers.js（ONNX Runtime WebGPU）跑同尺寸的千问 q4f16，回答完全正常。
- 结论：问题在 web-llm（TVM 编译的 WebGPU 内核）与这块显卡/驱动的组合上，不在本项目代码中。目前的应对方式是加载自检，加上 ORT GPU 后端兜底。
- 最可能的根因（检索资料推断，未证实）：Blackwell 显卡在 R610 驱动上的着色器编译 bug。NVIDIA 在 R615 分支（Windows 616.92 及以后）修复了“Blackwell 上嵌套分支重汇合失败”导致的计算错误，但修复说明只提到 CUDA，是否覆盖 Chrome 的 D3D12 路径还没证实。
- 建议：把 NVIDIA 驱动从 610.88 升级到最新版（当前最新为 621.40），再在「模型」页手动选 WebLLM 加载一次，看自检能否通过。通过的话可以一直手动选 WebLLM，以获得更多模型和更快速度；「自动」模式仍然使用 ORT GPU。
- 另外需要留意：有报告说 Blackwell 显卡上 ONNX Runtime WebGPU 跑 q4/q8 量化模型也可能静默算错（transformers.js issue #1728，那个案例是向量模型）。在本机实测，Qwen3 q4f16 在 ORT GPU 上的回答是正确的，加载自检也会兜底。

## 后续可扩展（方案第 5 层与可选项）

- **Rust + wasm-pack**：用 Rust 重写 `chunker.ts` 的文本切分 / 分词逻辑，编译成 wasm 后放进 RAG Worker
- **WGSL**：手写 Compute Shader，做自定义算子或向量相似度批量计算
- **Vercel AI SDK**：web-llm 本身就兼容 OpenAI 接口，可以封装成自定义 Provider，接入 `useChat`
- **打包成 Chrome 扩展（MV3）或 Tauri 桌面应用**：web-llm 自带 `ExtensionServiceWorkerMLCEngine`，可以直接用
