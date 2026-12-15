"""Launch the local knowledge-wiki web UI."""

from __future__ import annotations

import argparse

import uvicorn


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    uvicorn.run("kw_local.server:app", host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
