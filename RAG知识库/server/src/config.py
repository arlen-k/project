"""全局配置：从 .env 读取，所有模块共用。"""
import os
import sys
from pathlib import Path

from dotenv import load_dotenv

# 输出被重定向到文件 / 管道时，Windows 默认用 GBK 编码，print 遇到 ✓、•、emoji 等字符会抛 UnicodeEncodeError，
# 导致入库、评估在中途崩溃。编不了码的字符换成 ?，不影响程序继续运行
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(errors="replace")
    except (AttributeError, ValueError):
        pass

ROOT = Path(__file__).resolve().parent.parent  # server/ 目录（代码在 server/src/）
load_dotenv(ROOT / ".env")

# 国内下载 HuggingFace 模型走镜像（必须在 import sentence_transformers 之前设置）
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

# 数据都放在 HOME 下（默认就是 server/ 目录）；测试或多套环境时用环境变量 RAG_HOME 指到别的目录
HOME = Path(os.getenv("RAG_HOME") or ROOT).resolve()
DOCS_DIR = HOME / "docs"            # 默认知识库的原文件（PDF / Word / TXT / MD …）
KB_DIR = HOME / "kbs"               # 其他知识库的原文件：kbs/<知识库 id>/
DB_DIR = HOME / "chroma_db"         # Chroma 本地数据文件
DATA_DIR = HOME / "data"            # SQLite：知识库列表、客服数据
UPLOAD_TMP = HOME / ".upload_tmp"   # 上传 / 删除时的临时目录
COLLECTION = "knowledge"            # 默认知识库的 Chroma 集合名（沿用原来的，老数据不用迁移）
DEFAULT_KB = "default"


def kb_collection(kb: str) -> str:
    """知识库 id -> Chroma 集合名。"""
    return COLLECTION if kb == DEFAULT_KB else f"kb_{kb}"


def kb_docs_dir(kb: str) -> Path:
    """知识库 id -> 原文件目录。"""
    return DOCS_DIR if kb == DEFAULT_KB else KB_DIR / kb


# 后端只接受用这些主机名访问（逗号分隔，不含端口）。默认只有本机；前端用别的地址连后端时（RAG_SERVER_URL）要加上
ALLOWED_HOSTS = [h.strip() for h in os.getenv("ALLOWED_HOSTS", "127.0.0.1,localhost").split(",") if h.strip()]

EMBED_MODEL = os.getenv("EMBED_MODEL", "BAAI/bge-m3")

# ---- 大模型（见 llm.py）----
# deepseek（默认）：填 DEEPSEEK_API_KEY
# openai：任何 OpenAI 兼容接口（通义千问、Kimi、智谱、豆包、硅基流动、本地 Ollama / vLLM …），填 LLM_BASE_URL、LLM_API_KEY、LLM_MODEL
LLM_PROVIDER = os.getenv("LLM_PROVIDER", "deepseek").strip().lower()
LLM_BASE_URL = os.getenv("LLM_BASE_URL", "").strip()
LLM_API_KEY = os.getenv("LLM_API_KEY", "").strip()
_DEEPSEEK = LLM_PROVIDER == "deepseek"
LLM_MODEL = os.getenv("LLM_MODEL", "deepseek-chat" if _DEEPSEEK else "").strip()  # DeepSeek 复杂推理可改 deepseek-reasoner
# 前端可切换的模型（白名单，防止任意传值）：LLM_MODELS 逗号分隔；不填时 DeepSeek 给 chat / reasoner 两个
_models = [m.strip() for m in os.getenv("LLM_MODELS", "").split(",") if m.strip()]
LLM_MODELS = list(dict.fromkeys([LLM_MODEL, *(_models or (["deepseek-chat", "deepseek-reasoner"] if _DEEPSEEK else []))]))

CHUNK_SIZE = 500
CHUNK_OVERLAP = 80
TOP_K = 4                 # 最终交给大模型的片段数


def _flag(name: str, default: str = "1") -> bool:
    return os.getenv(name, default).strip().lower() not in ("0", "false", "no", "off", "")


# ---- 检索（retrieval.py），都可以在 .env 里覆盖 ----
CANDIDATES = int(os.getenv("CANDIDATES", "10"))     # 向量、关键词两路各召回多少个候选，再融合、重排（CPU 上越多越慢）
HYBRID = _flag("HYBRID")                            # 混合检索：向量 + 关键词(BM25)
RERANK = _flag("RERANK")                            # 用重排模型对候选重新打分
RERANK_MODEL = os.getenv("RERANK_MODEL", "BAAI/bge-reranker-v2-m3")
# 重排分(0~1)低于它的片段丢掉，0 = 不过滤。默认不过滤：用词差异大时（问 "WiFi"、文档写 "网络"）
# 正确片段的分数可能和完全无关的一样低，固定阈值会误杀；"没有就说没找到" 交给大模型判断
RERANK_MIN_SCORE = float(os.getenv("RERANK_MIN_SCORE", "0"))
REWRITE = _flag("REWRITE")                          # 多轮对话时先把追问改写成完整问题再检索
# 追问改写用的模型：默认和回答用同一个；回答用 deepseek-reasoner 时改写换成 deepseek-chat
# （改写只要一句话，推理模型先想一大段再回答，又慢又贵）。也可以用 REWRITE_MODEL 单独指定一个便宜的小模型
REWRITE_MODEL = os.getenv("REWRITE_MODEL") or ("deepseek-chat" if LLM_MODEL == "deepseek-reasoner" else LLM_MODEL)


# ---- 向量 / 重排改用在线 API（服务器内存小时用，见 remote_models.py）；不填就在本机加载模型 ----
MODEL_API_BASE = os.getenv("MODEL_API_BASE", "").strip()   # 例如 https://api.siliconflow.cn/v1
MODEL_API_KEY = os.getenv("MODEL_API_KEY", "").strip()
MODEL_API_TIMEOUT = float(os.getenv("MODEL_API_TIMEOUT", "30"))
USE_MODEL_API = bool(MODEL_API_BASE)


def _hf_cached(model: str) -> bool:
    hub = Path(os.getenv("HF_HUB_CACHE") or Path(os.getenv("HF_HOME", Path.home() / ".cache" / "huggingface")) / "hub")
    snaps = hub / f"models--{model.replace('/', '--')}" / "snapshots"
    # 要有权重文件才算下载完整（下载到一半时只有 config.json 之类的小文件）
    return snaps.is_dir() and any(p.suffix in (".safetensors", ".bin") for p in snaps.rglob("*"))


# 用到的本地模型都已下载过时走离线模式：启动不再联网检查更新（代理/断网时也能秒开）
if not USE_MODEL_API and _hf_cached(EMBED_MODEL) and (not RERANK or _hf_cached(RERANK_MODEL)):
    os.environ.setdefault("HF_HUB_OFFLINE", "1")


def device() -> str:
    try:
        import torch
        return "cuda" if torch.cuda.is_available() else "cpu"
    except ImportError:
        return "cpu"
