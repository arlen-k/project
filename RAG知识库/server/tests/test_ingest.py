"""入库：替换旧切片、失败时保留旧数据、分批写入、批量导入跳过坏文件、命令行。"""
import sys

import docx
import pytest

import config
import ingest
from conftest import chunks_of
from store import get_store

LONG = "# A\n\n" + "\n\n".join(f"第{i}段 " + "内容" * 200 for i in range(6))


def test_reingest_replaces_and_trims_stale_chunks(new_kb, tmp_doc):
    kb = new_kb()
    f = tmp_doc("a.md", LONG)
    n1 = ingest.ingest([f], kb=kb)
    assert n1 > 1 and len(chunks_of(kb, "a.md")) == n1

    f.write_text("# A\n\n新内容很短", encoding="utf-8")
    assert ingest.ingest([f], kb=kb) == 1
    chunks = chunks_of(kb, "a.md")
    assert len(chunks) == 1 and "新内容很短" in chunks[0]


def test_embedding_failure_keeps_old_chunks(new_kb, tmp_doc, embed_fail):
    kb = new_kb()
    f = tmp_doc("a.md", LONG)
    ingest.ingest([f], kb=kb)
    old = chunks_of(kb, "a.md")

    f.write_text("# A\n\n新版本", encoding="utf-8")
    with embed_fail(), pytest.raises(RuntimeError):
        ingest.ingest([f], kb=kb)
    assert chunks_of(kb, "a.md") == old


def test_writes_and_deletes_in_batches_when_over_chroma_limit(new_kb, tmp_doc, monkeypatch):
    kb = new_kb()
    f = tmp_doc("a.md", "# A\n\n" + "\n\n".join(f"第{i}段 " + "内容" * 200 for i in range(10)))
    first = ingest.ingest([f], kb=kb)  # 先正常写入一批切片

    s = get_store(kb)
    col = s._collection
    calls = []
    real_upsert, real_delete = col.upsert, col.delete

    def upsert(**kw):
        calls.append(("upsert", len(kw["ids"])))
        return real_upsert(**kw)

    def delete(ids=None, **kw):
        calls.append(("delete", len(ids or [])))
        return real_delete(ids=ids, **kw)

    monkeypatch.setattr(s._client, "get_max_batch_size", lambda: 2)  # 模拟 Chroma 单批上限很小
    monkeypatch.setattr(col, "upsert", upsert)
    monkeypatch.setattr(col, "delete", delete)
    f.write_text("# A\n\n" + "\n\n".join(f"第{i}段 " + "新的" * 200 for i in range(4)), encoding="utf-8")
    n = ingest.ingest([f], kb=kb)

    assert 2 < n < first and len(chunks_of(kb, "a.md")) == n
    assert {op for op, _ in calls} == {"upsert", "delete"}  # 新切片分批写入，多出来的旧切片分批删除
    assert all(size <= 2 for _, size in calls)


def test_skip_errors_continues_after_bad_file(new_kb, tmp_doc, tmp_path):
    kb = new_kb()
    bad = tmp_path / "坏.docx"
    bad.write_bytes(b"not a zip")
    good = tmp_doc("b.md", "# B\n\nb 的内容")
    assert ingest.ingest([bad, good], kb=kb, skip_errors=True) == 1
    assert chunks_of(kb, "b.md")
    with pytest.raises(Exception):
        ingest.ingest([bad], kb=kb)


def test_cli_imports_kb_folder_and_ignores_office_lock_files(new_kb, monkeypatch):
    kb = new_kb()
    folder = config.kb_docs_dir(kb)
    (folder / "说明.md").write_text("# 说明\n\n命令行导入的内容", encoding="utf-8")
    lock = docx.Document()  # 用一个能正常解析的 .docx：没被过滤的话它会被导入，测试才能发现
    lock.add_paragraph("不应该被导入的内容")
    lock.save(folder / "~$锁文件.docx")
    monkeypatch.setattr(sys, "argv", ["ingest.py", "--kb", kb])
    ingest.main()
    sources = {m["source"] for m in get_store(kb).get(include=["metadatas"])["metadatas"]}
    assert sources == {"说明.md"}


def test_cli_rejects_unknown_kb(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["ingest.py", "--kb", "nosuchkb"])
    with pytest.raises(SystemExit):
        ingest.main()
