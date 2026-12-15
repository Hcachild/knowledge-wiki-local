"""Local knowledge-wiki port: same method, no Anthropic platform objects."""

from .config import Settings
from .build import build
from .ask import ask

__all__ = ["Settings", "build", "ask"]
