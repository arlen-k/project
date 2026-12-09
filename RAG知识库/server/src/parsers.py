"""文档解析：各种格式 -> 保留结构的 Markdown 文本（标题用 #，表格用 | 表格），交给 chunking.py 切片。

相比直接抽纯文字，这里多做了几件事：
- PDF：表格按行列还原成 Markdown 表格；去掉每页重复的页眉页脚；整页没文字（扫描件）时自动 OCR
- Word：保留标题层级和表格
- 新增 Excel / CSV / PPT / HTML / 图片（OCR）
返回 Document 列表：PDF / PPT 每页（每张幻灯片）一个，其他格式整个文件一个。
"""
import csv
import io
import re
import threading
from collections import Counter
from pathlib import Path

from langchain_core.documents import Document

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".bmp", ".webp"}
SUPPORTED = [".pdf", ".docx", ".xlsx", ".csv", ".pptx", ".html", ".htm", ".txt", ".md", *sorted(IMAGE_EXTS)]


# ---------------------------------------------------------------- 通用工具

def _cell(v) -> str:
    """表格单元格 -> 一行文字（换行压成空格，竖线转义，否则会破坏 Markdown 表格）。"""
    if v is None:
        return ""
    s = str(v).strip()
    return re.sub(r"\s*\n\s*", " ", s).replace("|", "\\|")


def table_to_markdown(rows: list[list]) -> str:
    """二维列表 -> Markdown 表格；去掉全空的行和列。只有一行或一列时退化成普通文字。"""
    rows = [[_cell(c) for c in r] for r in rows if r and any(_cell(c) for c in r)]
    if not rows:
        return ""
    width = max(len(r) for r in rows)
    rows = [r + [""] * (width - len(r)) for r in rows]
    keep = [j for j in range(width) if any(r[j] for r in rows)]
    rows = [[r[j] for j in keep] for r in rows]
    # 注意：不能按"相邻两格值相同"去重，那会把真实数据删掉（比如"支持 | 支持"、"100 | 100"）。
    # 合并单元格只有 Word 会重复返回同一个格，在 parse_docx 里按单元格对象去重
    if len(rows) == 1 or len(keep) == 1:
        return "\n".join(" ".join(c for c in r if c) for r in rows)
    header, *body = rows
    lines = ["| " + " | ".join(header) + " |", "|" + "---|" * len(header)]
    lines += ["| " + " | ".join(r) + " |" for r in body]
    return "\n".join(lines)


def _read_text(path: Path) -> str:
    """读文本文件，自动识别 UTF-8 / GBK。"""
    raw = path.read_bytes()
    for enc in ("utf-8-sig", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="ignore")


# ---------------------------------------------------------------- OCR（RapidOCR，本地运行，按需加载）

_ocr = None
_ocr_lock = threading.Lock()


def ocr_image(image) -> str:
    """识别图片里的文字。image 可以是文件路径、bytes 或 PIL.Image。没装 OCR 时返回空串。"""
    global _ocr
    if _ocr is None:
        with _ocr_lock:
            if _ocr is None:
                try:
                    from rapidocr_onnxruntime import RapidOCR
                except ImportError:
                    return ""
                _ocr = RapidOCR()
    if hasattr(image, "save"):  # PIL.Image -> bytes
        buf = io.BytesIO()
        image.save(buf, format="PNG")
        image = buf.getvalue()
    elif isinstance(image, Path):
        image = image.read_bytes()  # 中文路径直接传给 OpenCV 会读不到
    result, _ = _ocr(image)
    if not result:
        return ""
    # result: [[box, text, score], ...]；按行（纵坐标）再按列（横坐标）排序后拼接
    items = sorted(result, key=lambda r: (round(r[0][0][1] / 12), r[0][0][0]))
    lines, last_row = [], None
    for box, text, _score in items:
        row = round(box[0][1] / 12)
        if lines and row == last_row:
            lines[-1] += " " + text
        else:
            lines.append(text)
        last_row = row
    return "\n".join(lines)


# ---------------------------------------------------------------- PDF

_DIGITS = re.compile(r"\d+")


def _norm(line: str) -> str:
    """用于识别页眉页脚：数字替换掉，"第 1页 共22页" 和 "第 2页 共22页" 视为同一行。"""
    return _DIGITS.sub("#", re.sub(r"\s+", "", line))


def _pdf_page_blocks(page) -> list[tuple[float, str, str]]:
    """一页 -> [(纵坐标, 类型, 内容)]，类型是 line 或 table，按从上到下排序。"""
    blocks = []
    tables = page.find_tables()
    for t in tables:
        md = table_to_markdown(t.extract())
        if md:
            blocks.append((t.bbox[1], "table" if md.startswith("|") else "line", md))
    bboxes = [t.bbox for t in tables]

    def outside_tables(obj) -> bool:
        cx, cy = (obj["x0"] + obj["x1"]) / 2, (obj["top"] + obj["bottom"]) / 2
        return not any(x0 <= cx <= x1 and top <= cy <= bottom for x0, top, x1, bottom in bboxes)

    rest = page.filter(outside_tables) if bboxes else page
    for ln in rest.extract_text_lines(x_tolerance=1.5, keep_blank_chars=False):
        text = ln["text"].strip()
        if text:
            blocks.append((ln["top"], "line", text))
    blocks.sort(key=lambda b: b[0])
    return blocks


def parse_pdf(path: Path) -> list[Document]:
    import pdfplumber

    pages: list[list[tuple[float, str, str]]] = []
    with pdfplumber.open(path) as pdf:
        for page in pdf.pages:
            pages.append(_pdf_page_blocks(page))

        # 页眉页脚：在 60% 以上页面重复出现的普通文字行（至少 3 页的文档才判断）
        boiler: set[str] = set()
        if len(pages) >= 3:
            counts: Counter[str] = Counter()
            for blocks in pages:
                counts.update({_norm(c) for _, kind, c in blocks if kind == "line"})
            boiler = {k for k, n in counts.items() if n >= max(3, len(pages) * 0.6)}

        docs = []
        for i, blocks in enumerate(pages):
            parts = [c for _, kind, c in blocks if not (kind == "line" and _norm(c) in boiler)]
            text = _join_blocks(blocks, boiler)
            ocr = False
            if not "".join(parts).strip():
                # 整页提取不到文字：多半是扫描件，渲染成图片做 OCR
                img = pdf.pages[i].to_image(resolution=200).original
                text, ocr = ocr_image(img), True
            if text.strip():
                docs.append(Document(text, metadata={"page": i, **({"ocr": True} if ocr else {})}))
    return docs


def _join_blocks(blocks, boiler) -> str:
    """普通行之间用换行，表格前后空一行，方便切片时识别表格边界。"""
    out: list[str] = []
    for _, kind, c in blocks:
        if kind == "line":
            if _norm(c) in boiler:
                continue
            out.append(c)
        else:
            out.append("\n" + c + "\n")
    return "\n".join(out).strip()


# ---------------------------------------------------------------- Word

def _docx_row(row) -> list[str]:
    """表格一行的文字。横向合并的单元格 python-docx 会把同一个单元格对象重复返回几次，重复的留空。"""
    out, prev = [], None
    for cell in row.cells:
        out.append("" if cell is prev else cell.text)
        prev = cell
    return out


def parse_docx(path: Path) -> list[Document]:
    import docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    d = docx.Document(str(path))
    out: list[str] = []
    for el in d.element.body.iterchildren():
        tag = el.tag.rsplit("}", 1)[-1]
        if tag == "p":
            p = Paragraph(el, d)
            text = p.text.strip()
            if not text:
                continue
            style = (p.style.name if p.style is not None else "") or ""
            m = re.match(r"(?:Heading|标题)\s*(\d)", style)
            if m:
                out.append("#" * min(int(m.group(1)), 6) + " " + text)
            elif style == "Title":
                out.append("# " + text)
            else:
                out.append(text)
        elif tag == "tbl":
            t = Table(el, d)
            md = table_to_markdown([_docx_row(row) for row in t.rows])
            if md:
                out.append("\n" + md + "\n")
    return [Document("\n".join(out).strip())]


# ---------------------------------------------------------------- Excel / CSV

def parse_xlsx(path: Path) -> list[Document]:
    import openpyxl

    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    out: list[str] = []
    try:
        for ws in wb.worksheets:
            rows = [list(r) for r in ws.iter_rows(values_only=True)]
            md = table_to_markdown(rows)
            if md:
                out.append(f"## 工作表：{ws.title}\n\n{md}")
    finally:
        wb.close()
    return [Document("\n\n".join(out))]


def parse_csv(path: Path) -> list[Document]:
    text = _read_text(path)
    try:
        dialect = csv.Sniffer().sniff(text[:4096], delimiters=",;\t")
    except csv.Error:
        dialect = csv.excel
    rows = list(csv.reader(io.StringIO(text), dialect))
    return [Document(table_to_markdown(rows))]


# ---------------------------------------------------------------- PPT

def _iter_shapes(shapes):
    """幻灯片上的所有形状，组合（Group）里的形状也展开（组合本身没有文本框，不展开会漏掉里面的文字）。"""
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    for shape in shapes:
        if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
            yield from _iter_shapes(shape.shapes)
        else:
            yield shape


def parse_pptx(path: Path) -> list[Document]:
    from pptx import Presentation

    prs = Presentation(str(path))
    docs = []
    for i, slide in enumerate(prs.slides):
        title = slide.shapes.title.text.strip() if slide.shapes.title is not None and slide.shapes.title.has_text_frame else ""
        out = [f"## 第 {i + 1} 页" + (f"：{title}" if title else "")]
        for shape in _iter_shapes(slide.shapes):
            if shape == slide.shapes.title:
                continue
            if shape.has_text_frame:
                text = "\n".join(p.text.strip() for p in shape.text_frame.paragraphs if p.text.strip())
                if text:
                    out.append(text)
            elif getattr(shape, "has_table", False) and shape.has_table:
                md = table_to_markdown([[c.text for c in r.cells] for r in shape.table.rows])
                if md:
                    out.append("\n" + md + "\n")
        if slide.has_notes_slide:
            frame = slide.notes_slide.notes_text_frame  # 备注页没有正文占位符时是 None
            notes = frame.text.strip() if frame is not None else ""
            if notes:
                out.append(f"备注：{notes}")
        if len(out) > 1 or title:
            docs.append(Document("\n".join(out), metadata={"page": i}))
    return docs


# ---------------------------------------------------------------- HTML

def parse_html(path: Path) -> list[Document]:
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(_read_text(path), "lxml")
    for tag in soup(["script", "style", "noscript", "nav", "footer", "header", "form"]):
        tag.decompose()
    out: list[str] = []
    for el in soup.find_all(["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "table", "pre"]):
        if el.find_parent("table") is not None and el.name != "table":
            continue  # 表格里的内容由 table 统一处理
        if el.name == "table":
            rows = [[c.get_text(" ", strip=True) for c in tr.find_all(["th", "td"])] for tr in el.find_all("tr")]
            md = table_to_markdown(rows)
            if md:
                out.append("\n" + md + "\n")
        elif el.name[0] == "h":
            out.append("#" * int(el.name[1]) + " " + el.get_text(" ", strip=True))
        elif el.name == "li" and el.find_parent(["li"]) is not None:
            continue
        else:
            text = el.get_text(" ", strip=True)
            if text:
                out.append(("- " if el.name == "li" else "") + text)
    if not out:  # 没有语义标签的页面，退化为纯文本
        out = [soup.get_text("\n", strip=True)]
    return [Document("\n".join(out).strip())]


# ---------------------------------------------------------------- 入口

def parse_image(path: Path) -> list[Document]:
    return [Document(ocr_image(path), metadata={"ocr": True})]


def parse_text(path: Path) -> list[Document]:
    return [Document(_read_text(path))]


PARSERS = {
    ".pdf": parse_pdf,
    ".docx": parse_docx,
    ".xlsx": parse_xlsx,
    ".csv": parse_csv,
    ".pptx": parse_pptx,
    ".html": parse_html,
    ".htm": parse_html,
    ".txt": parse_text,
    ".md": parse_text,
    **{ext: parse_image for ext in IMAGE_EXTS},
}


def is_supported(path: Path) -> bool:
    return path.suffix.lower() in PARSERS


def parse(path: Path) -> list[Document]:
    """解析一个文件；不支持的格式返回空列表。"""
    parser = PARSERS.get(path.suffix.lower())
    if parser is None:
        return []
    docs = [d for d in parser(path) if d.page_content.strip()]
    for d in docs:
        d.metadata["source"] = path.name
    return docs
