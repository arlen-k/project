"""测试环境：数据放临时目录、用假的向量模型和大模型，不联网、不加载本地模型、不碰真实数据。

运行（在 server 目录）：.venv\\Scripts\\python.exe -m pytest
"""
import os
import tempfile
from pathlib import Path

# 必须在 import config 之前设置（config 在导入时读取环境变量；load_dotenv 不会覆盖这里已经设置的值）
HOME = Path(tempfile.mkdtemp(prefix="rag-pytest-"))
os.environ.update({
    "RAG_HOME": str(HOME),
    "LLM_PROVIDER": "deepseek",
    "DEEPSEEK_API_KEY": "test-key",
    "LLM_MODEL": "deepseek-chat",
    "LLM_MODELS": "",
    "MODEL_API_BASE": "",   # 不走在线向量 / 重排 API
    "HYBRID": "1",
    "RERANK": "0",          # 不加载重排模型
    "REWRITE": "0",         # 不调用大模型改写问题
})

import gc  # noqa: E402
import subprocess  # noqa: E402
import sys  # noqa: E402

import numpy as np  # noqa: E402
import pytest  # noqa: E402
from langchain_core.embeddings import Embeddings  # noqa: E402

import store  # noqa: E402


class FakeEmbeddings(Embeddings):
    """按字符计数的假向量：字面越像越相似，足够测检索流程。fail=True 时模拟向量接口出错。"""

    fail = False
    dim = 64

    def _vec(self, text: str) -> list[float]:
        v = np.zeros(self.dim, dtype=np.float32)
        for ch in text:
            v[ord(ch) % self.dim] += 1.0
        n = float(np.linalg.norm(v)) or 1.0
        return (v / n).tolist()

    def embed_documents(self, texts):
        if FakeEmbeddings.fail:
            raise RuntimeError("向量接口超时（模拟）")
        return [self._vec(t) for t in texts]

    def embed_query(self, text):
        return self.embed_documents([text])[0]


store._embeddings = FakeEmbeddings()


@pytest.fixture
def embed_fail():
    """在 with 块里让向量化失败。"""
    class _Ctx:
        def __enter__(self):
            FakeEmbeddings.fail = True

        def __exit__(self, *exc):
            FakeEmbeddings.fail = False
    return _Ctx


@pytest.fixture
def client():
    from fastapi.testclient import TestClient

    import api
    # 不用 with：不跑 lifespan（不预热模型）。后端只接受 127.0.0.1 / localhost 这些主机名（ALLOWED_HOSTS）
    return TestClient(api.app, base_url="http://127.0.0.1")


@pytest.fixture
def new_kb():
    """建一个临时知识库，测完删掉。"""
    import kb
    import service_db as db

    created = []

    def make(name="测试库"):
        info = kb.create(name)
        created.append(info["id"])
        return info["id"]

    yield make
    for kb_id in created:
        for b in db.bots_using_kb(kb_id):
            db.save_settings(b["id"], {"kb": "default"})
        if db.get_kb(kb_id) and not store.is_dropped(kb_id):
            kb.delete(kb_id)


@pytest.fixture
def new_bot():
    import service_db as db

    created = []

    def make(name="测试客服", **settings):
        bot = db.add_bot(name, settings or None)["id"]
        created.append(bot)
        return bot

    yield make
    for bot in created:
        if db.get_bot(bot):
            db.remove_bot(bot)


@pytest.fixture
def tmp_doc(tmp_path):
    """在临时目录里写一个文本文件，返回路径。"""
    def make(name: str, text: str) -> Path:
        p = tmp_path / name
        p.write_text(text, encoding="utf-8")
        return p
    return make


def chunks_of(kb_id: str, source: str) -> list[str]:
    return sorted(store.get_store(kb_id).get(where={"source": source}, include=["documents"])["documents"])


def pytest_sessionfinish(session, exitstatus):
    """删掉临时数据目录。chromadb 在进程退出前一直占着数据库文件（Windows 上删不掉），
    所以先尽量释放；还删不掉就起一个后台小进程，等本进程退出后再删。"""
    from files import force_rmtree

    store._stores.clear()
    store._client = None
    try:
        from chromadb.api.shared_system_client import SharedSystemClient
        SharedSystemClient.clear_system_cache()
    except Exception:  # noqa: BLE001
        pass
    gc.collect()
    if force_rmtree(HOME):
        return
    code = ("import shutil, sys, time\n"
            "for _ in range(120):\n"
            "    shutil.rmtree(sys.argv[1], ignore_errors=True)\n"
            "    time.sleep(0.5)\n")
    flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    subprocess.Popen([sys.executable, "-I", "-c", code, str(HOME)], creationflags=flags, start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
