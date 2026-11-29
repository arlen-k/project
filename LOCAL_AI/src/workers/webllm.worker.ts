/// <reference lib="webworker" />
// WebLLM 推理 Worker：模型下载、WebGPU 初始化、token 生成全部在这个后台线程里完成。
// WebLLM 自带一套基于 postMessage 的 RPC 协议（和 OpenAI SDK 接口一致），主线程用
// CreateWebWorkerMLCEngine 连接即可。
import { WebWorkerMLCEngineHandler } from '@mlc-ai/web-llm'

const handler = new WebWorkerMLCEngineHandler()
self.onmessage = (msg: MessageEvent) => handler.onmessage(msg)
