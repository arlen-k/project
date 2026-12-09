"""评估：用 eval/testset.jsonl 里的问题，对比不同检索配置有没有找对资料；可选让大模型给回答打分。

用法（在 server 目录）：
    python src/evaluate.py                    # 只评检索：4 种配置逐级对比（多轮问题改写会调用大模型，其余不花钱）
    python src/evaluate.py --answer           # 再用当前默认配置生成回答，让大模型判"对不对"和"有没有编造"
    python src/evaluate.py --modes base,full  # 只跑指定配置
    python src/evaluate.py --tag 调参前        # 结果文件名带上标记，方便前后对比
    python src/evaluate.py --kb 1a2b3c4d --testset eval/其他.jsonl  # 评估其他知识库
结果保存在 eval/results/ 下（JSON），终端打印汇总表。

指标：
    命中率 Hit@K：前 K 个片段里，有没有包含"标准证据"原文的片段（测试集的 evidence 字段）
    MRR：命中片段排名的倒数取平均（排第 1 得 1 分、第 2 得 0.5…，没命中 0 分），越高说明对的资料越靠前
    拒答：知识库里本来就没有答案的问题，检索结果为空（相关度全部低于阈值）的个数
加测试题：往 testset.jsonl 里加一行即可，evidence 写文档里能证明答案的原文（空格换行不影响匹配）。
"""
import argparse
import json
import re
import time
import unicodedata
from datetime import datetime
from pathlib import Path

import config
from langchain_core.output_parsers import StrOutputParser
from langchain_core.prompts import ChatPromptTemplate
from llm import chat_model
from rag_chain import answer_chain, format_docs, rewrite_question
from retrieval import retrieve

EVAL_DIR = config.ROOT / "eval"

MODES = {
    "base":    ("向量检索（原版）", dict(rewrite=False, hybrid=False, use_rerank=False)),
    "rewrite": ("+ 问题改写",       dict(rewrite=True, hybrid=False, use_rerank=False)),
    "hybrid":  ("+ 混合检索",       dict(rewrite=True, hybrid=True, use_rerank=False)),
    "full":    ("+ 重排序",         dict(rewrite=True, hybrid=True, use_rerank=True)),
}

JUDGE = ChatPromptTemplate.from_messages([
    ("system",
     "你是严格的评卷老师。对照【参考答案】判断【待评回答】是否正确，并对照【资料】判断它是否忠于资料。\n"
     "- correct：关键事实（数字、对象、条件）与参考答案一致即为 true；措辞不同、多给了资料里的补充信息不扣分。"
     "参考答案要求拒答时，回答明确表示没有找到相关内容才算 true。\n"
     "- faithful：回答里的事实都能在资料中找到依据即为 true；资料为空时，回答没有编造具体事实即为 true。\n"
     "只输出 JSON：{{\"correct\": true 或 false, \"faithful\": true 或 false, \"reason\": \"一句话理由\"}}"),
    ("human", "问题：{question}\n\n参考答案：{reference}\n\n资料：\n{context}\n\n待评回答：\n{answer}"),
])


def load_testset(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def norm(s: str) -> str:
    return re.sub(r"[\s*]+", "", s)  # 去掉空白和 Markdown 加粗，PDF 换行不影响匹配


def hit_rank(docs, evidence: list[str]) -> int | None:
    ev = [norm(e) for e in evidence]
    for i, d in enumerate(docs, start=1):
        text = norm(d.page_content)
        if all(e in text for e in ev):
            return i
    return None


def history_of(item: dict) -> list[tuple[str, str]]:
    return [("ai" if h["role"] == "assistant" else "user", h["content"]) for h in item.get("history", [])]


def pct(a: int, b: int) -> str:
    return f"{a}/{b} {a / b:.0%}" if b else "-"


def _w(s: str) -> int:
    return sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in s)


def row(cells: list[str], widths: list[int]) -> str:
    """按显示宽度对齐（中文占两格）：第一列左对齐，其余右对齐。"""
    out = []
    for i, (c, n) in enumerate(zip(cells, widths)):
        pad = " " * max(0, n - _w(c))
        out.append(c + pad if i == 0 else pad + c)
    return "  ".join(out)


def run_retrieval(items: list[dict], modes: list[str], k: int, kb: str) -> dict:
    rewritten: dict[str, str] = {}  # 改写结果各配置共用，只调一次大模型

    def query_of(item: dict, rewrite: bool) -> str:
        if not rewrite or not item.get("history"):
            return item["question"]
        if item["id"] not in rewritten:
            rewritten[item["id"]] = rewrite_question(item["question"], history_of(item))
        return rewritten[item["id"]]

    report = {}
    for key in modes:
        name, opt = MODES[key]
        rows = []
        for item in items:
            q = query_of(item, opt["rewrite"])
            t0 = time.perf_counter()
            docs = retrieve(q, kb=kb, hybrid=opt["hybrid"], use_rerank=opt["use_rerank"], top_k=k)
            ms = (time.perf_counter() - t0) * 1000
            neg = not item["evidence"]
            rank = None if neg else hit_rank(docs, item["evidence"])
            rows.append({"id": item["id"], "type": item["type"], "query": q, "rank": rank, "negative": neg,
                         "returned": len(docs), "ms": round(ms),
                         "top": [{"source": d.metadata.get("source"), "page": d.metadata.get("page"),
                                  "score": d.metadata.get("score"), "text": d.page_content[:80]} for d in docs]})
        pos = [r for r in rows if not r["negative"]]
        negs = [r for r in rows if r["negative"]]
        summary = {
            "hit": sum(r["rank"] is not None for r in pos), "total": len(pos),
            "mrr": round(sum(1 / r["rank"] for r in pos if r["rank"]) / max(len(pos), 1), 3),
            "rejected": sum(r["returned"] == 0 for r in negs), "negatives": len(negs),
            "avg_ms": round(sum(r["ms"] for r in rows) / max(len(rows), 1)),
        }
        report[key] = {"name": name, "options": opt, "summary": summary, "rows": rows}
        print(f"  完成：{name}")
    return report


def print_retrieval(report: dict, k: int) -> None:
    print(f"\n检索评估（Hit@{k}）")
    widths = [18, 12, 6, 6, 10]
    print(row(["配置", "命中率", "MRR", "拒答", "平均耗时"], widths))
    for r in report.values():
        s = r["summary"]
        print(row([r["name"], pct(s["hit"], s["total"]), f"{s['mrr']:.3f}",
                   f"{s['rejected']}/{s['negatives']}", f"{s['avg_ms']}ms"], widths))

    types = sorted({x["type"] for r in report.values() for x in r["rows"] if not x["negative"]})
    print("\n按题型命中：")
    widths = [8] + [18] * len(report)
    print(row(["题型", *(r["name"] for r in report.values())], widths))
    for t in types:
        cells = [t]
        for r in report.values():
            rows = [x for x in r["rows"] if x["type"] == t and not x["negative"]]
            cells.append(pct(sum(x["rank"] is not None for x in rows), len(rows)))
        print(row(cells, widths))

    last = list(report.values())[-1]
    misses = [x for x in last["rows"] if not x["negative"] and x["rank"] is None]
    if misses:
        print(f"\n【{last['name']}】没命中的题：")
        for x in misses:
            print(f"  {x['id']}  检索问题：{x['query']}  返回 {x['returned']} 个片段")


def run_answers(items: list[dict], k: int, kb: str) -> list[dict]:
    judge = JUDGE | chat_model(config.REWRITE_MODEL) | StrOutputParser()
    out = []
    for item in items:
        history = history_of(item)
        q = rewrite_question(item["question"], history)
        docs = retrieve(q, kb=kb, top_k=k)
        answer = answer_chain().invoke({"question": item["question"], "docs": docs, "history": history})
        raw = judge.invoke({"question": item["question"], "reference": item["reference"],
                            "context": format_docs(docs) or "（空）", "answer": answer})
        m = re.search(r"\{.*\}", raw, re.S)
        try:
            verdict = json.loads(m.group(0)) if m else {}
        except json.JSONDecodeError:
            verdict = {}
        out.append({"id": item["id"], "type": item["type"], "question": item["question"], "answer": answer,
                    "correct": bool(verdict.get("correct")), "faithful": bool(verdict.get("faithful")),
                    "reason": verdict.get("reason", raw[:200])})
        print(f"  {item['id']}  {'✓' if out[-1]['correct'] else '✗'}")
    return out


def print_answers(rows: list[dict]) -> None:
    n = len(rows)
    print(f"\n回答评估（当前默认配置，由大模型评分）")
    print(f"  正确率：{pct(sum(r['correct'] for r in rows), n)}")
    print(f"  忠于资料（没编造）：{pct(sum(r['faithful'] for r in rows), n)}")
    for r in rows:
        if not (r["correct"] and r["faithful"]):
            print(f"  ✗ {r['id']} {r['question']}\n      回答：{r['answer'][:120]}\n      评语：{r['reason']}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--testset", type=Path, default=EVAL_DIR / "testset.jsonl")
    ap.add_argument("--modes", default=",".join(MODES), help=f"逗号分隔，可选 {','.join(MODES)}")
    ap.add_argument("--k", type=int, default=config.TOP_K)
    ap.add_argument("--answer", action="store_true", help="同时评估回答质量（每题调用 2 次大模型）")
    ap.add_argument("--tag", default="", help="结果文件名里的标记")
    ap.add_argument("--kb", default=config.DEFAULT_KB, help="评估哪个知识库（id），默认 default")
    args = ap.parse_args()

    # 先检查知识库 id：写错时直接退出，不要白白调用大模型，也不要在向量库里建出一个空集合
    import kb as kbs
    try:
        kbs.require(args.kb)
    except kbs.NotFound:
        ids = "、".join(f"{k['id']}（{k['name']}）" for k in kbs.list_all())
        raise SystemExit(f"没有 id 为 {args.kb} 的知识库。现有的：{ids}")

    items = load_testset(args.testset)
    modes = [m.strip() for m in args.modes.split(",") if m.strip()]
    print(f"测试集 {len(items)} 题，配置：{', '.join(MODES[m][0] for m in modes)}")
    report = {"time": datetime.now().isoformat(timespec="seconds"), "k": args.k,
              "kb": args.kb, "retrieval": run_retrieval(items, modes, args.k, args.kb)}
    print_retrieval(report["retrieval"], args.k)
    if args.answer:
        print("\n生成回答并评分…")
        report["answers"] = run_answers(items, args.k, args.kb)
        print_answers(report["answers"])

    out_dir = EVAL_DIR / "results"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"{datetime.now():%Y%m%d-%H%M%S}{'-' + args.tag if args.tag else ''}.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n详细结果：{out}")


if __name__ == "__main__":
    main()
