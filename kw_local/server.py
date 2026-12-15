"""Local web UI for the knowledge wiki: scenes, browse, search, graph, ask, lifecycle."""

from __future__ import annotations

import asyncio
import html
import json
import re
import threading
import time
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from . import convert, scenes
from .ask import ask as run_ask
from .config import Settings

try:  # PyYAML ships with jupyter; fall back to a tiny parser if absent
    import yaml  # type: ignore
except Exception:  # pragma: no cover
    yaml = None

import markdown as md_lib

WEB_DIR = Path(__file__).resolve().parent.parent / "web"

app = FastAPI(title="Deal Knowledge Wiki")
_settings = Settings.load()

_link_re = re.compile(r"\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]")
_cite_re = re.compile(r"\[source:\s*([^|\]]+?)\s*\|\s*as-of:\s*([^\]]+?)\]")
_cite_short_re = re.compile(r"\[source:\s*([^\]]+?)\]")
_front_re = re.compile(r"^---\s*\n(.*?)\n---\s*\n?", re.S)


# --------------------------------------------------------------------------- data


def _read_frontmatter(text: str) -> tuple[dict, str]:
    m = _front_re.match(text)
    if not m:
        return {}, text
    raw, body = m.group(1), text[m.end():]
    meta: dict = {}
    if yaml is not None:
        try:
            loaded = yaml.safe_load(raw)
            if isinstance(loaded, dict):
                meta = loaded
        except Exception:
            meta = {}
    if not meta:
        key = None
        for line in raw.splitlines():
            if re.match(r"^\s+", line) and key:
                k, _, v = line.strip().partition(":")
                meta.setdefault(key, {})
                if isinstance(meta[key], dict):
                    meta[key][k.strip()] = v.strip()
            elif ":" in line:
                k, _, v = line.partition(":")
                key = k.strip()
                meta[key] = v.strip().strip('"')
    return meta, body


def _section_of(slug: str) -> str:
    return slug.split("/", 1)[0] if "/" in slug else "root"


def load_pages(wiki: Path) -> dict[str, dict]:
    pages: dict[str, dict] = {}
    if not wiki.is_dir():
        return pages
    for path in sorted(wiki.rglob("*.md")):
        if path.name.startswith("."):
            continue
        slug = path.relative_to(wiki).with_suffix("").as_posix()
        text = path.read_text(encoding="utf-8", errors="replace")
        meta, body = _read_frontmatter(text)
        title = meta.get("name") or slug.split("/")[-1]
        pages[slug] = {
            "slug": slug,
            "section": _section_of(slug),
            "file": path.name,
            "title": str(title),
            "description": str(meta.get("description", "") or ""),
            "aliases": meta.get("aliases") or [],
            "type": (meta.get("metadata") or {}).get("type", "") if isinstance(meta.get("metadata"), dict) else "",
            "frontmatter": meta,
            "body": body,
            "chars": len(body),
            "lines": body.count("\n") + 1,
        }
    return pages


def _resolve(target: str, pages: dict[str, dict]) -> str | None:
    t = target.strip()
    if not t or t.startswith("#"):
        return None
    t = t.split("#", 1)[0].strip().strip("/")
    if t.endswith(".md"):
        t = t[:-3]
    if t in pages:
        return t
    for section in ("", "entities/", "metrics/", "relations/", "open_questions/"):
        cand = f"{section}{t}"
        if cand in pages:
            return cand
    low = t.lower()
    for slug in pages:
        if slug.lower() == low or slug.split("/")[-1].lower() == low:
            return slug
    return None


def build_index(pages: dict[str, dict]) -> dict:
    backlinks: dict[str, list[str]] = {s: [] for s in pages}
    outgoing: dict[str, list[dict]] = {}
    for slug, page in pages.items():
        seen = set()
        links = []
        for m in _link_re.finditer(page["body"]):
            raw = m.group(1).strip()
            label = (m.group(2) or m.group(1)).strip()
            if raw.startswith("#"):
                links.append({"target": raw, "label": label, "exists": True, "slug": None, "anchor": raw[1:]})
                continue
            resolved = _resolve(raw, pages)
            if resolved and resolved not in seen:
                seen.add(resolved)
                backlinks[resolved].append(slug)
            links.append({"target": raw, "label": label, "exists": bool(resolved), "slug": resolved})
        outgoing[slug] = links
    return {"backlinks": backlinks, "outgoing": outgoing}


def render_body(body: str, pages: dict[str, dict]) -> tuple[str, list[dict]]:
    html_body = md_lib.markdown(body, extensions=["tables", "sane_lists", "nl2br"])
    links_out: list[dict] = []

    def repl_link(m: re.Match) -> str:
        raw = m.group(1).strip()
        label = (m.group(2) or m.group(1)).strip()
        if raw.startswith("#"):
            anchor = html.escape(raw[1:])
            return f'<a class="wl" href="#{anchor}" data-anchor="{anchor}">{html.escape(label)}</a>'
        resolved = _resolve(raw, pages)
        if resolved:
            links_out.append({"slug": resolved, "label": label})
            title = html.escape(pages[resolved]["title"])
            return (f'<a class="wl" href="#/page/{html.escape(resolved)}" '
                    f'data-slug="{html.escape(resolved)}" title="{title}">{html.escape(label)}</a>')
        return f'<span class="wl missing" title="无此页面：{html.escape(raw)}">{html.escape(label)}</span>'

    html_body = _link_re.sub(repl_link, html_body)

    def repl_cite(m: re.Match) -> str:
        doc = html.escape(m.group(1).strip())
        date = html.escape(m.group(2).strip())
        return (f'<span class="cite" title="来源">{doc}'
                f'<span class="cite-date">{date}</span></span>')

    html_body = _cite_re.sub(repl_cite, html_body)
    html_body = _cite_short_re.sub(
        lambda m: f'<span class="cite" title="来源">{html.escape(m.group(1).strip())}</span>', html_body)
    html_body = re.sub(r"\bCONFLICT\b", '<mark class="conflict">CONFLICT</mark>', html_body)
    return html_body, links_out


def _paths(sid: str) -> dict[str, Path]:
    try:
        scenes.require_scene(sid)
    except KeyError:
        raise HTTPException(404, "场景不存在")
    return scenes.scene_paths(sid)


def _scene_meta(sid: str) -> dict:
    paths = _paths(sid)
    meta = scenes.load_meta(sid)
    meta["pages"] = len(load_pages(paths["wiki"]))
    meta["chars"] = sum(p["chars"] for p in load_pages(paths["wiki"]).values())
    return meta


# --------------------------------------------------------------------------- scenes API


@app.get("/api/scenes")
def api_scenes():
    return {"scenes": scenes.list_scenes()}


@app.post("/api/scenes")
def api_create_scene(payload: dict):
    try:
        meta = scenes.create_scene(
            payload.get("name", ""),
            payload.get("description", ""),
            payload.get("id") or None,
            model=payload.get("model") or None,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    return meta


@app.get("/api/scenes/{sid}")
def api_scene(sid: str):
    return _scene_meta(sid)


@app.delete("/api/scenes/{sid}")
def api_delete_scene(sid: str):
    try:
        scenes.delete_scene(sid)
    except KeyError:
        raise HTTPException(404, "场景不存在")
    except RuntimeError as exc:
        raise HTTPException(400, str(exc))
    return {"deleted": sid}


# --------------------------------------------------------------------------- wiki API (scene scoped)


@app.get("/api/scenes/{sid}/tree")
def api_tree(sid: str):
    paths = _paths(sid)
    pages = load_pages(paths["wiki"])
    sections: dict[str, list] = {}
    for slug, p in sorted(pages.items()):
        sections.setdefault(p["section"], []).append({
            "slug": slug,
            "title": p["title"],
            "description": p["description"],
            "type": p["type"],
            "chars": p["chars"],
        })
    order = ["root", "entities", "metrics", "relations", "open_questions"]
    ordered = {k: sections[k] for k in order if k in sections}
    ordered.update({k: v for k, v in sections.items() if k not in ordered})
    return {"sections": ordered, "total": len(pages)}


@app.get("/api/scenes/{sid}/page/{slug:path}")
def api_page(sid: str, slug: str):
    paths = _paths(sid)
    pages = load_pages(paths["wiki"])
    if slug not in pages:
        raise HTTPException(404, "no such page")
    idx = build_index(pages)
    page = pages[slug]
    html_body, _ = render_body(page["body"], pages)
    backlinks = [{"slug": s, "title": pages[s]["title"]} for s in idx["backlinks"].get(slug, []) if s in pages]
    out_links = []
    seen = set()
    for l in idx["outgoing"].get(slug, []):
        if l.get("slug") and l["slug"] not in seen:
            seen.add(l["slug"])
            out_links.append({"slug": l["slug"], "title": pages[l["slug"]]["title"]})
    return {
        "slug": slug,
        "section": page["section"],
        "title": page["title"],
        "description": page["description"],
        "aliases": page["aliases"],
        "type": page["type"],
        "html": html_body,
        "chars": page["chars"],
        "lines": page["lines"],
        "backlinks": backlinks,
        "outgoing": out_links,
    }


@app.get("/api/scenes/{sid}/search")
def api_search(sid: str, q: str = Query(..., min_length=1)):
    paths = _paths(sid)
    pages = load_pages(paths["wiki"])
    needle = q.lower().strip()
    results = []
    for slug, page in pages.items():
        if needle in page["title"].lower() or needle in page["description"].lower():
            results.append({"slug": slug, "title": page["title"], "line": 0,
                            "text": page["description"] or page["title"], "kind": "title"})
        for i, line in enumerate(page["body"].splitlines(), 1):
            if needle in line.lower():
                results.append({"slug": slug, "title": page["title"], "line": i,
                                "text": line.strip()[:240], "kind": "body"})
    return {"query": q, "count": len(results), "results": results[:120]}


@app.get("/api/scenes/{sid}/graph")
def api_graph(sid: str):
    paths = _paths(sid)
    pages = load_pages(paths["wiki"])
    idx = build_index(pages)
    nodes = []
    for slug, p in pages.items():
        nodes.append({
            "id": slug,
            "label": p["title"] if p["section"] != "root" else p["title"],
            "section": p["section"],
            "degree": len(idx["backlinks"].get(slug, [])) + len(
                {l["slug"] for l in idx["outgoing"].get(slug, []) if l.get("slug")}),
            "chars": p["chars"],
        })
    edges = []
    seen = set()
    for src, links in idx["outgoing"].items():
        for l in links:
            dst = l.get("slug")
            if not dst or dst == src:
                continue
            key = tuple(sorted((src, dst)))
            if key in seen:
                continue
            seen.add(key)
            edges.append({"source": src, "target": dst})
    return {"nodes": nodes, "edges": edges}


# --------------------------------------------------------------------------- ask


def _consulted(trace: list[str], pages: dict[str, dict]) -> list[dict]:
    out: list[dict] = []
    seen: set[str] = set()
    for item in trace:
        for m in re.finditer(r"/wiki/([^\s,;)\]]+)", item):
            slug = m.group(1)
            if slug.endswith(".md"):
                slug = slug[:-3]
            slug = slug.rstrip(".,;:)]}")
            if slug in pages and slug not in seen:
                seen.add(slug)
                out.append({"slug": slug, "title": pages[slug]["title"]})
    return out[:16]


def _enrich_step(step: dict, pages: dict[str, dict]) -> dict:
    path_arg = (step.get("args") or {}).get("path")
    if isinstance(path_arg, str) and path_arg.startswith("/wiki/"):
        slug = path_arg[len("/wiki/"):]
        if slug.endswith(".md"):
            slug = slug[:-3]
        if slug in pages:
            step["slug"] = slug
    return step


def _build_ask_record(result, llm, started: float, pages: dict[str, dict], question: str) -> dict:
    consulted = _consulted(result.trace, pages)
    steps = [_enrich_step(dict(st), pages) for st in (result.steps or [])]
    return {
        "question": question,
        "answer": result.text.strip(),
        "seconds": round(time.time() - started, 1),
        "turns": result.turns,
        "tool_calls": result.tool_calls,
        "trace": result.trace[:40],
        "steps": steps,
        "consulted": consulted,
        "usage": {
            "calls": llm.usage.calls,
            "input_tokens": llm.usage.input_tokens,
            "output_tokens": llm.usage.output_tokens,
            "cache_read": llm.usage.cache_read,
        },
    }


@app.post("/api/scenes/{sid}/ask")
def api_ask(sid: str, payload: dict):
    paths = _paths(sid)
    question = str(payload.get("question", "")).strip()
    if not question:
        raise HTTPException(400, "问题不能为空")
    started = time.time()
    try:
        settings = scenes.scene_settings(sid, _settings)
        result, llm = run_ask(settings, question, verbose=False)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(status_code=500, content={"error": f"{type(exc).__name__}: {exc}"})
    pages = load_pages(paths["wiki"])
    record = _build_ask_record(result, llm, started, pages, question)
    scenes.add_query(sid, record)
    sess = scenes.append_message(sid, payload.get("session_id"), question, record)
    return {"session_id": sess["id"], "title": sess.get("title"), "record": record, "session": sess}


@app.post("/api/scenes/{sid}/ask/stream")
async def api_ask_stream(sid: str, payload: dict):
    """Streaming ask: yields NDJSON events as the analyst works.

    Events: {"type":"step","step":{…}} per tool call, then {"type":"final",…},
    then {"type":"done","payload":{record, session}} (or {"type":"error"}).
    """
    paths = _paths(sid)
    question = str(payload.get("question", "")).strip()
    if not question:
        raise HTTPException(400, "问题不能为空")
    pages = load_pages(paths["wiki"])
    session_id = payload.get("session_id")
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()

    def emit(ev: dict) -> None:
        if ev.get("type") == "step" and isinstance(ev.get("step"), dict):
            _enrich_step(ev["step"], pages)
        loop.call_soon_threadsafe(queue.put_nowait, ev)

    def worker() -> None:
        started = time.time()
        try:
            settings = scenes.scene_settings(sid, _settings)
            result, llm = run_ask(settings, question, verbose=False, on_event=emit)
            record = _build_ask_record(result, llm, started, pages, question)
            scenes.add_query(sid, record)
            sess = scenes.append_message(sid, session_id, question, record)
            emit({"type": "final", "answer": record["answer"]})
            loop.call_soon_threadsafe(queue.put_nowait, {
                "type": "done",
                "payload": {"session_id": sess["id"], "title": sess.get("title"),
                            "record": record, "session": sess},
            })
        except Exception as exc:  # noqa: BLE001
            loop.call_soon_threadsafe(queue.put_nowait,
                                      {"type": "error", "error": f"{type(exc).__name__}: {exc}"})
        finally:
            loop.call_soon_threadsafe(queue.put_nowait, None)

    threading.Thread(target=worker, daemon=True).start()

    async def gen():
        while True:
            ev = await queue.get()
            if ev is None:
                break
            yield json.dumps(ev, ensure_ascii=False) + "\n"

    return StreamingResponse(gen(), media_type="application/x-ndjson", headers={
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
    })


@app.get("/api/scenes/{sid}/sessions")
def api_sessions(sid: str):
    _paths(sid)
    return {"sessions": scenes.list_sessions(sid)}


@app.get("/api/scenes/{sid}/sessions/{session_id}")
def api_session(sid: str, session_id: str):
    _paths(sid)
    try:
        return {"session": scenes.get_session(sid, session_id)}
    except KeyError:
        raise HTTPException(404, "会话不存在")


@app.delete("/api/scenes/{sid}/sessions/{session_id}")
def api_delete_session(sid: str, session_id: str):
    _paths(sid)
    try:
        scenes.delete_session(sid, session_id)
    except KeyError:
        raise HTTPException(404, "会话不存在")
    return {"deleted": session_id, "sessions": scenes.list_sessions(sid)}


@app.post("/api/scenes/{sid}/sessions/ingest")
def api_ingest_session(sid: str, payload: dict):
    """Create an ingest session + start the build/update job for it.

    Body: {"docs": [...saved docs...], "doc_errors": [...], "note": "...",
           "action": "auto" | "update" | "rebuild"}
    """
    paths = _paths(sid)
    docs = payload.get("docs") or []
    doc_errors = payload.get("doc_errors") or []
    note = str(payload.get("note") or "").strip()
    action = payload.get("action") or "auto"
    if action not in ("auto", "update", "rebuild"):
        raise HTTPException(400, "未知的操作类型")
    before = scenes.wiki_page_info(sid)
    try:
        job = scenes.start_job(sid, action)
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(400, str(exc))
    sess = scenes.create_ingest_session(sid, docs=docs, errors=doc_errors, note=note,
                                       job=job, before=before)
    if job.get("state") != "running":
        sess = scenes.finalize_ingest_job(sid, job) or sess
    return {"session": sess, "session_id": sess["id"], "job": job}


@app.get("/api/scenes/{sid}/queries")
def api_queries(sid: str, limit: int = 12):
    _paths(sid)
    return {"queries": scenes.recent_queries(sid, max(1, min(limit, 50)))}


# --------------------------------------------------------------------------- documents / lifecycle


@app.get("/api/scenes/{sid}/docs")
def api_docs(sid: str):
    _paths(sid)
    docs = scenes.doc_states(sid)
    return {"docs": docs, "pending": sum(1 for d in docs if d["state"] != "ingested")}


@app.post("/api/scenes/{sid}/docs")
def api_add_doc(sid: str, payload: dict):
    _paths(sid)
    items = payload.get("documents")
    if not isinstance(items, list):
        items = [{"name": payload.get("name") or "document.txt", "content": payload.get("content", "")}]
    saved = []
    try:
        for item in items:
            saved.append(scenes.add_document(sid, str(item.get("name", "")), str(item.get("content", ""))))
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    docs = scenes.doc_states(sid)
    return {"saved": saved, "docs": docs, "pending": sum(1 for d in docs if d["state"] != "ingested")}


@app.post("/api/scenes/{sid}/docs/upload")
async def api_upload_docs(sid: str, files: list[UploadFile] = File(...)):
    """Upload Word / Excel / PowerPoint / PDF / CSV / HTML / text files.

    Each file is converted to provenance-stamped plain text and written into
    the scene's corpus as ``<stem>.txt``. Per-file conversion failures are
    reported in ``errors`` without failing the whole request.
    """
    _paths(sid)
    saved: list[dict] = []
    errors: list[dict] = []
    for upload in files:
        original = upload.filename or "document"
        try:
            data = await upload.read()
            converted, text, fmt = convert.convert_file(original, data)
            state = scenes.add_document(sid, converted, text)
            saved.append({"name": state["name"], "source": original,
                          "chars": state["chars"], "format": fmt})
        except (convert.ConversionError, ValueError) as exc:
            errors.append({"source": original, "error": str(exc)})
        except Exception as exc:  # noqa: BLE001
            errors.append({"source": original, "error": f"{type(exc).__name__}: {exc}"})
        finally:
            await upload.close()
    docs = scenes.doc_states(sid)
    return {"saved": saved, "errors": errors, "docs": docs,
            "pending": sum(1 for d in docs if d["state"] != "ingested")}


@app.delete("/api/scenes/{sid}/docs/{name:path}")
def api_delete_doc(sid: str, name: str):
    _paths(sid)
    try:
        out = scenes.delete_document(sid, name)
    except KeyError:
        raise HTTPException(404, "文档不存在")
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(400, str(exc))
    docs = scenes.doc_states(sid)
    return {**out, "docs": docs, "pending": sum(1 for d in docs if d["state"] != "ingested")}


@app.post("/api/scenes/{sid}/update")
def api_start_job(sid: str, payload: dict | None = None):
    _paths(sid)
    kind = (payload or {}).get("kind", "auto")
    try:
        job = scenes.start_job(sid, kind)
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(400, str(exc))
    return {"job": job}


@app.get("/api/scenes/{sid}/job")
def api_job(sid: str):
    _paths(sid)
    return {"job": scenes.current_job(sid)}


@app.get("/api/scenes/{sid}/snapshots")
def api_snapshots(sid: str):
    _paths(sid)
    return {"snapshots": scenes.list_snapshots(sid)}


@app.post("/api/scenes/{sid}/snapshots/{snap_id}/restore")
def api_restore(sid: str, snap_id: str):
    _paths(sid)
    try:
        out = scenes.restore_snapshot(sid, snap_id)
    except KeyError:
        raise HTTPException(404, "快照不存在")
    except RuntimeError as exc:
        raise HTTPException(400, str(exc))
    return out


# --------------------------------------------------------------------------- static


@app.get("/")
def index():
    return FileResponse(WEB_DIR / "index.html")


app.mount("/static", StaticFiles(directory=str(WEB_DIR)), name="static")
