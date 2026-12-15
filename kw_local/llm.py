"""Thin wrapper over the Anthropic-compatible endpoint: retries + token accounting."""

from __future__ import annotations

import random
import threading
import time
from dataclasses import dataclass, field

import anthropic

from .config import Settings


@dataclass
class Usage:
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read: int = 0
    calls: int = 0
    errors: int = 0
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def add(self, response) -> None:
        u = getattr(response, "usage", None)
        with self.lock:
            self.calls += 1
            if u is None:
                return
            self.input_tokens += getattr(u, "input_tokens", 0) or 0
            self.output_tokens += getattr(u, "output_tokens", 0) or 0
            self.cache_read += getattr(u, "cache_read_input_tokens", 0) or 0

    def summary(self) -> str:
        return (
            f"calls={self.calls} in={self.input_tokens:,} out={self.output_tokens:,} "
            f"cache_read={self.cache_read:,} errors={self.errors}"
        )


class LLM:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.usage = Usage()
        self.client = anthropic.Anthropic(
            api_key=settings.api_key,
            base_url=settings.base_url,
            timeout=settings.timeout,
            max_retries=0,
        )

    def complete(self, *, system: str, messages: list, tools: list | None = None,
                 max_tokens: int | None = None, model: str | None = None):
        """One model call with bounded retries on transient failures."""
        kwargs = {
            "model": model or self.settings.model,
            "system": system,
            "messages": messages,
            "max_tokens": max_tokens or self.settings.max_tokens,
        }
        if tools:
            kwargs["tools"] = tools
        if self.settings.temperature:
            kwargs["temperature"] = self.settings.temperature
        if not self.settings.thinking:
            # Ark honours thinking control via extra_body; disabling it keeps
            # the token budget for actual file writes.
            kwargs["extra_body"] = {"thinking": {"type": "disabled"}}

        delay = 2.0
        last = None
        for attempt in range(6):
            try:
                response = self.client.messages.create(**kwargs)
                self.usage.add(response)
                return response
            except (anthropic.RateLimitError, anthropic.APIConnectionError,
                    anthropic.InternalServerError) as exc:
                last = exc
                sleep_for = delay + random.uniform(0, delay)
                time.sleep(sleep_for)
                delay = min(delay * 2, 60)
            except anthropic.APIStatusError as exc:
                last = exc
                if exc.status_code in (429, 500, 502, 503, 504):
                    time.sleep(delay)
                    delay = min(delay * 2, 60)
                    continue
                raise
        with self.usage.lock:
            self.usage.errors += 1
        raise RuntimeError(f"model call failed after retries: {last}")
