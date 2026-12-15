"""Build or update a scene's knowledge wiki from its corpus folder."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from kw_local import scenes
from kw_local.build import build
from kw_local.config import Settings


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scene", help="scene id (default: first scene)")
    parser.add_argument("--corpus", help="override corpus folder (standalone use)")
    parser.add_argument("--wiki", help="override wiki folder (standalone use)")
    parser.add_argument("--only", default="all",
                        choices=["all", "extract", "resolve", "analyze", "organize"])
    parser.add_argument("--files", nargs="*", help="only process these document file names (incremental)")
    parser.add_argument("--batch-chars", type=int, default=30000)
    parser.add_argument("--concurrency", type=int, default=None)
    parser.add_argument("--model", default=None)
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args()

    if args.corpus or args.wiki:
        settings = Settings.load()
        if args.corpus:
            settings.corpus_dir = Path(args.corpus)
        if args.wiki:
            settings.wiki_dir = Path(args.wiki)
    else:
        available = [s["id"] for s in scenes.list_scenes()]
        if not available:
            print("还没有任何场景。请在 Web 界面新建场景，或先创建 scenes/<id>/corpus/。")
            return 1
        sid = args.scene or available[0]
        try:
            settings = scenes.scene_settings(sid)
        except KeyError:
            print(f"场景不存在：{sid}。可用场景：{', '.join(available)}")
            return 1
        print(f"scene={sid}")
    if args.concurrency:
        settings.concurrency = args.concurrency
    if args.model:
        settings.model = args.model
    settings.batch_chars = args.batch_chars

    print(f"model={settings.model} base={settings.base_url}")
    print(f"corpus={settings.corpus_dir}\nwiki={settings.wiki_dir}")
    report = build(settings, only=args.only, verbose=not args.quiet, files=args.files)

    if args.scene and not (args.corpus or args.wiki) and report.get("ingested_docs"):
        manifest = scenes.load_manifest(args.scene)
        manifest.setdefault("docs", {}).update(report["ingested_docs"])
        scenes.save_manifest(args.scene, manifest)
    return 0 if report["wiki"]["files"] > 1 else 1


if __name__ == "__main__":
    sys.exit(main())
