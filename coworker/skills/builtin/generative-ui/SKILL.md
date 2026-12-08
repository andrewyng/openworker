---
name: generative-ui
description: Craft rich interactive Generative UI screens using OpenUI Lang (charts, dashboards, interactive forms, comparison tables, tabs, steps, follow-up action cards) directly inside chat responses.
source: bundled
---

# Generative UI (OpenUI Lang) Design Patterns

Use fenced ```` ```openui ```` blocks to answer the user with live, interactive screens rendered by `weOPENUI` (`@openuidev/react-lang` + `@openuidev/react-ui`).

## Best Practices
1. **Pick the right layout for the user's intent**:
   - **Analytics / Comparison**: `CardHeader` + `TagBlock` (KPI highlights) + `BarChartCondensed` / `LineChartCondensed` / `PieChart` + `Table` + `FollowUpBlock`.
   - **Interactive Intake / Decision / Configurator**: `CardHeader` + `Form` (`Input`, `Select`, `RadioGroup`, `CheckBoxGroup`, `Slider`, `DatePicker`, `TextArea`) + `Buttons` submit action.
   - **Research / Briefing / Plan**: `CardHeader` + `Callout` + `Tabs` or `Accordion` + `Steps` + `FollowUpBlock`.
2. **Keep OpenUI Lang clean & streamable**:
   - Define `root = Card([...])` first so the streaming renderer paints the outer shell immediately while child statements stream in.
   - Use short, unique variable names (`header`, `kpiTags`, `chart1`, `tbl`, `nextSteps`).
   - Never mix markdown prose or `//` comments inside the ```` ```openui ```` fence.
3. **Close the conversational loop**:
   - Include a `FollowUpBlock` with 2–4 concise, clickable next-step suggestions in the user's language so they can drill down with one click.
   - For forms, make button labels clear and action-oriented (e.g., "적용하기", "견적 계산하기", "일정 생성하기").
4. **Pair with other bundled skills**:
   - Use `last30days` to gather fresh trends, then present findings in an interactive `openui` dashboard.
   - Use `diagram-design` when the user wants a publication-grade standalone HTML/SVG architecture or editorial diagram artifact.
   - Use `awesome-design-md` + `stitch-skills` (`taste-design`, `react-vite-dashboard`, `shadcn-ui`) when building standalone apps or design systems.
