"""Ask the wiki: one read-only analyst session per question."""

from __future__ import annotations

from . import prompts
from .agent import run_agent
from .config import Settings
from .llm import LLM
from .tools import READER_SCHEMAS, Tools


def ask(settings: Settings, question: str, *, verbose: bool = True, on_event=None):
    llm = LLM(settings)
    tools = Tools(settings.wiki_dir, settings.corpus_dir, writable=())
    return run_agent(
        llm, tools,
        name="analyst",
        system=prompts.ANALYST_SYSTEM + "\n\n" + prompts.WIKI_INSTRUCTIONS,
        task=question,
        schemas=READER_SCHEMAS,
        max_turns=24,
        max_result_chars=settings.tool_result_chars,
        verbose=verbose,
        collect_steps=True,
        on_event=on_event,
    ), llm
