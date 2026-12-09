"""问答库匹配：把客户的问题和问答库里每条的"标准问题 + 相似问法"比语义相似度。

- 用和知识库同一个向量模型（BGE-M3），不另外加载模型
- 去掉标点、空格后一字不差的，直接算完全匹配（1.0）
- 每条 FAQ 取它所有问法里最高的相似度
问答库一般只有几十到几千条，向量放在内存里直接矩阵相乘，不用向量库。
"""
import logging
import re
import threading

import numpy as np

import service_db as db
from store import embeddings

_PUNCT = re.compile(r"[\s\W_]+")
_BATCH = 64  # 每批算多少条问法的向量；算好一批就进缓存，中途失败时已算好的不用重算

logger = logging.getLogger("faq_match")


def norm(text: str) -> str:
    return _PUNCT.sub("", text.lower())


def _embed(texts: list[str]) -> np.ndarray:
    return np.asarray(embeddings().embed_documents(texts), dtype=np.float32)  # 已归一化，点积 = 余弦


class _Index:
    def __init__(self, version: int, faqs: list[dict], vec_cache: dict[str, np.ndarray]):
        self.version = version
        self.faqs = {f["id"]: f for f in faqs}
        rows = [(f["id"], t) for f in faqs for t in (f["question"], *f["similar"]) if t.strip()]
        self.ids = [i for i, _ in rows]
        self.norms = [norm(t) for _, t in rows]
        self.vecs = np.stack([vec_cache[t] for _, t in rows]) if rows else np.zeros((0, 1), np.float32)


_vec_cache: dict[str, np.ndarray] = {}  # 问法文本 -> 向量（各客服共用）；问答库改动时只算新增的问法
_indexes: dict[str, _Index] = {}        # 客服实例 id -> 匹配索引
_lock = threading.Lock()                # 只保护上面两个字典，持有时间很短（不在里面算向量）
_bot_locks: dict[str, threading.Lock] = {}  # 每个客服一把：同一个客服不会重复重建，不同客服互不等待


def _bot_lock(bot: str) -> threading.Lock:
    with _lock:
        return _bot_locks.setdefault(bot, threading.Lock())


def _get_index(bot: str) -> _Index:
    idx = _indexes.get(bot)
    if idx is not None and idx.version == db.faq_version:
        return idx
    # 算新问法的向量可能很久（导入几千条时），只让同一个客服的请求等，其他客服照常匹配
    with _bot_lock(bot):
        version = db.faq_version  # 先读版本再读数据：重建期间又有改动时，下次调用会再重建
        idx = _indexes.get(bot)
        if idx is not None and idx.version == version:
            return idx
        faqs = db.enabled_faq(bot)
        texts = [t for f in faqs for t in (f["question"], *f["similar"]) if t.strip()]
        with _lock:
            missing = [t for t in dict.fromkeys(texts) if t not in _vec_cache]
        for i in range(0, len(missing), _BATCH):
            batch = missing[i:i + _BATCH]
            vecs = _embed(batch)  # 不持有 _lock
            with _lock:
                _vec_cache.update(zip(batch, vecs))
        with _lock:
            idx = _indexes[bot] = _Index(version, faqs, _vec_cache)
        return idx


def match(question: str, k: int = 3, bot: str = db.DEFAULT_BOT) -> list[dict]:
    """在客服 bot 的问答库里找最相似的 k 条：[{"faq": {...}, "score": 0~1}]，按相似度从高到低。"""
    idx = _get_index(bot)
    if not idx.ids or not question.strip():
        return []
    sims = idx.vecs @ _embed([question])[0]
    q = norm(question)
    best: dict[int, float] = {}
    for fid, n, s in zip(idx.ids, idx.norms, sims.tolist()):
        s = 1.0 if n and n == q else s
        if s > best.get(fid, -1.0):
            best[fid] = s
    top = sorted(best.items(), key=lambda x: x[1], reverse=True)[:k]
    return [{"faq": idx.faqs[fid], "score": round(max(0.0, min(1.0, s)), 4)} for fid, s in top]


def warmup(bot: str | None = None) -> None:
    """预先算好问答库向量（bot=None 时算全部客服的）。失败（在线向量 API 暂时连不上等）只记日志，
    不影响服务启动，第一次匹配时会再试。"""
    try:
        for b in [bot] if bot else [x["id"] for x in db.list_bots()]:
            _get_index(b)
    except Exception:
        logger.exception("问答库向量预热失败，稍后第一次匹配时重试")
