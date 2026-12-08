import { Component, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Renderer } from "@openuidev/react-lang";
import type { ActionEvent } from "@openuidev/lang-core";
import { ThemeProvider } from "@openuidev/react-ui";
import { wecoworkerChatLibrary } from "./wecoworkerGenUILib";
import { openExternal } from "../tauri";
import { useThemePref } from "../theme";

export type HybridSegment =
  | { kind: "markdown"; content: string }
  | { kind: "openui"; content: string; closed: boolean };

const OPENUI_FENCE_RE = /^```(?:openui(?:-lang)?)\s*$/i;
const CLOSE_FENCE_RE = /^```\s*$/;

/** Fast check so plain Markdown messages skip OpenUI segmentation completely. */
export function hasOpenUIBlock(text: string): boolean {
  return /```openui(?:-lang)?\s*(?:\r?\n|$)/i.test(text);
}

/**
 * Split a hybrid Markdown + ```openui response into ordered segments.
 * Supports unclosed ```openui fences so the OpenUI Renderer streams tokens live.
 */
export function splitOpenUIBlocks(text: string): HybridSegment[] {
  const lines = text.split(/\r?\n/);
  const out: HybridSegment[] = [];
  let mdBuf: string[] = [];
  let uiBuf: string[] = [];
  let inOpenUI = false;
  let inOtherFence = false;

  const flushMd = () => {
    const joined = mdBuf.join("\n").trim();
    if (joined) out.push({ kind: "markdown", content: joined });
    mdBuf = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inOpenUI) {
      if (!inOtherFence && OPENUI_FENCE_RE.test(trimmed)) {
        flushMd();
        inOpenUI = true;
        uiBuf = [];
        continue;
      }
      if (trimmed.startsWith("```")) {
        inOtherFence = !inOtherFence;
      }
      mdBuf.push(line);
    } else {
      if (CLOSE_FENCE_RE.test(trimmed)) {
        out.push({ kind: "openui", content: uiBuf.join("\n").trim(), closed: true });
        uiBuf = [];
        inOpenUI = false;
        continue;
      }
      uiBuf.push(line);
    }
  }

  if (inOpenUI) {
    out.push({ kind: "openui", content: uiBuf.join("\n").trim(), closed: false });
  } else {
    flushMd();
  }

  return out;
}

function flattenFormState(formState?: Record<string, unknown>): Record<string, unknown> {
  if (!formState || typeof formState !== "object") return {};
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(formState)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const inner = v as Record<string, unknown>;
      // OpenUI form fields can be shaped as { fieldName: { value, componentType } }
      const nested: Record<string, unknown> = {};
      let hasWrappedField = false;
      for (const [fk, fv] of Object.entries(inner)) {
        if (fv && typeof fv === "object" && "value" in (fv as Record<string, unknown>)) {
          nested[fk] = (fv as Record<string, unknown>).value;
          hasWrappedField = true;
        } else {
          nested[fk] = fv;
        }
      }
      result[k] = hasWrappedField ? nested : v;
    } else {
      result[k] = v;
    }
  }
  return result;
}

function formatActionAsMessage(event: ActionEvent): string {
  const params = event.params || {};
  const explicitMsg =
    typeof params.message === "string" && params.message.trim()
      ? params.message.trim()
      : event.humanFriendlyMessage?.trim() || "";

  const formValues = flattenFormState(event.formState);
  const hasForm = Object.keys(formValues).length > 0;

  if (hasForm) {
    const label = explicitMsg || event.formName || event.type || "Form submitted";
    return `${label}\n\n\`\`\`json\n${JSON.stringify(formValues, null, 2)}\n\`\`\``;
  }

  if (explicitMsg) return explicitMsg;

  const restParams = Object.keys(params).length > 0 ? ` ${JSON.stringify(params)}` : "";
  return `[UI Action: ${event.type}]${restParams}`;
}

class OpenUIErrorBoundary extends Component<
  { fallbackCode: string; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prevProps: { fallbackCode: string }) {
    if (prevProps.fallbackCode !== this.props.fallbackCode && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="rounded-xl border border-line bg-paper p-3 text-meta text-muted">
          <div className="font-medium text-ink mb-1">OpenUI 렌더링 오류</div>
          <pre className="text-xs overflow-x-auto whitespace-pre-wrap">{this.props.fallbackCode}</pre>
        </div>
      );
    }
    return this.props.children;
  }
}

export function OpenUIBlock({
  code,
  isStreaming = false,
  onAction,
}: {
  code: string;
  isStreaming?: boolean;
  onAction?: (message: string) => void;
}) {
  const [pref] = useThemePref();
  const [showCode, setShowCode] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [lastSent, setLastSent] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const surfaceRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  const themeMode = useMemo<"light" | "dark">(() => {
    const attr = document.documentElement.dataset.theme;
    if (attr === "dark" || attr === "light") return attr;
    if (pref === "dark") return "dark";
    if (pref === "light") return "light";
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }, [pref]);

  const handleAction = (event: ActionEvent) => {
    if (event.type === "open_url") {
      const url = typeof event.params?.url === "string" ? event.params.url : "";
      if (url && /^https?:\/\//i.test(url)) {
        void openExternal(url);
      }
      return;
    }
    if (!onAction) return;
    const message = formatActionAsMessage(event);
    if (message.trim()) {
      onAction(message);
      const preview = message.split("\n")[0].slice(0, 60);
      setLastSent(preview);
      window.setTimeout(() => setLastSent((cur) => (cur === preview ? null : cur)), 2400);
    }
  };

  const handleCopyCode = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  const buildSnapshotHtml = (autoPrint = false): string | null => {
    const inner = surfaceRef.current?.innerHTML || "";
    if (!inner.trim()) return null;
    const isDark = !autoPrint && themeMode === "dark";
    const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
    const printScript = autoPrint
      ? "<script>window.addEventListener('load', () => setTimeout(() => window.print(), 150));</script>"
      : "";
    return `<!doctype html>
<html lang="ko" data-theme="${isDark ? "dark" : "light"}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>WeCoWorker Interactive Report (${stamp})</title>
<style>
  body { margin: 0; padding: 28px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: ${isDark ? "#141413" : "#f6f5f2"}; color: ${isDark ? "#eceae4" : "#222220"}; }
  .wrap { max-width: 960px; margin: 0 auto; background: ${isDark ? "#1e1e1c" : "#ffffff"}; border: 1px solid ${isDark ? "#33332f" : "#e4e2dc"}; border-radius: 16px; padding: 24px; }
  .meta { font-size: 12px; color: ${isDark ? "#9d9b94" : "#6f6e68"}; margin-bottom: 16px; display: flex; justify-content: space-between; }
  pre { overflow-x: auto; padding: 12px; border-radius: 8px; background: ${isDark ? "#141413" : "#f6f5f2"}; }
  @media print { body { background: #fff; padding: 0; } .wrap { border: none; max-width: none; padding: 12px; } button { display: none !important; } }
</style>
</head>
<body>
  <div class="wrap">
    <div class="meta"><span>WeCoWorker · Interactive UI Snapshot</span><span>${stamp}</span></div>
    ${inner}
  </div>
  ${printScript}
</body>
</html>`;
  };

  const handleExportHtml = () => {
    const doc = buildSnapshotHtml(false);
    if (!doc) return;
    const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
    const blob = new Blob([doc], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `wecoworker-report-${stamp}.html`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handlePrintPdf = () => {
    const doc = buildSnapshotHtml(true);
    if (!doc) return;
    const win = window.open("", "_blank", "noopener,noreferrer");
    if (!win) return;
    win.document.open();
    win.document.write(doc);
    win.document.close();
  };

  if (!code.trim() && isStreaming) {
    return (
      <div
        className="my-2 rounded-xl border border-line bg-panel/70 px-3.5 py-2.5 text-meta text-muted"
        data-testid="openui-loading"
      >
        화면 구성 중…
      </div>
    );
  }

  return (
    <div
      className="openui-block my-2.5 rounded-xl border border-line bg-panel overflow-hidden"
      data-testid="openui-block"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-line bg-paper/60 text-label text-faint">
        <span className="flex items-center gap-1.5 font-medium min-w-0 truncate">
          <span
            className={
              "inline-block w-1.5 h-1.5 rounded-full shrink-0 " +
              (isStreaming ? "bg-accent animate-pulse" : "bg-accent")
            }
          />
          <span>WeCoWorker · Interactive UI{isStreaming ? " · 생성 중…" : ""}</span>
          {lastSent && (
            <span className="ml-1.5 px-1.5 py-0.5 rounded bg-accent/15 text-accent text-[11px] truncate">
              ✓ 전송됨: {lastSent}
            </span>
          )}
        </span>
        <div className="flex items-center gap-2 shrink-0">
          {showCode && (
            <button
              type="button"
              className="text-label text-faint hover:text-ink cursor-pointer"
              onClick={handleCopyCode}
            >
              {copied ? "복사됨" : "복사"}
            </button>
          )}
          {!showCode && (
            <>
              <button
                type="button"
                className="text-label text-faint hover:text-ink cursor-pointer"
                data-testid="openui-export-html"
                onClick={handleExportHtml}
              >
                HTML 저장
              </button>
              <button
                type="button"
                className="text-label text-faint hover:text-ink cursor-pointer"
                data-testid="openui-print-pdf"
                onClick={handlePrintPdf}
              >
                인쇄/PDF
              </button>
              <button
                type="button"
                className="text-label text-faint hover:text-ink cursor-pointer"
                data-testid="openui-expand"
                onClick={() => setExpanded(true)}
              >
                확대 보기
              </button>
            </>
          )}
          <button
            type="button"
            className="text-label text-faint hover:text-ink cursor-pointer"
            data-testid="openui-toggle-code"
            onClick={() => setShowCode((v) => !v)}
          >
            {showCode ? "화면 보기" : "코드 보기"}
          </button>
        </div>
      </div>
      {showCode ? (
        <pre className="p-3 text-xs overflow-x-auto bg-paper/40 text-muted whitespace-pre-wrap">
          {code}
        </pre>
      ) : (
        <div ref={surfaceRef} className="p-3 openui-surface overflow-x-auto">
          <OpenUIErrorBoundary fallbackCode={code}>
            <ThemeProvider mode={themeMode}>
              <Renderer
                response={code}
                library={wecoworkerChatLibrary}
                isStreaming={isStreaming}
                onAction={handleAction}
              />
            </ThemeProvider>
          </OpenUIErrorBoundary>
        </div>
      )}
      {expanded && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-4 sm:p-6"
          data-testid="openui-modal"
          onClick={() => setExpanded(false)}
        >
          <div
            className="w-full max-w-5xl max-h-[88vh] rounded-2xl border border-line bg-panel shadow-2xl flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-b border-line bg-paper/80 text-label text-faint shrink-0">
              <span className="flex items-center gap-2 font-medium text-ink">
                <span className="inline-block w-2 h-2 rounded-full bg-accent" />
                WeCoWorker · Interactive UI (전체 화면)
                {lastSent && (
                  <span className="ml-1.5 px-1.5 py-0.5 rounded bg-accent/15 text-accent text-[11px]">
                    ✓ 전송됨: {lastSent}
                  </span>
                )}
              </span>
              <button
                type="button"
                className="px-2.5 py-1 rounded-lg border border-line bg-panel text-xs text-ink hover:border-lineStrong cursor-pointer"
                data-testid="openui-modal-close"
                onClick={() => setExpanded(false)}
              >
                닫기 (ESC)
              </button>
            </div>
            <div className="p-5 overflow-y-auto flex-1 openui-surface">
              <OpenUIErrorBoundary fallbackCode={code}>
                <ThemeProvider mode={themeMode}>
                  <Renderer
                    response={code}
                    library={wecoworkerChatLibrary}
                    isStreaming={isStreaming}
                    onAction={handleAction}
                  />
                </ThemeProvider>
              </OpenUIErrorBoundary>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
