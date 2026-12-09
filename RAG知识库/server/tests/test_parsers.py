"""文档解析：表格、Word 合并单元格、PPT 组合形状和备注。"""
import docx
from pptx import Presentation
from pptx.util import Inches

from parsers import parse, table_to_markdown


def test_table_keeps_equal_neighbor_cells():
    md = table_to_markdown([["功能", "基础版", "专业版"], ["WiFi", "支持", "支持"], ["价格", "100", "100"]])
    assert "| WiFi | 支持 | 支持 |" in md
    assert "| 价格 | 100 | 100 |" in md


def test_table_drops_empty_rows_and_columns():
    md = table_to_markdown([["a", None, "b"], [None, None, None], ["1", "", "2"]])
    assert md.splitlines()[0] == "| a | b |"
    assert "| 1 | 2 |" in md


def test_docx_merged_cell_written_once(tmp_path):
    d = docx.Document()
    t = d.add_table(rows=2, cols=3)
    t.cell(0, 0).merge(t.cell(0, 1)).text = "合并标题"
    t.cell(0, 2).text = "C"
    for i, v in enumerate(["支持", "支持", "x"]):
        t.cell(1, i).text = v
    p = tmp_path / "merge.docx"
    d.save(p)
    text = parse(p)[0].page_content
    assert text.count("合并标题") == 1
    assert "| 支持 | 支持 | x |" in text


def test_pptx_group_shape_text_and_notes_without_placeholder(tmp_path):
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[5])
    slide.shapes.title.text = "标题页"
    group = slide.shapes.add_group_shape()
    group.shapes.add_textbox(Inches(1), Inches(1), Inches(3), Inches(1)).text_frame.text = "组合里的文字"
    for ph in list(slide.notes_slide.placeholders):  # 模拟某些工具生成的、没有备注正文占位符的文件
        ph._element.getparent().remove(ph._element)
    p = tmp_path / "g.pptx"
    prs.save(p)
    docs = parse(p)
    assert "组合里的文字" in docs[0].page_content
    assert docs[0].metadata["source"] == "g.pptx"
