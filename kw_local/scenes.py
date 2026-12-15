"""Scene isolation and wiki lifecycle management.

A scene owns everything for one experiment:

    scenes/<id>/
      scene.json      name, description, timestamps, model
      manifest.json   ingested documents (sha256) + build/update history
      corpus/         source .txt documents (provenance header on line 1)
      wiki/           the built knowledge wiki
      jobs/          last job status + logs (gitignored)
      snapshots/      wiki snapshots taken before update/rebuild/restore (gitignored)
      runs/           per-run build reports (gitignored)
      queries.jsonl   ask history (gitignored)
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import threading
import uuid
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path

from .config import Settings

SCENES_DIR = Path(__file__).resolve().parent.parent / "scenes"

_jobs_lock = threading.Lock()
_jobs: dict[str, dict] = {}

_PART_RE = re.compile(r"\.part\d+\.txt$")
_HEADER_RE = re.compile(r"^\s*\[SOURCE:", re.I)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", errors="ignore")).hexdigest()


# --------------------------------------------------------------------------- paths


def scenes_root() -> Path:
    SCENES_DIR.mkdir(parents=True, exist_ok=True)
    return SCENES_DIR


def scene_dir(sid: str) -> Path:
    return scenes_root() / sid


def scene_paths(sid: str) -> dict[str, Path]:
    root = scene_dir(sid)
    return {
        "root": root,
        "corpus": root / "corpus",
        "wiki": root / "wiki",
        "jobs": root / "jobs",
        "snapshots": root / "snapshots",
        "runs": root / "runs",
        "meta": root / "scene.json",
        "manifest": root / "manifest.json",
        "queries": root / "queries.jsonl",
    }


def scene_exists(sid: str) -> bool:
    return (scene_dir(sid) / "scene.json").is_file()


def require_scene(sid: str) -> dict:
    if not scene_exists(sid):
        raise KeyError(sid)
    return load_meta(sid)


def _valid_id(sid: str) -> bool:
    return bool(re.fullmatch(r"[a-z0-9][a-z0-9-]{1,48}", sid or ""))


# --------------------------------------------------------------------------- meta


def load_meta(sid: str) -> dict:
    meta_path = scene_paths(sid)["meta"]
    if not meta_path.is_file():
        raise KeyError(sid)
    return json.loads(meta_path.read_text(encoding="utf-8"))


def save_meta(sid: str, meta: dict) -> None:
    paths = scene_paths(sid)
    meta["updated_at"] = _now()
    paths["meta"].write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")


def load_manifest(sid: str) -> dict:
    path = scene_paths(sid)["manifest"]
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            data.setdefault("docs", {})
            data.setdefault("history", [])
            return data
        except Exception:
            pass
    return {"docs": {}, "history": []}


def save_manifest(sid: str, manifest: dict) -> None:
    path = scene_paths(sid)["manifest"]
    path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")


# --------------------------------------------------------------------------- scenes


def _wiki_stats(wiki: Path) -> tuple[int, int]:
    if not wiki.is_dir():
        return 0, 0
    files = [p for p in wiki.rglob("*") if p.is_file() and p.suffix == ".md"]
    chars = sum(len(p.read_text(encoding="utf-8", errors="ignore")) for p in files)
    return len(files), chars


def _doc_states_unlocked(sid: str) -> list[dict]:
    paths = scene_paths(sid)
    manifest = load_manifest(sid)
    ingested = manifest.get("docs", {})
    corpus = paths["corpus"]
    states: list[dict] = []
    if corpus.is_dir():
        for path in sorted(corpus.glob("*.txt")):
            if _PART_RE.search(path.name):
                continue
            text = path.read_text(encoding="utf-8", errors="replace")
            sha = _sha256(text)
            rec = ingested.get(path.name)
            state = "pending"
            if rec and rec.get("sha") == sha:
                state = "ingested"
            elif rec:
                state = "changed"
            states.append({
                "name": path.name,
                "chars": len(text),
                "sha": sha,
                "state": state,
                "ingested_at": rec.get("ingested_at") if rec else None,
            })
    return states


def doc_states(sid: str) -> list[dict]:
    require_scene(sid)
    return _doc_states_unlocked(sid)


def pending_doc_names(sid: str) -> list[str]:
    return [d["name"] for d in _doc_states_unlocked(sid) if d["state"] != "ingested"]


def list_scenes() -> list[dict]:
    out: list[dict] = []
    for root in sorted(scenes_root().iterdir()):
        if not root.is_dir() or not (root / "scene.json").is_file():
            continue
        sid = root.name
        try:
            meta = load_meta(sid)
        except Exception:
            continue
        pages, chars = _wiki_stats(root / "wiki")
        docs = _doc_states_unlocked(sid)
        pending = [d for d in docs if d["state"] != "ingested"]
        job = _jobs.get(sid) or _read_last_job(sid)
        meta.update({
            "pages": pages,
            "chars": chars,
            "docs": len(docs),
            "pending": len(pending),
            "running": bool(job and job.get("state") == "running"),
        })
        out.append(meta)
    return out


def create_scene(name: str, description: str = "", scene_id: str | None = None,
                 model: str | None = None) -> dict:
    name = (name or "").strip()
    if not name:
        raise ValueError("场景名称不能为空")
    if not scene_id:
        scene_id = "scene-" + datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    scene_id = scene_id.strip().lower()
    if not _valid_id(scene_id):
        raise ValueError("场景 ID 只能包含小写字母、数字和连字符，长度 2-49")
    if scene_exists(scene_id):
        raise ValueError(f"场景 {scene_id} 已存在")
    paths = scene_paths(scene_id)
    for key in ("corpus", "wiki", "jobs", "snapshots", "runs"):
        paths[key].mkdir(parents=True, exist_ok=True)
    meta = {
        "id": scene_id,
        "name": name,
        "description": description.strip(),
        "created_at": _now(),
        "updated_at": _now(),
        "model": model or Settings.load().model,
    }
    paths["meta"].write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    save_manifest(scene_id, {"docs": {}, "history": []})
    return load_meta(scene_id)


def delete_scene(sid: str) -> None:
    require_scene(sid)
    if _is_running(sid):
        raise RuntimeError("该场景有任务正在运行，不能删除")
    shutil.rmtree(scene_dir(sid))


def scene_settings(sid: str, base: Settings | None = None) -> Settings:
    require_scene(sid)
    base = base or Settings.load()
    paths = scene_paths(sid)
    return replace(base, corpus_dir=paths["corpus"], wiki_dir=paths["wiki"], runs_dir=paths["runs"])


# --------------------------------------------------------------------------- documents


def _safe_doc_name(name: str) -> str:
    name = Path((name or "").replace("\\", "/")).name.strip()
    if not name:
        raise ValueError("文件名不能为空")
    if not name.lower().endswith(".txt"):
        name += ".txt"
    stem = name[:-4]
    stem = re.sub(r"[^\w\u4e00-\u9fff.\- ]+", "_", stem).strip() or "document"
    return f"{stem}.txt"


def add_document(sid: str, name: str, content: str) -> dict:
    require_scene(sid)
    if not (content or "").strip():
        raise ValueError("文档内容不能为空")
    filename = _safe_doc_name(name)
    text = content.replace("\r\n", "\n")
    if not _HEADER_RE.match(text):
        stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        text = f"[SOURCE: user upload | file: {filename} | uploaded: {stamp}]\n\n" + text
    target = scene_paths(sid)["corpus"] / filename
    target.write_text(text, encoding="utf-8")
    for state in _doc_states_unlocked(sid):
        if state["name"] == filename:
            return state
    return {"name": filename, "chars": len(text), "state": "pending"}


def delete_document(sid: str, name: str) -> dict:
    """Remove a corpus document (and its generated split parts).

    Deleting a document that was never ingested just drops it from the corpus.
    Deleting an ingested document also drops it from the manifest, but pages
    already built from it stay in the wiki until a full rebuild.
    """
    require_scene(sid)
    if _is_running(sid):
        raise RuntimeError("该场景有任务正在运行，请等待完成后再删除文档")
    paths = scene_paths(sid)
    filename = Path((name or "").replace("\\", "/")).name
    if not filename or not filename.lower().endswith(".txt"):
        raise ValueError("文件名不合法")
    corpus = paths["corpus"].resolve()
    target = (corpus / filename).resolve()
    if target.parent != corpus or not target.is_file():
        raise KeyError(filename)
    manifest = load_manifest(sid)
    docs = manifest.setdefault("docs", {})
    was_ingested = filename in docs
    target.unlink()
    for part in corpus.glob(filename[:-4] + ".part*.txt"):
        part.unlink()
    docs.pop(filename, None)
    manifest.setdefault("history", []).append({
        "job_id": "delete-" + uuid.uuid4().hex[:6],
        "kind": "delete_doc",
        "at": _now(),
        "docs": [filename],
        "ingested": was_ingested,
        "files": _wiki_stats(paths["wiki"])[0],
    })
    manifest["history"] = manifest["history"][-60:]
    save_manifest(sid, manifest)
    return {"deleted": filename, "ingested": was_ingested}


# --------------------------------------------------------------------------- snapshots


def snapshot_scene(sid: str, label: str = "") -> str:
    require_scene(sid)
    paths = scene_paths(sid)
    snaps = paths["snapshots"]
    snaps.mkdir(parents=True, exist_ok=True)
    snap_id = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:4]
    dst = snaps / snap_id
    dst.mkdir(parents=True, exist_ok=True)
    wiki = paths["wiki"]
    if wiki.is_dir():
        shutil.copytree(wiki, dst / "wiki")
    if paths["manifest"].is_file():
        shutil.copy2(paths["manifest"], dst / "manifest.json")
    pages, chars = _wiki_stats(dst / "wiki")
    meta = {"id": snap_id, "at": _now(), "label": label, "pages": pages, "chars": chars}
    (dst / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    return snap_id


def list_snapshots(sid: str) -> list[dict]:
    require_scene(sid)
    snaps = scene_paths(sid)["snapshots"]
    if not snaps.is_dir():
        return []
    out = []
    for child in sorted(snaps.iterdir(), reverse=True):
        meta_file = child / "meta.json"
        if child.is_dir() and meta_file.is_file():
            try:
                out.append(json.loads(meta_file.read_text(encoding="utf-8")))
            except Exception:
                continue
    return out


def restore_snapshot(sid: str, snap_id: str) -> dict:
    require_scene(sid)
    paths = scene_paths(sid)
    src = paths["snapshots"] / snap_id / "wiki"
    if not src.is_dir():
        raise KeyError(snap_id)
    if _is_running(sid):
        raise RuntimeError("该场景有任务正在运行，不能恢复快照")
    snapshot_scene(sid, "恢复前自动快照")
    wiki = paths["wiki"]
    if wiki.exists():
        shutil.rmtree(wiki)
    shutil.copytree(src, wiki)
    # Restore the manifest captured with the snapshot, so documents added
    # after that snapshot show up as pending again.
    snap_manifest = paths["snapshots"] / snap_id / "manifest.json"
    if snap_manifest.is_file():
        restored_manifest = json.loads(snap_manifest.read_text(encoding="utf-8"))
        restored_manifest.setdefault("docs", {})
        restored_manifest.setdefault("history", []).append({
            "job_id": "restore-" + uuid.uuid4().hex[:6],
            "kind": "restore",
            "at": _now(),
            "snapshot": snap_id,
            "docs": [],
            "files": _wiki_stats(wiki)[0],
        })
        save_manifest(sid, restored_manifest)
    meta = load_meta(sid)
    save_meta(sid, meta)
    return {"restored": snap_id, "pages": _wiki_stats(wiki)[0]}


# --------------------------------------------------------------------------- queries log


def add_query(sid: str, record: dict) -> None:
    require_scene(sid)
    record = {"at": _now(), **record}
    with open(scene_paths(sid)["queries"], "a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, ensure_ascii=False) + "\n")


def _all_queries(sid: str) -> list[dict]:
    path = scene_paths(sid)["queries"]
    if not path.is_file():
        return []
    out = []
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        try:
            out.append(json.loads(line))
        except Exception:
            continue
    return out


def recent_queries(sid: str, limit: int = 12) -> list[dict]:
    require_scene(sid)
    lines = scene_paths(sid)["queries"].read_text(encoding="utf-8", errors="ignore").splitlines()[-limit:] if scene_paths(sid)["queries"].is_file() else []
    out = []
    for line in lines:
        try:
            out.append(json.loads(line))
        except Exception:
            continue
    return list(reversed(out))


# --------------------------------------------------------------------------- sessions


def _sessions_path(sid: str) -> Path:
    return scene_paths(sid)["root"] / "sessions.json"


def _normalize_sessions(sessions: list[dict]) -> list[dict]:
    for s in sessions:
        if not isinstance(s, dict):
            continue
        s.setdefault("kind", "chat")
        s.setdefault("messages", [])
    return sessions


def save_sessions(sid: str, sessions: list[dict]) -> None:
    require_scene(sid)
    _sessions_path(sid).write_text(
        json.dumps({"sessions": sessions}, ensure_ascii=False, indent=2), encoding="utf-8")


def load_sessions(sid: str) -> list[dict]:
    """Load chat sessions, migrating the legacy queries.jsonl on first access."""
    require_scene(sid)
    path = _sessions_path(sid)
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("sessions"), list):
                return _normalize_sessions(data["sessions"])
            if isinstance(data, list):
                return _normalize_sessions(data)
        except Exception:
            pass
    sessions: list[dict] = []
    for rec in _all_queries(sid):
        question = str(rec.get("question", ""))
        record = {k: v for k, v in rec.items() if k not in ("question", "at")}
        at = rec.get("at") or _now()
        title = question[:40] + ("…" if len(question) > 40 else "")
        sessions.append({
            "id": "s-" + uuid.uuid4().hex[:8],
            "kind": "chat",
            "title": title or "未命名会话",
            "created_at": at,
            "updated_at": at,
            "messages": [{
                "id": "m-" + uuid.uuid4().hex[:8],
                "question": question,
                "at": at,
                "record": record,
            }],
        })
    if sessions:
        save_sessions(sid, sessions)
    return sessions


def list_sessions(sid: str) -> list[dict]:
    out: list[dict] = []
    for s in load_sessions(sid):
        msgs = s.get("messages", [])
        out.append({
            "id": s.get("id"),
            "kind": s.get("kind", "chat"),
            "title": s.get("title") or "未命名会话",
            "created_at": s.get("created_at"),
            "updated_at": s.get("updated_at"),
            "message_count": len(msgs),
            "last_question": msgs[-1].get("question") if msgs else "",
        })
    out.sort(key=lambda x: x.get("updated_at") or "", reverse=True)
    return out


def get_session(sid: str, session_id: str) -> dict:
    require_scene(sid)
    for s in load_sessions(sid):
        if s.get("id") == session_id:
            return s
    raise KeyError(session_id)


def delete_session(sid: str, session_id: str) -> None:
    require_scene(sid)
    sessions = load_sessions(sid)
    kept = [s for s in sessions if s.get("id") != session_id]
    if len(kept) == len(sessions):
        raise KeyError(session_id)
    save_sessions(sid, kept)


def append_message(sid: str, session_id: str | None, question: str, record: dict) -> dict:
    """Append a Q/A to an existing session, or create a new session for it."""
    require_scene(sid)
    sessions = load_sessions(sid)
    now = _now()
    sess: dict | None = None
    if session_id:
        for s in sessions:
            if s.get("id") == session_id and s.get("kind", "chat") == "chat":
                sess = s
                break
    if sess is None:
        title = question[:40] + ("…" if len(question) > 40 else "")
        sess = {
            "id": "s-" + uuid.uuid4().hex[:8],
            "kind": "chat",
            "title": title or "未命名会话",
            "created_at": now,
            "updated_at": now,
            "messages": [],
        }
        sessions.insert(0, sess)
    sess.setdefault("messages", []).append({
        "id": "m-" + uuid.uuid4().hex[:8],
        "question": question,
        "at": now,
        "record": record,
    })
    sess["updated_at"] = now
    save_sessions(sid, sessions[:100])
    return sess


# --------------------------------------------------------------------------- ingest sessions


def _wiki_page_slugs(wiki: Path) -> list[str]:
    if not wiki.is_dir():
        return []
    return sorted(p.relative_to(wiki).with_suffix("").as_posix()
                  for p in wiki.rglob("*.md") if p.is_file())


def wiki_page_info(sid: str) -> dict:
    wiki = scene_paths(sid)["wiki"]
    slugs = _wiki_page_slugs(wiki)
    return {"pages": len(slugs), "slugs": slugs}


def create_ingest_session(sid: str, *, docs: list[dict], errors: list[dict], note: str,
                          job: dict, before: dict) -> dict:
    require_scene(sid)
    sessions = load_sessions(sid)
    now = _now()
    docs = docs or []
    if docs:
        base = docs[0].get("source") or docs[0].get("name") or "文档"
        title = f"解析更新 · {base}" + (f" 等 {len(docs)} 篇" if len(docs) > 1 else "")
    elif note:
        title = note[:40] + ("…" if len(note) > 40 else "")
    else:
        title = "解析与更新 Wiki"
    state = job.get("state")
    status = "running" if state == "running" else ("done" if state == "done" else "error")
    message = {
        "id": "m-" + uuid.uuid4().hex[:8],
        "type": "ingest",
        "at": now,
        "note": note,
        "docs": docs,
        "doc_errors": errors or [],
        "job_id": job.get("id"),
        "job_kind": job.get("kind"),
        "status": status,
        "before_pages": (before or {}).get("pages", 0),
        "before_slugs": (before or {}).get("slugs", []),
        "log": list(job.get("log") or []),
        "phase": job.get("phase"),
        "result": None,
        "error": None,
        "finished_at": None,
    }
    sess = {
        "id": "s-" + uuid.uuid4().hex[:8],
        "kind": "ingest",
        "title": title[:60],
        "created_at": now,
        "updated_at": now,
        "messages": [message],
    }
    sessions.insert(0, sess)
    save_sessions(sid, sessions[:100])
    return sess


def finalize_ingest_job(sid: str, job: dict) -> dict | None:
    """Write a finished job's outcome back into the ingest session that started it."""
    try:
        sessions = load_sessions(sid)
    except Exception:
        return None
    changed = False
    target_session = None
    for sess in sessions:
        for msg in sess.get("messages", []):
            if msg.get("type") != "ingest" or msg.get("job_id") != job.get("id"):
                continue
            msg["status"] = "done" if job.get("state") == "done" else "error"
            msg["log"] = list(job.get("log") or [])
            msg["phase"] = job.get("phase")
            msg["error"] = job.get("error")
            msg["finished_at"] = job.get("finished_at")
            if job.get("state") == "done":
                res = job.get("result") or {}
                wiki = res.get("wiki") or {}
                after_slugs = _wiki_page_slugs(scene_paths(sid)["wiki"])
                before_slugs = set(msg.get("before_slugs") or [])
                new_slugs = [s for s in after_slugs if s not in before_slugs]
                msg["result"] = {
                    "seconds": res.get("seconds"),
                    "usage": res.get("usage"),
                    "wiki": wiki,
                    "pages_before": msg.get("before_pages", 0),
                    "pages_after": wiki.get("files", len(after_slugs)),
                    "new_pages": new_slugs,
                    "snapshot_before": job.get("snapshot_before"),
                }
            sess["updated_at"] = _now()
            changed = True
            target_session = sess
    if changed:
        save_sessions(sid, sessions)
    return target_session


# --------------------------------------------------------------------------- jobs


def _read_last_job(sid: str) -> dict | None:
    path = scene_paths(sid)["jobs"] / "last.json"
    if path.is_file():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return None
    return None


def _persist_job(sid: str, job: dict) -> None:
    jobs_dir = scene_paths(sid)["jobs"]
    jobs_dir.mkdir(parents=True, exist_ok=True)
    (jobs_dir / "last.json").write_text(json.dumps(job, ensure_ascii=False, indent=2), encoding="utf-8")


def _is_running(sid: str) -> bool:
    job = _jobs.get(sid)
    return bool(job and job.get("state") == "running")


def current_job(sid: str) -> dict | None:
    job = _jobs.get(sid)
    if job and job.get("state") == "running":
        return job
    return _read_last_job(sid)


def start_job(sid: str, kind: str = "auto") -> dict:
    require_scene(sid)
    if kind not in ("auto", "build", "update", "rebuild"):
        raise ValueError("kind 只能是 build / update / rebuild / auto")
    with _jobs_lock:
        if _is_running(sid):
            raise RuntimeError("该场景已有任务在运行，请等待完成")
        paths = scene_paths(sid)
        pending = pending_doc_names(sid)
        pages, _ = _wiki_stats(paths["wiki"])
        if kind == "auto":
            kind = "build" if pages <= 1 else "update"
        if kind == "build" and pages > 1:
            kind = "update"
        if kind == "update" and not pending:
            raise ValueError("没有新增或修改的文档，无需更新")
        if kind in ("build", "rebuild") and not pending and not list(paths["corpus"].glob("*.txt")):
            raise ValueError("语料目录为空，请先添加文档")
        job = {
            "id": uuid.uuid4().hex[:8],
            "scene": sid,
            "kind": kind,
            "state": "running",
            "phase": "准备中",
            "log": [],
            "started_at": _now(),
            "finished_at": None,
            "result": None,
            "error": None,
        }
        _jobs[sid] = job
        _persist_job(sid, job)
    thread = threading.Thread(target=_run_job, args=(sid, job), daemon=True)
    thread.start()
    return job


def _run_job(sid: str, job: dict) -> None:
    from .build import build  # local import avoids a cycle at module load

    def persist() -> None:
        job["log"] = job["log"][-120:]
        _persist_job(sid, job)

    def emit(kind: str, text: str) -> None:
        with _jobs_lock:
            if kind == "phase":
                job["phase"] = text
                job["log"].append(f"▸ {text}")
            else:
                job["log"].append(text)
            persist()

    try:
        paths = scene_paths(sid)
        settings = scene_settings(sid)
        manifest = load_manifest(sid)
        files = pending_doc_names(sid) if job["kind"] == "update" else None

        if job["kind"] == "update":
            job["snapshot_before"] = snapshot_scene(sid, f"更新前自动快照 · 新增 {len(files)} 篇")
            emit("log", f"已创建更新前快照；本次处理 {len(files)} 篇新文档")
        elif job["kind"] == "rebuild":
            job["snapshot_before"] = snapshot_scene(sid, "重建前自动快照")
            emit("log", "已创建重建前快照，清空旧 wiki")
            wiki = paths["wiki"]
            if wiki.exists():
                shutil.rmtree(wiki)
            wiki.mkdir(parents=True, exist_ok=True)
            manifest["docs"] = {}
            files = None

        emit("phase", "抽取（extract）")
        report = build(settings, verbose=False, files=files, on_event=emit)

        for name, info in report.get("ingested_docs", {}).items():
            manifest["docs"][name] = info
        manifest.setdefault("history", []).append({
            "job_id": job["id"],
            "kind": job["kind"],
            "at": _now(),
            "docs": list(report.get("ingested_docs", {}).keys()),
            "files": report.get("wiki", {}).get("files"),
            "chars": report.get("wiki", {}).get("chars"),
            "seconds": report.get("total_seconds"),
        })
        manifest["history"] = manifest["history"][-60:]
        save_manifest(sid, manifest)
        meta = load_meta(sid)
        meta["model"] = settings.model
        save_meta(sid, meta)

        with _jobs_lock:
            job["state"] = "done"
            job["phase"] = "完成"
            job["finished_at"] = _now()
            job["result"] = {
                "seconds": report.get("total_seconds"),
                "usage": report.get("usage"),
                "wiki": report.get("wiki"),
                "docs": list(report.get("ingested_docs", {}).keys()),
                "run_id": report.get("run_id"),
            }
            job["log"].append(f"✓ 完成：wiki 共 {report.get('wiki', {}).get('files')} 页")
            persist()
        try:
            finalize_ingest_job(sid, job)
        except Exception:
            pass
    except Exception as exc:  # noqa: BLE001 - surfaced through the job status
        with _jobs_lock:
            job["state"] = "error"
            job["phase"] = "失败"
            job["finished_at"] = _now()
            job["error"] = f"{type(exc).__name__}: {exc}"
            job["log"].append(f"✗ {job['error']}")
            persist()
        try:
            finalize_ingest_job(sid, job)
        except Exception:
            pass
