"""Auto-compaction of long session histories (OPE-27).

When the outbound history approaches the model's context limit, the older portion of the
*outbound* view is replaced with (a) an LLM-written structured summary and (b) mechanically
extracted state — the recent turns and all user messages survive. The persisted transcript
is never modified; only what is sent to the model. Full design: ocw-context
docs/auto-compaction-spec.md (approved 2026-07-28).

This module is pure functions + one dataclass; the engine owns *when* (its run loop) and
*with what* (its provider/model), both injected here. That split keeps the engine.py
footprint to a few lines and makes every policy testable without a provider.
"""

from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field
from typing import Any, Optional

# Trigger: min(threshold_pct × context_window, cap_tokens). The cap exists so 1M-context
# models compact early — quality and latency degrade well before the nominal limit.
DEFAULT_THRESHOLD_PCT = 0.8
DEFAULT_CAP_TOKENS = 250_000
# Models without a verified context_window entry in the matrix.
DEFAULT_CONTEXT_WINDOW = 128_000
# The newest slice kept verbatim, as a fraction of the trigger (a token budget, not a
# turn count — one huge tool loop shouldn't starve the working set).
KEEP_RECENT_FRACTION = 0.25
# The summarizer call itself: tools off. OPE-189: 3,000 was too low for a reasoning model
# — the budget is shared with the model's thinking, and in a 15-task trial Kimi K3
# spent it thinking on 60 of 103 summary calls, so the summary itself was cut off or never
# started. Overridable per run ("summary_max_tokens" in the compaction settings).
# OPE-329: a model that cannot switch thinking off can still spend all of it thinking;
# "summary_effort" in the same settings sends a reasoning-effort level with this call.
SUMMARY_MAX_TOKENS = 16_000
# A summary is the coworker's ONLY memory of the span, so "not empty" is too low a bar to
# accept one. Below this, or missing the sections, it is refused and retried (OPE-189).
SUMMARY_MIN_CHARS = 400
# Lowercase fragments of the eight section headings, used to sanity-check a summary. The
# first is the anchor: a reply that slipped into continuing the session never has it.
SUMMARY_SECTION_MARKERS = (
    "primary request",
    "key concepts",
    "artifacts and files",
    "errors and fixes",
    "user messages",
    "pending tasks",
    "current work",
    "next step",
)
# Per-message clip when rendering the span for the summarizer; tool results are the
# first casualty (huge and mostly stale — a file read 40 turns ago is better re-read).
_SPAN_TOOL_RESULT_CLIP = 400
_SPAN_BUDGET_CHARS = 400_000
# User messages preserved mechanically in the compacted block. They cannot simply all be
# kept — otherwise the list appends forever and the block slowly reclaims the window it
# freed — but OPE-189 showed both halves of the old rule (clip each to 600 chars, keep the
# newest 40) losing the one message that matters. An agent session's FIRST user message is
# its mandate and never goes stale, and a task statement routinely runs past 600 chars: on
# a 15-task trial 8 of the 15 task prompts were cut mid-sentence, dropping the output
# path and the required field names the task checks. So: pin the first message whole,
# then fill backwards from the newest with a token budget. Dropped ones (now from the
# MIDDLE) stay counted, and the block says where the gap is.
_USER_PIN_MAX_TOKENS = 4_000  # a pasted opening message still can't blow the block
_USER_BUDGET_FRACTION = 0.08  # of the compaction trigger, so a lowered trigger scales too
_USER_BUDGET_MIN = 2_000
_USER_BUDGET_MAX = 20_000  # what 8% comes to at the default trigger
_TRIM_FRACTION = 0.10
# Flat token estimates for non-text content parts, whose base64 length is unrelated to what
# the provider bills. Order-of-magnitude figures for a full-resolution image / a short PDF —
# the point is not to be exact but to stop a data URL from dominating the whole signal.
_IMAGE_PART_TOKENS = 1_500
_FILE_PART_TOKENS = 3_000


# -- token math ---------------------------------------------------------------


def _serialized_len(value: Any) -> int:
    try:
        return len(json.dumps(value, default=str))
    except (TypeError, ValueError):
        return len(str(value))


def _message_chars(msg: Any) -> int:
    """Serialized size of one message, with attachment parts charged at their real
    token cost rather than their base64 length.

    Images and PDFs ride in `content` as `data:` URLs (attachments.py caps them at 12 M
    and 15 M characters). chars/4 reads a 1.5 MB screenshot as ~375 k tokens when a vision
    model charges it closer to 1.5 k — enough, on its own, to sit permanently above
    `cap_tokens` and re-trigger compaction on every iteration of the turn loop.
    """
    if not isinstance(msg, dict):
        return _serialized_len(msg)
    content = msg.get("content")
    if not isinstance(content, list):
        return _serialized_len(msg)
    chars = _serialized_len({k: v for k, v in msg.items() if k != "content"})
    for part in content:
        kind = part.get("type") if isinstance(part, dict) else None
        if kind == "image_url":
            chars += _IMAGE_PART_TOKENS * 4
        elif kind == "file":
            chars += _FILE_PART_TOKENS * 4
        else:
            chars += _serialized_len(part)
    return chars


def estimate_tokens(messages: list[dict[str, Any]]) -> int:
    """chars/4 over the serialized messages — the fallback signal for providers that
    never report usage (documented in the metering code). Attachment parts are charged a
    flat per-part estimate; see `_message_chars`."""
    return sum(_message_chars(msg) for msg in messages) // 4


def trigger_tokens(
    context_window: Optional[int],
    *,
    threshold_pct: float = DEFAULT_THRESHOLD_PCT,
    cap_tokens: int = DEFAULT_CAP_TOKENS,
) -> int:
    window = context_window or DEFAULT_CONTEXT_WINDOW
    return min(int(threshold_pct * window), int(cap_tokens))


def should_compact(
    signal: int,
    context_window: Optional[int],
    *,
    threshold_pct: float = DEFAULT_THRESHOLD_PCT,
    cap_tokens: int = DEFAULT_CAP_TOKENS,
) -> bool:
    return signal >= trigger_tokens(
        context_window, threshold_pct=threshold_pct, cap_tokens=cap_tokens
    )


# -- state --------------------------------------------------------------------


@dataclass
class CompactionState:
    """One compaction point. `boundary_index` is an index into the CANONICAL message list:
    messages before it are represented by the compacted block in the outbound view; messages
    from it on are sent verbatim. Persisted with the session so reloads keep the view."""

    boundary_index: int
    summary_text: str
    working_state: str
    user_messages: list[str] = field(default_factory=list)
    # How many older user messages were dropped by the _USER_MESSAGES_MAX cap, across
    # all compactions of this session — keeps the block's "N earlier omitted" honest.
    user_messages_dropped: int = 0
    created_at: float = 0.0
    model_used: str = ""
    trimmed: bool = False  # True when this state came from the no-summary trim fallback
    # OPE-186 change 3: where the verbatim transcript of the compacted turns was written
    # (empty when the engine had nowhere to write it). Named in the compacted block so the
    # model can read back anything the summary dropped.
    transcript_path: str = ""
    # OPE-235: the summary was written from outside content (web, email, connectors,
    # downloads), so text from outside may survive in it. Carried into later compactions;
    # the no-summary trim keeps the earlier summary and so keeps this too.
    carries_outside: bool = False

    def as_dict(self) -> dict[str, Any]:
        return {
            "boundary_index": self.boundary_index,
            "summary_text": self.summary_text,
            "working_state": self.working_state,
            "user_messages": list(self.user_messages),
            "user_messages_dropped": self.user_messages_dropped,
            "created_at": self.created_at,
            "model_used": self.model_used,
            "trimmed": self.trimmed,
            "transcript_path": self.transcript_path,
            "carries_outside": self.carries_outside,
        }

    @classmethod
    def from_dict(cls, raw: Any) -> Optional["CompactionState"]:
        if not isinstance(raw, dict) or "boundary_index" not in raw:
            return None
        return cls(
            boundary_index=int(raw.get("boundary_index", 0)),
            summary_text=str(raw.get("summary_text", "")),
            working_state=str(raw.get("working_state", "")),
            user_messages=[str(u) for u in raw.get("user_messages") or []],
            user_messages_dropped=int(raw.get("user_messages_dropped", 0)),
            created_at=float(raw.get("created_at", 0.0)),
            model_used=str(raw.get("model_used", "")),
            trimmed=bool(raw.get("trimmed", False)),
            transcript_path=str(raw.get("transcript_path", "") or ""),
            carries_outside=bool(raw.get("carries_outside", False)),
        )


# -- boundary -----------------------------------------------------------------


def _turn_starts(messages: list[dict[str, Any]], *, start: int) -> tuple[list[int], list[int]]:
    """Candidate boundary indexes past `start`: user-message indexes (turn starts,
    preferred) and assistant indexes (iteration starts — legal suffix heads; a `tool`
    message must never head the outbound view)."""
    users, assistants = [], []
    for i in range(start, len(messages)):
        role = messages[i].get("role")
        if role == "user":
            users.append(i)
        elif role == "assistant":
            assistants.append(i)
    return users, assistants


def pick_boundary(messages: list[dict[str, Any]], *, keep_tokens: int) -> Optional[int]:
    """The canonical index where the verbatim tail begins: the earliest turn start whose
    suffix fits the keep budget. Prefers user-message boundaries; falls back to iteration
    (assistant) boundaries when the newest turn alone exceeds the budget (a giant tool
    loop). None when there is nothing meaningful to summarize."""
    start = 1 if messages and messages[0].get("role") == "system" else 0
    users, assistants = _turn_starts(messages, start=start)

    # suffix[i] = serialized chars of messages[i:], built in one backward pass. Measuring
    # each candidate with `estimate_tokens(messages[i:])` instead re-serializes the whole
    # tail per candidate — O(n²), and ~1 s of blocking CPU on a 1 200-message session,
    # paid on the turn loop every time the trigger fires.
    suffix = [0] * (len(messages) + 1)
    for i in range(len(messages) - 1, -1, -1):
        suffix[i] = suffix[i + 1] + _message_chars(messages[i])

    def _fit(candidates: list[int]) -> Optional[int]:
        for i in candidates:  # earliest-first: keep as much verbatim as fits
            if suffix[i] // 4 <= keep_tokens:
                return i
        return None

    boundary = _fit(users)
    if boundary is None and users:
        # The newest user turn alone blows the budget — cut inside it at an iteration
        # boundary, keeping at least the most recent assistant step.
        inside = [i for i in assistants if i > users[-1]]
        boundary = _fit(inside)
        if boundary is None:
            boundary = inside[-1] if inside else users[-1]
    if boundary is None:
        fitted = _fit(assistants)
        # `or` here would discard a legitimate index 0 (a history with no system message
        # that opens on an assistant turn); it is filtered by the `<= start` check below.
        boundary = fitted if fitted is not None else (assistants[-1] if assistants else None)
    # A boundary at (or before) the first real message summarizes nothing — skip.
    if boundary is None or boundary <= start:
        return None
    return boundary


# -- mechanical extraction (no LLM — zero hallucination risk) -----------------

_WRITE_HINTS = ("write", "edit", "append", "save", "create", "patch")
_ARTIFACT_HINTS = ("artifact", "publish", "deploy")


def _iter_tool_calls(span: list[dict[str, Any]]):
    """(name, args, result_content) for every tool call in the span, in order."""
    results = {
        m.get("tool_call_id"): m.get("content")
        for m in span
        if m.get("role") == "tool"
    }
    for msg in span:
        if msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls") or []:
            fn = tc.get("function") or {}
            try:
                args = json.loads(fn.get("arguments") or "{}")
            except (ValueError, TypeError):
                args = {}
            yield str(fn.get("name") or ""), args, results.get(tc.get("id"))


def _result_status(result: Any) -> str:
    if not isinstance(result, str):
        return ""
    try:
        parsed = json.loads(result)
    except (ValueError, TypeError):
        return ""
    if not isinstance(parsed, dict):
        return ""
    if parsed.get("error"):
        return "error"
    if "exit_code" in parsed:
        code = parsed.get("exit_code")
        return "ok" if code in (0, "0") else f"exit {code}"
    return ""


def extract_working_state(span: list[dict[str, Any]]) -> str:
    """The mechanical block appended to the summary by CODE, from the span's tool-call
    records: files written, recent commands (+ exit status), artifacts, tools used."""
    files: list[str] = []
    commands: list[str] = []
    artifacts: list[str] = []
    tools: list[str] = []
    for name, args, result in _iter_tool_calls(span):
        if name and name not in tools:
            tools.append(name)
        lowered = name.lower()
        path = args.get("path") or args.get("file_path")
        if path and any(h in lowered for h in _WRITE_HINTS):
            files.append(str(path))
        if lowered == "run_shell" and args.get("command"):
            status = _result_status(result)
            line = " ".join(str(args["command"]).split())[:160]
            commands.append(f"{line}" + (f"  [{status}]" if status else ""))
        if any(h in lowered for h in _ARTIFACT_HINTS):
            location = args.get("url") or args.get("path") or args.get("title")
            if location:
                artifacts.append(str(location))

    def _dedupe_recent_first(items: list[str], limit: int) -> list[str]:
        seen: list[str] = []
        for item in reversed(items):  # most recent first
            if item not in seen:
                seen.append(item)
            if len(seen) >= limit:
                break
        return seen

    lines = ["## Working state (extracted mechanically from tool records)"]
    written = _dedupe_recent_first(files, 20)
    if written:
        lines.append("Files written/edited (most recent first):")
        lines += [f"- {p}" for p in written]
    recent_cmds = commands[-10:]
    if recent_cmds:
        lines.append("Recent shell commands:")
        lines += [f"- {c}" for c in recent_cmds]
    made = _dedupe_recent_first(artifacts, 10)
    if made:
        lines.append("Artifacts produced:")
        lines += [f"- {a}" for a in made]
    if tools:
        lines.append("Tools used in the summarized span: " + ", ".join(sorted(tools)))
    return "\n".join(lines) if len(lines) > 1 else ""


def _text_of(content: Any) -> str:
    """A message's text, whether plain or content-parts (images become a placeholder)."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for p in content:
            if isinstance(p, dict) and p.get("type") == "text":
                parts.append(str(p.get("text", "")))
            elif isinstance(p, dict) and p.get("type") == "image_url":
                parts.append("[image]")
        return "\n".join(parts)
    return "" if content is None else str(content)


def extract_user_messages(span: list[dict[str, Any]]) -> list[str]:
    """Every user message in the span, chronological, VERBATIM (whitespace normalized).
    Preserved mechanically — the summarizer is also asked to list them, but user words are
    the ground truth of intent and must not depend on an LLM remembering to include them.
    Fitting them to a budget is `fit_user_messages`'s job, not this one's: nothing is
    clipped here, so the caller always has the real text to work from."""
    out: list[str] = []
    for msg in span:
        if msg.get("role") != "user":
            continue
        text = " ".join(_text_of(msg.get("content")).split())
        if text:
            out.append(text)
    return out


def user_message_budget(trigger: int) -> int:
    """Token budget for the preserved user messages: a fraction of the compaction trigger,
    bounded. A FIXED budget would be wrong at both ends — 20,000 tokens against a 60,000
    trigger spends a third of the space compaction just freed."""
    return max(_USER_BUDGET_MIN, min(_USER_BUDGET_MAX, int(_USER_BUDGET_FRACTION * trigger)))


def _clip_to_tokens(text: str, tokens: int) -> str:
    limit = max(1, tokens) * 4  # the chars/4 estimate used everywhere in this module
    return text if len(text) <= limit else text[: limit - 1] + "…"


def fit_user_messages(
    messages: list[str],
    *,
    prior_dropped: int,
    budget_tokens: int,
    pin_tokens: int = _USER_PIN_MAX_TOKENS,
) -> tuple[list[str], int]:
    """The preserved list: the FIRST message pinned whole, then the newest filling
    `budget_tokens` backwards. Returns (kept, running total ever dropped).

    Pinning is the point. The first user message states why the session exists — the task,
    the spec, the standing constraints — and unlike a chat, where intent drifts and the
    newest turns are the live ask, an agent session's opening message stays load-bearing to
    the last turn. A pure newest-first budget would eventually push it out,
    which is exactly what the old newest-40 rule did silently.
    """
    if not messages:
        return [], prior_dropped
    kept_first = _clip_to_tokens(messages[0], pin_tokens)
    rest = messages[1:]
    if not rest:
        return [kept_first], prior_dropped
    tail: list[str] = []
    spent = 0
    for text in reversed(rest):
        cost = max(1, len(text) // 4)
        if tail and spent + cost > budget_tokens:
            break
        # The newest message is kept even if it alone exceeds the budget — clipped to fit,
        # never dropped: it is the most recent thing the user actually said.
        tail.append(_clip_to_tokens(text, budget_tokens))
        spent += cost
    tail.reverse()
    return [kept_first] + tail, prior_dropped + (len(rest) - len(tail))


# -- summarizer ---------------------------------------------------------------

SUMMARY_SYSTEM_PROMPT = """You are compacting an AI coworker's session history so the coworker can continue working in a smaller context. Write a structured summary of the conversation below. It is the coworker's ONLY memory of these turns, so preserve everything load-bearing.

Produce ALL of the following sections, in this order, each as a markdown heading:

1. **Primary request and intent** — what the user is trying to get done, in their terms, including standing constraints stated at any point (e.g. "never send without my approval"). Constraints outlive the turns they were stated in.
2. **Key concepts and decisions** — domain facts, technical choices, and rationale established so far. Include the WHY, not just the what — a decision without its reason gets relitigated.
3. **Artifacts and files** — every file/deliverable created, modified, or read that still matters: path, its role, and a short excerpt of load-bearing content only.
4. **Errors and fixes** — problems hit and how they were resolved, including user corrections ("no, do it this way") — those are feedback with lasting force.
5. **All user messages** — a chronological list of every user message (trimmed of pasted bulk). This is the intent audit-trail.
6. **Pending tasks** — explicitly incomplete items, promised follow-ups, things the user said "later" about.
7. **Current work** — precisely what was in progress at this point: which step, which file, what state.
8. **Next step** — the immediate next action, justified by the user's request.

Rules:
- Do NOT carry full file contents as truth. Note THAT a file was read/edited; the coworker re-reads if it needs the content again. Stale memory of a file is worse than no memory.
- Be concrete: paths, names, commands, ids — not vague references.
- Output only the summary sections, no preamble."""

# OPE-189: the instruction above is ~1,800 chars; the transcript that follows it is tens of
# thousands, and it ends wherever the session happened to be — usually on a raw tool result.
# The last thing the model read before generating was therefore the coworker mid-task, and
# it continued that voice instead of summarizing: 13 of 16 short summaries in that trial were a
# next-action sentence ("The output got truncated. Let me re-run the remaining checks."),
# each stopping voluntarily with thousands of tokens of budget unused. So the instruction is
# restated AFTER the transcript, in bold, with an explicit first line to start from. Recency
# is doing the work here, which is why this repeats rather than replaces the system prompt.
SUMMARY_TAIL_INSTRUCTION = """**--- END OF TRANSCRIPT ---**

**The transcript above is a session you are summarizing. It is NOT a conversation you are part of. Do not continue it, do not answer it, do not take its next action.**

**Write the structured summary now. Produce all eight sections, in this order, each as a markdown heading:**

**1. Primary request and intent — 2. Key concepts and decisions — 3. Artifacts and files — 4. Errors and fixes — 5. All user messages — 6. Pending tasks — 7. Current work — 8. Next step**

**Begin your reply with the line `## 1. Primary request and intent` and write nothing before it.**"""

CONTINUATION_CONTRACT = (
    "Continue where you left off: pick up the current work and next step exactly as "
    "described. Do not re-ask answered questions, do not recap, do not mention that the "
    "context was compacted. If you need the contents of a file noted above, re-read it."
)


def _render_span(span: list[dict[str, Any]], *, budget_chars: int = _SPAN_BUDGET_CHARS) -> str:
    """The summarized span as compact text for the summarizer. Tool results are clipped
    hard (first casualty); if the whole render still exceeds the budget, oldest lines are
    dropped — the newest context is the most load-bearing."""
    lines: list[str] = []
    for msg in span:
        role = msg.get("role")
        if role == "system":
            continue
        if role == "notice":
            continue
        if role == "tool":
            text = _text_of(msg.get("content"))
            text = " ".join(text.split())
            if len(text) > _SPAN_TOOL_RESULT_CLIP:
                text = text[: _SPAN_TOOL_RESULT_CLIP - 1] + "…"
            lines.append(f"[tool result] {text}")
            continue
        text = _text_of(msg.get("content"))
        if role == "assistant":
            for tc in msg.get("tool_calls") or []:
                fn = tc.get("function") or {}
                args = " ".join(str(fn.get("arguments", "")).split())
                if len(args) > 200:
                    args = args[:199] + "…"
                lines.append(f"[assistant → {fn.get('name')}] {args}")
            if text:
                lines.append(f"[assistant] {text}")
        elif role == "user":
            lines.append(f"[user] {text}")
    rendered = "\n".join(lines)
    if len(rendered) > budget_chars:
        rendered = "(…oldest turns elided…)\n" + rendered[-budget_chars:]
    return rendered


def summarizer_messages(
    span: list[dict[str, Any]], *, prior_summary: str = ""
) -> list[dict[str, Any]]:
    """The provider-ready messages for the summarizer call. On repeated compaction the
    previous summary is message zero of the new span — summarized along with the turns
    since."""
    body = _render_span(span)
    if prior_summary:
        body = (
            "[previous compaction summary — fold its still-relevant content into the new "
            "summary]\n" + prior_summary + "\n\n[conversation since]\n" + body
        )
    # Delimited, then the instruction restated last — see SUMMARY_TAIL_INSTRUCTION.
    user = (
        "**--- BEGIN TRANSCRIPT TO SUMMARIZE ---**\n\n"
        + body
        + "\n\n"
        + SUMMARY_TAIL_INSTRUCTION
    )
    return [
        {"role": "system", "content": SUMMARY_SYSTEM_PROMPT},
        {"role": "user", "content": user},
    ]


def summarize_span(
    provider: Any,
    model: str,
    span: list[dict[str, Any]],
    *,
    prior_summary: str = "",
    max_tokens: int = SUMMARY_MAX_TOKENS,
    settings: Optional[dict[str, Any]] = None,
) -> str:
    """One summarizer round-trip (blocking — the engine runs it off-loop). Tools are
    disabled; the Settings model override is just a different `model` id. `settings` are
    the extra provider settings the caller wants on this call (OPE-329: the session's
    provider routing, a reasoning-effort level); the output ceiling is always `max_tokens`.
    Raises on provider failure or an UNUSABLE summary — the caller owns the retry/trim
    policy."""
    turn = provider.complete(
        model=model,
        messages=summarizer_messages(span, prior_summary=prior_summary),
        tools=None,
        **{**(settings or {}), "max_tokens": max_tokens},
    )
    text = (getattr(turn, "text", None) or "").strip()
    problem = summary_quality_problem(text)
    if problem:
        raise RuntimeError(f"summarizer returned an unusable summary: {problem}")
    return text


def summary_quality_problem(text: Optional[str]) -> Optional[str]:
    """Why this summary can't stand in for the span, or None if it can.

    OPE-189: the old bar was "not empty", which accepted a 61-character sentence as the
    coworker's whole memory of 75 turns. The checks are deliberately coarse — a summary
    that is merely thin still beats falling back to the no-summary trim — and aimed at the
    two shapes actually observed: nothing at all, and a next-action sentence in the
    coworker's voice (which never carries the section headings).
    """
    stripped = (text or "").strip()
    if not stripped:
        return "empty"
    if len(stripped) < SUMMARY_MIN_CHARS:
        return f"too short ({len(stripped)} chars, minimum {SUMMARY_MIN_CHARS})"
    low = stripped.lower()
    if SUMMARY_SECTION_MARKERS[0] not in low:
        return f"does not open the sections (no '{SUMMARY_SECTION_MARKERS[0]}' heading)"
    found = sum(1 for marker in SUMMARY_SECTION_MARKERS if marker in low)
    if found * 2 < len(SUMMARY_SECTION_MARKERS):
        return f"only {found} of {len(SUMMARY_SECTION_MARKERS)} sections present"
    return None


# -- building + applying a compaction -----------------------------------------


def build_state(
    messages: list[dict[str, Any]],
    *,
    provider: Any,
    model: str,
    keep_tokens: int,
    prior: Optional[CompactionState] = None,
    summary_max_tokens: int = SUMMARY_MAX_TOKENS,
    user_budget_tokens: int = _USER_BUDGET_MAX,
    summary_settings: Optional[dict[str, Any]] = None,
) -> Optional[CompactionState]:
    """Summarize everything older than the picked boundary into a new CompactionState.
    On repeated compaction the prior summary heads the new span. Returns None when there
    is nothing to compact; raises when the summarizer fails (caller applies policy)."""
    boundary = pick_boundary(messages, keep_tokens=keep_tokens)
    if boundary is None or (prior is not None and boundary <= prior.boundary_index):
        return None
    span_start = prior.boundary_index if prior is not None else 0
    span = messages[span_start:boundary]
    prior_users = list(prior.user_messages) if prior is not None else []
    summary = summarize_span(
        provider,
        model,
        span,
        prior_summary=prior.summary_text if prior is not None else "",
        max_tokens=summary_max_tokens,
        settings=summary_settings,
    )
    users, dropped = fit_user_messages(
        prior_users + extract_user_messages(span),
        prior_dropped=prior.user_messages_dropped if prior is not None else 0,
        budget_tokens=user_budget_tokens,
    )
    return CompactionState(
        boundary_index=boundary,
        summary_text=summary,
        working_state=extract_working_state(span),
        user_messages=users,
        user_messages_dropped=dropped,
        created_at=time.time(),
        model_used=model,
    )


def trim_state(
    messages: list[dict[str, Any]],
    *,
    prior: Optional[CompactionState] = None,
    fraction: float = _TRIM_FRACTION,
    user_budget_tokens: int = _USER_BUDGET_MAX,
) -> Optional[CompactionState]:
    """The no-LLM fallback: advance the boundary past ~`fraction` of the outbound
    messages. No summary — but the mechanical block and the user-message list (never
    trimmed away, per spec) are free, so the model still gets deterministic state."""
    start = prior.boundary_index if prior is not None else 0
    remaining = len(messages) - start
    if remaining <= 2:
        return None
    step = max(1, int(remaining * fraction))
    target = start + step
    # Land on a legal suffix head at or after the target (never a tool message).
    boundary = None
    for i in range(target, len(messages)):
        if messages[i].get("role") in ("user", "assistant"):
            boundary = i
            break
    if boundary is None or boundary <= start or boundary >= len(messages):
        return None
    span = messages[start:boundary]
    prior_users = list(prior.user_messages) if prior is not None else []
    summary = (
        (prior.summary_text + "\n\n" if prior is not None and prior.summary_text else "")
        + "(Older turns were trimmed to fit the context window; no summary is available "
        "for them. Re-read files and re-run commands if earlier results are needed.)"
    )
    users, dropped = fit_user_messages(
        prior_users + extract_user_messages(span),
        prior_dropped=prior.user_messages_dropped if prior is not None else 0,
        budget_tokens=user_budget_tokens,
    )
    return CompactionState(
        boundary_index=boundary,
        summary_text=summary,
        working_state=extract_working_state(span),
        user_messages=users,
        user_messages_dropped=dropped,
        created_at=time.time(),
        model_used="",
        trimmed=True,
    )


def compacted_block(state: CompactionState) -> str:
    """The single outbound message standing in for everything before the boundary."""
    parts = [
        "<compacted-history>",
        "Earlier turns of this session were compacted. The summary below is your memory "
        "of them.",
        "",
        state.summary_text,
    ]
    if state.working_state:
        parts += ["", state.working_state]
    if state.user_messages:
        parts += ["", "## User messages in the compacted span (verbatim, chronological)"]
        # The first is pinned, so any omission is a gap in the MIDDLE — say so there, or
        # the note reads as if the opening request were the thing that went missing.
        parts += [f"- {state.user_messages[0]}"]
        if state.user_messages_dropped:
            parts += [
                f"- ({state.user_messages_dropped} older user messages omitted here — "
                "their intent is covered by the summary above)"
            ]
        parts += [f"- {u}" for u in state.user_messages[1:]]
    if state.transcript_path:
        parts += [
            "",
            "The verbatim transcript of the compacted turns (every message, tool call and "
            f"tool result, without your private reasoning) is saved at {state.transcript_path}. "
            "If a detail you need is missing from the summary, read that file (read_file, "
            "or run_shell with grep / sed -n) instead of guessing.",
        ]
    parts += ["", CONTINUATION_CONTRACT, "</compacted-history>"]
    return "\n".join(parts)


def render_transcript(messages: list[dict[str, Any]], upto: int) -> str:
    """The canonical messages before index `upto`, rendered as readable Markdown for the
    transcript file: role, the assistant's visible text and tool calls (name + arguments),
    every tool result in full, notices. Private reasoning sidecars are left out: they are
    the model's own thinking, not session facts, and they are the bulkiest part."""
    lines = [
        "# Compacted transcript",
        "",
        f"Messages 0 to {max(0, upto - 1)} of this session, verbatim, written when they were "
        "summarised into the compacted history block.",
        "",
    ]
    for i, m in enumerate(messages[:upto]):
        role = str(m.get("role") or "")
        if role == "system":
            continue
        if role == "notice":
            lines += [f"## [{i}] notice: {m.get('kind', '')}", "", str(m.get("content") or ""), ""]
            continue
        lines.append(f"## [{i}] {role}")
        content = m.get("content")
        if isinstance(content, str) and content:
            lines += ["", content]
        elif content:
            lines += ["", json.dumps(content, default=str, ensure_ascii=False)]
        for tc in m.get("tool_calls") or []:
            fn = tc.get("function") if isinstance(tc, dict) else None
            name = (fn or {}).get("name") if fn else (tc.get("name") if isinstance(tc, dict) else "")
            args = (fn or {}).get("arguments") if fn else (tc.get("arguments") if isinstance(tc, dict) else "")
            if not isinstance(args, str):
                args = json.dumps(args, default=str, ensure_ascii=False)
            lines += ["", f"tool call: {name}", "```", str(args), "```"]
        lines.append("")
    return "\n".join(lines)


def _align_boundary(messages: list[dict[str, Any]], boundary: int) -> int:
    """Never let the verbatim tail start on a tool row (or a notice sitting on one).

    ``pick_boundary`` / ``trim_state`` already prefer user/assistant heads, but a
    persisted ``boundary_index`` can still land on a ``tool`` message — or on a
    ``notice`` that ``_outbound_messages`` later strips, exposing the tool behind
    it. Either shape is a provider 400: ``Messages with role 'tool' must be a
    response to a preceding message with 'tool_calls'``. Rewind to the owning
    assistant when it is still in history; otherwise skip the orphan tools.
    """
    n = len(messages)
    i = boundary
    while i < n and messages[i].get("role") == "notice":
        i += 1
    if i >= n or messages[i].get("role") != "tool":
        return boundary
    j = i - 1
    while j >= 0:
        role = messages[j].get("role")
        if role == "assistant" and messages[j].get("tool_calls"):
            return j
        if role in ("user", "system"):
            break
        j -= 1
    while i < n and messages[i].get("role") in ("notice", "tool"):
        i += 1
    return i


def drop_orphan_tool_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Drop ``tool`` rows whose parent ``tool_calls`` block is not in this list.

    Used on the provider feed after compaction + notice stripping. Canonical
    history is not mutated. A tool result whose assistant parent was summarized
    away is exactly the OpenAI 400 in issue #655.
    """
    known: set[str] = set()
    for msg in messages:
        if msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls") or []:
            call_id = tc.get("id") if isinstance(tc, dict) else None
            if call_id:
                known.add(str(call_id))
    return [
        msg
        for msg in messages
        if not (
            msg.get("role") == "tool"
            and str(msg.get("tool_call_id") or "") not in known
        )
    ]


def apply_to_outbound(
    messages: list[dict[str, Any]], state: Optional[CompactionState]
) -> list[dict[str, Any]]:
    """The outbound view: [system?] + the compacted block (as a user message) + the
    verbatim tail. Canonical history is untouched; provider-private sidecars in the
    summarized span vanish with it (replay chains legally restart after a compaction
    point). No-op when state is absent or stale."""
    if state is None:
        return messages
    raw = state.boundary_index
    if raw <= 0 or raw >= len(messages):
        return messages
    boundary = _align_boundary(messages, raw)
    if boundary <= 0:
        return messages
    head: list[dict[str, Any]] = []
    if messages and messages[0].get("role") == "system":
        head.append(messages[0])
    head.append({"role": "user", "content": compacted_block(state)})
    if boundary >= len(messages):
        # Tail was only orphan tool/notice rows — keep the compacted block, not
        # the original uncompacted history (that would re-blow the window).
        return head
    return head + messages[boundary:]


# -- overflow detection -------------------------------------------------------

_OVERFLOW_MARKERS = (
    "context_length_exceeded",
    "maximum context length",
    "context window",
    "prompt is too long",
    # Ollama, when context shift is disabled: "the prompt is longer than the context
    # length currently available to the model".
    "longer than the context length",
    "input is too long",
    "too many tokens",
    "input length and `max_tokens` exceed",
    "exceeds the maximum number of tokens",
)


def is_context_overflow(exc: BaseException) -> bool:
    """A raw context-overflow 400 from the main model (compaction mispredicted, e.g. the
    estimate path) — routed into the compaction policy instead of surfacing."""
    text = str(exc).lower()
    return any(marker in text for marker in _OVERFLOW_MARKERS)


# The limit a provider states in its overflow error, when it states one. Each pattern's
# single group is the window in tokens; thousands separators are tolerated.
_LIMIT_PATTERNS = tuple(
    re.compile(p, re.IGNORECASE)
    for p in (
        r"maximum context length is (\d[\d,]*) tokens",  # OpenAI and compatible
        r"\d[\d,]* tokens > (\d[\d,]*) maximum",  # Anthropic: "213456 tokens > 200000 maximum"
        r"context length of (?:only )?(\d[\d,]*)",  # vLLM / llama.cpp
        r"maximum (?:context|input)(?: length| size| tokens)? (?:of|is) (\d[\d,]*)",
        r"exceeds the (?:model's )?maximum (?:context length|input length|number of tokens)(?: of)? (\d[\d,]*)",
        r"limit(?: of|:)? (\d[\d,]*) tokens",
    )
)


def overflow_limit(exc: BaseException) -> Optional[int]:
    """The context window the provider named in its overflow error, or None. Used to
    correct the window of a model nobody has a verified figure for (OPE-252): the
    provider's own refusal is the one source that is never wrong about its own limit."""
    text = str(exc)
    for pattern in _LIMIT_PATTERNS:
        m = pattern.search(text)
        if m:
            try:
                value = int(m.group(1).replace(",", ""))
            except ValueError:
                continue
            if value >= 1000:
                return value
    return None
