"""智能客服接口（挂在 /service 下）。

客户提问的处理顺序：
  1. 问答库(FAQ)：和标准问题 / 相似问法语义匹配，相似度够高就直接回复标准答案（快、口径统一，不调用大模型）
  2. 知识库：问答库没命中，就用知识库文档 + 大模型，按客服口吻回答（不暴露文件名）
  3. 兜底：资料里也没有，回复兜底话术 + "您是不是想问"，并让客户留下联系方式转人工
每次问答都记到对话记录里，没答上、被点"没用"的问题可以一键加进问答库。

可以建多个客服实例（bot），每个有自己的设置（包括用哪个知识库）、问答库、对话记录和留言。
下面的接口都带查询参数 ?bot=<id>，不带就是默认客服 default；客户页面是 /kefu?bot=<id>。

接口：
    GET    /service/bots             客服实例列表      POST /service/bots         新建 {"name", "copy_from"?}
    PUT    /service/bots/{id}        改名称 {"name"}   DELETE /service/bots/{id}  删除（连同它的问答库、记录、留言）
    POST   /service/chat/stream      客服对话（NDJSON 流）
    POST   /service/chat/preview     后台预览：同上，多返回命中详情、引用文件、原始报错（前端要登录才能调）
    GET    /service/widget           客服页面需要的配置：名称、欢迎语、快捷问题、是否可留言
    GET    /service/faq?q=           问答库列表        POST /service/faq          新增
    PUT    /service/faq/{id}         修改              DELETE /service/faq/{id}   删除
    POST   /service/faq/test         测试匹配：返回最相似的几条和相似度
    POST   /service/faq/import       从 Excel / CSV 批量导入（列：问题、答案、相似问法）
    GET    /service/faq/template     下载导入模板
    GET    /service/settings         客服设置          PUT /service/settings      修改
    GET    /service/logs             对话记录（filter=all/unresolved/faq/kb/down）
    POST   /service/logs/{id}/feedback   客户点"有用 / 没用"
    GET    /service/stats            最近 N 天的统计
    POST   /service/leads            客户留言          GET /service/leads         留言列表
    PUT    /service/leads/{id}       标记留言已处理
"""
import csv
import io
import json
import logging
import re
import threading
import time
from functools import lru_cache
from typing import Annotated, Literal

import faq_match
import kb as kbs
import service_db as db
from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response, StreamingResponse
from langchain_core.output_parsers import StrOutputParser
from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder
from langchain_core.runnables import RunnablePassthrough
from llm import chat_model
from pydantic import BaseModel, Field
from rag_chain import arewrite_question, format_docs
from retrieval import retrieve

router = APIRouter(prefix="/service", tags=["智能客服"])
logger = logging.getLogger("service")

MAX_HISTORY = 6
NO_ANSWER = "[[NO_ANSWER]]"  # 大模型判断资料里没有答案时只输出这个标记，后端换成兜底话术

CS_PROMPT = ChatPromptTemplate.from_messages([
    ("system",
     "你是{who}。{persona}\n"
     "规则：\n"
     "1. 只根据下面<资料>里的内容回答，资料里没有的信息（价格、政策、承诺、时间等）一律不要编造；\n"
     "2. 不要提“资料”“知识库”“文档”“来源”这些词，也不要标注出处，直接用客服的口吻回答；\n"
     "3. 资料只能回答一部分时，回答能确定的部分，并告诉客户其余的可以联系人工客服确认；\n"
     "4. 客户只是打招呼、道谢、道别时，礼貌简短地回应，不需要资料；\n"
     "5. 除第 4 条外，如果资料和问题无关、完全无法回答，只输出 {marker}，不要输出任何其他内容；\n"
     "6. 回答简洁，一般不超过 200 字；有操作步骤时用编号列表。\n\n"
     "<资料>\n{context}\n</资料>"),
    MessagesPlaceholder("history", optional=True),
    ("human", "{question}"),
])


@lru_cache
def cs_chain():
    llm = chat_model(temperature=0.3)  # 回答长度靠提示词第 6 条控制；不设 max_tokens，推理模型的上限里包含思维链
    return (RunnablePassthrough.assign(context=lambda x: format_docs(x["docs"]) or "（无）")
            | CS_PROMPT | llm | StrOutputParser())


def _bot(bot: str = Query(db.DEFAULT_BOT, max_length=32, description="客服实例 id")) -> str:
    if not db.get_bot(bot):
        raise HTTPException(404, f"没有这个客服：{bot}")
    return bot


Bot = Annotated[str, Depends(_bot)]  # 接口参数写 bot: Bot，就会校验 ?bot= 对应的客服存在


def _line(event: dict) -> str:
    return json.dumps(event, ensure_ascii=False) + "\n"


def _brief_sources(docs, kb: str) -> list[dict]:
    return [{"kb": kb, "source": d.metadata.get("source"), "page": d.metadata.get("page"),
             "section": d.metadata.get("section"), "score": d.metadata.get("score")} for d in docs]


def _marker_tail(text: str) -> int:
    """text 末尾有多少个字符可能是 NO_ANSWER 标记的开头（这部分先不发出去）。"""
    for n in range(min(len(text), len(NO_ANSWER) - 1), 0, -1):
        if NO_ANSWER.startswith(text[-n:]):
            return n
    return 0


# ---------------------------------------------------------------- 客服对话

class Turn(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class ChatIn(BaseModel):
    question: str = Field(min_length=1, max_length=1000)
    history: list[Turn] = Field([], max_length=50)
    session: str | None = Field(None, max_length=100)


@router.post("/chat/stream")
async def chat_stream(req: ChatIn, bot: Bot):
    """客户用：不返回命中详情、引用的文件和原始报错。"""
    return await _chat(req, bot, preview=False)


@router.post("/chat/preview")
async def chat_preview(req: ChatIn, bot: Bot):
    """后台预览：多返回命中详情、引用的文件、原始报错（前端只允许登录后调用）。"""
    return await _chat(req, bot, preview=True)


async def _chat(req: ChatIn, bot: str, preview: bool):
    started = time.time()
    s = await run_in_threadpool(db.get_settings, bot)
    question = req.question.strip()
    history = [(t.role.replace("assistant", "ai"), t.content) for t in req.history[-MAX_HISTORY:] if t.content]
    query = await arewrite_question(question, history)  # 追问（"那要多久"）先补全成完整问题
    try:
        matches = await run_in_threadpool(faq_match.match, query, 3, bot)
    except Exception:  # 问答库向量暂时算不出来（在线向量 API 超时等）：跳过问答库，直接用知识库回答
        logger.exception("问答库匹配失败，本次跳过问答库")
        matches = []
    top = matches[0] if matches else None

    async def gen():
        log = {"bot": bot, "session": req.session, "question": question,
               "query": query if query != question else None, "kind": "none", "answer": "", "sources": []}
        log_id = None
        try:
            if top and top["score"] >= s["faq_threshold"]:
                f = top["faq"]
                await run_in_threadpool(db.hit_faq, f["id"])
                log.update(kind="faq", faq_id=f["id"], score=top["score"], answer=f["answer"])
                yield _line({"type": "meta", "kind": "faq", "query": log["query"],
                             "faq": {"id": f["id"], "question": f["question"], "score": top["score"]}})
                yield _line({"type": "delta", "text": f["answer"]})
            else:
                docs = await run_in_threadpool(lambda: retrieve(query, kb=s["kb"])) if s["use_kb"] else []
                log["sources"] = _brief_sources(docs, s["kb"])
                meta = {"type": "meta", "kind": "kb", "query": log["query"]}
                if preview:
                    meta["sources"] = log["sources"]
                    if top:
                        meta["faq"] = {"id": top["faq"]["id"], "question": top["faq"]["question"], "score": top["score"]}
                yield _line(meta)

                who = f"{s['company']}的在线客服“{s['name']}”" if s["company"] else f"在线客服“{s['name']}”"
                chain = cs_chain()
                answer, pending = "", ""
                # 边输出边更新记录：客户中途关掉页面时（CancelledError / GeneratorExit 不经过下面的 except），
                # finally 记下的是已经发出去的那部分回答，而不是"没答上"
                async for token in chain.astream({"who": who, "persona": s["persona"], "marker": NO_ANSWER,
                                                  "docs": docs, "history": history, "question": question}):
                    pending += token
                    if NO_ANSWER in pending:
                        pending = pending.split(NO_ANSWER, 1)[0]
                        break
                    keep = _marker_tail(pending)
                    out, pending = pending[:len(pending) - keep], pending[len(pending) - keep:]
                    if out:
                        answer += out
                        log.update(kind="kb", answer=answer.strip())
                        yield _line({"type": "delta", "text": out})
                if pending.strip():
                    answer += pending
                    log.update(kind="kb", answer=answer.strip())
                    yield _line({"type": "delta", "text": pending})

                # 完全答不上（输出了标记，或者什么都没输出，比如推理模型想完了却没给回答）：兜底话术 + 您是不是想问 + 留言
                if not answer.strip():
                    log.update(kind="none", answer=s["fallback"])
                    yield _line({"type": "fallback"})
                    yield _line({"type": "delta", "text": s["fallback"]})
                    suggest = [{"id": m["faq"]["id"], "question": m["faq"]["question"]}
                               for m in matches if m["score"] >= s["suggest_threshold"]]
                    if suggest:
                        yield _line({"type": "suggest", "items": suggest})
                    if s["handoff"]:
                        yield _line({"type": "handoff"})
                else:
                    log.update(kind="kb", answer=answer.strip())
        except Exception as e:  # 流已经开始，只能在流里报告错误
            log.update(kind="error", answer=f"{type(e).__name__}: {e}")
            yield _line({"type": "error", "message": log["answer"] if preview else "客服暂时有点忙，请稍后再试"})
        finally:  # 客户中途关掉页面也记录
            log["duration_ms"] = int((time.time() - started) * 1000)
            log_id = db.add_log(**log)
        yield _line({"type": "done", "log_id": log_id, "kind": log["kind"]})

    return StreamingResponse(gen(), media_type="application/x-ndjson")


@router.get("/widget")
def widget(bot: Bot):
    s = db.get_settings(bot)
    quick = [q for q in s["quick_questions"] if q.strip()] or db.top_faq_questions(bot, 4)
    return {"name": s["name"], "company": s["company"], "welcome": s["welcome"],
            "quick": quick[:6], "handoff": s["handoff"]}


# ---------------------------------------------------------------- 问答库

class FaqIn(BaseModel):
    question: str = Field(min_length=1, max_length=500)
    answer: str = Field(min_length=1, max_length=5000)
    similar: list[str] = []
    enabled: bool = True


class TestIn(BaseModel):
    question: str = Field(min_length=1, max_length=1000)


def _check_faq(f: FaqIn) -> None:
    if not f.question.strip() or not f.answer.strip():
        raise HTTPException(400, "问题和答案都不能为空")


@router.get("/faq")
def faq_list(bot: Bot, q: str = ""):
    return db.list_faq(bot, q.strip())


@router.post("/faq")
def faq_create(f: FaqIn, bot: Bot):
    _check_faq(f)
    if db.find_faq_by_question(bot, f.question):
        raise HTTPException(409, f"问答库里已经有“{f.question.strip()}”了")
    return db.save_faq(bot, f.question, f.answer, f.similar, f.enabled)


@router.put("/faq/{faq_id}")
def faq_update(faq_id: int, f: FaqIn, bot: Bot):
    _check_faq(f)
    same = db.find_faq_by_question(bot, f.question)
    if same and same["id"] != faq_id:
        raise HTTPException(409, f"问答库里已经有“{f.question.strip()}”了")
    saved = db.save_faq(bot, f.question, f.answer, f.similar, f.enabled, faq_id)
    if not saved:
        raise HTTPException(404, "这条问答不存在")
    return saved


@router.delete("/faq/{faq_id}")
def faq_delete(faq_id: int, bot: Bot):
    if not db.delete_faq(bot, faq_id):
        raise HTTPException(404, "这条问答不存在")
    return {"deleted": faq_id}


@router.post("/faq/test")
def faq_test(t: TestIn, bot: Bot):
    s = db.get_settings(bot)
    return {"matches": faq_match.match(t.question, 5, bot),
            "faq_threshold": s["faq_threshold"], "suggest_threshold": s["suggest_threshold"]}


TEMPLATE_ROWS = [
    ["问题", "答案", "相似问法（多个用 | 分隔）"],
    ["你们的营业时间是？", "我们的营业时间是周一至周五 9:00-18:00，节假日休息。", "几点上班|周末营业吗|什么时候有人"],
    ["怎么申请退货？", "收到商品 7 天内可以申请退货：1. 在订单页点击“申请售后”；2. 选择退货原因；3. 按提示寄回商品。", "如何退货|退货流程|不想要了怎么退"],
]


@router.get("/faq/template")
def faq_template():
    buf = io.StringIO()
    csv.writer(buf).writerows(TEMPLATE_ROWS)
    return Response("﻿" + buf.getvalue(), media_type="text/csv; charset=utf-8",  # 带 BOM，Excel 打开不乱码
                    headers={"Content-Disposition": "attachment; filename*=UTF-8''faq-template.csv"})


def _read_table(name: str, data: bytes) -> list[list[str]]:
    if name.lower().endswith(".xlsx"):
        from openpyxl import load_workbook
        ws = load_workbook(io.BytesIO(data), read_only=True, data_only=True).active
        return [["" if v is None else str(v) for v in row] for row in ws.iter_rows(values_only=True)]
    for enc in ("utf-8-sig", "gb18030"):
        try:
            text = data.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:
        raise HTTPException(400, "文件编码无法识别，请另存为 UTF-8 的 CSV 或 Excel")
    return list(csv.reader(io.StringIO(text)))


def _import_rows(bot: str, rows: list[list[str]]) -> dict:
    # 在前 10 行里找表头：包含"问题"和"答案/回答"的那一行
    head = None
    for i, row in enumerate(rows[:10]):
        cells = [c.strip() for c in row]
        qi = next((j for j, c in enumerate(cells) if c.startswith(("问题", "标准问题", "问"))), None)
        ai = next((j for j, c in enumerate(cells) if c.startswith(("答案", "回答", "标准答案", "答"))), None)
        if qi is not None and ai is not None:
            si = next((j for j, c in enumerate(cells) if "相似" in c), None)
            head = (i, qi, ai, si)
            break
    if head is None:
        raise HTTPException(400, "没找到表头：第一行需要有“问题”和“答案”两列（可选“相似问法”列）")
    start, qi, ai, si = head
    added = updated = skipped = 0
    for row in rows[start + 1:]:
        cell = lambda j: row[j].strip() if j is not None and j < len(row) and row[j] else ""  # noqa: E731
        q, a = cell(qi), cell(ai)
        if not q or not a:
            skipped += 1
            continue
        similar = [x for x in re.split(r"[|｜\n；;]", cell(si)) if x.strip()]
        old = db.find_faq_by_question(bot, q)
        if old:
            db.save_faq(bot, q, a, old["similar"] + similar, old["enabled"], old["id"])
            updated += 1
        else:
            db.save_faq(bot, q, a, similar)
            added += 1
    return {"added": added, "updated": updated, "skipped": skipped}


@router.post("/faq/import")
async def faq_import(bot: Bot, file: UploadFile = File(...)):
    name = file.filename or ""
    if not name.lower().endswith((".xlsx", ".csv")):
        raise HTTPException(400, "只支持 .xlsx 和 .csv")
    data = await file.read()
    rows = await run_in_threadpool(_read_table, name, data)
    result = await run_in_threadpool(_import_rows, bot, rows)
    # 后台先把新问法的向量算好，免得第一个客户提问时现算（导入几千条时要很久）
    threading.Thread(target=faq_match.warmup, args=(bot,), daemon=True).start()
    return result


# ---------------------------------------------------------------- 设置

class SettingsIn(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=30)
    company: str | None = Field(None, max_length=50)
    welcome: str | None = Field(None, max_length=500)
    fallback: str | None = Field(None, min_length=1, max_length=500)
    persona: str | None = Field(None, max_length=1000)
    quick_questions: list[str] | None = None
    use_kb: bool | None = None
    kb: str | None = Field(None, max_length=32)  # 用哪个知识库回答
    handoff: bool | None = None
    faq_threshold: float | None = Field(None, ge=0.5, le=1)
    suggest_threshold: float | None = Field(None, ge=0.3, le=1)


@router.get("/settings")
def settings_get(bot: Bot):
    return db.get_settings(bot)


@router.put("/settings")
def settings_put(s: SettingsIn, bot: Bot):
    patch = s.model_dump(exclude_none=True)
    if "quick_questions" in patch:
        patch["quick_questions"] = [q.strip() for q in patch["quick_questions"] if q.strip()][:6]
    if "kb" in patch:
        try:
            kbs.require(patch["kb"])
        except kbs.NotFound:
            raise HTTPException(400, f"没有这个知识库：{patch['kb']}") from None
    return db.save_settings(bot, patch)


# ---------------------------------------------------------------- 对话记录 / 统计

class FeedbackIn(BaseModel):
    value: Literal[1, -1] | None


@router.get("/logs")
def logs(bot: Bot, filter: str = "all", q: str = "", limit: int = 50, offset: int = 0):
    return db.list_logs(bot, filter, q.strip(), max(1, min(limit, 200)), max(0, offset))


@router.post("/logs/{log_id}/feedback")
def feedback(log_id: int, f: FeedbackIn, bot: Bot):
    if not db.set_feedback(bot, log_id, f.value):  # 只能评价这个客服自己的记录
        raise HTTPException(404, "记录不存在")
    return {"id": log_id, "feedback": f.value}


@router.get("/stats")
def stats(bot: Bot, days: int = 7):
    return db.stats(bot, max(1, min(days, 365)))


# ---------------------------------------------------------------- 客户留言

class LeadIn(BaseModel):
    contact: str = Field(min_length=3, max_length=100)
    name: str = Field("", max_length=50)
    message: str = Field("", max_length=1000)
    question: str = Field("", max_length=1000)
    session: str | None = None


class LeadStatus(BaseModel):
    status: Literal["new", "done"]


@router.post("/leads")
def lead_create(l: LeadIn, bot: Bot):
    if not l.contact.strip():
        raise HTTPException(400, "请留下联系方式")
    return {"id": db.add_lead(bot, l.session, l.name, l.contact, l.message, l.question)}


@router.get("/leads")
def lead_list(bot: Bot, status: str | None = None):
    return db.list_leads(bot, status if status in ("new", "done") else None)


@router.put("/leads/{lead_id}")
def lead_status(lead_id: int, s: LeadStatus, bot: Bot):
    if not db.set_lead_status(bot, lead_id, s.status):
        raise HTTPException(404, "留言不存在")
    return {"id": lead_id, "status": s.status}


# ---------------------------------------------------------------- 客服实例

class BotIn(BaseModel):
    name: str = Field(min_length=1, max_length=30)
    copy_from: str | None = Field(None, max_length=32)  # 从哪个客服复制设置（不复制问答库和记录）


class BotPatch(BaseModel):
    name: str = Field(min_length=1, max_length=30)


def _bot_info(b: dict) -> dict:
    s = db.get_settings(b["id"])
    return b | {"display_name": s["name"], "kb": s["kb"]}


@router.get("/bots")
def bot_list():
    return [_bot_info(b) for b in db.list_bots()]


@router.post("/bots")
def bot_create(b: BotIn):
    if not b.name.strip():
        raise HTTPException(400, "名称不能为空")
    settings = None
    if b.copy_from:
        if not db.get_bot(b.copy_from):
            raise HTTPException(404, f"没有这个客服：{b.copy_from}")
        settings = db.get_settings(b.copy_from)
    return _bot_info(db.add_bot(b.name, settings))


@router.put("/bots/{bot_id}")
def bot_rename(bot_id: str, b: BotPatch):
    if not db.get_bot(bot_id):
        raise HTTPException(404, f"没有这个客服：{bot_id}")
    if not b.name.strip():
        raise HTTPException(400, "名称不能为空")
    return _bot_info(db.rename_bot(bot_id, b.name))


@router.delete("/bots/{bot_id}")
def bot_delete(bot_id: str):
    if bot_id == db.DEFAULT_BOT:
        raise HTTPException(400, "默认客服不能删除")
    if not db.get_bot(bot_id):
        raise HTTPException(404, f"没有这个客服：{bot_id}")
    db.remove_bot(bot_id)
    return {"deleted": bot_id}
