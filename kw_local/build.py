"""Build the wiki: extract (parallel) -> resolve -> analyze (parallel) -> organize.

Supports a full build (all documents) and an incremental update: pass
``files=[...]`` to process only new/changed documents; resolve and organize
still operate on the whole wiki, so new facts merge into existing pages.
"""

from __future__ import annotations

import hashlib
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path

from . import prompts
from .agent import run_agent
from .config import Settings
from .llm import LLM
from .tools import SCHEMAS, Tools

_PART_RE = re.compile(r"\.part\d+\.txt$")


def _split_on_boundary(text: str, limit: int) -> list[str]:
    chunks, buf = [], ""
    for para in text.split("\n\n"):
        block = para + "\n\n"
        if len(buf) + len(block) <= limit:
            buf += block
            continue
        if buf:
            chunks.append(buf)
            buf = ""
        if len(block) <= limit:
            buf = block
            continue
        for line in block.splitlines(keepends=True):
            if len(buf) + len(line) > limit and buf:
                chunks.append(buf)
                buf = ""
            buf += line
    if buf:
        chunks.append(buf)
    return chunks


def list_source_docs(docs_dir: Path, only_files: list[str] | None = None) -> list[dict]:
    """Read source documents; ignore generated .partN.txt files."""
    docs = []
    wanted = set(only_files) if only_files is not None else None
    if not docs_dir.is_dir():
        return docs
    for path in sorted(docs_dir.glob("*.txt")):
        if _PART_RE.search(path.name):
            continue
        if wanted is not None and path.name not in wanted:
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        docs.append({"name": path.name, "text": text, "chars": len(text)})
    return docs


def _pack_batches(docs: list[dict], batch_chars: int) -> list[tuple[str, list[dict]]]:
    batches: list[list[dict]] = []
    current: list[dict] = []
    used = 0
    for doc in docs:
        if doc["chars"] > batch_chars:
            if current:
                batches.append(current)
                current, used = [], 0
            for i, chunk in enumerate(_split_on_boundary(doc["text"], batch_chars), 1):
                name = f"{Path(doc['name']).stem}.part{i}.txt"
                batches.append([{"name": name, "text": chunk, "chars": len(chunk)}])
            continue
        if used + doc["chars"] > batch_chars and current:
            batches.append(current)
            current, used = [], 0
        current.append(doc)
        used += doc["chars"]
    if current:
        batches.append(current)
    return [(f"{i:02d}", b) for i, b in enumerate(batches, 1)]


def plan_batches(docs_dir: Path, batch_chars: int,
                 only_files: list[str] | None = None) -> list[tuple[str, list[dict]]]:
    """Greedy pack documents into batches; split a document that alone exceeds the limit."""
    return _pack_batches(list_source_docs(docs_dir, only_files), batch_chars)


def materialize(batches, corpus_dir: Path) -> None:
    """Write split parts next to the originals so the corpus tools can read them."""
    for _, docs in batches:
        for doc in docs:
            target = corpus_dir / doc["name"]
            if not target.exists():
                target.write_text(doc["text"], encoding="utf-8")


def build(settings: Settings, *, only: str = "all", verbose: bool = True,
          files: list[str] | None = None, on_event=None) -> dict:
    def emit(kind: str, text: str) -> None:
        if on_event:
            try:
                on_event(kind, text)
            except Exception:
                pass

    started = time.time()
    run_id = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    run_dir = settings.runs_dir / run_id
    run_dir.mkdir(parents=True, exist_ok=True)

    settings.corpus_dir.mkdir(parents=True, exist_ok=True)
    settings.wiki_dir.mkdir(parents=True, exist_ok=True)

    schema = settings.wiki_dir / "_schema.md"
    if not schema.exists():
        schema.write_text(prompts.WIKI_SCHEMA, encoding="utf-8")

    sources = list_source_docs(settings.corpus_dir, files)
    if not sources:
        raise ValueError("没有可处理的文档" + ("（指定的文件不存在）" if files else "（语料目录为空）"))
    batches = _pack_batches(sources, settings.batch_chars)
    materialize(batches, settings.corpus_dir)
    chars = sum(d["chars"] for d in sources)
    summary = f"本次语料：{len(sources)} 篇文档，{len(batches)} 个批次，{chars:,} 字符"
    print(summary)
    emit("log", summary)

    llm = LLM(settings)
    tools = Tools(settings.wiki_dir, settings.corpus_dir, writable=("wiki",))
    report: dict = {"run_id": run_id, "model": settings.model, "phases": {}}

    def phase_extract() -> list:
        title = f"抽取（extract，{len(batches)} 批并行）"
        emit("phase", title)
        print(f"\n=== extract ({len(batches)} batches, concurrency {settings.concurrency})")
        results = []

        def work(batch_id: str, docs: list[dict]):
            return run_agent(
                llm, tools,
                name=f"extractor-{batch_id}",
                system=prompts.EXTRACTOR_SYSTEM,
                task=prompts.extractor_task(batch_id, [d["name"] for d in docs]),
                schemas=SCHEMAS,
                max_turns=settings.max_turns,
                max_result_chars=settings.tool_result_chars,
                verbose=verbose,
            )

        with ThreadPoolExecutor(max_workers=settings.concurrency) as pool:
            futures = [pool.submit(work, bid, docs) for bid, docs in batches]
            for fut in as_completed(futures):
                res = fut.result()
                results.append(res)
                emit("log", f"  {res.name} 完成：{res.tool_calls} 次工具调用，{res.seconds:.0f}s")
        return results

    def phase_resolve():
        emit("phase", "补缺（resolve）")
        print("\n=== resolve")
        return run_agent(llm, tools, name="resolver", system=prompts.RESOLVER_SYSTEM,
                         task=prompts.resolver_task(), schemas=SCHEMAS,
                         max_turns=settings.max_turns, max_result_chars=settings.tool_result_chars,
                         verbose=verbose)

    def phase_analyze() -> list:
        emit("phase", f"核对（analyze，{len(batches)} 批并行）")
        print(f"\n=== analyze ({len(batches)} batches, concurrency {settings.concurrency})")
        results = []

        def work(batch_id: str, docs: list[dict]):
            return run_agent(
                llm, tools,
                name=f"analyzer-{batch_id}",
                system=prompts.analyzer_system(f"batch {batch_id} ({', '.join(d['name'] for d in docs)})"),
                task=prompts.analyzer_task(batch_id, [d["name"] for d in docs]),
                schemas=SCHEMAS,
                max_turns=settings.max_turns,
                max_result_chars=settings.tool_result_chars,
                verbose=verbose,
            )

        with ThreadPoolExecutor(max_workers=settings.concurrency) as pool:
            futures = [pool.submit(work, bid, docs) for bid, docs in batches]
            for fut in as_completed(futures):
                res = fut.result()
                results.append(res)
                emit("log", f"  {res.name} 完成：{res.tool_calls} 次工具调用，{res.seconds:.0f}s")
        return results

    def phase_organize():
        emit("phase", "整理（organize）")
        print("\n=== organize")
        return run_agent(llm, tools, name="organizer", system=prompts.organizer_system(),
                         task=prompts.organizer_task(), schemas=SCHEMAS,
                         max_turns=settings.max_turns, max_result_chars=settings.tool_result_chars,
                         verbose=verbose)

    stages = [("extract", phase_extract), ("resolve", phase_resolve),
              ("analyze", phase_analyze), ("organize", phase_organize)]
    for name, fn in stages:
        if only not in ("all", name):
            continue
        t0 = time.time()
        result = fn()
        items = result if isinstance(result, list) else [result]
        report["phases"][name] = {
            "seconds": round(time.time() - t0, 1),
            "agents": [asdict(r) for r in items],
        }
        print(f"--- {name}: {len(items)} agent(s), {report['phases'][name]['seconds']}s")
        emit("log", f"{name} 阶段完成：{len(items)} 个 agent，{report['phases'][name]['seconds']:.0f}s")

    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    report["ingested_docs"] = {
        doc["name"]: {
            "sha": hashlib.sha256(doc["text"].encode("utf-8", errors="ignore")).hexdigest(),
            "chars": doc["chars"],
            "ingested_at": now,
        }
        for doc in sources
    }
    report["total_seconds"] = round(time.time() - started, 1)
    report["usage"] = {
        "calls": llm.usage.calls,
        "input_tokens": llm.usage.input_tokens,
        "output_tokens": llm.usage.output_tokens,
        "errors": llm.usage.errors,
    }
    report["wiki"] = summarize_wiki(settings.wiki_dir)
    (run_dir / "report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nusage: {llm.usage.summary()}")
    print(f"wiki: {report['wiki']}")
    print(f"report: {run_dir / 'report.json'}")
    return report


def summarize_wiki(wiki: Path) -> dict:
    files = [p for p in wiki.rglob("*") if p.is_file()]
    by_dir: dict[str, int] = {}
    for p in files:
        rel = p.relative_to(wiki)
        key = rel.parts[0] if len(rel.parts) > 1 else "(root)"
        by_dir[key] = by_dir.get(key, 0) + 1
    total_chars = sum(len(p.read_text(encoding="utf-8", errors="ignore")) for p in files)
    return {"files": len(files), "chars": total_chars, "by_dir": by_dir}
