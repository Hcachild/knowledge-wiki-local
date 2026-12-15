"""Configuration for the local knowledge-wiki port.

Credentials come from the environment or a local .env file. Any
Anthropic-compatible Messages endpoint works: set ANTHROPIC_BASE_URL and
ANTHROPIC_API_KEY, and KW_MODEL to the model id that endpoint serves.

The default base URL is Volcengine Ark's Anthropic-compatible surface
(/api/plan); remove ANTHROPIC_BASE_URL to talk to the official Claude API.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_ENV = PROJECT_ROOT / ".env"
DEFAULT_BASE_URL = "https://ark.cn-beijing.volces.com/api/plan"


def _read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for raw in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        values[key.strip()] = val.strip().strip('"').strip("'")
    return values


@dataclass
class Settings:
    api_key: str
    base_url: str = DEFAULT_BASE_URL
    model: str = "ark-code-latest"
    fast_model: str = ""
    max_tokens: int = 8192
    max_turns: int = 48
    timeout: float = 900.0
    concurrency: int = 2
    batch_chars: int = 30000
    tool_result_chars: int = 40000
    temperature: float = 0.0
    thinking: bool = False
    corpus_dir: Path = PROJECT_ROOT / "corpus"
    wiki_dir: Path = PROJECT_ROOT / "wiki"
    runs_dir: Path = PROJECT_ROOT / "runs"
    extra: dict = field(default_factory=dict)

    @property
    def consolidate_model(self) -> str:
        return self.fast_model or self.model

    @classmethod
    def load(cls, env_path: Path | None = None) -> "Settings":
        env_path = env_path or Path(os.environ.get("KW_LOCAL_ENV", DEFAULT_ENV))
        v = _read_env(env_path)

        def pick(*names: str, default: str = "") -> str:
            for name in names:
                val = os.environ.get(name) or v.get(name)
                if val:
                    return val
            return default

        key = pick("ANTHROPIC_API_KEY", "LLM_WIKI_API_KEY")
        if not key:
            raise SystemExit(
                f"No ANTHROPIC_API_KEY in the environment or {env_path}. "
                "Copy .env.example to .env and fill it in."
            )
        base = pick("ANTHROPIC_BASE_URL", "LLM_WIKI_BASE_URL", default=DEFAULT_BASE_URL)
        model = pick("KW_MODEL", "LLM_WIKI_MODEL", default="ark-code-latest")
        fast = pick("KW_FAST_MODEL", "LLM_WIKI_FAST_MODEL")
        return cls(
            api_key=key,
            base_url=base,
            model=model,
            fast_model=fast,
            max_tokens=int(pick("KW_MAX_TOKENS", default="32000")),
            concurrency=int(pick("KW_CONCURRENCY", "LLM_WIKI_MAX_CONCURRENCY", default="2")),
            thinking=(pick("KW_THINKING", default="0") not in ("", "0", "false")),
            corpus_dir=Path(os.environ.get("KW_CORPUS", cls.corpus_dir)),
            wiki_dir=Path(os.environ.get("KW_WIKI", cls.wiki_dir)),
            runs_dir=Path(os.environ.get("KW_RUNS", cls.runs_dir)),
        )
