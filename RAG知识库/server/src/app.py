"""Streamlit 测试界面：上传文档 + 对话。

启动（在 server 目录）：streamlit run src/app.py
"""
import config
import streamlit as st
from ingest import ingest
from parsers import SUPPORTED
from rag_chain import answer_chain
from retrieval import retrieve
from store import get_store

st.set_page_config(page_title="本地 RAG 知识库", page_icon="📚")
st.title("📚 本地 RAG 知识库")

with st.sidebar:
    where = "在线 API" if config.USE_MODEL_API else config.device()
    st.caption(f"Embedding：{config.EMBED_MODEL}（{where}）  \nLLM：{config.LLM_MODEL}")
    st.metric("向量库切片数", get_store()._collection.count())
    files = st.file_uploader("上传文档入库", type=[e.lstrip(".") for e in SUPPORTED],
                             accept_multiple_files=True)
    if files and st.button("导入"):
        config.DOCS_DIR.mkdir(exist_ok=True)
        paths = []
        for f in files:
            p = config.DOCS_DIR / f.name
            p.write_bytes(f.getbuffer())
            paths.append(p)
        with st.spinner("切片、向量化中…"):
            n = ingest(paths)
        st.success(f"导入完成：{n} 个切片")
        st.rerun()

if "history" not in st.session_state:
    st.session_state.history = []

for msg in st.session_state.history:
    with st.chat_message(msg["role"]):
        st.markdown(msg["content"])

if q := st.chat_input("问点什么…"):
    st.session_state.history.append({"role": "user", "content": q})
    with st.chat_message("user"):
        st.markdown(q)
    with st.chat_message("assistant"):
        docs = retrieve(q)
        answer = st.write_stream(answer_chain().stream({"question": q, "docs": docs}))
        with st.expander(f"引用了 {len(docs)} 个片段"):
            for d in docs:
                page = d.metadata.get("page")
                st.markdown(f"**{d.metadata.get('source')}**" + (f" 第 {page + 1} 页" if page is not None else ""))
                st.caption(d.page_content[:300])
    st.session_state.history.append({"role": "assistant", "content": answer})
