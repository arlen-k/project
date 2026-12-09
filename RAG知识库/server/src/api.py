"""FastAPI 后端。

启动（在 server 目录）：uvicorn api:app --app-dir src --port 8000
接口（知识库 id 默认是 default；其他知识库的 id 见 GET /kbs）：
    GET    /kbs                         知识库列表 [{"id", "name", "description", "created", "chunks"}]
    POST   /kbs                         新建知识库 {"name", "description"?}
    PUT    /kbs/{kb}                    改名称 / 说明 {"name"?, "description"?}
    DELETE /kbs/{kb}                    删除知识库（向量 + 原文件）；默认知识库、有客服在用的不能删
    GET    /kbs/{kb}/documents          已入库的文档列表 [{"name", "chunks", "size", "updated"}]
    POST   /kbs/{kb}/documents          上传文件并入库（multipart，字段 file；格式见 parsers.SUPPORTED）
    GET    /kbs/{kb}/documents/{name}/file  原文件（PDF / 图片 / 文本在浏览器里直接打开，Office 文件会下载）
    DELETE /kbs/{kb}/documents/{name}   删除文档（切片 + 原文件）
    POST   /ask          {"question", "kb"?}  -> {"answer", "sources"}
    POST   /ask/stream   {"question", "kb"?}  -> 纯文本流（打字机效果）
    POST   /chat/stream  {"question", "history": [{"role", "content"}], "kb"?, "model"?, "sources"?: [文件名]}
                         -> NDJSON 流，每行一个事件：
                            {"type": "sources", "sources": [...], "query": 改写后的检索问题|null}  先发检索到的片段
                            {"type": "delta", "text": "..."}       再逐段发答案
                            {"type": "error", "message": "..."}    中途出错
                         sources 每项：{"kb", "source", "page", "section", "score"(重排分 0~1), "text"}
    GET    /health       {"ok", "provider", "llm", "models", "retrieval", "formats"}
    /service/...         智能客服：客服实例、问答库、客服对话、对话记录、留言、设置（见 service.py）
"""
import json
import os
import shutil
from collections import Counter
from contextlib import asynccontextmanager
from pathlib import Path, PurePath
from typing import BinaryIO, Literal
from urllib.parse import quote, urlsplit
from uuid import uuid4

import config
import faq_match
import kb as kbs
import retrieval
import service
import store
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from files import force_unlink
from ingest import ingest
from parsers import SUPPORTED, _read_text, is_supported
from pydantic import BaseModel, Field
from rag_chain import answer_chain, arewrite_question, rag_chain
from retrieval import retrieve
from starlette.middleware.trustedhost import TrustedHostMiddleware
from store import get_store


@asynccontextmanager
async def lifespan(_: FastAPI):
    # 启动时先加载向量模型、关键词索引、重排模型（几十秒），加载完才开始监听端口，避免首批请求并发加载
    await run_in_threadpool(retrieval.warmup)
    await run_in_threadpool(faq_match.warmup)  # 客服问答库的向量
    yield


app = FastAPI(title="本地 RAG 知识库", lifespan=lifespan)
app.include_router(service.router)  # 智能客服：/service/...（见 service.py）


# 只接受用这些主机名访问（默认只有本机）。只比较 Origin 和 Host 挡不住 DNS 重绑定：恶意网页把自己的域名解析到
# 127.0.0.1 后，Origin 和 Host 都是它的域名。后端部署在别的主机名下（比如 Docker 里叫 server）时用 ALLOWED_HOSTS 加上
app.add_middleware(TrustedHostMiddleware, allowed_hosts=config.ALLOWED_HOSTS)


@app.middleware("http")
async def reject_cross_site(request: Request, call_next):
    """浏览器从不直连后端（都经 Next.js 转发，转发请求不带 Origin）。带了别的网站 Origin 的请求一律拒绝，
    防止用户在本机浏览器打开恶意网页时，被跨站上传文件、改设置。同源的 /docs 调试页面不受影响。"""
    origin = request.headers.get("origin")
    if origin and urlsplit(origin).netloc != request.headers.get("host"):
        return JSONResponse(status_code=403, content={"detail": "不允许跨站访问后端，请通过前端页面使用"})
    return await call_next(request)


MAX_HISTORY = 6  # 最多带上最近 6 条历史消息


@app.exception_handler(RuntimeError)
async def runtime_error(_, exc: RuntimeError):
    return JSONResponse(status_code=503, content={"detail": str(exc)})


@app.exception_handler(kbs.NotFound)
@app.exception_handler(store.KbGone)
async def kb_not_found(_, exc: LookupError):
    return JSONResponse(status_code=404, content={"detail": f"没有这个知识库：{exc.args[0] if exc.args else ''}"})


@app.exception_handler(kbs.InUse)
async def kb_in_use(_, exc: kbs.InUse):
    return JSONResponse(status_code=409, content={"detail": str(exc)})


class Question(BaseModel):
    question: str
    kb: str = config.DEFAULT_KB


class Turn(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class ChatRequest(BaseModel):
    question: str
    history: list[Turn] = []
    kb: str = config.DEFAULT_KB     # 在哪个知识库里检索
    model: str | None = None        # 不传就用 .env 里的 LLM_MODEL
    sources: list[str] = []         # 只在这些文件里检索；空 = 知识库里的全部文档


def sources_of(docs, kb: str) -> list[dict]:
    def body(d) -> str:
        text = d.page_content
        if d.metadata.get("section") and text.startswith("【"):  # 去掉开头的【章节路径】，章节单独返回
            text = text.split("\n", 1)[-1]
        return text[:200]

    return [{"kb": kb, "source": d.metadata.get("source"), "page": d.metadata.get("page"),
             "section": d.metadata.get("section"), "score": d.metadata.get("score"),
             "text": body(d)} for d in docs]


def safe_name(name: str) -> str:
    """只保留文件名本身，去掉路径部分，防止 ../ 写到知识库目录外。"""
    return PurePath(name.replace("\\", "/")).name.strip()


def pick_model(model: str | None) -> str:
    if not model:
        return config.LLM_MODEL
    if model not in config.LLM_MODELS:
        raise HTTPException(400, f"不支持的模型 {model}，可选：{', '.join(config.LLM_MODELS)}")
    return model


# ---------------------------------------------------------------- 问答

@app.post("/ask")
async def ask(q: Question):
    kbs.require(q.kb)
    result = await rag_chain(q.kb).ainvoke(q.question)
    return {"answer": result["answer"], "sources": sources_of(result["docs"], q.kb)}


@app.post("/ask/stream")
async def ask_stream(q: Question):
    kbs.require(q.kb)
    chain = answer_chain()  # 在开始流式响应前构建，缺 Key 时能正常返回 503
    docs = await run_in_threadpool(lambda: retrieve(q.question, kb=q.kb))

    async def gen():
        async for token in chain.astream({"question": q.question, "docs": docs}):
            yield token

    return StreamingResponse(gen(), media_type="text/plain; charset=utf-8")


@app.post("/chat/stream")
async def chat_stream(req: ChatRequest):
    kbs.require(req.kb)
    chain = answer_chain(pick_model(req.model))
    history = [(t.role.replace("assistant", "ai"), t.content) for t in req.history[-MAX_HISTORY:]]
    # 追问（"那五年呢"）先结合历史改写成完整问题再检索；回答时仍用原问题 + 历史
    query = await arewrite_question(req.question, history)
    docs = await run_in_threadpool(lambda: retrieve(query, req.sources, kb=req.kb))

    def line(event: dict) -> str:
        return json.dumps(event, ensure_ascii=False) + "\n"

    async def gen():
        yield line({"type": "sources", "sources": sources_of(docs, req.kb),
                    "query": query if query != req.question else None})
        try:
            async for token in chain.astream({"question": req.question, "docs": docs, "history": history}):
                yield line({"type": "delta", "text": token})
        except Exception as e:  # 流已开始，只能在流里报告错误
            yield line({"type": "error", "message": f"{type(e).__name__}: {e}"})

    return StreamingResponse(gen(), media_type="application/x-ndjson")


# ---------------------------------------------------------------- 知识库

class KbIn(BaseModel):
    name: str = Field(min_length=1, max_length=50)
    description: str = Field("", max_length=500)


class KbPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=50)
    description: str | None = Field(None, max_length=500)


@app.get("/kbs")
def kb_list():
    return kbs.list_all()


@app.post("/kbs")
def kb_create(k: KbIn):
    if not k.name.strip():
        raise HTTPException(400, "知识库名称不能为空")
    return kbs.create(k.name, k.description)


@app.put("/kbs/{kb_id}")
def kb_update(kb_id: str, k: KbPatch):
    if k.name is not None and not k.name.strip():
        raise HTTPException(400, "知识库名称不能为空")
    return kbs.update(kb_id, k.name, k.description)


@app.delete("/kbs/{kb_id}")
def kb_delete(kb_id: str):
    kbs.delete(kb_id)
    return {"deleted": kb_id}


# ---------------------------------------------------------------- 知识库里的文档

@app.post("/kbs/{kb_id}/documents")
async def upload(kb_id: str, file: UploadFile = File(...)):
    kbs.require(kb_id)
    name = safe_name(file.filename or "")
    if not name or not is_supported(Path(name)):
        raise HTTPException(400, f"只支持 {', '.join(SUPPORTED)}")
    n = await run_in_threadpool(_save_and_ingest, file.file, name, kb_id)  # 拷文件、入库都放线程池，不卡住其他请求
    return {"file": name, "chunks": n}


def _in_use(name: str, action: str) -> HTTPException:
    return HTTPException(409, f"{name} 正被其他程序打开（比如 Word / Excel / WPS），请关闭后再{action}")


def _save_and_ingest(src: BinaryIO, name: str, kb_id: str) -> int:
    """先存到临时目录入库，成功后才放进知识库目录；失败时同名的原文件和旧切片都保持原样。"""
    staging = config.UPLOAD_TMP / uuid4().hex
    staging.mkdir(parents=True)
    tmp, backup = staging / name, staging / "old" / name
    docs_dir = config.kb_docs_dir(kb_id)
    target = docs_dir / name
    try:
        with tmp.open("wb") as f:
            shutil.copyfileobj(src, f)
        if target.exists():
            # 先把原文件挪开：Windows 上文件正被 Office 打开时这里就会失败，此时还没动向量库
            backup.parent.mkdir()
            try:
                os.replace(target, backup)
            except PermissionError:
                raise _in_use(name, "上传") from None
        try:
            n = ingest([tmp], kb=kb_id)
            if n == 0:
                raise HTTPException(422, f"{name} 没有提取到文字（可能是扫描件或空文件），未入库")
            if store.is_dropped(kb_id):  # 入库期间知识库被删了：不要再把目录建回来
                raise store.KbGone(kb_id)
            docs_dir.mkdir(parents=True, exist_ok=True)
            os.replace(tmp, target)
        except BaseException:
            if backup.exists():
                os.replace(backup, target)
            raise
        return n
    finally:
        shutil.rmtree(staging, ignore_errors=True)


@app.get("/kbs/{kb_id}/documents")
def documents(kb_id: str):
    kbs.require(kb_id)
    metas = get_store(kb_id).get(include=["metadatas"])["metadatas"]
    counts = Counter(m.get("source") for m in metas if m)
    docs_dir = config.kb_docs_dir(kb_id)
    out = []
    for name, chunks in sorted(counts.items()):
        path = docs_dir / name
        stat = path.stat() if path.is_file() else None
        out.append({"name": name, "chunks": chunks,
                    "size": stat.st_size if stat else None,
                    "updated": stat.st_mtime if stat else None})
    return out


TEXT_EXTS = {".txt", ".md", ".csv"}
HTML_EXTS = {".html", ".htm"}


@app.get("/kbs/{kb_id}/documents/{name}/file")
async def document_file(kb_id: str, name: str):
    """原文件。PDF、图片、文本在浏览器里直接打开；Word / Excel / PPT 浏览器打不开，会下载。"""
    kbs.require(kb_id)
    name = safe_name(name)
    path = config.kb_docs_dir(kb_id) / name
    if not name or not path.is_file():
        raise HTTPException(404, f"找不到原文件 {name}")
    headers = {"X-Content-Type-Options": "nosniff"}
    if path.suffix.lower() in HTML_EXTS:
        # 上传的网页和后台同源打开：禁止里面的脚本执行（否则可以读取后台数据、以管理员身份调接口）
        headers["Content-Security-Policy"] = "sandbox"
    if path.suffix.lower() in TEXT_EXTS:  # 统一转成 UTF-8 显示，GBK 的文件也不会乱码
        text = await run_in_threadpool(_read_text, path)
        return Response(text, media_type="text/plain; charset=utf-8",
                        headers={**headers, "Content-Disposition": f"inline; filename*=UTF-8''{quote(name)}"})
    return FileResponse(path, filename=name, content_disposition_type="inline", headers=headers)


@app.delete("/kbs/{kb_id}/documents/{name}")
def delete_document(kb_id: str, name: str):  # 普通 def：在线程池里跑，等关键词索引重建的锁时不会卡住整个服务
    kbs.require(kb_id)
    name = safe_name(name)
    store = get_store(kb_id)
    found = store.get(where={"source": name}, include=[])["ids"]
    if not found:
        raise HTTPException(404, f"知识库里没有 {name}")
    # 先把原文件挪走（文件被占用时直接报错，切片不动），切片删成功后再真正删除文件
    path = config.kb_docs_dir(kb_id) / name
    trash = config.UPLOAD_TMP / f"deleted-{uuid4().hex}"
    if path.is_file():
        trash.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.replace(path, trash)
        except PermissionError:
            raise _in_use(name, "删除") from None
    try:
        store.delete(ids=found)
    except BaseException:
        if trash.exists():
            os.replace(trash, path)
        raise
    finally:
        retrieval.invalidate(kb_id)  # 关键词索引里也要去掉这些切片
    force_unlink(trash)  # 只读文件也能删；删不掉只记日志，切片已经删了，不能再报失败
    return {"file": name, "deleted": len(found)}


@app.get("/health")
def health():
    return {"ok": True, "provider": config.LLM_PROVIDER, "llm": config.LLM_MODEL, "models": config.LLM_MODELS,
            "retrieval": {"hybrid": config.HYBRID, "rerank": config.RERANK, "rewrite": config.REWRITE,
                          "top_k": config.TOP_K, "candidates": config.CANDIDATES,
                          "embed_model": config.EMBED_MODEL, "rerank_model": config.RERANK_MODEL,
                          "model_source": "api" if config.USE_MODEL_API else "local"},
            "formats": SUPPORTED}
