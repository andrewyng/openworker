import { createLibrary, defineComponent, useTriggerAction } from "@openuidev/react-lang";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import { z } from "zod/v4";

// Helper to bridge minor zod/v4 type differences between surfaces/gui and vendored @openuidev/react-lang.
const schema = <T,>(s: T): any => s;

// ── 1. MetricStrip + MetricTile ─────────────────────────────────────────────

export const MetricTile = defineComponent({
  name: "MetricTile",
  props: schema(
    z.object({
      label: z.string(),
      value: z.string(),
      delta: z.string().optional(),
      trend: z.string().optional(),
      subtitle: z.string().optional(),
    }),
  ),
  description: "Single KPI metric tile inside MetricStrip",
  component: () => null,
});

export const MetricStrip = defineComponent({
  name: "MetricStrip",
  props: schema(
    z.object({
      items: z.array(MetricTile.ref as any),
    }),
  ),
  description: "Responsive KPI metric strip displaying 2-4 key figures with optional trend badges",
  component: ({ props }: { props: any }) => {
    const items = (props?.items ?? []) as Array<{
      props?: {
        label?: string;
        value?: string;
        delta?: string;
        trend?: "up" | "down" | "neutral";
        subtitle?: string;
      };
    }>;
    return (
      <div
        className="grid gap-2.5"
        style={{ gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))" }}
        data-testid="wecoworker-metric-strip"
      >
        {items.map((item, idx) => {
          const p = item?.props ?? {};
          const rawTrend = String(p.trend ?? "neutral").toLowerCase();
          const trend =
            rawTrend === "up" || rawTrend === "positive" || rawTrend === "success"
              ? "up"
              : rawTrend === "down" || rawTrend === "negative" || rawTrend === "warning" || rawTrend === "error"
                ? "down"
                : "neutral";
          const trendStyle =
            trend === "up"
              ? "bg-ok/15 text-ok"
              : trend === "down"
                ? "bg-warn/15 text-warnInk"
                : "bg-paper text-muted";
          const trendArrow = trend === "up" ? "↑ " : trend === "down" ? "↓ " : "";
          return (
            <div
              key={idx}
              className="rounded-xl border border-line bg-paper/70 px-3.5 py-3 flex flex-col gap-1"
            >
              <div className="text-[11px] font-medium text-muted truncate">
                {String(p.label ?? "")}
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[20px] font-semibold text-ink tracking-tight">
                  {String(p.value ?? "")}
                </span>
                {p.delta ? (
                  <span
                    className={`px-1.5 py-0.5 rounded-md text-[11px] font-medium shrink-0 ${trendStyle}`}
                  >
                    {trendArrow}
                    {String(p.delta)}
                  </span>
                ) : null}
              </div>
              {p.subtitle ? (
                <div className="text-[11px] text-faint truncate">{String(p.subtitle)}</div>
              ) : null}
            </div>
          );
        })}
      </div>
    );
  },
});

// ── 2. WorkflowChecklist + WorkflowStep ─────────────────────────────────────

export const WorkflowStep = defineComponent({
  name: "WorkflowStep",
  props: schema(
    z.object({
      id: z.string(),
      label: z.string(),
      status: z.enum(["done", "in_progress", "pending", "blocked"]),
      detail: z.string().optional(),
      actionPrompt: z.string().optional(),
    }),
  ),
  description: "Single step inside WorkflowChecklist",
  component: () => null,
});

export const WorkflowChecklist = defineComponent({
  name: "WorkflowChecklist",
  props: schema(
    z.object({
      title: z.string(),
      steps: z.array(WorkflowStep.ref as any),
    }),
  ),
  description: "Interactive task execution checklist with progress bar and click-to-run actions",
  component: ({ props }: { props: any }) => {
    const triggerAction = useTriggerAction();
    const steps = (props?.steps ?? []) as Array<{
      props?: {
        id?: string;
        label?: string;
        status?: "done" | "in_progress" | "pending" | "blocked";
        detail?: string;
        actionPrompt?: string;
      };
    }>;
    const total = steps.length;
    const doneCount = steps.filter((s) => s?.props?.status === "done").length;
    const pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;

    return (
      <div
        className="rounded-xl border border-line bg-paper/60 overflow-hidden"
        data-testid="wecoworker-workflow-checklist"
      >
        <div className="px-3.5 py-2.5 border-b border-line flex items-center justify-between gap-2">
          <span className="text-[13px] font-semibold text-ink">
            {String(props?.title ?? "")}
          </span>
          <span className="text-[11px] text-muted">
            {doneCount} / {total} ({pct}%)
          </span>
        </div>
        <div className="h-1 bg-line/60 w-full">
          <div className="h-full bg-accent transition-all" style={{ width: `${pct}%` }} />
        </div>
        <div className="divide-y divide-line/60">
          {steps.map((step, idx) => {
            const p = step?.props ?? {};
            const status = p.status ?? "pending";
            const label = String(p.label ?? "");
            const badge =
              status === "done"
                ? { icon: "✓", cls: "bg-ok/15 text-ok" }
                : status === "in_progress"
                  ? { icon: "●", cls: "bg-accent/15 text-accent" }
                  : status === "blocked"
                    ? { icon: "!", cls: "bg-warn/15 text-warnInk" }
                    : { icon: "○", cls: "bg-panel text-faint border border-line" };
            const prompt =
              typeof p.actionPrompt === "string" && p.actionPrompt.trim()
                ? p.actionPrompt.trim()
                : `다음 단계를 실행해줘: ${label}`;
            return (
              <div
                key={p.id || idx}
                className="px-3.5 py-2.5 flex items-start justify-between gap-3 hover:bg-panel/60"
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  <span
                    className={`mt-0.5 w-5 h-5 rounded-full grid place-items-center text-[11px] font-semibold shrink-0 ${badge.cls}`}
                    aria-hidden
                  >
                    {badge.icon}
                  </span>
                  <div className="min-w-0">
                    <div
                      className={
                        "text-[13px] font-medium " +
                        (status === "done" ? "text-muted line-through" : "text-ink")
                      }
                    >
                      {label}
                    </div>
                    {p.detail ? (
                      <div className="text-[11px] text-faint mt-0.5">{String(p.detail)}</div>
                    ) : null}
                  </div>
                </div>
                {status !== "done" ? (
                  <button
                    type="button"
                    className="px-2.5 py-1 rounded-lg border border-line bg-panel text-[11px] font-medium text-ink hover:border-accent hover:text-accent shrink-0 cursor-pointer"
                    onClick={() => triggerAction(prompt)}
                  >
                    {status === "blocked" ? "해결 요청" : "실행"}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    );
  },
});

// ── 3. FilePreviewCard ──────────────────────────────────────────────────────

export const FilePreviewCard = defineComponent({
  name: "FilePreviewCard",
  props: schema(
    z.object({
      path: z.string(),
      title: z.string().optional(),
      summary: z.string().optional(),
      language: z.string().optional(),
      snippet: z.string().optional(),
      actionLabel: z.string().optional(),
      actionPrompt: z.string().optional(),
    }),
  ),
  description: "Workspace file or artifact preview card with snippet and instant action button",
  component: ({ props }: { props: any }) => {
    const triggerAction = useTriggerAction();
    const path = String(props?.path ?? "");
    const actionLabel =
      typeof props?.actionLabel === "string" && props.actionLabel.trim()
        ? props.actionLabel.trim()
        : "이 파일 검토/수정";
    const actionPrompt =
      typeof props?.actionPrompt === "string" && props.actionPrompt.trim()
        ? props.actionPrompt.trim()
        : `파일 \`${path}\`의 내용을 자세히 분석하고 개선점을 알려줘.`;

    return (
      <div
        className="rounded-xl border border-line bg-paper/70 overflow-hidden"
        data-testid="wecoworker-file-preview"
      >
        <div className="px-3.5 py-2 border-b border-line flex items-center justify-between gap-2 bg-panel/60">
          <div className="min-w-0 flex items-center gap-2">
            <span className="text-[12px] font-mono text-ink truncate" title={path}>
              {path}
            </span>
            {props?.language ? (
              <span className="px-1.5 py-0.5 rounded bg-paper border border-line text-[10px] text-muted uppercase shrink-0">
                {String(props.language)}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="px-2.5 py-1 rounded-lg border border-accent/40 bg-accent/10 text-[11px] font-medium text-accent hover:bg-accent hover:text-white shrink-0 cursor-pointer"
            onClick={() => triggerAction(actionPrompt)}
          >
            {actionLabel}
          </button>
        </div>
        {props?.title || props?.summary ? (
          <div className="px-3.5 py-2 space-y-0.5">
            {props?.title ? (
              <div className="text-[13px] font-semibold text-ink">{String(props.title)}</div>
            ) : null}
            {props?.summary ? (
              <div className="text-[12px] text-muted">{String(props.summary)}</div>
            ) : null}
          </div>
        ) : null}
        {props?.snippet ? (
          <pre className="px-3.5 py-2.5 text-[11px] font-mono text-muted bg-panel/40 border-t border-line/60 overflow-x-auto max-h-52">
            {String(props.snippet)}
          </pre>
        ) : null}
      </div>
    );
  },
});

// ── Extended WeCoWorker Chat Library ────────────────────────────────────────

const baseCard = openuiChatLibrary.components.Card;
const WeCoWorkerCard = defineComponent({
  name: "Card",
  props: schema(
    z.object({
      children: z.array(z.any()),
      sources: z.array(z.any()).optional(),
    }),
  ),
  description: baseCard.description,
  component: baseCard.component as any,
});

const otherBaseComponents = Object.entries(openuiChatLibrary.components)
  .filter(([name]) => name !== "Card")
  .map(([, def]) => def);

export const wecoworkerChatLibrary = createLibrary({
  root: "Card",
  components: [
    WeCoWorkerCard,
    ...otherBaseComponents,
    MetricTile,
    MetricStrip,
    WorkflowStep,
    WorkflowChecklist,
    FilePreviewCard,
  ],
});
