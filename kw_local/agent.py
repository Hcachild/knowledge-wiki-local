"""A minimal agent loop: model -> tool_use -> execute -> tool_result -> repeat."""

from __future__ import annotations

import time
from dataclasses import dataclass, field

from .llm import LLM
from .tools import Tools, dispatch


@dataclass
class AgentResult:
    name: str
    text: str
    turns: int
    tool_calls: int
    seconds: float
    errors: list[str] = field(default_factory=list)
    trace: list[str] = field(default_factory=list)
    steps: list[dict] = field(default_factory=list)


def run_agent(
    llm: LLM,
    tools: Tools,
    *,
    name: str,
    system: str,
    task: str,
    schemas: list,
    max_turns: int = 48,
    max_result_chars: int = 40000,
    verbose: bool = True,
    collect_steps: bool = False,
    on_event=None,
) -> AgentResult:
    messages: list[dict] = [{"role": "user", "content": task}]
    started = time.time()
    tool_calls = 0
    errors: list[str] = []
    trace: list[str] = []
    steps: list[dict] = []
    final_text = ""

    for turn in range(1, max_turns + 1):
        response = llm.complete(system=system, messages=messages, tools=schemas)
        blocks = list(response.content)

        if response.stop_reason == "max_tokens":
            # Keep the partial turn and ask it to continue rather than losing the work.
            messages.append({"role": "assistant", "content": blocks})
            messages.append({"role": "user",
                             "content": "Your reply hit the length limit. Continue exactly where you "
                                        "stopped: finish the file write or the answer."})
            errors.append(f"max_tokens at turn {turn}")
            continue

        if response.stop_reason != "tool_use":
            final_text = "".join(getattr(b, "text", "") for b in blocks if getattr(b, "type", "") == "text")
            if verbose:
                print(f"    [{name}] done in {turn} turns, {tool_calls} tool calls")
            break

        messages.append({"role": "assistant", "content": blocks})
        results = []
        for block in blocks:
            if getattr(block, "type", "") != "tool_use":
                continue
            tool_calls += 1
            args = dict(block.input or {})
            label = args.get("path") or args.get("pattern") or ""
            trace.append(f"{block.name} {label}".strip())
            t0 = time.time()
            out = dispatch(tools, block.name, args)
            elapsed_ms = int((time.time() - t0) * 1000)
            if out.startswith("ERROR:"):
                errors.append(f"{block.name}({label}): {out[:200]}")
            if collect_steps:
                safe_args: dict = {}
                for k, v in args.items():
                    if isinstance(v, (int, float, bool)) or v is None:
                        safe_args[k] = v
                    else:
                        s = str(v)
                        safe_args[k] = s if len(s) <= 160 else s[:160] + "…"
                step = {
                    "n": tool_calls,
                    "tool": block.name,
                    "args": safe_args,
                    "ok": not out.startswith("ERROR:"),
                    "ms": elapsed_ms,
                    "chars": len(out),
                    "preview": out[:1200],
                }
                steps.append(step)
                if on_event:
                    try:
                        on_event({"type": "step", "step": step})
                    except Exception:
                        pass
            if verbose:
                print(f"    [{name}] {block.name} {label} -> {out.splitlines()[0][:100] if out else ''}")
            if len(out) > max_result_chars:
                out = out[:max_result_chars] + f"\n... truncated ({len(out)} chars)"
            results.append({"type": "tool_result", "tool_use_id": block.id, "content": out})
        messages.append({"role": "user", "content": results})
    else:
        errors.append(f"max_turns({max_turns}) reached")
        final_text = "(max turns reached)"

    return AgentResult(
        name=name,
        text=final_text,
        turns=turn,
        tool_calls=tool_calls,
        seconds=time.time() - started,
        errors=errors,
        trace=trace,
        steps=steps,
    )
