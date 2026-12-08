"""Generative UI (weOPENUI / OpenUI Lang) prompt guidance for OpenWorker agents.

In Hybrid mode, assistants answer everyday questions in normal Markdown (preserving
OpenWorker's `artifact:`, `board:`, and `task:` chips) and emit fenced ```` ```openui ````
blocks whenever an interactive UI screen — dashboard, chart, comparison table, form,
wizard, checklist, KPI overview, or clickable follow-up options — communicates better
than plain prose.

The detailed OpenUI Lang component specification is generated from `vendor/weopenui`'s
`openuiChatLibrary` into `coworker/generative_ui_prompt.txt` (see
`scripts/sync_openui_prompt.mjs`), with a compact fallback if that file is absent.
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

_PROMPT_FILE = Path(__file__).with_name("generative_ui_prompt.txt")

_HYBRID_PREAMBLE = """
## Generative UI (OpenUI Lang — Hybrid Mode)

You can render live, interactive UI screens directly inside your chat replies using
**OpenUI Lang** inside a fenced ```` ```openui ```` code block.

### When to use an ```` ```openui ```` block
- Use normal Markdown for brief explanations, conversational replies, code snippets,
  or links to workspace artifacts (`[Title](artifact:path)`).
- Emit an ```` ```openui ```` block whenever a visual or interactive screen answers
  the user's request better than text:
  - Dashboards, KPI summaries, metrics, status overviews
  - Charts and data comparisons (bar, line, area, pie, radar, scatter)
  - Structured tables, schedules, itineraries, pros/cons comparisons
  - Interactive forms, intake questionnaires, configurators, calculators, or surveys
  - Multi-tab views, step-by-step workflows, checklists, accordions, or clickable follow-up action cards
  - Any time the user asks to show/draw/display a screen, UI, dashboard, chart, table, or form.

### Hybrid formatting rules
1. You may write a short natural-language intro or closing note in Markdown outside the block,
   and put the interactive screen inside a single ```` ```openui ```` ... ```` ``` ```` fenced block.
2. Inside the ```` ```openui ```` block, output **ONLY valid OpenUI Lang statements** starting with
   `root = Card(...)` (or another valid root component from the library below). No prose or
   comments inside the fence.
3. Match the user's language for all visible titles, labels, descriptions, button texts, and
   form fields (for example, write Korean labels when the user speaks Korean).
4. **Interactive conversation loop**: When the user clicks a button, selects a follow-up item,
   or submits a form inside your rendered UI, their action and form values are sent back to you
   as the next user message so you can continue naturally or render an updated UI screen.
5. Never invent component names or props that are not in the component library below.
""".strip()

_FALLBACK_LIBRARY_SPEC = """
### OpenUI Lang Quick Reference (openuiChatLibrary)
- Statement syntax: `identifier = ComponentName(arg1, arg2, ...)` — one statement per line,
  with `root = Card([header, ...])` as the entry point.
- Core components:
  - `Card(children)` — root container holding child components
  - `CardHeader(title, subtitle)` — card title and subtitle
  - `TextContent(text, size)` — text block (`size`: "small" | "default" | "large")
  - `MarkDownRenderer(textMarkdown)` — rich markdown text inside a card
  - `Callout(variant, title, description)` — `"info" | "warning" | "error" | "success"`
  - `Table(columns, rows)` with `Col(label, type)` (`"string" | "number" | "action"`)
  - `BarChartCondensed(labels, series)` / `LineChartCondensed(labels, series)` / `AreaChartCondensed(labels, series)` with `Series(category, values)`
  - `PieChart(slices)` with `Slice(category, value)`
  - `Tabs(items)` with `TabItem(value, trigger, content)`
  - `Accordion(items)` with `AccordionItem(value, trigger, content)`
  - `Steps(items)` with `StepsItem(title, details)`
  - `Form(name, buttons, fields)` with `FormControl(label, input, hint)`, `Input(name, placeholder, type, rules)`, `TextArea(name, placeholder, rows, rules)`, `Select(name, items, placeholder, rules)` + `SelectItem(value, label)`, `CheckBoxGroup(name, items, rules)` + `CheckBoxItem(label, description, name, defaultChecked)`, `RadioGroup(name, items, defaultValue, rules)` + `RadioItem(label, description, value)`, `Slider(name, variant, min, max, step, defaultValue, label)`
  - `Buttons(buttons, direction)` + `Button(label, action, variant, type, size)`
  - `FollowUpBlock(followUpText)` + `FollowUpItem(text)` — clickable suggested next prompts
  - `TagBlock(tags)` + `Tag(text, icon, size, variant)`
  - `ListBlock(items, variant)` + `ListItem(title, subtitle, image, actionLabel, action)`
  - `Separator()`
- Actions: `Action(type, params)` or `{ type: "continue_conversation", params: { message: "..." } }` / `open_url`.
""".strip()


@lru_cache(maxsize=1)
def _load_library_prompt() -> str:
    try:
        text = _PROMPT_FILE.read_text(encoding="utf-8").strip()
        if text:
            return text
    except OSError:
        pass
    return _FALLBACK_LIBRARY_SPEC


def clear_prompt_cache() -> None:
    _load_library_prompt.cache_clear()


def generative_ui_guidance() -> str:
    """System-prompt block that teaches agents how to stream OpenUI Lang in Hybrid Mode."""
    spec = _load_library_prompt()
    return f"{_HYBRID_PREAMBLE}\n\n### OpenUI Component Library & Syntax\n{spec}"
