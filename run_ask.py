"""Ask a question against a built wiki, read-only."""

from __future__ import annotations

import argparse
import sys

from kw_local.ask import ask
from kw_local.config import Settings


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("question", nargs="+")
    parser.add_argument("--wiki")
    parser.add_argument("--corpus")
    parser.add_argument("--model")
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args()

    settings = Settings.load()
    if args.wiki:
        settings.wiki_dir = settings.wiki_dir.__class__(args.wiki)
    if args.corpus:
        settings.corpus_dir = settings.corpus_dir.__class__(args.corpus)
    if args.model:
        settings.model = args.model

    question = " ".join(args.question)
    result, llm = ask(settings, question, verbose=not args.quiet)
    print("\n" + "=" * 60)
    print(result.text.strip())
    print("=" * 60)
    print(f"\n[{llm.usage.summary()}]")
    return 0


if __name__ == "__main__":
    sys.exit(main())
