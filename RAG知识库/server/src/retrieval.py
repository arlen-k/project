"""检索：向量 + 关键词(BM25) 混合召回 -> RRF 融合 -> 重排模型精排 -> 取前 TOP_K。

为什么分这几步：
- 向量检索懂"意思"，但对型号、编号、专有名词不敏感（HD-15A 和 HD-15B 的向量几乎一样）
- 关键词检索（BM25，jieba 分词）正好相反：字面匹配准，但不懂同义词
- 两路各取 CANDIDATES 个候选，用 RRF 按排名融合（两种分数量纲不同，按名次合并最稳）
- 重排模型（cross-encoder，bge-reranker-v2-m3）把"问题 + 片段"放在一起逐对打分，
  比向量相似度准得多；最后取前 TOP_K，相关度太低的直接丢掉
每一步都能在 .env 里开关（HYBRID / RERANK），evaluate.py 用它们做对比。
"""
import logging
import re
import threading

import jieba
import numpy as np
from langchain_core.documents import Document
from langchain_core.runnables import RunnableLambda

import config
from store import get_store

jieba.setLogLevel(logging.WARNING)
log = logging.getLogger(__name__)

STOPWORDS = set(
    "的 了 是 吗 呢 吧 啊 呀 么 和 与 及 或 在 有 没有 什么 怎么 怎样 如何 多少 几 哪些 哪个 哪里 是否 "
    "可以 能 能否 会 要 请问 一下 我 我们 你 你们 他 这个 那个 这 那 就 都 也 还 吗？ 呢？".split()
)
_PUNCT = re.compile(r"[\W_]+")


def tokenize(text: str) -> list[str]:
    return [t for t in jieba.lcut_for_search(text.lower())
            if t.strip() and t not in STOPWORDS and not _PUNCT.fullmatch(t)]


# ---------------------------------------------------------------- 关键词索引（BM25，每个知识库一份，内存中，入库/删除后重建）

class _KeywordIndex:
    def __init__(self, ids: list[str], texts: list[str], metas: list[dict]):
        from rank_bm25 import BM25Okapi

        self.ids, self.texts, self.metas = ids, texts, metas
        self.bm25 = BM25Okapi([tokenize(t) for t in texts]) if texts else None


_indexes: dict[str, _KeywordIndex] = {}
_index_lock = threading.Lock()


def invalidate(kb: str | None = None) -> None:
    """文档有增删时调用，下次检索时重建这个知识库的关键词索引；kb=None 时清掉全部。"""
    with _index_lock:  # 正在重建时会等它建完再清掉，不会留下旧索引
        if kb is None:
            _indexes.clear()
        else:
            _indexes.pop(kb, None)


def _keyword_index(kb: str = config.DEFAULT_KB) -> _KeywordIndex:
    idx = _indexes.get(kb)
    if idx is not None:
        return idx
    with _index_lock:
        if kb not in _indexes:
            data = get_store(kb).get(include=["documents", "metadatas"])
            _indexes[kb] = _KeywordIndex(data["ids"], data["documents"], [m or {} for m in data["metadatas"]])
        return _indexes[kb]


def keyword_search(query: str, k: int, sources: list[str] | None = None,
                   kb: str = config.DEFAULT_KB) -> list[Document]:
    idx = _keyword_index(kb)
    tokens = tokenize(query)
    if idx.bm25 is None or not tokens:
        return []
    scores = idx.bm25.get_scores(tokens)
    out = []
    for i in np.argsort(scores)[::-1]:
        if scores[i] <= 0:
            break
        if sources and idx.metas[i].get("source") not in sources:
            continue
        out.append(Document(id=idx.ids[i], page_content=idx.texts[i], metadata=dict(idx.metas[i])))
        if len(out) >= k:
            break
    return out


# ---------------------------------------------------------------- 向量检索

def vector_search(query: str, k: int, sources: list[str] | None = None,
                  kb: str = config.DEFAULT_KB) -> list[Document]:
    kwargs = {"filter": {"source": {"$in": list(sources)}}} if sources else {}
    return get_store(kb).similarity_search(query, k=k, **kwargs)


def _key(d: Document) -> str:
    return d.id or f"{d.metadata.get('source')}::{d.page_content[:200]}"


def rrf(lists: list[list[Document]], k: int = 60) -> list[Document]:
    """Reciprocal Rank Fusion：每一路里排第 r 名得 1/(k+r) 分，加总后排序。"""
    scores: dict[str, float] = {}
    docs: dict[str, Document] = {}
    for lst in lists:
        for rank, d in enumerate(lst, start=1):
            key = _key(d)
            docs.setdefault(key, d)
            scores[key] = scores.get(key, 0.0) + 1.0 / (k + rank)
    return [docs[key] for key in sorted(scores, key=scores.__getitem__, reverse=True)]


# ---------------------------------------------------------------- 重排序

_reranker = None
_reranker_lock = threading.Lock()


def get_reranker():
    global _reranker
    if _reranker is None:
        with _reranker_lock:
            if _reranker is None:
                import torch
                from sentence_transformers import CrossEncoder

                _reranker = CrossEncoder(config.RERANK_MODEL, device=config.device(), max_length=512,
                                         activation_fn=torch.nn.Sigmoid())  # 分数压到 0~1，方便设阈值
    return _reranker


def rerank(query: str, docs: list[Document]) -> list[tuple[Document, float | None]]:
    """按相关度从高到低排序。在线重排 API 出错时不影响回答：按融合后的顺序返回，分数为 None。"""
    if not docs:
        return []
    if config.USE_MODEL_API:
        import remote_models
        try:
            scores = remote_models.rerank_scores(query, [d.page_content for d in docs])
        except RuntimeError as e:
            log.warning("重排 API 失败，按融合顺序返回：%s", e)
            return [(d, None) for d in docs]
    else:
        scores = get_reranker().predict([(query, d.page_content) for d in docs], batch_size=8, show_progress_bar=False)
    return sorted(zip(docs, (float(s) for s in scores)), key=lambda x: x[1], reverse=True)


# ---------------------------------------------------------------- 入口

def retrieve(query: str, sources: list[str] | None = None, *, kb: str = config.DEFAULT_KB,
             hybrid: bool | None = None, use_rerank: bool | None = None, top_k: int | None = None,
             min_score: float | None = None) -> list[Document]:
    """在知识库 kb 里检索最相关的片段；开了重排时每个片段的 metadata 里带 score（0~1）。"""
    hybrid = config.HYBRID if hybrid is None else hybrid
    use_rerank = config.RERANK if use_rerank is None else use_rerank
    top_k = top_k or config.TOP_K
    min_score = config.RERANK_MIN_SCORE if min_score is None else min_score
    sources = list(sources) if sources else None

    if not hybrid and not use_rerank:   # 最原始的做法：向量检索直接取前 TOP_K
        return vector_search(query, top_k, sources, kb)

    n = max(config.CANDIDATES, top_k)
    candidates = vector_search(query, n, sources, kb)
    if hybrid:
        candidates = rrf([candidates, keyword_search(query, n, sources, kb)])
    if not use_rerank:
        return candidates[:top_k]

    out = []
    for d, score in rerank(query, candidates)[:top_k]:
        if score is None:  # 重排失败，没有分数
            out.append(d)
            continue
        if score < min_score:
            break
        out.append(Document(id=d.id, page_content=d.page_content, metadata={**d.metadata, "score": round(score, 4)}))
    return out


def get_retriever(sources: list[str] | None = None, kb: str = config.DEFAULT_KB):
    """包装成 LangChain Runnable，可以直接放进 LCEL 链里（.invoke / .ainvoke）。"""
    return RunnableLambda(lambda q: retrieve(q, sources, kb=kb), name="hybrid_retriever")


def warmup() -> None:
    """服务启动时预先加载：向量模型、默认知识库的关键词索引、重排模型，避免第一个提问特别慢。"""
    get_store()
    if config.HYBRID:
        _keyword_index()
    if config.RERANK and not config.USE_MODEL_API:
        get_reranker()
