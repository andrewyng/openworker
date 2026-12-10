import { esc, duration as shortDuration, count } from "./observability-data.js";
const duration = (us) => {
  if (!Number.isFinite(us) || us < 60_000_000) return shortDuration(us);
  const seconds = Math.round(us / 1_000_000);
  return Math.floor(seconds / 60) + "m " + (seconds % 60) + "s";
};
const id = (s) => encodeURIComponent(s);
const path = (q) =>
  `/v1/sessions/${id(q.sessionId)}/observability/${id(q.turnId)}`;
/** Transport stays in the trusted application; the component never stores credentials. */
export function serviceTracingAdapter(request) {
  const get = (p, signal) => request(p, signal);
  return {
    search: async (q, signal) =>
      get(
        "/v1/observability/runs?" +
          new URLSearchParams({
            q: q.q || "",
            view: "sessions",
            limit: "25",
            ...(q.after ? { after: q.after } : {}),
          }),
        signal,
      ),
    // The existing run directory is authorized and cursor-bound. Exact matching is
    // essential: its text search can also match another session's partial ID.
    turns: async (q, signal) => {
      const p = await get(
        "/v1/observability/runs?" +
          new URLSearchParams({
            q: q.sessionId,
            view: "session_turns",
            limit: "100",
            ...(q.after ? { after: q.after } : {}),
          }),
        signal,
      );
      return {
        turns: p.runs.filter((r) => r.session_id === q.sessionId),
        next_cursor: p.next_cursor,
      };
    },
    timeline: (q, signal) =>
      get(
        path(q) +
          "/timeline?" +
          new URLSearchParams({
            limit: "100",
            after: String(q.after ?? 0),
            ...(q.through != null ? { through: String(q.through) } : {}),
          }),
        signal,
      ),
    callContent: (q, signal) =>
      get(
        path(q) + "/tool-call?" + new URLSearchParams({ hash: q.hash }),
        signal,
      ),
    summary: (q, signal) => get(path(q) + "/summary", signal),
    children: (q, signal) => get(path(q) + "/children", signal),
  };
}
const svg = (kind) => {
  const shapes = {
    model: '<path d="m12 3 3 6 6 3-6 3-3 6-3-6-6-3 6-3Z"/>',
    tool: '<path d="m8 5-5 7 5 7M16 5l5 7-5 7M14 4l-4 16"/>',
    agent:
      '<rect x="4" y="5" width="16" height="14" rx="4"/><path d="M9 10h.01M15 10h.01M9 14h6M12 2v3"/>',
    chevron: '<path d="m9 5 7 7-7 7"/>',
  };
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes[kind] || shapes.agent}</svg>`;
};
const kind = (s) =>
  s.operation.startsWith("model.")
    ? "model"
    : s.operation.startsWith("tool.")
      ? "tool"
      : "agent";
const name = (s) =>
  (s.tool && s.tool.replaceAll("__", " · ").replaceAll("_", " ")) ||
  (s.model && s.operation === "model.attempt" && `Model · ${s.model}`) ||
  {
    "agent.execute": "Execution segment",
    "model.requested": "Request started",
    "policy.review": "Policy check",
    "safety.check": "Guardrail check",
    "approval.wait": "Approval wait",
    "question.wait": "Question wait",
    "environment.operation": "Prepare environment",
  }[s.operation] ||
  s.operation;
const key = (s) => s.trace_id + "/" + s.span_id;
const reason = (e) =>
  e?.status === 403
    ? "You cannot read this session."
    : e?.status === 404
      ? "This recording is no longer available."
      : e?.status === 503
        ? "Recording is disabled or unavailable."
        : e?.status === 429
          ? "Recording readers are busy. Try Refresh."
          : "Unable to load recording. Try Refresh.";
const when = (ms) =>
  Number.isFinite(ms)
    ? new Date(ms).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
      })
    : "—";
const tone = (value) =>
  ["ok", "completed"].includes(value)
    ? "good"
    : ["failed", "blocked", "error"].includes(value)
      ? "bad"
      : "neutral";
const badge = (status) =>
  `<span class="tr-badge ${tone(status)}">${esc(status || "Unknown")}</span>`;
const primaryStep = (s) =>
  ["tool.execute", "model.attempt", "approval.wait", "question.wait"].includes(
    s.operation,
  );
const titleFor = (t) =>
  t.label || (t.turn_number ? "Turn " + t.turn_number : "Turn");
const stepCount = (groups) => (groups || []).reduce((n, g) => n + g.calls, 0);
function timeBreakdown(summary) {
  const entries = Object.entries(summary?.exclusive_observed_us || {})
    .filter(([, us]) => Number.isFinite(us) && us > 0)
    .sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((n, [, us]) => n + us, 0);
  if (!total) return "";
  const names = {
    model: "Model",
    tool: "Tools",
    approval_wait: "Approval wait",
    question_wait: "User wait",
    other_active: "Other execution",
    unobserved_gap: "Unobserved",
    parallel: "Overlapping work",
    policy: "Policy",
  };
  let offset = 0;
  const parts = entries.map(([k, us]) => {
    const width = (us / total) * 100;
    const rect = `<rect x="${offset}" width="${width}" height="6" class="tr-time-${esc(k)}"><title>${esc(names[k] || k)} · ${esc(duration(us))}</title></rect>`;
    offset += width;
    return rect;
  });
  return `<div class="tr-time"><svg viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">${parts.join("")}</svg><div>${entries.map(([k, us]) => `<span><i class="tr-time-${esc(k)}"></i>${esc(names[k] || k.replaceAll("_", " "))} <b>${esc(duration(us))}</b></span>`).join("")}</div></div>`;
}
const button = (action, text, extra = "") =>
  `<button type="button" data-tr="${action}" ${extra}>${text}</button>`;
const scope = (r) => ({ sessionId: r.session_id, turnId: r.turn_id });
/** Session-oriented trace browser. */
export function mountSessionTracing(
  root,
  {
    adapter,
    initialRun = null,
    onOverview,
    onCapture,
    onTags,
    renderGuardrails = () => "",
    renderEvalTags = () => "",
    renderEvalResults = () => "",
    evalSelectionLink,
    onNavigate,
  } = {},
) {
  if (!adapter) throw Error("A tracing adapter is required");
  const safetyBySession = new Map();
  let toolTarget = /^[a-f0-9]{64}$/.test(initialRun?.tool || "") ? initialRun : null;
  const lifetime = new AbortController(),
    signal = lifetime.signal;
  let disposed = false,
    searchGen = 0,
    sessionGen = 0,
    detailGen = 0,
    timer;
  let results = [],
    nextSearch = null,
    searchText = "",
    session = null,
    turns = [],
    nextTurns = null,
    history = [],
    cache = new Map(),
    selected = null,
    details = null,
    mode = "tree",
    tab = "preview",
    pending = false;
  root.classList.add("ow-session-tracing");
  root.innerHTML = `<div class="tr-heading"><div><h1>Tracing</h1></div><div>${onTags && evalSelectionLink ? `<a class="button tr-guardrails-link" href="${evalSelectionLink()}">Evaluate tagged turns</a>` : ""}${adapter.guardrails ? '<a class="button tr-guardrails-link" href="#observability/guardrails">Guardrails</a>' : ""}${onOverview ? button("overview", "Usage overview ↗") : ""}${button("refresh", "Refresh")}</div></div><div class="tr-toolbar"><input type="search" aria-label="Search sessions" placeholder="Search by session, ID or model…" maxlength="200"><span class="tr-directory-state" role="status"></span></div><div class="tr-workbench"><aside class="tr-directory"><div class="tr-panehead">Sessions</div><div class="tr-results"></div><div class="tr-directory-footer"></div></aside><section class="tr-execution"><div class="tr-panehead"><span>Session trace</span><div class="tr-segment" role="group" aria-label="Execution view">${button("tree", "Tree", 'aria-pressed="true"')}${button("waterfall", "Waterfall", 'aria-pressed="false"')}</div></div><div class="tr-context"></div><div class="tr-turns"></div></section><section class="tr-inspector"><div class="tr-panehead">Call details ${button("close-detail", "Close", 'aria-label="Close call details"')}</div><div class="tr-details"></div></section></div>`;
  const $ = (s) => root.querySelector(s);
  const query = () => $(".tr-toolbar input").value;
  function directory() {
    $(".tr-results").innerHTML = results.length
      ? `<div class="tr-table-scroll"><table class="tr-table"><thead><tr><th>Session</th><th>Model</th><th>Turns</th><th>Latest turn</th><th>Guardrails</th><th>Last turn started</th></tr></thead><tbody>${results.map((r) => `<tr><td><button class="tr-session" data-tr="session" data-tr-session="${esc(r.session_id)}">${svg("agent")}<span><strong>${esc(r.name || r.agent || r.session_id)}</strong><small>${esc(r.session_id)}</small></span></button></td><td>${esc(r.model || "—")}</td><td>${esc(r.turn_number ?? "—")}</td><td>${badge(r.status)}</td><td>${r.guardrail_hit ? '<span class="tr-safety-tag">Guardrail hit</span>' : "—"}</td><td>${esc(when(r.created_ms))}</td></tr>`).join("")}</tbody></table></div>`
      : '<p class="tr-note">No recorded sessions match this search.</p>';
    $(".tr-directory-footer").innerHTML = nextSearch
      ? button("more-search", "Load more sessions")
      : "";
  }
  function layout() {
    root.dataset.traceView = session ? "session" : "directory";
    root.dataset.inspect = selected ? "open" : "closed";
  }
  async function search(more = false) {
    const gen = ++searchGen,
      q = searchText;
    $(".tr-directory-state").textContent = "Searching…";
    try {
      const page = await adapter.search(
        { q, after: more ? nextSearch : undefined },
        signal,
      );
      if (disposed || gen !== searchGen) return;
      results = [
        ...new Map(
          (more ? [...results, ...page.runs] : page.runs).map((r) => [
            r.session_id,
            r,
          ]),
        ).values(),
      ];
      nextSearch = page.next_cursor;
      $(".tr-directory-state").textContent =
        `${results.length} session${results.length === 1 ? "" : "s"} loaded${nextSearch ? " · more available" : ""}`;
      directory();
      const match =
        session && results.find((r) => r.session_id === session.session_id);
      if (match) {
        session = {
          ...match,
          ...session,
          name: session.name || match.name,
          model: session.model || match.model,
        };
        context();
      }
    } catch (e) {
      if (disposed || gen !== searchGen) return;
      results = [];
      nextSearch = null;
      directory();
      $(".tr-directory-state").textContent = reason(e);
    }
  }
  function crumb() {
    return `<div class="tr-breadcrumb">${button("home", "Sessions")}${history.length ? `<span>›</span>${button("back", esc(history.at(-1).session.name || history.at(-1).session.agent || "Parent agent"))}<span>›</span>${button("back", esc(history.at(-1).parentTurn))}` : ""}<span>›</span><strong>${esc(session?.name || session?.agent || "Session")}</strong></div>`;
  }
  const latestCompleted = () => turns.filter(t => t.status === "completed").sort((a,b) => b.turn_number - a.turn_number)[0];
  function context() {
    if (!session) return;
    const findings = safetyBySession.get(session.session_id) || [];
    const beforeTurn = findings.filter((finding) => finding.turn_id == null);
    $(".tr-context").innerHTML =
      crumb() +
      `<div class="tr-session-title">${svg("agent")}<div><h2>${esc(session.name || session.agent || "Session")}</h2><small>${esc(session.session_id)}</small></div></div><div class="tr-chips">${session.model ? `<span>Model · ${esc(session.model)}</span>` : ""}<span>${turns.length} turn${turns.length === 1 ? "" : "s"} loaded</span>${findings.some((f) => f.hit) ? '<span class="tr-safety-tag">Guardrail hit</span>' : ""}${onCapture && latestCompleted() ? button("capture-session","Save session as test case") : ""}${onTags ? button("session-tags", "Session tags") : ""}${renderEvalTags(session.evalTags)}</div>` +
      (beforeTurn.length
        ? `<details class="tr-session-safety"><summary>Session checks · ${beforeTurn.length}</summary>${renderGuardrails(beforeTurn)}</details>`
        : "");
  }
  const visibleSteps = (c) =>
    (c.steps || []).filter((s) => s.operation !== "model.requested");
  function body(t, c) {
    const safety = c.findings?.length
      ? `<div class="tr-safety-group"><h3>Guardrails</h3>${renderGuardrails(c.findings, false, Boolean(onTags))}</div>`
      : "";
    const tagControls =
      onTags || c.evalTags?.tags.length
        ? `<div class="tr-eval-tags">${renderEvalTags(c.evalTags)}${onTags ? button("turn-tags", "Turn tags", `data-turn="${esc(t.turn_id)}"`) : ""}</div>`
        : "";
    const evaluations = renderEvalResults(c.evalTags);
    const annotations =
      (evaluations
        ? `<div class="tr-eval-results"><h3>Evaluation results</h3>${evaluations}</div>`
        : "") + safety;
    if (c.error)
      return (
        annotations + `<p class="tr-error" role="status">${esc(c.error)}</p>`
      );
    if (c.loading)
      return (
        annotations + '<p class="tr-note" role="status">Loading recording…</p>'
      );
    const ss = visibleSteps(c)
        .slice()
        .sort((a, b) => a.started_ms - b.started_ms),
      known = ss.filter(
        (s) => Number.isFinite(s.started_ms) && Number.isFinite(s.duration_us),
      ),
      start = known.length ? Math.min(...known.map((s) => s.started_ms)) : 0,
      end = known.length
        ? Math.max(...known.map((s) => s.started_ms + s.duration_us / 1000))
        : 1,
      range = Math.max(1, end - start),
      summary = c.summary;
    const total = summary?.usage;
    const tokens =
      total?.input?.total != null && total?.output?.total != null
        ? `${count(total.input.total + total.output.total)}${total.input.unknown || total.output.unknown ? " + unknown" : ""}`
        : "Not reported";
    const metric = (label, value) =>
      `<div><small>${label}</small><strong>${esc(value)}</strong></div>`;
    let html = `<div class="tr-turn-metrics">${metric("Elapsed", duration(summary?.wall_elapsed_us))}${metric("Tokens", tokens)}${metric("Model calls", summary ? stepCount(summary.models) : "—")}${metric("Tool calls", summary ? stepCount(summary.tools) : "—")}</div>`;
    html += timeBreakdown(summary);
    html += `<div class="tr-activity-title"><h3>Calls & waits</h3>${onCapture && t.status === "completed" ? `<details class="tr-case-menu"><summary aria-label="Turn actions">•••</summary>${button("capture", "Save turn as test case", `data-turn="${esc(t.turn_id)}"`)}</details>` : ""}</div>`;
    if (onCapture && onTags && evalSelectionLink && t.status === "failed") {
      const tag = c.evalTags?.tags[0]?.tag;
      html += `<p class="tr-note">Save this failure from an evaluation result. ${tag ? "" : "Add a turn tag, then "}<a href="${evalSelectionLink(tag)}">${tag ? "Evaluate the tagged turn" : "evaluate the tagged turn"}</a>.</p>`;
    }
    if (mode === "waterfall")
      html += `<div class="tr-axis">${[0, 1, 2, 3, 4].map((i) => `<span>${i ? esc(duration(((range * i) / 4) * 1000)) : "0 s"}</span>`).join("")}</div>`;
    // Indentation follows recorded parent IDs only. Missing parents are roots;
    // cycles are bounded and labelled, never silently invented.
    const map = new Map(ss.map((s) => [key(s), s]));
    const depth = (s) => {
      let n = 0,
        p = s,
        seen = new Set([key(s)]);
      while (n < 6) {
        const parent = map.get(p.parent_trace_id + "/" + p.parent_span_id);
        if (!parent || seen.has(key(parent))) break;
        seen.add(key(parent));
        n++;
        p = parent;
      }
      return n;
    };
    const primary = [],
      runtime = [];
    for (const s of ss) {
      const d = depth(s),
        k = kind(s),
        timing =
          Number.isFinite(s.started_ms) && Number.isFinite(s.duration_us);
      const item = `<button class="tr-step tr-${k} ${selected?.step && key(selected.step) === key(s) ? "selected" : ""} ${mode === "waterfall" ? "tr-waterfall" : ""}" data-tr="step" data-turn="${esc(t.turn_id)}" data-step="${esc(key(s))}" data-depth="${d}"><span class="tr-step-name">${svg(k)}<span>${esc(name(s))}</span></span>${mode === "tree" ? `<span class="tr-duration">${esc(duration(s.duration_us))}</span>` : `<span class="tr-track">${timing ? `<i data-left="${Math.min(99, Math.max(0, ((s.started_ms - start) / range) * 100))}" data-width="${Math.min(100, (s.duration_us / 1000 / range) * 100)}" class="${s.outcome === "error" ? "tr-failed" : ""}"></i>` : "<small>Unknown timing</small>"}</span>`}<span class="tr-outcome ${s.outcome === "error" ? "tr-error" : ""}">${esc(s.outcome || "Unknown")}</span></button>`;
      (primaryStep(s) ? primary : runtime).push(item);
    }
    html +=
      primary.join("") ||
      '<p class="tr-note">No recorded calls or waits on this page.</p>';
    if (runtime.length)
      html += `<details class="tr-runtime" ${c.runtimeOpen || (selected?.turn.turn_id === t.turn_id && !primaryStep(selected.step)) ? "open" : ""} data-turn="${esc(t.turn_id)}"><summary>Runtime events · ${runtime.length}</summary>${runtime.join("")}</details>`;
    html += annotations + tagControls;
    if (c.next != null)
      html +=
        c.steps.length < 1000
          ? button(
              "more-steps",
              "Load more steps",
              `data-turn="${esc(t.turn_id)}"`,
            )
          : '<p class="tr-note">Showing 1,000 steps. Narrow the query through the SDK to inspect further records.</p>';
    if (!ss.length)
      html += '<p class="tr-note">No recorded steps for this turn.</p>';
    html += `<div class="tr-children">${(c.children || []).map((child, i) => `<div><span>${svg("agent")}${esc(child.agent_id)} <small>${esc(child.phase)}</small></span>${child.child_turn_id ? button("child", `Open session ↗`, `data-turn="${esc(t.turn_id)}" data-child="${i}" aria-label="Open ${esc(child.agent_id)} session"`) : "<small>Initial turn unavailable</small>"}</div>`).join("")}</div>`;
    if (c.childError)
      html +=
        '<p class="tr-note">Child links are unavailable for this turn.</p>';
    const cov = summary?.coverage;
    if (
      cov?.scan_truncated ||
      cov?.hierarchy_incomplete ||
      cov?.unknown_outcome_steps ||
      cov?.unknown_timing_steps
    )
      html +=
        '<p class="tr-note">Partial coverage: some timing, hierarchy or outcomes are incomplete. Recording is best effort.</p>';
    return html;
  }
  function render() {
    layout();
    context();
    directory();
    $(".tr-turns").innerHTML =
      [...turns]
        .sort(
          (a, b) =>
            (a.turn_number ?? a.created_ms ?? 0) -
            (b.turn_number ?? b.created_ms ?? 0),
        )
        .map((t) => {
          const c = cache.get(t.turn_id);
          return `<section class="tr-turn"><button data-tr="turn" data-turn="${esc(t.turn_id)}" class="tr-turn-heading" aria-expanded="${!!c?.open}"><span class="tr-chevron ${c?.open ? "open" : ""}">${svg("chevron")}</span><span><b>${esc(titleFor(t))}</b></span><time>${esc(when(t.created_ms))}</time>${badge(t.status)}</button>${c?.open ? `<div class="tr-calls">${body(t, c)}</div>` : ""}</section>`;
        })
        .join("") +
      (nextTurns != null ? button("more-turns", "Load more turns") : "") +
      (pending ? '<p class="tr-note" role="status">Loading turns…</p>' : "");
    root
      .querySelectorAll(".tr-segment button")
      .forEach((b) =>
        b.setAttribute("aria-pressed", String(b.dataset.tr === mode)),
      );
    for (const el of root.querySelectorAll("[data-depth]"))
      el.style.setProperty("--indent", el.dataset.depth);
    for (const el of root.querySelectorAll("[data-left]")) {
      el.style.left = el.dataset.left + "%";
      el.style.width = el.dataset.width + "%";
    }
  }
  async function loadTurns(more = false, target) {
    if (more && pending) return;
    const gen = sessionGen,
      sid = session.session_id;
    pending = true;
    render();
    try {
      const p = await adapter.turns(
        { sessionId: sid, after: more ? nextTurns : undefined },
        signal,
      );
      if (disposed || gen !== sessionGen) return;
      const incoming = p.turns.filter((t) => t.session_id === sid);
      if (!more && incoming[0])
        session = {
          ...incoming[0],
          ...session,
          name: session.name || incoming[0].name,
          model: session.model || incoming[0].model,
        };
      const unique = new Map(
        (more ? [...turns, ...incoming] : incoming).map((t) => [t.turn_id, t]),
      );
      turns = [...unique.values()];
      nextTurns = p.next_cursor;
      pending = false;
      if (target?.turn_id && !turns.some((t) => t.turn_id === target.turn_id))
        turns.unshift({ ...target, session_id: sid });
      render();
      if (!more && turns.length && target?.turn_id) {
        const t = turns.find((t) => t.turn_id === target?.turn_id) || turns[0];
        await loadTurn(t);
      }
    } catch (e) {
      if (disposed || gen !== sessionGen) return;
      pending = false;
      turns = [];
      nextTurns = null;
      render();
      $(".tr-turns").innerHTML =
        `<p class="tr-error" role="status">${esc(reason(e))}</p>`;
    }
  }
  async function openSession(r, target) {
    sessionGen++;
    detailGen++;
    session = r;
    layout();
    turns = [];
    cache = new Map();
    selected = null;
    details = null;
    nextTurns = null;
    $(".tr-details").innerHTML =
      '<p class="tr-note">Select a model or tool call.</p>';
    const gen = sessionGen;
    adapter
      .tags?.({ sessionId: r.session_id }, signal)
      .then((value) => {
        if (disposed || gen !== sessionGen) return;
        session.evalTags = value;
        context();
      })
      .catch(() => {});
    if (adapter.guardrails) {
      adapter
        .guardrails({ sessionId: r.session_id }, signal)
        .then((page) => {
          if (disposed || gen !== sessionGen) return;
          safetyBySession.set(r.session_id, page.findings);
          if (!session.name && page.findings[0]?.session_name) {
            session = { ...session, name: page.findings[0].session_name };
          }
          render();
        })
        .catch(() => {});
    }
    await loadTurns(false, target);
  }
  async function loadTurn(t, more = false) {
    const gen = sessionGen,
      old = cache.get(t.turn_id) || {},
      q = scope(t);
    const c = { ...old, open: true, loading: true };
    cache.set(t.turn_id, c);
    render();
    if (!more)
      adapter
        .tags?.(q, signal)
        .then((value) => {
          if (disposed || gen !== sessionGen || cache.get(t.turn_id) !== c)
            return;
          c.evalTags = value;
          render();
        })
        .catch(() => {});
    if (!more && adapter.guardrails) {
      adapter
        .guardrails(q, signal)
        .then((page) => {
          if (disposed || gen !== sessionGen || cache.get(t.turn_id) !== c)
            return;
          c.findings = page.findings;
          render();
        })
        .catch(() => {});
    }
    try {
      const [page, s, child] = await Promise.all([
        adapter.timeline(
          {
            ...q,
            after: more ? old.next : undefined,
            through: more ? old.through : undefined,
            limit: 100,
          },
          signal,
        ),
        more
          ? Promise.resolve({ summary: old.summary })
          : adapter.summary(q, signal),
        more
          ? Promise.resolve({ children: old.children })
          : adapter.children
            ? adapter
                .children(q, signal)
                .catch(() => ({ children: [], unavailable: true }))
            : Promise.resolve({ children: [] }),
      ]);
      if (disposed || gen !== sessionGen || cache.get(t.turn_id) !== c) return;
      const steps = [
        ...(more ? old.steps || [] : []),
        ...page.page.steps.map((x) => x.step),
      ];
      Object.assign(c, {
        steps: steps.slice(0, 1000),
        next: page.page.next,
        through: page.page.through,
        summary: s.summary,
        children: child.children,
        childError: child.unavailable,
        loading: false,
        error: null,
      });
      const match = toolTarget?.session_id === t.session_id && toolTarget.turn_id === t.turn_id
        ? c.steps.find(step => step.operation === "tool.execute" && step.action_hash === toolTarget.tool)
        : null;
      if (match) {
        toolTarget = null;
        await select(t, match);
      } else {
        render();
      }
    } catch (e) {
      if (disposed || gen !== sessionGen) return;
      Object.assign(c, {
        loading: false,
        error: reason(e),
        steps: [],
        children: [],
      });
      if (selected?.turn.turn_id === t.turn_id) {
        selected = null;
        details = null;
        detailGen++;
        $(".tr-details").innerHTML =
          '<p class="tr-note">Selected recording is unavailable.</p>';
      }
      render();
    }
  }
  function inspector() {
    const s = selected?.step;
    if (!s) return;
    const payload = (v) =>
      v === undefined || v === null
        ? '<div class="tr-empty">Content was not captured or is not available to this viewer.</div>'
        : `<pre>${esc(typeof v === "string" ? v : JSON.stringify(v, null, 2))}</pre>`;
    const output = (value) => {
      const content = value?.content;
      if (
        content?.length !== 1 ||
        content[0]?.type !== "text" ||
        typeof content[0].text !== "string"
      )
        return payload(value);
      let text = content[0].text;
      try {
        text = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        /* Plain text is a valid tool result. */
      }
      return (
        payload(text) +
        "<details><summary>Raw tool result</summary>" +
        payload(value) +
        "</details>"
      );
    };
    const execution = [["Duration", duration(s.duration_us)]];
    if (s.operation.startsWith("model.")) {
      execution.push(
        ["First output", duration(s.first_output_us)],
        ["Model", s.model || "—"],
      );
      const usage = [
        s.usage?.input != null ? count(s.usage.input) + " in" : "",
        s.usage?.output != null ? count(s.usage.output) + " out" : "",
      ].filter(Boolean);
      execution.push(["Token usage", usage.join(" / ") || "Not reported"]);
    }
    execution.push(["Span", s.span_id]);
    $(".tr-details").innerHTML =
      `<div class="tr-detail-title"><small>${esc(s.operation)}</small><h2>${esc(name(s))}</h2><div class="tr-chips"><span>${esc(s.outcome)}</span><span>${esc(duration(s.duration_us))}</span></div></div><div class="tr-tabs" role="group" aria-label="Step detail view">${["preview", "attributes", "json"].map((x) => button(x, x === "json" ? "JSON" : x[0].toUpperCase() + x.slice(1), `aria-pressed="${tab === x}"`)).join("")}</div><div class="tr-detail-body">${
        tab === "json"
          ? `<pre>${esc(JSON.stringify(s, null, 2))}</pre>`
          : tab === "attributes"
            ? `<dl>${Object.entries(s)
                .filter(([, v]) => v != null)
                .map(
                  ([k, v]) =>
                    `<dt>${esc(k)}</dt><dd>${esc(typeof v === "object" ? JSON.stringify(v) : v)}</dd>`,
                )
                .join("")}</dl>`
            : `${s.operation === "tool.execute" && s.action_hash && adapter.callContent && !details ? button("call-content", "Inspect tool input and output") : details && !details.error ? `<h3>Input</h3>${payload(details.input)}<h3>Output</h3>${output(details.output)}` : ""}${details?.error ? `<p class="tr-note">${esc(details.error)}</p>` : ""}<h3>Execution</h3><dl>${execution.map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>`).join("")}</dl>`
      }</div>`;
  }
  async function select(t, s) {
    selected = { turn: t, step: s };
    details = null;
    tab = "preview";
    const gen = ++detailGen,
      sessionVersion = sessionGen;
    render();
    inspector();
    if (window.matchMedia("(max-width: 900px)").matches) {
      $(".tr-inspector").scrollIntoView({ block: "start" });
    }
    if (adapter.stepDetails) {
      try {
        const value = await adapter.stepDetails(
          { ...scope(t), traceId: s.trace_id, spanId: s.span_id },
          signal,
        );
        if (disposed || gen !== detailGen || sessionVersion !== sessionGen)
          return;
        details = value;
        inspector();
      } catch (e) {
        if (!disposed && gen === detailGen) {
          details = { error: reason(e) };
          inspector();
        }
      }
    }
  }
  async function click(e) {
    const b = e.target.closest("button[data-tr]");
    if (!b || !root.contains(b)) return;
    const action = b.dataset.tr,
      t = turns.find((t) => t.turn_id === b.dataset.turn);
    if (action === "session") {
      onNavigate?.(b.dataset.trSession);
      history = [];
      await openSession(
        results.find((r) => r.session_id === b.dataset.trSession),
      );
    } else if (action === "turn") {
      const c = cache.get(t.turn_id);
      onNavigate?.(session.session_id, c?.open ? undefined : t.turn_id);
      if (c?.open) {
        c.open = false;
        if (selected?.turn.turn_id === t.turn_id) {
          ++detailGen;
          selected = null;
          details = null;
        }
        render();
      } else if (c?.steps) {
        c.open = true;
        render();
      } else await loadTurn(t);
    } else if (action === "capture-session" && latestCompleted()) {
      await onCapture?.({...latestCompleted(), scope:"session"},signal);
    } else if (action === "capture" && t?.status === "completed") {
      await onCapture?.(t, signal);
    } else if (action === "session-tags" || action === "turn-tags") {
      const gen = sessionGen;
      onTags?.(t || { session_id: session.session_id }, signal, (value) => {
        if (disposed || gen !== sessionGen) return;
        if (t) {
          const c = cache.get(t.turn_id);
          if (c) c.evalTags = value;
        } else session.evalTags = value;
        render();
      });
    } else if (action === "more-steps") await loadTurn(t, true);
    else if (action === "step") {
      const s = cache
        .get(t.turn_id)
        ?.steps.find((s) => key(s) === b.dataset.step);
      if (s) await select(t, s);
    } else if (action === "child") {
      const c = cache.get(t.turn_id).children[Number(b.dataset.child)];
      history.push({
        session,
        turns,
        nextTurns,
        cache,
        selected,
        details,
        tab,
        mode,
        parentTurn: titleFor(t),
        scroll: $(".tr-execution").scrollTop,
      });
      onNavigate?.(c.child_session_id, c.child_turn_id);
      await openSession(
        {
          session_id: c.child_session_id,
          turn_id: c.child_turn_id,
          name: c.agent_id,
          status: c.phase,
        },
        { session_id: c.child_session_id, turn_id: c.child_turn_id },
      );
      $(".tr-execution").scrollTop = 0;
    } else if (action === "back") {
      const h = history.pop();
      if (h) {
        sessionGen++;
        detailGen++;
        ({ session, turns, nextTurns, cache, selected, details, tab, mode } =
          h);
        pending = false;
        onNavigate?.(session.session_id, h.selected?.turn.turn_id);
        render();
        $(".tr-execution").scrollTop = h.scroll;
        inspector();
      }
    } else if (action === "home") {
      onNavigate?.();
      history = [];
      ++sessionGen;
      ++detailGen;
      session = null;
      turns = [];
      selected = null;
      cache = new Map();
      pending = false;
      render();
      $(".tr-toolbar input").focus();
    } else if (["tree", "waterfall"].includes(action)) {
      mode = action;
      render();
    } else if (["preview", "attributes", "json"].includes(action)) {
      tab = action;
      inspector();
    } else if (action === "more-search") await search(true);
    else if (action === "more-turns") await loadTurns(true);
    else if (action === "refresh") {
      if (session) await openSession(session, selected?.turn);
      else await search();
    } else if (action === "close-detail") {
      ++detailGen;
      selected = null;
      details = null;
      render();
    } else if (action === "call-content" && selected) {
      const gen = ++detailGen,
        { turn, step } = selected;
      b.disabled = true;
      try {
        const payload = await adapter.callContent(
          { ...scope(turn), hash: step.action_hash },
          signal,
        );
        if (!disposed && gen === detailGen) {
          details = payload;
          inspector();
        }
      } catch (err) {
        if (!disposed && gen === detailGen) {
          details = { error: reason(err) };
          inspector();
        }
      }
    } else if (action === "overview") onOverview?.();
  }
  root.addEventListener(
    "toggle",
    (e) => {
      if (e.target.matches?.(".tr-runtime") && root.contains(e.target)) {
        const c = cache.get(e.target.dataset.turn);
        if (c) c.runtimeOpen = e.target.open;
      }
    },
    { signal, capture: true },
  );
  root.addEventListener("click", click, { signal });
  $(".tr-toolbar input").addEventListener(
    "input",
    () => {
      clearTimeout(timer);
      searchText = query();
      searchGen++;
      timer = setTimeout(() => search(), 250);
    },
    { signal },
  );
  layout();
  if (initialRun) openSession(initialRun, initialRun);
  if (adapter.search) search();
  else $(".tr-toolbar").hidden = true;
  return {
    refresh: () => (session ? openSession(session) : search()),
    dispose() {
      disposed = true;
      searchGen++;
      sessionGen++;
      detailGen++;
      clearTimeout(timer);
      lifetime.abort();
      root.replaceChildren();
      root.classList.remove("ow-session-tracing");
      delete root.dataset.traceView;
      delete root.dataset.inspect;
    },
  };
}
