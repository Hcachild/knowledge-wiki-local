"""Ask a question against a scene's built wiki, read-only."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from kw_local import scenes
from kw_local.ask import ask
from kw_local.config import Settings


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("question", nargs="+")
    parser.add_argument("--scene", help="scene id (default: first scene)")
    parser.add_argument("--wiki", help="override wiki folder (standalone use)")
    parser.add_argument("--corpus", help="override corpus folder (standalone use)")
    parser.add_argument("--model")
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args()

    if args.wiki or args.corpus:
        settings = Settings.load()
        if args.wiki:
            settings.wiki_dir = Path(args.wiki)
        if args.corpus:
            settings.corpus_dir = Path(args.corpus)
        sid = None
    else:
        available = [s["id"] for s in scenes.list_scenes()]
        if not available:
            print("还没有任何场景。")
            return 1
        sid = args.scene or available[0]
        try:
            settings = scenes.scene_settings(sid)
        except KeyError:
            print(f"场景不存在：{sid}。可用场景：{', '.join(available)}")
            return 1
    if args.model:
        settings.model = args.model

    question = " ".join(args.question)
    result, llm = ask(settings, question, verbose=not args.quiet)
    print("\n" + "=" * 60)
    print(result.text.strip())
    print("=" * 60)
    print(f"\n[{llm.usage.summary()}]")
    if sid:
        try:
            scenes.add_query(sid, {"question": question, "answer": result.text.strip()})
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
