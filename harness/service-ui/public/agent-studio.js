import { captureEvalCase } from "./evals.js";
import { esc } from "./observability-data.js";
import { guardrailPath, guardrailRows } from "./guardrail-view.js";

const id = encodeURIComponent,
  uuid = () => crypto.randomUUID();
const sections = [
  "General",
  "Tools",
  "Guardrails",
  "Compaction",
  "Skills",
  "Memory",
];
const btn = (title, action, primary = false) =>
  `<button type="button" class="button ${primary ? "ma-primary" : ""}" data-action="managed-${action}">${esc(title)}</button>`;
const sample =
  "Please rotate ghp_" + "Sample0123456789abcdefghijklmnopqrstuvwxyz.";
const active = new Map();
let pendingSave = Promise.resolve();
export const settleStudioEdits = () => pendingSave;
export function resetStudio() {
  active.clear();
}
function messageText(message) {
  if (typeof message.content === "string") return message.content;
  return (message.content || [])
    .map((part) => part.text || part.input_text || part.output_text || "")
    .join("\n");
}
export function toolDetails(events, turn, findings = []) {
  const calls = new Map();
  for (const e of events) {
    if (
      e.turn_id !== turn ||
      !["tool_started", "tool_finished"].includes(e.type)
    )
      continue;
    const d = e.data;
    if (!d.call_id) continue;
    const call = calls.get(d.call_id) || { id: d.call_id };
    Object.assign(call, { name: d.name || call.name });
    if (e.type === "tool_started") call.input = d.arguments;
    else {
      call.result = d.result;
      call.done = true;
      call.executed = d.executed;
    }
    calls.set(d.call_id, call);
  }
  return (
    [...calls.values()]
      .map(
        (c) =>
          `<details class="studio-call"><summary>${esc(c.name || "Tool")}${findings.some((f) => f.call_id === c.id && f.hit) ? " · Guardrail hit" : ""} · ${c.done ? (c.executed === false ? "Skipped" : "Finished") : "Started"}</summary><small>Call ID</small>${textBlock(c.id)}<small>Arguments</small>${textBlock(typeof c.input === "string" ? c.input : JSON.stringify(c.input ?? {}, null, 2))}${c.done ? "<small>Result</small>" + textBlock(typeof c.result === "string" ? c.result : JSON.stringify(c.result, null, 2)) : ""}</details>`,
      )
      .join("") || "<p>No tool calls in this turn.</p>"
  );
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const route = (agent) => "#agents/" + id(agent.id);
const safeMessage = (e) =>
  e.status === 409
    ? "This draft changed elsewhere. Reload before editing again."
    : e.message;
const textBlock = (text) => `<pre class="studio-text">${esc(text)}</pre>`;
const formSelect = (label, control, items, current) =>
  `<label class="field">${esc(label)}<select id="${control}"><option value="">Choose a profile</option>${items.map((x) => `<option value="${esc(x)}" ${x === current ? "selected" : ""}>${esc(x)}</option>`).join("")}</select></label>`;

export async function agentStudio(agent, tab, query, ui) {
  const path = "/v1/managed-agents/" + id(agent.id),
    base = route(agent);
  const options = ui.canEdit
    ? await ui.api("/v1/studio/options?agent=" + id(agent.id))
    : { models: [], tools: [] };
  const draft = agent.draft;
  const published =
    query.get("version") || agent.production || agent.versions[0]?.release;
  const release =
    (!draft || query.has("version")) && published
      ? await ui.api("/v1/releases/" + id(published).replaceAll("%40", "@"))
      : null;
  const editable = ui.canEdit && !release,
    latest = release?.definition || draft?.definition;
  const profiles = ui.profiles.filter((x) => x.activated).map((x) => x.id);
  const def = structuredClone(
    latest || {
      id: agent.id + "@draft",
      instructions: "",
      tools: [],
      modelProfile: null,
      runtimeProfiles: profiles.slice(0, 1),
      defaultRuntimeProfile: profiles[0] || null,
      allowedPrincipals: agent.appPrincipal
        ? [agent.appPrincipal]
        : [ui.principal],
    },
  );
  let revision = draft?.revision ?? null,
    name = agent.name,
    section = sections.includes(query.get("section"))
      ? query.get("section")
      : "General";
  const instance = uuid(),
    token = () => document.querySelector(`[data-studio="${instance}"]`);
  const scope = ui.principal + ":" + agent.id;
  const state = active.get(scope) || {};
  active.set(scope, state);
  const storageKey = "ow-studio-chat:" + scope;
  if (!state.chat) {
    try {
      state.chat = JSON.parse(sessionStorage.getItem(storageKey));
    } catch {}
  }
  function remember() {
    if (state.chat)
      sessionStorage.setItem(
        storageKey,
        JSON.stringify({
          sid: state.chat.sid,
          release: state.chat.release,
          revision: state.chat.revision,
          key: state.chat.key,
          model: state.chat.model,
        }),
      );
    else sessionStorage.removeItem(storageKey);
  }
  const note = (m) => {
    const el = token()?.querySelector(".studio-status");
    if (el) el.textContent = m;
  };
  const post = (url, body, key = uuid()) => ui.api(url, "POST", body, key);
  const saveBody = () => ({
    action: "saveDraft",
    name,
    label: draft?.label || "Version 1",
    definition: def,
    pins: draft?.pins || [],
    base: draft?.base || null,
  });
  let last = JSON.stringify(saveBody()),
    saving = Promise.resolve(),
    timer;
  async function flush(force = false) {
    clearTimeout(timer);
    timer = null;
    const work = async () => {
      const serialized = JSON.stringify(saveBody());
      if (!editable || (serialized === last && (!force || revision))) return;
      const r = await post(path, {
        ...JSON.parse(serialized),
        expectedRevision: revision,
      });
      revision = r.revision;
      last = serialized;
      note("Draft saved");
    };
    saving = saving.then(work, work);
    pendingSave = saving.catch(() => {});
    return saving;
  }
  const controls = sections
    .map((s) => btn(s, "section-" + s, s === section))
    .join("");
  function configuration() {
    let body = "";
    if (section === "General")
      body =
        ui.field("Agent name", "studio-name", name) +
        ui.field(
          "System instructions",
          "studio-instructions",
          def.instructions,
          "textarea",
        ) +
        formSelect(
          "Registered model profile",
          "studio-model",
          options.models,
          def.modelProfile,
        ) +
        formSelect(
          "Execution profile",
          "studio-profile",
          profiles,
          def.defaultRuntimeProfile || def.runtimeProfiles[0],
        );
    if (section === "Tools")
      body =
        Object.entries(Object.groupBy(options.tools, (t) => t.group))
          .map(
            ([group, tools]) =>
              `<fieldset><legend>${esc(group)}</legend>${tools.map((t) => `<label class="studio-check"><input type="checkbox" data-tool="${esc(t.id)}" ${def.tools.includes(t.id) ? "checked" : ""}> ${esc(t.id)} <small>${esc(t.tool)}</small></label>`).join("")}</fieldset>`,
          )
          .join("") || "No tools installed.";
    if (section === "Guardrails")
      body = `<label class="studio-check"><input type="checkbox" id="studio-redact" ${def.redactKnownSecrets ? "checked" : ""}> <strong>Redact known secrets</strong></label><p>Incoming user messages · Replace matches with <code>[SECRET REDACTED]</code> before inference.</p><label class="field">Synthetic sample<textarea id="studio-sample">${esc(sample)}</textarea></label>${btn("Test rule", "test")} ${btn("Try this sample", "sample-chat")}<div id="studio-preview" role="status"></div>`;
    if (section === "Skills")
      body = `<a href="${base}/assets">Manage versioned documents and skills</a>`;
    if (section === "Memory")
      body = "This installation uses the runtime’s configured memory policy.";
    if (section === "Compaction")
      body =
        "Test sessions inherit compaction settings from the service configuration.";
    return `<div class="ma-tabs studio-tabs">${controls}</div><section class="ma-panel ma-body"><h2>${esc(section)}</h2><fieldset class="studio-fields" ${editable ? "" : "disabled"}>${body}</fieldset>${editable ? btn("Save draft", "save") : "Published version"}</section>`;
  }
  function chat() {
    return `<div class="studio-grid"><section class="ma-panel ma-body"><h2>Try agent</h2><p>Model profile · <strong>${esc(def.modelProfile || "Choose a profile in Configure")}</strong></p><div id="studio-messages"></div><label class="field">Message<textarea id="studio-message"></textarea></label>${ui.canRun ? btn("Send", "send", true) : ""} ${btn("Close test chat", "close-chat")}<div id="studio-session"></div></section><aside class="ma-panel ma-body"><h2>Turn details</h2><div id="studio-tools"></div><div id="studio-findings"></div></aside></div>`;
  }
  const captureLifetime = new AbortController();
  let stream,
    refreshing = false,
    refreshAgain = false;
  async function refresh() {
    const root = token(),
      c = state.chat;
    if (!root || !c?.sid || tab !== "try") return;
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    try {
      const snap = await ui.api("/v1/sessions/" + id(c.sid));
      if (!token() || state.chat !== c) return;
      const events = c.events || [],
        turns = [
          ...new Set(
            [...events.map((e) => e.turn_id), snap.turn?.id, c.lastTurn].filter(
              Boolean,
            ),
          ),
        ];
      const turn = c.selected || c.lastTurn || snap.turn?.id || turns.at(-1);
      const fragment = events
        .filter(
          (e) =>
            e.turn_id === snap.turn?.id &&
            e.type === "assistant_delta" &&
            e.data?.attempt_id ===
              events.findLast(
                (x) =>
                  x.turn_id === snap.turn?.id &&
                  x.type === "model_attempt_started",
              )?.data?.attempt_id,
        )
        .map((e) => e.data.text)
        .join("");
      root.querySelector("#studio-messages").innerHTML =
        (snap.messages || [])
          .map(
            (m, index, all) =>
              `<article><strong>${esc(m.role || m.type || "Message")}</strong>${textBlock(messageText(m))}${ui.canRun && index === all.length - 1 && m.role === "assistant" && snap.turn?.status === "completed" ? btn("Save as test case", "capture:" + snap.turn.id) : ""}</article>`,
          )
          .join("") +
        (["running", "accepted"].includes(snap.turn?.status) && fragment
          ? textBlock(fragment)
          : "");
      const actual = snap.session.model_selection;
      const pending = snap.interactions?.length
        ? `<p><a href="#sessions/${id(c.sid)}">Review pending tool request</a></p>`
        : "";
      root.querySelector("#studio-session").innerHTML =
        `<p>${esc(actual?.model || c.model)} · ${esc(snap.turn?.status || "Ready")} · <a href="#sessions/${id(c.sid)}">Open session</a></p>` +
        pending +
        (c.revision !== (release?.id || revision)
          ? "<p>The draft changed. Close this chat to test the new revision.</p>"
          : "");
      const findings = turn
        ? (
            await ui.api(
              guardrailPath({ session_id: c.sid, turn_id: turn, limit: 50 }),
            )
          ).findings
        : [];
      if (!token() || state.chat !== c) return;
      root.querySelector("#studio-tools").innerHTML =
        `<label class="field">Turn<select id="studio-turn">${turns.map((t, i) => `<option value="${esc(t)}" ${t === turn ? "selected" : ""}>Turn ${i + 1}</option>`).join("")}</select></label>` +
        toolDetails(events, turn, findings);
      root.querySelector("#studio-turn").onchange = (e) => {
        c.selected = e.target.value;
        refresh().catch((e) => note(safeMessage(e)));
      };
      if (turn) {
        if (token() && state.chat === c)
          root.querySelector("#studio-findings").innerHTML =
            `<h3>Guardrail findings</h3>${findings.length ? guardrailRows(findings) : "<p>No matched rules.</p>"}<a href="#observability/${id(c.sid)}/${id(turn)}">Open full trace</a>`;
      }
    } finally {
      refreshing = false;
      if (refreshAgain) {
        refreshAgain = false;
        queueMicrotask(() => refresh().catch((e) => note(safeMessage(e))));
      }
    }
  }
  function connect() {
    const c = state.chat;
    if (!c?.sid || !token() || tab !== "try") return;
    stream?.close();
    c.events = [];
    stream = new EventSource(
      "/api/v1/sessions/" + id(c.sid) + "/events?after=0",
    );
    let scheduled;
    stream.addEventListener("progress", (m) => {
      const e = JSON.parse(m.data);
      if (!c.events.some((old) => old.event_id === e.event_id))
        c.events.push(e);
      if (c.events.length > 500) c.events.shift();
      if (!scheduled)
        scheduled = setTimeout(() => {
          scheduled = null;
          refresh().catch((e) => note(safeMessage(e)));
        }, 120);
    });
    refresh().catch((e) => note(safeMessage(e)));
  }
  async function session() {
    let c = state.chat;
    if (!c) {
      if (!def.modelProfile)
        throw Error("Select a registered model in General first.");
      if (!release && (!def.instructions.trim() || !def.tools.length))
        throw Error("Save instructions and select at least one tool first.");
      const snap = release
        ? { release: release.id, revision: release.id }
        : await post(path, { action: "prepareTrial", draftRevision: revision });
      c = {
        revision: snap.revision,
        release: snap.release,
        model: def.modelProfile,
        key: uuid(),
      };
      state.chat = c;
      remember();
    }
    if (!c.sid) {
      const a = await post(
        "/v1/sessions",
        {
          agent: c.release,
          name: agent.name + " · test",
          project: "agent-studio",
        },
        c.key,
      );
      let op = a.operation;
      for (let i = 0; op.status !== "complete" && i < 180; i++) {
        if (op.status === "failed") {
          delete state.chat;
          remember();
          throw Error(op.error || "Provisioning failed.");
        }
        note("Starting test workspace…");
        await wait(1000);
        op = await ui.api("/v1/operations/" + id(op.id));
      }
      if (op.status !== "complete")
        throw Error("Workspace is still provisioning. Retry to reconnect.");
      c.sid = op.sessionId;
      remember();
      connect();
    }
    return c;
  }
  async function handle(action) {
    if (action.startsWith("section-")) {
      await flush();
      location.hash =
        base +
        "/configure?" +
        new URLSearchParams({
          ...Object.fromEntries(query),
          section: action.slice(8),
        });
      return;
    }
    if (action.startsWith("capture:") && ui.canRun && state.chat?.sid) {
      return captureEvalCase(
        token(),
        ui.api,
        { session_id: state.chat.sid, turn_id: action.slice(8) },
        captureLifetime.signal,
      );
    }
    if (action === "save") {
      await flush(true);
      return;
    }
    if (action === "test") {
      const result = await post("/v1/studio/test-secrets", {
        text: document.getElementById("studio-sample").value,
      });
      if (token())
        document.getElementById("studio-preview").innerHTML =
          `<h3>What the model will receive</h3>` +
          textBlock(result.text) +
          `<small>${result.findings.reduce((n, f) => n + f.matchCount, 0)} ${result.findings.reduce((n, f) => n + f.matchCount, 0) === 1 ? "match" : "matches"} · runtime preview</small>`;
      return;
    }
    if (action === "sample-chat") {
      if (!def.redactKnownSecrets) throw Error("Enable the rule first.");
      await flush(true);
      if (state.chat && state.chat.revision !== revision)
        throw Error(
          "Close the previous test chat in Try agent before testing a changed draft.",
        );
      state.sample = document.getElementById("studio-sample").value;
      location.hash = base + "/try";
      return;
    }
    if (action === "send") {
      if (state.busy) return;
      const box = document.getElementById("studio-message"),
        msg = box.value.trim();
      if (!msg) throw Error("Enter a message.");
      state.busy = true;
      try {
        const c = await session();
        const pending =
          state.send?.sid === c.sid && state.send.msg === msg
            ? state.send
            : { sid: c.sid, msg, key: uuid() };
        state.send = pending;
        const r = await post(
          "/v1/sessions/" + id(c.sid) + "/turns",
          { text: msg },
          pending.key,
        );
        delete state.send;
        c.lastTurn = r.runId;
        c.selected = null;
        box.value = "";
        note("Message accepted");
        await refresh();
      } finally {
        state.busy = false;
      }
      return;
    }
    if (action === "close-chat") {
      if (state.busy) throw Error("Wait for the current request.");
      const c = state.chat;
      if (c && !c.sid) await session();
      if (c?.sid) await post("/v1/sessions/" + id(c.sid) + "/close", {});
      delete state.chat;
      delete state.send;
      remember();
      stream?.close();
      await ui.render();
    }
  }
  function mount() {
    const root = token();
    if (!root) return;
    if (tab === "try") {
      if (state.sample) {
        root.querySelector("#studio-message").value = state.sample;
        delete state.sample;
      }
      connect();
    } else if (editable) {
      root.oninput = (e) => {
        const el = e.target;
        if (el.id === "studio-name") name = el.value;
        else if (el.id === "studio-instructions") def.instructions = el.value;
        else if (el.id === "studio-model") {
          def.modelProfile = el.value || null;
          if (el.value) def.defaultModel = null;
        } else if (el.id === "studio-profile") {
          def.runtimeProfiles = el.value ? [el.value] : [];
          def.defaultRuntimeProfile = el.value || null;
        } else if (el.id === "studio-redact")
          def.redactKnownSecrets = el.checked;
        else if (el.dataset.tool)
          def.tools = [...root.querySelectorAll("[data-tool]:checked")].map(
            (t) => t.dataset.tool,
          );
        else return;
        clearTimeout(timer);
        timer = setTimeout(
          () => flush().catch((e) => note(safeMessage(e))),
          350,
        );
      };
    }
  }
  return {
    html: `<div data-studio="${instance}">${tab === "try" ? chat() : configuration()}<p class="studio-status" role="status"></p></div>`,
    handle,
    mount,
    dispose() {
      captureLifetime.abort();
      stream?.close();
      if (timer) flush().catch((e) => ui.toast(safeMessage(e)));
    },
  };
}
