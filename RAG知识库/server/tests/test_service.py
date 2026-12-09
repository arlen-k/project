"""智能客服：多客服实例隔离、问答库命中、用指定知识库回答、中途断开的记录、预览接口、留言。"""
import asyncio
import json

import pytest

import faq_match
import service
import service_db as db


class FakeChain:
    """代替大模型：按顺序吐出几段文字，记下收到的资料。"""

    def __init__(self, tokens=("您好，", "退货流程", "是这样的：", "第一步……")):
        self.tokens, self.inputs = tokens, []

    async def astream(self, x):
        self.inputs.append(x)
        for t in self.tokens:
            yield t


@pytest.fixture
def fake_llm(monkeypatch):
    chain = FakeChain()
    monkeypatch.setattr(service, "cs_chain", lambda: chain)
    return chain


def events(r) -> list[dict]:
    return [json.loads(line) for line in r.text.splitlines() if line.strip()]


def test_default_bot_and_unknown_bot(client):
    assert client.get("/service/bots").json()[0]["id"] == "default"
    assert client.get("/service/widget").status_code == 200
    assert client.get("/service/widget?bot=nosuch").status_code == 404
    assert client.delete("/service/bots/default").status_code == 400


def test_bot_crud_and_copy_settings(client):
    src = client.post("/service/bots", json={"name": "售前"}).json()["id"]
    client.put(f"/service/settings?bot={src}", json={"welcome": "售前欢迎语"})
    copy = client.post("/service/bots", json={"name": "售前副本", "copy_from": src}).json()
    assert client.get(f"/service/settings?bot={copy['id']}").json()["welcome"] == "售前欢迎语"
    assert client.put(f"/service/bots/{copy['id']}", json={"name": "改名"}).json()["name"] == "改名"
    for b in (src, copy["id"]):
        assert client.delete(f"/service/bots/{b}").status_code == 200
    assert client.get(f"/service/settings?bot={src}").status_code == 404


def test_settings_faq_logs_leads_are_isolated(client, new_bot):
    a, b = new_bot("甲"), new_bot("乙")
    client.put(f"/service/settings?bot={a}", json={"name": "小甲"})
    assert client.get(f"/service/settings?bot={b}").json()["name"] != "小甲"

    faq = {"question": "营业时间", "answer": "9 点到 18 点", "similar": []}
    assert client.post(f"/service/faq?bot={a}", json=faq).status_code == 200
    assert client.post(f"/service/faq?bot={b}", json=faq).status_code == 200  # 不同客服可以有同样的问题
    assert client.post(f"/service/faq?bot={a}", json=faq).status_code == 409
    fid = client.get(f"/service/faq?bot={a}").json()[0]["id"]
    assert client.delete(f"/service/faq/{fid}?bot={b}").status_code == 404  # 不能删别的客服的问答

    client.post(f"/service/leads?bot={a}", json={"contact": "13800000000", "question": "q"})
    assert len(client.get(f"/service/leads?bot={a}").json()) == 1
    assert client.get(f"/service/leads?bot={b}").json() == []
    assert client.get(f"/service/stats?bot={a}").json()["leads_new"] == 1


def test_settings_kb_must_exist(client, new_bot, new_kb):
    bot, kb = new_bot(), new_kb()
    assert client.put(f"/service/settings?bot={bot}", json={"kb": "nosuch"}).status_code == 400
    assert client.put(f"/service/settings?bot={bot}", json={"kb": kb}).json()["kb"] == kb


def test_faq_hit_only_in_own_bot(client, new_bot, fake_llm):
    a, b = new_bot("甲"), new_bot("乙")
    client.post(f"/service/faq?bot={a}", json={"question": "怎么退货", "answer": "七天内申请", "similar": []})
    ev_a = events(client.post(f"/service/chat/stream?bot={a}", json={"question": "怎么退货"}))
    assert ev_a[0]["kind"] == "faq" and ev_a[1]["text"] == "七天内申请"
    ev_b = events(client.post(f"/service/chat/stream?bot={b}", json={"question": "怎么退货"}))
    assert ev_b[0]["kind"] == "kb" and ev_b[-1]["kind"] == "kb"
    logs_a = client.get(f"/service/logs?bot={a}").json()
    assert logs_a["total"] == 1 and logs_a["items"][0]["kind"] == "faq"


def test_answers_from_bot_kb_and_preview_is_separate(client, new_bot, new_kb, fake_llm):
    kb = new_kb()
    client.post(f"/kbs/{kb}/documents", files={"file": ("退货.md", "# 退货\n\n七天无理由退货".encode(), "text/markdown")})
    bot = new_bot(kb=kb)

    meta = events(client.post(f"/service/chat/stream?bot={bot}", json={"question": "退货"}))[0]
    assert "sources" not in meta and "faq" not in meta  # 客户接口不返回文件名
    assert {d.metadata["source"] for d in fake_llm.inputs[-1]["docs"]} == {"退货.md"}

    meta = events(client.post(f"/service/chat/preview?bot={bot}", json={"question": "退货"}))[0]
    assert meta["sources"][0] == meta["sources"][0] | {"kb": kb, "source": "退货.md"}
    body = client.post(f"/service/chat/stream?bot={bot}", json={"question": "退货", "preview": True})
    assert "sources" not in events(body)[0]  # 传 preview 也没用


def test_abort_mid_stream_logs_partial_answer(new_bot, fake_llm, monkeypatch):
    bot = new_bot()
    logged = []
    monkeypatch.setattr(db, "add_log", lambda **kw: logged.append(kw) or 1)

    async def run():
        resp = await service._chat(service.ChatIn(question="怎么退货"), bot, preview=False)
        agen = resp.body_iterator
        for _ in range(3):  # meta + 两段回答之后客户关掉页面
            await agen.__anext__()
        await agen.aclose()

    asyncio.run(run())
    assert logged[-1]["kind"] == "kb" and logged[-1]["answer"] == "您好，退货流程" and logged[-1]["bot"] == bot


def test_faq_match_failure_falls_back_to_kb(client, new_bot, fake_llm, monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("向量 API 挂了")

    monkeypatch.setattr(faq_match, "match", boom)
    ev = events(client.post(f"/service/chat/stream?bot={new_bot()}", json={"question": "你好"}))
    assert ev[0]["kind"] == "kb" and ev[-1]["type"] == "done"


def test_faq_warmup_never_raises(monkeypatch):
    monkeypatch.setattr(faq_match, "_get_index", lambda bot: (_ for _ in ()).throw(RuntimeError("连不上")))
    faq_match.warmup()


def test_delete_bot_removes_its_data(client, new_bot, fake_llm):
    bot = new_bot()
    client.put(f"/service/settings?bot={bot}", json={"welcome": "欢迎"})
    client.post(f"/service/faq?bot={bot}", json={"question": "q", "answer": "a", "similar": []})
    client.post(f"/service/leads?bot={bot}", json={"contact": "abc@x.com"})
    client.post(f"/service/chat/stream?bot={bot}", json={"question": "你好"})
    tables = ("bot_settings", "faq", "logs", "leads")

    def counts():
        with db.connect() as c:
            return [c.execute(f"SELECT COUNT(*) FROM {t} WHERE bot = ?", (bot,)).fetchone()[0] for t in tables]

    assert all(n > 0 for n in counts())  # 删除前每张表都有它的数据，下面的"删干净"才有意义
    assert client.delete(f"/service/bots/{bot}").status_code == 200
    assert counts() == [0, 0, 0, 0]


def test_feedback_only_on_own_bot_logs(client, new_bot, fake_llm):
    a, b = new_bot("甲"), new_bot("乙")
    log_id = events(client.post(f"/service/chat/stream?bot={a}", json={"question": "你好"}))[-1]["log_id"]
    assert client.post(f"/service/logs/{log_id}/feedback?bot={b}", json={"value": -1}).status_code == 404
    assert client.get(f"/service/logs?bot={a}").json()["items"][0]["feedback"] is None
    assert client.post(f"/service/logs/{log_id}/feedback?bot={a}", json={"value": 1}).status_code == 200
    assert client.get(f"/service/logs?bot={a}").json()["items"][0]["feedback"] == 1


def test_empty_model_answer_falls_back_to_handoff(client, new_bot, monkeypatch):
    # 推理模型想完了没给回答 / 什么都没输出：按"没答上"处理，不能给客户一条空回复还记成已回答
    monkeypatch.setattr(service, "cs_chain", lambda: FakeChain(tokens=()))
    bot = new_bot()
    ev = events(client.post(f"/service/chat/stream?bot={bot}", json={"question": "你好"}))
    types = [e["type"] for e in ev]
    assert "fallback" in types and "handoff" in types and ev[-1]["kind"] == "none"
    assert client.get(f"/service/logs?bot={bot}").json()["items"][0]["kind"] == "none"


def test_one_bot_rebuilding_faq_does_not_block_others(new_bot, monkeypatch):
    import threading
    import time

    a, b = new_bot("甲"), new_bot("乙")
    db.save_faq(b, "营业时间", "9 点到 18 点", [])
    faq_match.match("营业时间", 1, b)  # 乙的索引先建好
    db.save_faq(a, "甲独有的问题", "答案", [])  # 甲的新问法要算向量；问答库改动也会让乙的索引过期

    started, release = threading.Event(), threading.Event()
    real_embed = faq_match._embed

    def slow_embed(texts):
        if "甲独有的问题" in texts:  # 只拖慢甲的重建
            started.set()
            release.wait(10)
        return real_embed(texts)

    monkeypatch.setattr(faq_match, "_embed", slow_embed)
    t = threading.Thread(target=faq_match.match, args=("甲独有的问题", 1, a))
    t.start()
    try:
        assert started.wait(5)
        t0 = time.monotonic()
        assert faq_match.match("营业时间", 1, b)[0]["score"] == 1.0  # 甲还卡在算向量，乙照常匹配
        assert time.monotonic() - t0 < 2
    finally:
        release.set()
        t.join(10)
