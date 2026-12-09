"""离线建库：读取 docs/ 下的文档 -> 解析（parsers.py）-> 结构感知切片（chunking.py）-> BGE-M3 向量化 -> 存入 Chroma。

用法（在 server 目录）：
    python src/ingest.py            # 增量导入默认知识库 docs/ 下全部文件（同名文件的旧切片会被替换）
    python src/ingest.py --reset    # 清空向量库后重建（改了解析或切片逻辑后要重建）
    python src/ingest.py a.pdf b.md # 只导入指定文件
    python src/ingest.py --kb 1a2b3c4d          # 导入其他知识库（kbs/1a2b3c4d/ 下的文件），id 在网页的知识库设置里看
    python src/ingest.py --list-kb              # 列出全部知识库
    python src/ingest.py --preview a.pdf  # 只看解析和切片结果，不入库
"""
import argparse
import sys
from pathlib import Path

import config
from chunking import split_documents
from parsers import SUPPORTED, is_supported, parse


def chunk_file(path: Path):
    return split_documents(parse(path))


def _replace_chunks(store, name: str, chunks) -> None:
    """用新切片替换同名文件的旧切片。

    先算好向量再写库：向量化（最容易失败：在线 API 超时 / 限流、显存不够）失败时旧切片原样保留。
    写库用 upsert 覆盖同 id 的旧切片，再删掉多出来的旧切片，并按 Chroma 的单批上限分批写。
    """
    ids = [f"{name}#{i}" for i in range(len(chunks))]
    texts = [c.page_content for c in chunks]
    metas = [c.metadata for c in chunks]
    embeddings = store.embeddings.embed_documents(texts)
    batch = store._client.get_max_batch_size()
    for i in range(0, len(ids), batch):
        store._collection.upsert(ids=ids[i:i + batch], embeddings=embeddings[i:i + batch],
                                 documents=texts[i:i + batch], metadatas=metas[i:i + batch])
    keep = set(ids)
    stale = [i for i in store.get(where={"source": name}, include=[])["ids"] if i not in keep]
    for i in range(0, len(stale), batch):
        store.delete(ids=stale[i:i + batch])


def ingest(paths: list[Path], reset: bool = False, skip_errors: bool = False, kb: str = config.DEFAULT_KB) -> int:
    """把文件导入知识库 kb，返回新写入的切片数。
    skip_errors=True（命令行批量导入）时，单个文件解析 / 入库失败只打印原因、继续导入其他文件。"""
    import retrieval
    from store import get_store

    store = get_store(kb)
    if reset:
        store.reset_collection()

    total, failed = 0, []
    try:
        for path in paths:
            if not is_supported(path):
                print(f"跳过（不支持的格式，只支持 {' '.join(SUPPORTED)}）：{path.name}")
                continue
            try:
                chunks = chunk_file(path)
                if not chunks:
                    # 扫描件 OCR 也没识别出文字 / 空文件：保留已有的旧切片，不做任何改动
                    print(f"跳过（没有提取到文字）：{path.name}")
                    continue
                _replace_chunks(store, path.name, chunks)
            except Exception as e:
                if not skip_errors:
                    raise
                failed.append(path.name)
                print(f"失败（已跳过）：{path.name}：{type(e).__name__}: {e}")
                continue
            total += len(chunks)
            ocr = sum(1 for c in chunks if c.metadata.get("ocr"))
            print(f"已导入 {path.name}：{len(chunks)} 个切片" + (f"（其中 {ocr} 个来自 OCR）" if ocr else ""))
    finally:
        retrieval.invalidate(kb)  # 关键词索引要按新的切片重建
    if failed:
        print(f"有 {len(failed)} 个文件导入失败：{'、'.join(failed)}")
    return total


def preview(path: Path) -> None:
    for i, c in enumerate(chunk_file(path)):
        meta = {k: v for k, v in c.metadata.items() if k != "source"}
        print(f"\n===== #{i}  {len(c.page_content)} 字  {meta}\n{c.page_content}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("files", nargs="*", type=Path)
    ap.add_argument("--reset", action="store_true")
    ap.add_argument("--preview", action="store_true", help="只打印解析和切片结果，不写入向量库")
    ap.add_argument("--kb", default=config.DEFAULT_KB, help="导入到哪个知识库（id），默认 default")
    ap.add_argument("--list-kb", action="store_true", help="列出全部知识库")
    args = ap.parse_args()

    import kb as kbs
    if args.list_kb:
        for k in kbs.list_all():
            print(f"{k['id']:<10} {k['name']}（{k['chunks']} 个切片）  原文件目录：{config.kb_docs_dir(k['id'])}")
        return
    try:
        kbs.require(args.kb)
    except kbs.NotFound:
        sys.exit(f"没有 id 为 {args.kb} 的知识库，用 --list-kb 查看全部")

    # ~$xxx.docx / ~$xxx.xlsx 是 Office 打开文件时生成的锁文件，不是真正的文档
    docs_dir = config.kb_docs_dir(args.kb)
    paths = args.files or sorted(p for p in docs_dir.rglob("*")
                                 if p.is_file() and is_supported(p) and not p.name.startswith("~$"))
    if not paths:
        sys.exit(f"没有可导入的文件，请把文档放到 {docs_dir}")
    if args.preview:
        for p in paths:
            preview(p)
        return
    n = ingest(paths, reset=args.reset, skip_errors=True, kb=args.kb)
    print(f"完成，共 {n} 个切片，向量库位置：{config.DB_DIR}")
    # 后端进程里的关键词索引（BM25）和向量库句柄不会感知到别的进程写入
    print("提示：如果后端（uvicorn）正在运行，请重启它，新内容才会被检索到；通过网页上传的文件不需要重启。")


if __name__ == "__main__":
    main()
