"""HTTP 接口：跨站拦截、知识库增删改查、文档上传 / 查看 / 删除、出错时数据保持一致。"""
from pathlib import Path

import api
import config
from conftest import chunks_of


def test_cross_site_origin_rejected(client):
    assert client.get("/kbs", headers={"Origin": "https://evil.example"}).status_code == 403
    assert client.get("/kbs", headers={"Origin": "http://127.0.0.1"}).status_code == 200
    assert client.get("/kbs").status_code == 200  # Next.js 转发的请求不带 Origin


def test_unknown_host_rejected_against_dns_rebinding(client):
    # DNS 重绑定：恶意网页的域名解析到 127.0.0.1，Origin 和 Host 都是它的域名，只比较两者挡不住
    r = client.get("/kbs", headers={"Host": "evil.test:8000", "Origin": "http://evil.test:8000"})
    assert r.status_code == 400
    assert client.get("/kbs", headers={"Host": "localhost:8000"}).status_code == 200


def test_health_is_cheap_and_reports_provider(client):
    h = client.get("/health").json()
    assert h["ok"] and h["provider"] == "deepseek" and "chunks" not in h


def test_kb_crud(client):
    created = client.post("/kbs", json={"name": "产品资料", "description": "说明"}).json()
    kb = created["id"]
    assert created["chunks"] == 0
    assert any(k["id"] == kb for k in client.get("/kbs").json())
    updated = client.put(f"/kbs/{kb}", json={"name": "产品资料 v2"}).json()
    assert updated["name"] == "产品资料 v2" and updated["chunks"] == 0  # 和列表里的字段一致
    assert client.post("/kbs", json={"name": "  "}).status_code == 400
    assert client.delete(f"/kbs/{kb}").status_code == 200
    assert client.get(f"/kbs/{kb}/documents").status_code == 404
    assert client.delete("/kbs/default").status_code == 409


def test_upload_list_view_delete(client, new_kb):
    kb = new_kb()
    r = client.post(f"/kbs/{kb}/documents", files={"file": ("说明.md", "# 说明\n\n内容".encode(), "text/markdown")})
    assert r.status_code == 200 and r.json()["chunks"] >= 1
    docs = client.get(f"/kbs/{kb}/documents").json()
    assert [d["name"] for d in docs] == ["说明.md"] and docs[0]["size"]
    assert "说明.md" not in {d["name"] for d in client.get("/kbs/default/documents").json()}  # 不会混进默认库
    view = client.get(f"/kbs/{kb}/documents/说明.md/file")
    assert view.status_code == 200 and "内容" in view.text
    assert client.delete(f"/kbs/{kb}/documents/说明.md").status_code == 200
    assert client.get(f"/kbs/{kb}/documents").json() == []
    assert not (config.kb_docs_dir(kb) / "说明.md").exists()


def test_uploaded_html_is_sandboxed(client, new_kb):
    kb = new_kb()
    client.post(f"/kbs/{kb}/documents",
                files={"file": ("evil.html", "<p>公司简介</p><script>alert(1)</script>".encode(), "text/html")})
    r = client.get(f"/kbs/{kb}/documents/evil.html/file")
    assert r.headers["content-security-policy"] == "sandbox"
    assert r.headers["x-content-type-options"] == "nosniff"


def test_unsupported_and_unknown(client, new_kb):
    kb = new_kb()
    assert client.post(f"/kbs/{kb}/documents", files={"file": ("a.exe", b"x", "application/octet-stream")}).status_code == 400
    assert client.post("/kbs/nosuch/documents", files={"file": ("a.md", b"# a\n\nx", "text/markdown")}).status_code == 404
    assert client.get(f"/kbs/{kb}/documents/nofile.pdf/file").status_code == 404
    assert client.delete(f"/kbs/{kb}/documents/nofile.pdf").status_code == 404


def test_path_traversal_stays_inside_kb(client, new_kb):
    kb = new_kb()
    secret = config.HOME / "secret.txt"
    secret.write_text("机密", encoding="utf-8")
    for name in ["..%2F..%2Fsecret.txt", "..%5C..%5Csecret.txt"]:
        r = client.get(f"/kbs/{kb}/documents/{name}/file")
        assert r.status_code == 404 and "机密" not in r.text


def test_upload_when_original_locked_returns_409_and_keeps_data(client, new_kb, monkeypatch):
    kb = new_kb()
    client.post(f"/kbs/{kb}/documents", files={"file": ("a.md", "# A\n\n旧内容".encode(), "text/markdown")})
    before = chunks_of(kb, "a.md")
    real = api.os.replace

    def locked(src, dst):
        if Path(src).parent == config.kb_docs_dir(kb):
            raise PermissionError(32, "另一个程序正在使用此文件")
        return real(src, dst)

    monkeypatch.setattr(api.os, "replace", locked)
    r = client.post(f"/kbs/{kb}/documents", files={"file": ("a.md", "# A\n\n新内容".encode(), "text/markdown")})
    assert r.status_code == 409 and chunks_of(kb, "a.md") == before
    assert client.delete(f"/kbs/{kb}/documents/a.md").status_code == 409
    assert chunks_of(kb, "a.md") == before


def test_upload_embedding_failure_returns_503_and_keeps_old(client, new_kb, embed_fail):
    kb = new_kb()
    client.post(f"/kbs/{kb}/documents", files={"file": ("a.md", "# A\n\n旧内容".encode(), "text/markdown")})
    before = chunks_of(kb, "a.md")
    with embed_fail():
        r = client.post(f"/kbs/{kb}/documents", files={"file": ("a.md", "# A\n\n新内容".encode(), "text/markdown")})
    assert r.status_code == 503
    assert chunks_of(kb, "a.md") == before
    assert "旧内容" in (config.kb_docs_dir(kb) / "a.md").read_text(encoding="utf-8")
    assert not any(config.UPLOAD_TMP.glob("*/*.md"))  # 临时文件清理干净


def test_chat_stream_searches_requested_kb(client, new_kb, monkeypatch):
    kb = new_kb()
    client.post(f"/kbs/{kb}/documents", files={"file": ("政策.md", "# 政策\n\n退货七天无理由".encode(), "text/markdown")})
    seen = {}

    class FakeChain:
        async def astream(self, x):
            seen["docs"] = x["docs"]
            yield "好的"

    monkeypatch.setattr(api, "answer_chain", lambda model=None: FakeChain())
    r = client.post("/chat/stream", json={"question": "退货政策", "kb": kb})
    first = r.text.splitlines()[0]
    assert r.status_code == 200 and f'"kb": "{kb}"' in first and "政策.md" in first
    assert {d.metadata["source"] for d in seen["docs"]} == {"政策.md"}
    assert client.post("/chat/stream", json={"question": "x", "kb": "nosuch"}).status_code == 404
    assert client.post("/chat/stream", json={"question": "x", "model": "gpt-x"}).status_code == 400
