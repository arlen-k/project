"""向量 / 重排模型改用在线 API，不在本机加载模型。

为什么：本地的 BGE-M3 + bge-reranker 要占 4~5GB 内存，2 核 CPU 上重排一次要十几秒，小服务器跑不动。
用法：.env 里填 MODEL_API_BASE（和 MODEL_API_KEY）就切换，模型名仍然是 EMBED_MODEL / RERANK_MODEL。
比如硅基流动（BAAI/bge-m3、BAAI/bge-reranker-v2-m3 免费，和本地是同一个模型，效果基本不变）：
    MODEL_API_BASE=https://api.siliconflow.cn/v1
    MODEL_API_KEY=sk-...

接口格式（OpenAI / Jina / Cohere 兼容，硅基流动、Xinference、vLLM 等都支持）：
    POST {base}/embeddings  {"model", "input": [文本...]}            -> {"data": [{"index", "embedding"}]}
    POST {base}/rerank      {"model", "query", "documents": [文本...]} -> {"results": [{"index", "relevance_score"}]}

注意：建库时文档全文会发给 API 服务商；切换前后如果模型不同（比如本地 bge-m3 换成 API 的别的模型），
要重建向量库：python src/ingest.py --reset
"""
import math
import threading
import time
from collections import OrderedDict

import httpx
import numpy as np
from langchain_core.embeddings import Embeddings

import config

_client: httpx.Client | None = None
_client_lock = threading.Lock()


def _http() -> httpx.Client:
    global _client
    if _client is None:
        with _client_lock:
            if _client is None:
                headers = {"Authorization": f"Bearer {config.MODEL_API_KEY}"} if config.MODEL_API_KEY else {}
                _client = httpx.Client(base_url=config.MODEL_API_BASE.rstrip("/") + "/", headers=headers,
                                       timeout=config.MODEL_API_TIMEOUT)
    return _client


def _post(path: str, body: dict) -> dict:
    """调用 API，限流（429）和服务端错误自动重试 2 次；最终失败抛 RuntimeError（接口返回 503 和原因）。"""
    last = ""
    for attempt in range(3):
        try:
            r = _http().post(path, json=body)
        except httpx.HTTPError as e:
            last = f"{type(e).__name__}: {e}"
        else:
            if r.status_code == 200:
                return r.json()
            last = f"HTTP {r.status_code} {r.text[:200]}"
            if r.status_code not in (408, 429, 500, 502, 503, 504):
                break
        time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f"模型 API 调用失败（{config.MODEL_API_BASE.rstrip('/')}/{path}）：{last}")


class ApiEmbeddings(Embeddings):
    """在线向量模型。返回的向量统一归一化（点积 = 余弦相似度，和本地模型一致）。"""

    def __init__(self, model: str, batch_size: int = 16, cache_size: int = 512):
        self.model = model
        self.batch_size = batch_size
        # 同一个问题会被问答库匹配、向量检索各算一次，缓存最近的单条结果，少一次网络请求
        self._cache: OrderedDict[str, list[float]] = OrderedDict()
        self._cache_size = cache_size
        self._lock = threading.Lock()

    def _request(self, texts: list[str]) -> list[list[float]]:
        data = _post("embeddings", {"model": self.model, "input": [t if t.strip() else " " for t in texts],
                                    "encoding_format": "float"})["data"]
        vecs: list = [None] * len(texts)
        for d in data:
            vecs[d["index"]] = d["embedding"]
        if any(v is None for v in vecs):
            raise RuntimeError(f"向量 API 返回的数量不对：发了 {len(texts)} 条，收到 {len(data)} 条")
        arr = np.asarray(vecs, dtype=np.float32)
        arr /= np.clip(np.linalg.norm(arr, axis=1, keepdims=True), 1e-12, None)
        return arr.tolist()

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        if len(texts) == 1:
            return [self.embed_query(texts[0])]
        out: list[list[float]] = []
        for i in range(0, len(texts), self.batch_size):
            out.extend(self._request(texts[i:i + self.batch_size]))
        return out

    def embed_query(self, text: str) -> list[float]:
        with self._lock:
            if text in self._cache:
                self._cache.move_to_end(text)
                return self._cache[text]
        vec = self._request([text])[0]
        with self._lock:
            self._cache[text] = vec
            if len(self._cache) > self._cache_size:
                self._cache.popitem(last=False)
        return vec


def rerank_scores(query: str, texts: list[str]) -> list[float]:
    """在线重排：返回每个片段的相关度（0~1），顺序和 texts 一致。"""
    results = _post("rerank", {"model": config.RERANK_MODEL, "query": query,
                               "documents": [t[:2000] for t in texts], "return_documents": False})["results"]
    scores = [0.0] * len(texts)
    for r in results:
        scores[r["index"]] = float(r["relevance_score"])
    if any(s < 0 or s > 1 for s in scores):  # 个别服务返回的是原始分数，用 sigmoid 压到 0~1，和本地一致
        scores = [1 / (1 + math.exp(-s)) for s in scores]
    return scores
