"""大模型配置层：按 LLM_PROVIDER 创建模型、配置不全时给出明确报错、改写模型的默认值、输出编码。"""
import os
import subprocess
import sys
from pathlib import Path

import pytest

import config
import llm

SRC = Path(__file__).resolve().parent.parent / "src"


def run_python(code: str, **env) -> subprocess.CompletedProcess:
    """在全新的进程里运行（config 在导入时读环境变量，要换配置只能重新导入）。"""
    full = {**os.environ, "RAG_HOME": os.environ["RAG_HOME"], **env}
    full.pop("PYTHONUTF8", None)
    return subprocess.run([sys.executable, "-c", code], cwd=SRC, env=full, capture_output=True, timeout=120)


def test_default_provider_is_deepseek():
    m = llm.chat_model()
    assert type(m).__name__ == "ChatDeepSeek" and m.model_name == "deepseek-chat"
    assert m.max_tokens is None  # 不限制输出长度：推理模型的上限里包含思维链


def test_openai_compatible_provider(monkeypatch):
    monkeypatch.setattr(config, "LLM_PROVIDER", "openai")
    monkeypatch.setattr(config, "LLM_BASE_URL", "http://127.0.0.1:11434/v1")
    monkeypatch.setattr(config, "LLM_API_KEY", "")
    monkeypatch.setattr(config, "LLM_MODEL", "qwen3:8b")
    m = llm.chat_model(temperature=0.3)
    assert type(m).__name__ == "ChatOpenAI"
    assert m.model_name == "qwen3:8b" and m.openai_api_base == "http://127.0.0.1:11434/v1" and m.temperature == 0.3
    payload = m._get_request_payload([("human", "hi")])
    assert "max_tokens" not in payload and "max_completion_tokens" not in payload


def test_openai_provider_requires_base_url(monkeypatch):
    monkeypatch.setattr(config, "LLM_PROVIDER", "openai")
    monkeypatch.setattr(config, "LLM_BASE_URL", "")
    with pytest.raises(RuntimeError, match="LLM_BASE_URL"):
        llm.chat_model()


def test_unknown_provider(monkeypatch):
    monkeypatch.setattr(config, "LLM_PROVIDER", "foo")
    with pytest.raises(RuntimeError, match="不支持"):
        llm.chat_model()


def test_deepseek_requires_key(monkeypatch):
    monkeypatch.delenv("DEEPSEEK_API_KEY")
    with pytest.raises(RuntimeError, match="DEEPSEEK_API_KEY"):
        llm.chat_model()


def test_model_whitelist_defaults():
    assert config.LLM_MODELS == ["deepseek-chat", "deepseek-reasoner"]


@pytest.mark.parametrize("llm_model, rewrite, expected", [
    ("deepseek-chat", "", "deepseek-chat"),
    ("deepseek-reasoner", "", "deepseek-chat"),                 # 推理模型改写太慢太贵，换成 chat
    ("deepseek-ai/DeepSeek-V3", "", "deepseek-ai/DeepSeek-V3"),  # 走兼容接口的模型名：跟着 LLM_MODEL
    ("deepseek-reasoner", "my-small-model", "my-small-model"),  # 单独指定的优先
])
def test_rewrite_model_default(llm_model, rewrite, expected):
    r = run_python("import config; print(config.REWRITE_MODEL)", LLM_MODEL=llm_model, REWRITE_MODEL=rewrite)
    assert r.returncode == 0, r.stderr.decode(errors="replace")
    assert r.stdout.decode().strip() == expected


def test_stdout_never_crashes_on_unencodable_chars():
    # 输出被重定向、编码又是 ascii / gbk 这类窄编码时，打印 ✓ 不能让程序崩溃（pytest 自己的输出捕获测不出来，所以开子进程）
    r = run_python("import config; print('✓ 完成 •')", PYTHONIOENCODING="ascii")
    assert r.returncode == 0, r.stderr.decode(errors="replace")
    r = run_python("print('✓ 完成 •')", PYTHONIOENCODING="ascii")
    assert r.returncode != 0  # 对照：不导入 config 时确实会崩，说明上面测到了 config 的处理
