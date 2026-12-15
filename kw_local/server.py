"""Local web UI for the knowledge wiki: browse, search, graph, ask."""

from __future__ import annotations

import html
import json
import re
import time
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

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


def _wiki_dir() -> Path:
    return _settings.wiki_dir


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


def _iter_files(wiki: Path):
    for p in sorted(wiki.rglob("*.md")):
        if p.name.startswith("."):
            continue
        yield p


def _slug_of(path: Path, wiki: Path) -> str:
    rel = path.relative_to(wiki).with_suffix("")
    return rel.as_posix()


def _section_of(slug: str) -> str:
    return slug.split("/", 1)[0] if "/" in slug else "root"


def load_pages() -> dict[str, dict]:
    wiki = _wiki_dir()
    pages: dict[str, dict] = {}
    for path in _iter_files(wiki):
        slug = _slug_of(path, wiki)
        text = path.read_text(encoding="utf-8", errors="replace")
        meta, body = _read_frontmatter(text)
        title = meta.get("name") or (slug.split("/")[-1] if "/" in slug else slug)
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
    # case-insensitive fallback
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
        return f'<span class="wl missing" title="no page for {html.escape(raw)}">{html.escape(label)}</span>'

    html_body = _link_re.sub(repl_link, html_body)

    def repl_cite(m: re.Match) -> str:
        doc = html.escape(m.group(1).strip())
        date = html.escape(m.group(2).strip())
        return (f'<span class="cite" title="source">{doc}'
                f'<span class="cite-date">{date}</span></span>')

    html_body = _cite_re.sub(repl_cite, html_body)
    html_body = _cite_short_re.sub(
        lambda m: f'<span class="cite" title="source">{html.escape(m.group(1).strip())}</span>', html_body)
    html_body = re.sub(r"\bCONFLICT\b", '<mark class="conflict">CONFLICT</mark>', html_body)
    return html_body, links_out


# --------------------------------------------------------------------------- api


@app.get("/api/tree")
def api_tree():
    pages = load_pages()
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


@app.get("/api/page/{slug:path}")
def api_page(slug: str):
    pages = load_pages()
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


@app.get("/api/search")
def api_search(q: str = Query(..., min_length=1)):
    pages = load_pages()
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


@app.get("/api/graph")
def api_graph():
    pages = load_pages()
    idx = build_index(pages)
    nodes = []
    for slug, p in pages.items():
        nodes.append({
            "id": slug, "label": p["title"] if p["section"] != "root" else p["title"],
            "section": p["section"], "degree": len(idx["backlinks"].get(slug, [])) + len(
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


@app.get("/api/meta")
def api_meta():
    wiki = _wiki_dir()
    pages = load_pages()
    latest = None
    runs = _settings.runs_dir
    if runs.exists():
        dirs = sorted([d for d in runs.iterdir() if d.is_dir() and (d / "report.json").exists()])
        if dirs:
            try:
                latest = json.loads((dirs[-1] / "report.json").read_text(encoding="utf-8"))
            except Exception:
                latest = None
    return {
        "model": _settings.model,
        "base_url": _settings.base_url,
        "pages": len(pages),
        "chars": sum(p["chars"] for p in pages.values()),
        "build": {
            "run_id": latest.get("run_id") if latest else None,
            "seconds": latest.get("total_seconds") if latest else None,
            "usage": latest.get("usage") if latest else None,
            "phases": {k: {"seconds": v["seconds"], "agents": len(v["agents"])}
                       for k, v in (latest.get("phases") or {}).items()} if latest else {},
        } if latest else None,
    }


@app.post("/api/ask")
def api_ask(payload: dict):
    question = str(payload.get("question", "")).strip()
    if not question:
        raise HTTPException(400, "empty question")
    started = time.time()
    try:
        result, llm = run_ask(_settings, question, verbose=False)
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(status_code=500, content={"error": f"{type(exc).__name__}: {exc}"})
    return {
        "question": question,
        "answer": result.text.strip(),
        "seconds": round(time.time() - started, 1),
        "turns": result.turns,
        "tool_calls": result.tool_calls,
        "trace": result.trace[:40],
        "usage": {
            "calls": llm.usage.calls,
            "input_tokens": llm.usage.input_tokens,
            "output_tokens": llm.usage.output_tokens,
            "cache_read": llm.usage.cache_read,
        },
    }


@app.get("/")
def index():
    return FileResponse(WEB_DIR / "index.html")


app.mount("/static", StaticFiles(directory=str(WEB_DIR)), name="static")
