"""Translate the built wiki pages into Simplified Chinese in place.

Strategy: the YAML frontmatter is never sent to the model for rewriting — only
its `description` value is translated in a separate tiny call. The body is
translated under a line-for-line contract and validated before writing:
wikilink count, citation count and non-empty line count must all survive.
"""

from __future__ import annotations

import argparse
import re
import sys
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from .config import Settings
from .llm import LLM

BODY_SYSTEM = """You translate a due-diligence knowledge wiki page from English into Simplified Chinese.

Hard rules:
1. Translate the body line by line into natural, precise Simplified Chinese.
2. Keep the EXACT same structure: same number of non-empty lines, in the same order. Never merge, split, reorder, add or delete lines. If a source line wraps across several visual lines, keep it as the same single line.
3. Keep EVERY [[wikilink]] byte-for-byte identical, including target slugs and labels.
4. Keep EVERY [source: ... | as-of: ...] citation byte-for-byte identical.
5. Keep entity names, tickers, form names, identifiers, statuses and quoted operative language in their original language (e.g. Squarespace, Permira, SQSP, 8-K, valid_from, valid_to, CONFLICT, RESOLVED, CONFIRMED UNRESOLVABLE).
6. Translate Markdown headings and bullet prose into Chinese; keep the leading `- `, `## ` markers, table pipes and YAML-like keys (e.g. valid_from=...) intact.
7. Do NOT add frontmatter, code fences, notes or commentary. Output only the translated body."""

REFLOW_SYSTEM = """You translate a technical reference page from English into Simplified Chinese.

Rules:
- Translate all prose into natural Simplified Chinese; reflowing paragraphs is fine.
- Keep EVERY [[wikilink]] byte-for-byte identical.
- Keep EVERY [source: ... | as-of: ...] citation byte-for-byte identical.
- Keep paths, slugs, field names, code-ish identifiers and quoted terms in their original language (e.g. entities/<slug>.md, _index.md, metadata, name, slug).
- Do NOT add frontmatter, code fences or commentary. Output only the translated body."""

DESC_SYSTEM = (
    "Translate the given line into natural Simplified Chinese. Output only the translation, "
    "one single line, no quotes, no commentary. Keep entity names and identifiers in English."
)

_link_re = re.compile(r"\[\[")
_cite_re = re.compile(r"\[source", re.I)
_cjk = re.compile(r"[\u4e00-\u9fff]")


def split_frontmatter(text: str) -> tuple[str | None, str]:
    """Return (frontmatter including delimiters, body) or (None, text)."""
    if not text.startswith("---"):
        return None, text
    m = re.match(r"^---\s*\n.*?\n---\s*\n?", text, re.S)
    if not m:
        return None, text
    return m.group(0), text[m.end():]


def _text_of(response) -> str:
    return "".join(getattr(b, "text", "") for b in response.content
                   if getattr(b, "type", "") == "text").strip()


def _strip_fence(text: str) -> str:
    text = text.strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\n", "", text)
        text = re.sub(r"\n```\s*$", "", text)
    return text


def validate_body(original: str, candidate: str, *, reflow: bool) -> list[str]:
    problems: list[str] = []
    if not candidate.strip():
        return ["empty translation"]
    if not _cjk.search(candidate):
        problems.append("no Simplified Chinese characters in translation")
    if candidate.lstrip().startswith("```"):
        return ["wrapped in code fences"]
    if candidate.lstrip().startswith("---"):
        problems.append("added frontmatter")
    if len(_link_re.findall(original)) != len(_link_re.findall(candidate)):
        problems.append(
            f"wikilinks {len(_link_re.findall(original))} -> {len(_link_re.findall(candidate))}")
    if len(_cite_re.findall(original)) != len(_cite_re.findall(candidate)):
        problems.append(
            f"citations {len(_cite_re.findall(original))} -> {len(_cite_re.findall(candidate))}")
    if not reflow:
        o_lines = [l for l in original.splitlines() if l.strip()]
        c_lines = [l for l in candidate.splitlines() if l.strip()]
        if len(o_lines) != len(c_lines):
            problems.append(f"non-empty lines {len(o_lines)} -> {len(c_lines)}")
    return problems


def translate_description(llm: LLM, frontmatter: str) -> str:
    match = re.search(r"^description:\s*(.+)$", frontmatter, re.M)
    if not match:
        return frontmatter
    desc = match.group(1).strip()
    if _cjk.search(desc):
        return frontmatter
    response = llm.complete(
        system=DESC_SYSTEM,
        messages=[{"role": "user", "content": desc}],
        max_tokens=512,
    )
    translated = _text_of(response).splitlines()[0].strip().strip('"') if _text_of(response) else desc
    if not translated:
        return frontmatter
    return frontmatter[:match.start(1)] + translated + frontmatter[match.end(1):]


def translate_file(llm: LLM, path: Path) -> tuple[str, str]:
    original = path.read_text(encoding="utf-8", errors="replace")
    if not original.strip():
        return str(path), "skipped (empty)"
    frontmatter, body = split_frontmatter(original)
    reflow = path.name == "_schema.md"
    system = REFLOW_SYSTEM if reflow else BODY_SYSTEM
    messages = [{"role": "user", "content": f"Translate this page body:\n\n{body}"}]

    for attempt in range(1, 4):
        response = llm.complete(system=system, messages=messages, max_tokens=32000)
        candidate = _strip_fence(_text_of(response))
        problems = validate_body(body, candidate, reflow=reflow)
        if not problems:
            if frontmatter is not None:
                frontmatter = translate_description(llm, frontmatter)
            path.write_text(frontmatter + candidate if frontmatter is not None else candidate,
                            encoding="utf-8")
            return str(path), f"ok attempt {attempt}"
        messages.append({"role": "assistant", "content": candidate or "(empty)"})
        messages.append({
            "role": "user",
            "content": "That failed validation: " + "; ".join(problems) +
                       ". Retry. Keep wikilinks, citations and the exact non-empty line structure; "
                       "no frontmatter, no fences; output only the translated body.",
        })
    return str(path), "FAILED: " + "; ".join(problems)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wiki")
    parser.add_argument("--concurrency", type=int, default=3)
    parser.add_argument("--only", help="comma-separated path substrings to translate")
    parser.add_argument("--skip-translated", action="store_true",
                        help="skip files that already contain CJK characters")
    args = parser.parse_args()

    settings = Settings.load()
    if args.wiki:
        settings.wiki_dir = Path(args.wiki)
    wiki = settings.wiki_dir
    files = sorted(p for p in wiki.rglob("*.md") if p.is_file())
    if args.only:
        needles = [s.strip() for s in args.only.split(",") if s.strip()]
        files = [p for p in files if any(n in p.as_posix() for n in needles)]
    if args.skip_translated:
        files = [p for p in files
                 if not _cjk.search(p.read_text(encoding="utf-8", errors="ignore"))]

    llm = LLM(settings)
    lock = threading.Lock()
    failures = 0
    done = 0

    def work(p: Path) -> tuple[str, str]:
        nonlocal failures, done
        name, status = translate_file(llm, p)
        with lock:
            done += 1
            if status.startswith("FAILED"):
                failures += 1
            print(f"[{done:>2}/{len(files)}] {Path(name).relative_to(wiki).as_posix()}: {status}",
                  flush=True)
        return name, status

    with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
        futures = [pool.submit(work, p) for p in files]
        for fut in as_completed(futures):
            fut.result()

    print(f"\ntranslated {done - failures}/{len(files)}, failures {failures}")
    print("usage:", llm.usage.summary())
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
