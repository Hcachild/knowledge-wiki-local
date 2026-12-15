"""The five file tools the platform would have supplied: read, write, edit, glob, grep.

Paths are virtual and rooted at /wiki (the memory store) and /corpus (the
read-only source documents), mirroring the upstream mounts.
"""

from __future__ import annotations

import fnmatch
import re
from pathlib import Path

MAX_MATCHES = 80


class ToolError(Exception):
    pass


class Tools:
    def __init__(self, wiki_dir: Path, corpus_dir: Path, *, writable: tuple[str, ...] = ("wiki",)):
        self.roots = {"wiki": Path(wiki_dir).resolve(), "corpus": Path(corpus_dir).resolve()}
        self.writable = set(writable)

    # ---------- path handling ----------

    def resolve(self, virtual: str, *, write: bool = False) -> Path:
        raw = (virtual or "").replace("\\", "/").strip()
        if not raw.startswith("/"):
            raise ToolError("path must be absolute and start with /wiki or /corpus")
        root_name, _, rest = raw.lstrip("/").partition("/")
        if root_name not in self.roots:
            raise ToolError(f"unknown root '/{root_name}' (use /wiki or /corpus)")
        if write and root_name not in self.writable:
            raise ToolError(f"/{root_name} is read-only in this session")
        root = self.roots[root_name]
        target = (root / rest).resolve()
        if target != root and root not in target.parents:
            raise ToolError("path escapes its root")
        return target

    def vpath(self, path: Path) -> str:
        path = path.resolve()
        for name, root in self.roots.items():
            if path == root or root in path.parents:
                return "/" + name + "/" + path.relative_to(root).as_posix()
        return str(path)

    # ---------- tools ----------

    def read(self, path: str, offset: int = 1, limit: int = 400) -> str:
        target = self.resolve(path)
        if not target.is_file():
            raise ToolError(f"no such file: {path}")
        lines = target.read_text(encoding="utf-8", errors="replace").splitlines()
        start = max(0, int(offset) - 1)
        chunk = lines[start:start + int(limit)]
        if not chunk:
            return f"(empty range; file has {len(lines)} lines)"
        body = "\n".join(f"{start + i + 1:>5}| {line}" for i, line in enumerate(chunk))
        tail = "" if start + len(chunk) >= len(lines) else (
            f"\n... {len(lines) - (start + len(chunk))} more lines (total {len(lines)})")
        return body + tail

    def write(self, path: str, content: str) -> str:
        target = self.resolve(path, write=True)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
        return f"wrote {len(content)} chars to {path}"

    def edit(self, path: str, old_string: str, new_string: str, replace_all: bool = False) -> str:
        target = self.resolve(path, write=True)
        if not target.is_file():
            raise ToolError(f"no such file: {path}")
        text = target.read_text(encoding="utf-8")
        count = text.count(old_string)
        if count == 0:
            raise ToolError("old_string not found")
        if count > 1 and not replace_all:
            raise ToolError(f"old_string appears {count} times; add context or set replace_all")
        text = text.replace(old_string, new_string) if replace_all else text.replace(old_string, new_string, 1)
        target.write_text(text, encoding="utf-8")
        return f"edited {path} ({count if replace_all else 1} replacement)"

    def glob(self, pattern: str, root: str = "/wiki") -> str:
        base = self.resolve(root)
        pat = pattern.lstrip("/")
        if pat.startswith("wiki/") or pat.startswith("corpus/"):
            pat = pat.split("/", 1)[1]
        hits = sorted(
            self.vpath(p) for p in base.rglob("*")
            if p.is_file() and (
                fnmatch.fnmatch(p.name, pat)
                or fnmatch.fnmatch(p.relative_to(base).as_posix(), pat)
                or fnmatch.fnmatch(str(p.relative_to(base)), pat)
            )
        )
        if not hits:
            return "(no files match)"
        return "\n".join(hits[:MAX_MATCHES]) + (
            "" if len(hits) <= MAX_MATCHES else f"\n... {len(hits) - MAX_MATCHES} more")

    def grep(self, pattern: str, path: str = "/wiki", glob: str | None = None) -> str:
        base = self.resolve(path)
        try:
            rx = re.compile(pattern, re.IGNORECASE)
        except re.error as exc:
            raise ToolError(f"bad regex: {exc}") from exc
        files = [base] if base.is_file() else sorted(p for p in base.rglob("*") if p.is_file())
        out: list[str] = []
        for f in files:
            if glob and not fnmatch.fnmatch(f.name, glob):
                continue
            try:
                text = f.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            for i, line in enumerate(text.splitlines(), 1):
                if rx.search(line):
                    out.append(f"{self.vpath(f)}:{i}: {line.strip()[:220]}")
                    if len(out) >= MAX_MATCHES * 3:
                        return "\n".join(out) + "\n... (truncated)"
        return "\n".join(out) if out else "(no matches)"


SCHEMAS = [
    {
        "name": "read",
        "description": "Read a text file by line range. Returns numbered lines.",
        "input_schema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "absolute virtual path, e.g. /wiki/_index.md"},
                "offset": {"type": "integer", "description": "1-based first line"},
                "limit": {"type": "integer", "description": "max lines to return"},
            },
            "required": ["path"],
        },
    },
    {
        "name": "write",
        "description": "Create or overwrite a file with the given content.",
        "input_schema": {
            "type": "object",
            "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
            "required": ["path", "content"],
        },
    },
    {
        "name": "edit",
        "description": "Replace exact text in an existing file. old_string must be unique unless replace_all.",
        "input_schema": {
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "old_string": {"type": "string"},
                "new_string": {"type": "string"},
                "replace_all": {"type": "boolean"},
            },
            "required": ["path", "old_string", "new_string"],
        },
    },
    {
        "name": "glob",
        "description": "List files matching a glob pattern under a root (default /wiki).",
        "input_schema": {
            "type": "object",
            "properties": {"pattern": {"type": "string"}, "root": {"type": "string"}},
            "required": ["pattern"],
        },
    },
    {
        "name": "grep",
        "description": "Regex search line by line across files under a path. Returns file:line: text.",
        "input_schema": {
            "type": "object",
            "properties": {
                "pattern": {"type": "string"},
                "path": {"type": "string", "description": "file or directory, default /wiki"},
                "glob": {"type": "string", "description": "optional filename filter, e.g. *.md"},
            },
            "required": ["pattern"],
        },
    },
]

READER_SCHEMAS = [s for s in SCHEMAS if s["name"] in ("read", "glob", "grep")]


def dispatch(tools: Tools, name: str, args: dict) -> str:
    try:
        if name == "read":
            return tools.read(args["path"], args.get("offset", 1), args.get("limit", 400))
        if name == "write":
            return tools.write(args["path"], args["content"])
        if name == "edit":
            return tools.edit(args["path"], args["old_string"], args["new_string"],
                              args.get("replace_all", False))
        if name == "glob":
            return tools.glob(args["pattern"], args.get("root", "/wiki"))
        if name == "grep":
            return tools.grep(args["pattern"], args.get("path", "/wiki"), args.get("glob"))
        return f"unknown tool: {name}"
    except ToolError as exc:
        return f"ERROR: {exc}"
    except KeyError as exc:
        return f"ERROR: missing argument {exc}"
    except Exception as exc:  # noqa: BLE001 - surfaced to the model, not raised
        return f"ERROR: {type(exc).__name__}: {exc}"
