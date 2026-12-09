"""Embedding 模型与 Chroma 向量库（单例，避免重复加载模型）。

每个知识库一个 Chroma 集合（集合名见 config.kb_collection），共用同一个向量模型和数据库目录。
默认在本机加载 BGE-M3；.env 里配置了 MODEL_API_BASE 时改用在线 API（见 remote_models.py），不加载本地模型。
"""
import json
import logging
import re
import sqlite3
import threading

import config  # 先设置 HF_ENDPOINT
from files import force_rmtree
from langchain_chroma import Chroma
from langchain_core.embeddings import Embeddings

log = logging.getLogger(__name__)

# lru_cache 不防并发：多个请求同时首次调用会各自加载一份 2GB 的模型，所以用锁保证只加载一次
_lock = threading.Lock()
_embeddings: Embeddings | None = None
_client = None
_stores: dict[str, Chroma] = {}
_dropped: set[str] = set()  # 本进程里已删除的知识库：再取它的向量库会报错，不会悄悄重建一个空集合
_PENDING = "pending_delete.json"  # 已删除集合的向量索引目录（进程运行时被占用删不掉，下次启动时删）
_SEGMENT_DIR = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


class KbGone(LookupError):
    """知识库已经被删除（API 转成 404）。"""


def _make_embeddings() -> Embeddings:
    if config.USE_MODEL_API:
        from remote_models import ApiEmbeddings
        return ApiEmbeddings(config.EMBED_MODEL)
    from langchain_huggingface import HuggingFaceEmbeddings  # 会加载 torch，API 模式下不导入
    return HuggingFaceEmbeddings(
        model_name=config.EMBED_MODEL,
        model_kwargs={"device": config.device()},
        encode_kwargs={"normalize_embeddings": True, "batch_size": 16},
    )


def embeddings() -> Embeddings:
    """所有知识库、问答库共用的向量模型。"""
    global _embeddings
    if _embeddings is None:
        with _lock:
            if _embeddings is None:
                _embeddings = _make_embeddings()
    return _embeddings


def _chroma_client():
    global _client
    if _client is None:
        import chromadb
        _cleanup_pending()  # 必须在打开数据库之前：打开后索引文件会被占用
        _client = chromadb.PersistentClient(path=str(config.DB_DIR))
    return _client


def get_store(kb: str = config.DEFAULT_KB) -> Chroma:
    """知识库的向量库。调用方要先用 kb.require 检查知识库存在；本进程里已删除的知识库抛 KbGone。
    集合不存在时会自动建一个空的。"""
    if kb in _dropped:
        raise KbGone(kb)
    store = _stores.get(kb)
    if store is None:
        emb = embeddings()
        with _lock:
            if kb in _dropped:
                raise KbGone(kb)
            store = _stores.get(kb)
            if store is None:
                store = _stores[kb] = Chroma(
                    client=_chroma_client(),
                    collection_name=config.kb_collection(kb),
                    embedding_function=emb,
                    collection_metadata={"hnsw:space": "cosine"},
                )
    return store


def is_dropped(kb: str) -> bool:
    return kb in _dropped


def count(kb: str) -> int:
    """知识库的切片数。不加载向量模型（命令行 --list-kb、知识库列表用）。"""
    from chromadb.errors import NotFoundError

    try:
        return _chroma_client().get_collection(config.kb_collection(kb)).count()
    except NotFoundError:
        return 0


def drop_store(kb: str) -> None:
    """删除知识库的整个集合。集合不存在不算错；其他错误照常抛出（调用方据此回滚）。"""
    from chromadb.errors import NotFoundError

    with _lock:
        client = _chroma_client()
        name = config.kb_collection(kb)
        _dropped.add(kb)  # 先标记：从这一刻起新的请求拿不到它，不会在删除过程中又建出来
        try:
            collection_id = str(client.get_collection(name).id)
            segments = _segment_dirs(collection_id)
            client.delete_collection(name)
        except NotFoundError:
            segments = []
        except BaseException:
            _dropped.discard(kb)
            raise
        _stores.pop(kb, None)
    _remove_segments(segments)


def _segment_dirs(collection_id: str) -> list[str]:
    """集合的向量索引目录名（chromadb 删除集合时不会删这些目录）。读不出来就返回空，宁可留着也不误删。"""
    try:
        with sqlite3.connect(f"file:{config.DB_DIR / 'chroma.sqlite3'}?mode=ro", uri=True) as c:
            rows = c.execute("SELECT id FROM segments WHERE collection = ?", (collection_id,)).fetchall()
        return [r[0] for r in rows if _SEGMENT_DIR.match(r[0] or "")]
    except sqlite3.Error as e:
        log.warning("读取集合的索引目录失败，不清理：%s", e)
        return []


def _remove_segments(names: list[str]) -> None:
    """记下来，下次启动、打开数据库之前再删：运行中 chromadb 还占着（或者还可能写）这些文件，现在删不安全。"""
    if not names:
        return
    path = config.DB_DIR / _PENDING
    try:
        old = json.loads(path.read_text(encoding="utf-8")) if path.exists() else []
    except (OSError, ValueError):
        old = []
    path.write_text(json.dumps(sorted(set(old) | set(names))), encoding="utf-8")


def _cleanup_pending() -> None:
    path = config.DB_DIR / _PENDING
    if not path.exists():
        return
    try:
        names = [n for n in json.loads(path.read_text(encoding="utf-8")) if _SEGMENT_DIR.match(str(n))]
    except (OSError, ValueError):
        names = []
    left = [n for n in names if not force_rmtree(config.DB_DIR / n)]
    if left:
        path.write_text(json.dumps(left), encoding="utf-8")
    else:
        path.unlink(missing_ok=True)
