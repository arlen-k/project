"""在线问答：用 LCEL 串起 (问题改写) -> 检索 -> 拼 Prompt -> 大模型（llm.py）-> 输出。

命令行测试（在 server 目录）：python src/rag_chain.py "你的问题"
"""
import logging
import sys
from functools import lru_cache

import config
from langchain_core.output_parsers import StrOutputParser
from langchain_core.prompts import ChatPromptTemplate, MessagesPlaceholder
from langchain_core.runnables import RunnableParallel, RunnablePassthrough
from llm import chat_model
from retrieval import get_retriever, retrieve

log = logging.getLogger(__name__)

PROMPT = ChatPromptTemplate.from_messages([
    ("system",
     "你是一个知识库问答助手。只根据下面<资料>中的内容回答问题，"
     "资料里没有的就直接说“知识库中没有找到相关内容”，不要编造；"
     "资料只能回答一部分时，回答能确定的部分，并说明哪些没有找到。"
     "资料中的表格是 Markdown 格式，【】里是该片段所在的章节。"
     "回答用中文，必要时在句末用 [来源: 文件名] 标注出处。\n\n<资料>\n{context}\n</资料>"),
    MessagesPlaceholder("history", optional=True),  # 多轮对话的历史消息
    ("human", "{question}"),
])

REWRITE_PROMPT = ChatPromptTemplate.from_messages([
    ("system",
     "你的任务是把多轮对话中用户的最新问题，改写成一个可以单独拿去检索的完整问题。\n"
     "要求：\n"
     "1. 结合对话历史补全省略和指代（如“那五年呢”“它”“这个型号”）；\n"
     "2. 保留原问题里的专有名词、型号、数字，不要换成别的说法；\n"
     "3. 不要回答问题，不要加入对话中没有出现过的信息；\n"
     "4. 如果最新问题本身已经完整、与历史无关，就原样输出。\n"
     "只输出改写后的问题，不要任何解释。"),
    MessagesPlaceholder("history"),
    ("human", "最新问题：{question}"),
])


def format_docs(docs) -> str:
    def label(d) -> str:
        page = d.metadata.get("page")
        return f"[来源: {d.metadata.get('source', '?')}" + (f" 第{page + 1}页" if page is not None else "") + "]"

    return "\n\n".join(f"{label(d)}\n{d.page_content}" for d in docs)


@lru_cache
def answer_chain(model: str = config.LLM_MODEL):
    """输入 {"question", "docs", "history"?}，输出答案文本（支持 .stream 流式）。"""
    llm = chat_model(model)
    return (
        RunnablePassthrough.assign(context=lambda x: format_docs(x["docs"]))
        | PROMPT
        | llm
        | StrOutputParser()
    )


# ---------------------------------------------------------------- 问题改写

@lru_cache
def rewrite_chain():
    llm = chat_model(config.REWRITE_MODEL)  # 只取第一行（见 _clean），不设长度上限，免得思考模型还没输出就被截断
    return REWRITE_PROMPT | llm | StrOutputParser()


def _rewrite_input(question: str, history: list[tuple[str, str]]) -> dict:
    # 只带最近 6 条；助手的长回答截断，省 token 也减少干扰
    short = [(role, content[:300] if role == "ai" else content) for role, content in history[-6:]]
    return {"question": question, "history": short}


def _clean(text: str, fallback: str) -> str:
    lines = [ln.strip() for ln in text.strip().splitlines() if ln.strip()]
    q = lines[0] if lines else ""
    for prefix in ("改写后的问题：", "改写后的问题:", "问题：", "问题:"):
        q = q.removeprefix(prefix)
    return q.strip().strip("\"“”「」'") or fallback


def rewrite_question(question: str, history: list[tuple[str, str]]) -> str:
    """多轮对话时把追问改写成完整问题，只用于检索；没有历史或关闭了 REWRITE 时原样返回。"""
    if not config.REWRITE or not history:
        return question
    try:
        return _clean(rewrite_chain().invoke(_rewrite_input(question, history)), question)
    except Exception as e:  # 改写失败不影响问答，退回原问题
        log.warning("问题改写失败，使用原问题：%s", e)
        return question


async def arewrite_question(question: str, history: list[tuple[str, str]]) -> str:
    if not config.REWRITE or not history:
        return question
    try:
        return _clean(await rewrite_chain().ainvoke(_rewrite_input(question, history)), question)
    except Exception as e:
        log.warning("问题改写失败，使用原问题：%s", e)
        return question


def rag_chain(kb: str = config.DEFAULT_KB):
    """完整 RAG 链：输入问题字符串，在知识库 kb 里检索，输出 {"question", "docs", "answer"}。"""
    return (
        RunnableParallel(question=RunnablePassthrough(), docs=get_retriever(kb=kb))
        .assign(answer=answer_chain())
    )


if __name__ == "__main__":
    q = " ".join(sys.argv[1:]) or "这个知识库里有什么内容？"
    docs = retrieve(q)
    print("检索到：", [(d.metadata.get("source"), d.metadata.get("score")) for d in docs])
    for token in answer_chain().stream({"question": q, "docs": docs}):
        print(token, end="", flush=True)
    print()
