"""Build a knowledge wiki from a folder of provenance-stamped .txt documents."""

from __future__ import annotations

import argparse
import sys

from kw_local.build import build
from kw_local.config import Settings


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--corpus", help="folder of .txt documents (default: ./corpus)")
    parser.add_argument("--wiki", help="output wiki folder (default: ./wiki)")
    parser.add_argument("--only", default="all",
                        choices=["all", "extract", "resolve", "analyze", "organize"])
    parser.add_argument("--batch-chars", type=int, default=30000)
    parser.add_argument("--concurrency", type=int, default=None)
    parser.add_argument("--model", default=None)
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args()

    settings = Settings.load()
    if args.corpus:
        settings.corpus_dir = settings.corpus_dir.__class__(args.corpus)
    if args.wiki:
        settings.wiki_dir = settings.wiki_dir.__class__(args.wiki)
    if args.concurrency:
        settings.concurrency = args.concurrency
    if args.model:
        settings.model = args.model
    settings.batch_chars = args.batch_chars

    print(f"model={settings.model} base={settings.base_url}")
    print(f"corpus={settings.corpus_dir}\nwiki={settings.wiki_dir}")
    report = build(settings, only=args.only, verbose=not args.quiet)
    return 0 if report["wiki"]["files"] > 1 else 1


if __name__ == "__main__":
    sys.exit(main())
