"""多知识库：互相隔离（向量和关键词两路都要隔离）、删除、默认库和在用的库不能删、删除时文件被占用。"""
import json
import os
import stat
import sys
import uuid

import pytest

import config
import ingest
import kb
import retrieval
import service_db as db
import store
from conftest import chunks_of

# BM25Okapi 的 IDF 只有在"出现这个词的文档数 < 总文档数的一半"时才为正，所以每个库放 3 个主题不同的文档，
# 查询词只出现在其中 1 个里，关键词检索才有结果，才能真正测到"关键词索引按知识库隔离"
DOCS = {
    "甲": {"甲退货.md": "# 退货\n\n甲库退货政策：七天无理由", "甲发票.md": "# 发票\n\n甲库开票说明：电子发票",
          "甲物流.md": "# 物流\n\n甲库物流时效：两天送达"},
    "乙": {"乙退货.md": "# 退货\n\n乙库退货政策：十五天无理由", "乙保修.md": "# 保修\n\n乙库保修条款：一年质保",
          "乙安装.md": "# 安装\n\n乙库安装说明：上门安装"},
}


def _fill(kb_id, docs, tmp_doc):
    ingest.ingest([tmp_doc(name, text) for name, text in docs.items()], kb=kb_id)


def test_default_kb_exists_and_uses_legacy_collection():
    assert [k["id"] for k in kb.list_all()][0] == "default"
    assert config.kb_collection("default") == "knowledge"
    assert config.kb_docs_dir("default") == config.DOCS_DIR


def test_keyword_and_vector_search_are_isolated(new_kb, tmp_doc):
    a, b = new_kb("甲库"), new_kb("乙库")
    _fill(a, DOCS["甲"], tmp_doc)
    _fill(b, DOCS["乙"], tmp_doc)

    # 关键词检索单独测：每个库都能搜到自己的"退货"文档，搜不到对方的
    assert {d.metadata["source"] for d in retrieval.keyword_search("退货", 5, kb=a)} == {"甲退货.md"}
    assert {d.metadata["source"] for d in retrieval.keyword_search("退货", 5, kb=b)} == {"乙退货.md"}
    assert retrieval.keyword_search("保修", 5, kb=a) == []  # 只有乙库有"保修"

    for hybrid in (True, False):
        got_a = {d.metadata["source"] for d in retrieval.retrieve("退货政策", kb=a, hybrid=hybrid, use_rerank=False)}
        got_b = {d.metadata["source"] for d in retrieval.retrieve("退货政策", kb=b, hybrid=hybrid, use_rerank=False)}
        assert got_a and got_a <= set(DOCS["甲"])
        assert got_b and got_b <= set(DOCS["乙"])


def test_keyword_index_rebuilt_after_change(new_kb, tmp_doc):
    k = new_kb()
    _fill(k, DOCS["甲"], tmp_doc)
    assert retrieval.keyword_search("西瓜", 5, kb=k) == []
    ingest.ingest([tmp_doc("西瓜.md", "# 西瓜\n\n西瓜葡萄")], kb=k)  # 新增文档后索引要重建
    assert {d.metadata["source"] for d in retrieval.keyword_search("西瓜", 5, kb=k)} == {"西瓜.md"}


def test_list_all_does_not_load_embedding_model(new_kb, tmp_doc, monkeypatch):
    k = new_kb()
    _fill(k, DOCS["甲"], tmp_doc)

    def boom():
        raise AssertionError("列知识库不应该加载向量模型")

    monkeypatch.setattr(store, "embeddings", boom)
    counts = {x["id"]: x["chunks"] for x in kb.list_all()}
    assert counts[k] == 3


def test_delete_kb_removes_vectors_files_row_and_blocks_reuse(new_kb, tmp_doc, client):
    k = new_kb()
    _fill(k, DOCS["甲"], tmp_doc)
    (config.kb_docs_dir(k) / "甲退货.md").write_text("原文件", encoding="utf-8")
    kb.delete(k)
    assert db.get_kb(k) is None
    assert not config.kb_docs_dir(k).exists()
    assert store.count(k) == 0
    with pytest.raises(store.KbGone):  # 删除后不会被悄悄重建成一个空集合
        store.get_store(k)
    with pytest.raises(kb.NotFound):
        kb.require(k)
    assert client.get(f"/kbs/{k}/documents").status_code == 404
    assert client.post("/chat/stream", json={"question": "x", "kb": k}).status_code == 404


def test_deleted_kb_index_dirs_are_cleaned_on_next_start(new_kb, tmp_doc):
    k = new_kb()
    _fill(k, DOCS["甲"], tmp_doc)
    kb.delete(k)
    pending = json.loads((config.DB_DIR / "pending_delete.json").read_text(encoding="utf-8"))
    assert pending  # chromadb 不会删集合的索引目录，记下来下次启动时删

    # 模拟下次启动：记录里的目录（这里用一个假的，真的那个本进程还占着）在打开数据库前被删掉
    fake = str(uuid.uuid4())
    (config.DB_DIR / fake).mkdir()
    (config.DB_DIR / fake / "data_level0.bin").write_bytes(b"x")
    (config.DB_DIR / "pending_delete.json").write_text(json.dumps([fake]), encoding="utf-8")
    store._cleanup_pending()
    assert not (config.DB_DIR / fake).exists()
    assert not (config.DB_DIR / "pending_delete.json").exists()


@pytest.mark.skipif(sys.platform != "win32", reason="只有 Windows 会锁住打开的文件")
def test_delete_kb_with_open_file_returns_409_and_keeps_everything(new_kb, tmp_doc, client):
    k = new_kb()
    client.post(f"/kbs/{k}/documents", files={"file": ("合同.md", "# 合同\n\n内容".encode(), "text/markdown")})
    path = config.kb_docs_dir(k) / "合同.md"
    with open(path, "rb"):  # 和 Office 一样占着文件
        r = client.delete(f"/kbs/{k}")
    assert r.status_code == 409 and "正被其他程序打开" in r.json()["detail"]
    assert db.get_kb(k) and path.exists() and chunks_of(k, "合同.md")
    assert client.delete(f"/kbs/{k}").status_code == 200  # 关掉之后可以删
    assert not config.kb_docs_dir(k).exists()


def test_delete_kb_with_read_only_file(new_kb, tmp_doc):
    k = new_kb()
    path = config.kb_docs_dir(k) / "只读.md"
    path.write_text("只读文件", encoding="utf-8")
    os.chmod(path, stat.S_IREAD)
    kb.delete(k)
    assert not config.kb_docs_dir(k).exists()
    assert not any(config.UPLOAD_TMP.glob(f"deleted-kb-{k}-*"))


def test_default_kb_cannot_be_deleted():
    with pytest.raises(kb.InUse):
        kb.delete("default")


def test_kb_in_use_by_bot_cannot_be_deleted(new_kb, new_bot):
    k = new_kb()
    new_bot("售后", kb=k)
    with pytest.raises(kb.InUse, match="售后"):
        kb.delete(k)


def test_bot_with_kb_answers_off_does_not_block_delete_and_is_reset(new_kb, new_bot):
    k = new_kb()
    bot = new_bot("售前", kb=k, use_kb=False)  # 设置页里看不到知识库下拉，不能让它挡住删除
    kb.delete(k)
    assert db.get_settings(bot)["kb"] == "default"


@pytest.mark.parametrize("bad", ["", "../x", "ABC", "a/b", "a" * 33, "nosuch"])
def test_require_rejects_bad_or_unknown_ids(bad):
    with pytest.raises(kb.NotFound):
        kb.require(bad)


def test_evaluate_rejects_unknown_kb_without_creating_it(monkeypatch):
    import evaluate

    monkeypatch.setattr(sys, "argv", ["evaluate.py", "--kb", "typo1234"])
    with pytest.raises(SystemExit, match="typo1234"):
        evaluate.main()
    assert "kb_typo1234" not in [c.name for c in store._chroma_client().list_collections()]
