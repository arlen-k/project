"""大模型：按 .env 的 LLM_PROVIDER 创建聊天模型，业务代码只调用 chat_model()，不直接依赖某一家。

- deepseek（默认）：DEEPSEEK_API_KEY（可选 DEEPSEEK_API_BASE）
- openai：任何 OpenAI 兼容接口，填 LLM_BASE_URL、LLM_API_KEY、LLM_MODEL，例如
    通义千问   LLM_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1   LLM_MODEL=qwen-plus
    Kimi       LLM_BASE_URL=https://api.moonshot.cn/v1                         LLM_MODEL=kimi-k2-turbo-preview
    本地 Ollama LLM_BASE_URL=http://127.0.0.1:11434/v1                         LLM_MODEL=qwen3:8b（LLM_API_KEY 可不填）
要接入其他协议（不兼容 OpenAI 的），在 _PROVIDERS 里加一个函数 (model, temperature) -> 聊天模型 即可。
"""
import os

from langchain_core.language_models import BaseChatModel

import config


def _deepseek(model: str, temperature: float) -> BaseChatModel:
    from langchain_deepseek import ChatDeepSeek

    return ChatDeepSeek(model=model, temperature=temperature)


def _openai(model: str, temperature: float) -> BaseChatModel:
    from langchain_openai import ChatOpenAI

    # 本地 Ollama / vLLM 一般不校验 key，但客户端要求必须有值
    return ChatOpenAI(model=model, base_url=config.LLM_BASE_URL, api_key=config.LLM_API_KEY or "not-needed",
                      temperature=temperature)


_PROVIDERS = {"deepseek": _deepseek, "openai": _openai}


def require_key() -> None:
    """配置不完整时抛 RuntimeError（API 会转成 503 和这句说明）。"""
    if config.LLM_PROVIDER not in _PROVIDERS:
        raise RuntimeError(f"LLM_PROVIDER={config.LLM_PROVIDER} 不支持，可选：{', '.join(_PROVIDERS)}")
    if config.LLM_PROVIDER == "deepseek":
        if not os.getenv("DEEPSEEK_API_KEY"):
            raise RuntimeError("未设置 DEEPSEEK_API_KEY，请在 server/.env 中填写")
    else:
        if not config.LLM_BASE_URL or not config.LLM_MODEL:
            raise RuntimeError("LLM_PROVIDER=openai 时要在 server/.env 中填写 LLM_BASE_URL 和 LLM_MODEL")


def chat_model(model: str | None = None, *, temperature: float = 0.0) -> BaseChatModel:
    """不设输出长度上限：推理 / 思考模型的上限里包含思维链，设小了会还没开始回答就被截断（回答为空）。
    回答长度靠提示词控制（"一般不超过 200 字"）。"""
    require_key()
    return _PROVIDERS[config.LLM_PROVIDER](model or config.LLM_MODEL, temperature)
