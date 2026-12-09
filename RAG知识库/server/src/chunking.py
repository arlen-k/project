"""结构感知切片（替代原来"每 500 字一刀"的切法）。

- 按 Markdown 标题分节，切片不跨大的章节；每个切片开头带上章节路径，
  例如【员工手册 > 第二章：考勤与休假制度 > 2.2 请假制度】，检索和回答都能看到上下文
- 表格尽量整体放进一个切片；太长就按行切，每一段都重复表头，避免后面的行丢了列名
- 超长的段落再按字数切（带重叠），优先在句号、换行处断开
"""
import re

from langchain_core.documents import Document
from langchain_text_splitters import RecursiveCharacterTextSplitter

import config

HEADING = re.compile(r"^(#{1,6})\s+(.+?)\s*#*$")
TABLE_SEP = re.compile(r"^\|(\s*:?-{3,}:?\s*\|)+$")
MIN_CHUNK = config.CHUNK_SIZE // 4  # 小于这个长度的节不单独成片，和下一节合并

_splitter = RecursiveCharacterTextSplitter(
    chunk_size=config.CHUNK_SIZE,
    chunk_overlap=config.CHUNK_OVERLAP,
    separators=["\n\n", "\n", "。", "！", "？", "；", "，", " ", ""],
)


def _blocks(text: str):
    """把 Markdown 文本拆成 (类型, 内容, 标题级别) 序列，类型为 heading / table / para。"""
    para: list[str] = []
    table: list[str] = []
    for raw in text.splitlines() + [""]:
        line = raw.strip()
        is_table = line.startswith("|") and line.endswith("|") and len(line) > 1
        if table and not is_table:
            yield "table", "\n".join(table), 0
            table = []
        if is_table:
            if para:
                yield "para", "\n".join(para), 0
                para = []
            table.append(line)
            continue
        m = HEADING.match(line)
        if m:
            if para:
                yield "para", "\n".join(para), 0
                para = []
            yield "heading", m.group(2).strip(), len(m.group(1))
        elif not line:
            if para:
                yield "para", "\n".join(para), 0
                para = []
        else:
            para.append(raw.rstrip())


def _split_table(table: str) -> list[str]:
    """长表格按行切，每段都带表头。"""
    lines = table.splitlines()
    header = lines[:2] if len(lines) > 1 and TABLE_SEP.match(lines[1]) else lines[:1]
    rows = lines[len(header):]
    head = "\n".join(header)
    parts, cur = [], []
    for row in rows:
        if len(row) > config.CHUNK_SIZE:  # 单行就超长（比如大段文字塞进一个格子），只能按字数切
            if cur:
                parts.append(head + "\n" + "\n".join(cur))
                cur = []
            parts += [head + "\n" + piece for piece in _splitter.split_text(row)]
            continue
        if cur and len(head) + sum(len(r) + 1 for r in cur) + len(row) > config.CHUNK_SIZE:
            parts.append(head + "\n" + "\n".join(cur))
            cur = []
        cur.append(row)
    if cur:
        parts.append(head + "\n" + "\n".join(cur))
    return parts or [table]


def split_document(doc: Document) -> list[Document]:
    path: list[tuple[int, str]] = []          # 当前所在的标题栈 [(级别, 标题)]
    out: list[tuple[str, str]] = []           # [(章节路径, 切片正文)]
    cur: list[str] = []
    cur_len = 0
    cur_body = False                          # 当前切片里除了标题行还有没有正文
    cur_section = ""

    def section() -> str:
        return " > ".join(t for _, t in path)

    def flush():
        nonlocal cur, cur_len, cur_body
        if cur and cur_body:                  # 只有标题没有正文的不要（标题已经在章节路径里了）
            out.append((cur_section, "\n".join(cur).strip()))
        cur, cur_len, cur_body = [], 0, False

    def add(text: str, body: bool = True):
        nonlocal cur_len, cur_body, cur_section
        if not cur:
            cur_section = section()
        cur.append(text)
        cur_len += len(text) + 1
        cur_body = cur_body or body

    for kind, content, level in _blocks(doc.page_content):
        if kind == "heading":
            if cur_len >= MIN_CHUNK:
                flush()
            while path and path[-1][0] >= level:
                path.pop()
            path.append((level, content))
            add("#" * level + " " + content, body=False)
            continue

        if cur_len + len(content) <= config.CHUNK_SIZE:
            add(content)
            continue

        # 放不下：先把当前切片收尾
        flush()
        if len(content) <= config.CHUNK_SIZE:
            add(content)
        else:
            pieces = _split_table(content) if kind == "table" else _splitter.split_text(content)
            for piece in pieces:
                add(piece)
                flush()
    flush()

    chunks = []
    for sec, text in out:
        meta = dict(doc.metadata)
        if sec:
            meta["section"] = sec
        chunks.append(Document(f"【{sec}】\n{text}" if sec else text, metadata=meta))
    return chunks


def split_documents(docs: list[Document]) -> list[Document]:
    return [c for d in docs for c in split_document(d) if c.page_content.strip()]
