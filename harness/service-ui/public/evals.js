import { esc } from "./observability-data.js";

import { datasetHref, evalEndpoint as endpoint, evalTabs, jobHref, mountEvalList, runStatus } from "./eval-lists.js";
import { evalOutcome as outcome, evalSelectionLink, mountEvalSelection } from "./eval-selection.js";
import { bindReplayForm, mountReplays, replayForm } from "./eval-replay.js";
import { mountSchedules } from "./eval-schedule.js";
const id = encodeURIComponent;
const traceLink = ({ session_id, turn_id }) =>
  `#observability/${id(session_id)}/${id(turn_id)}`;
const count = (n, item) => `${n} ${item}${n === 1 ? "" : "s"}`;
const date = (ms) => new Date(ms).toLocaleString(undefined, {
  dateStyle: "medium", timeStyle: "short",
});
const pathFor = (dataset) => `${endpoint}/datasets/${id(dataset)}`;
const textBlock = (text) => text == null
  ? '<p class="ev-muted">Unavailable for capture.</p>'
  : `<pre>${esc(text)}</pre>`;
const checkLabel = ({ comparison }) => comparison === "equals" ? "Exact match" : "Contains text";
const fixtureEditor = () => `<details class="ev-disclosure ev-fixture-editor">
  <summary>Replay workspace files</summary>
  <p class="ev-muted">Add small UTF-8 files to restore in each sandbox. Paths are relative to its workspace.</p>
  <div data-fixture-rows></div><button class="button" type="button" data-add-fixture>Add file</button>
</details>`;

function bindFixtureEditor(form, original = []) {
  const rows = form.querySelector("[data-fixture-rows]");
  const add = form.querySelector("[data-add-fixture]");
  function update() { add.disabled = rows.children.length >= 16; }
  function append({ path = "", text = "" } = {}) {
    const row = document.createElement("div");
    row.className = "ev-fixture-file";
    row.innerHTML = `<label>File path<input maxlength="200" data-path placeholder="fixtures/input.txt" required></label>
      <label>File contents<textarea data-text rows="3" maxlength="16384"></textarea></label>
      <button class="button" type="button" data-remove-fixture>Remove file</button>`;
    row.querySelector("[data-path]").value = path;
    row.querySelector("[data-text]").value = text;
    rows.append(row);
    update();
    return row;
  }
  original.forEach(append);
  add.addEventListener("click", () => append().querySelector("[data-path]").focus());
  rows.addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-fixture]");
    if (button) { button.closest(".ev-fixture-file").remove(); update(); }
  });
  return () => [...rows.children].map((row) => ({
    path: row.querySelector("[data-path]").value.trim(), text: row.querySelector("[data-text]").value,
  }));
}

function errorText(error) {
  if (error?.status === 403) return "Your role does not have access to this evaluation.";
  if (error?.status === 404) return "This evaluation is unavailable. Check that cluster observability is enabled and that you have access.";
  if (error?.status === 400) return "Check the case details. Capture requires a completed turn and a valid expectation.";
  if (error?.status === 409) return "The request conflicts with a saved change. Refresh and try again.";
  return "Couldn’t complete the request. Try again.";
}

export async function captureEvalCase(root, api, turn, signal, batch) {
  if (root.querySelector(".ev-dialog")) return;
  const whole = turn.scope === "session";
  const dialog = document.createElement("dialog");
  dialog.className = "ev-dialog";
  dialog.setAttribute("aria-labelledby", "ev-capture-title");
  dialog.innerHTML = `
    <header class="ev-dialog-header">
      <div><h2 id="ev-capture-title">${whole ? "Save session as test case" : "Add to dataset"}</h2><p>${whole ? "Pin the conversation and tool receipts through Turn " + esc(turn.turn_number) + ". Later messages won’t change this case." : "Save the final response and an expectation to check."}</p></div>
      <button class="ev-close" type="button" aria-label="Close">×</button>
    </header>
    <div class="ev-dialog-body"><p class="ev-muted" role="status">Loading evidence…</p></div>`;
  root.append(dialog);
  const cancel = () => dialog.close();
  const remove = () => {
    signal.removeEventListener("abort", cancel);
    dialog.remove();
  };
  signal.addEventListener("abort", cancel, { once: true });
  dialog.addEventListener("close", remove, { once: true });
  dialog.querySelector(".ev-close").addEventListener("click", cancel);
  dialog.showModal();
  const body = dialog.querySelector(".ev-dialog-body");
  try {
    const { session_id, turn_id } = turn;
    const preview = `${endpoint}/evidence/${id(session_id)}/${id(turn_id)}${batch ? "?batch_id=" + id(batch.id) : ""}`;
    const evidence = await api(preview, "GET", undefined, undefined, signal);
    if (!dialog.open || signal.aborted) return;
    body.innerHTML = `
      <form class="ev-capture">
        <label>Dataset<input name="dataset" list="ev-dataset-names" maxlength="100" placeholder="Choose or name a dataset" required></label>
        <datalist id="ev-dataset-names"></datalist>
        <label>${whole ? "Expected text for the final-answer check" : "Expected response"}<textarea name="expected" rows="3" maxlength="4000" placeholder="Enter the text the response should include" required></textarea></label>
        <details class="ev-disclosure">
          <summary>${evidence.output == null ? "Evidence unavailable" : "Review captured evidence"}</summary>
          <h3>Final response</h3>
          ${textBlock(evidence.output)}
          ${whole || evidence.input == null ? "" : `<label class="ev-check"><input type="checkbox" name="include_input"> Include request in the saved case</label>
            <details class="ev-input-preview"><summary>Preview request</summary>${textBlock(evidence.input)}</details>`}
        </details>
        <details class="ev-disclosure">
          <summary>Case settings</summary>
          <label>Case name<input name="name" maxlength="100" placeholder="${esc(evidence.name || "Agent response")}"></label>
          <label>Text comparison<select name="comparison"><option value="contains">Contains expected text</option><option value="equals">Matches expected text exactly</option></select></label>
        </details>
        ${whole ? '<label class="ev-check"><input type="checkbox" name="consent" required> Include user requests, assistant replies, and tool arguments and results in this dataset.</label>' : fixtureEditor()}
        ${evidence.output == null ? '<p class="ev-muted">The evaluator will record an error for this case because the final response is unavailable.</p>' : ""}
        <p class="ev-error" role="alert"></p>
        <footer class="ev-actions">
          <button class="button" type="button" data-ev-cancel>Cancel</button>
          <button class="button primary" type="submit">Save case</button>
        </footer>
      </form>`;
    const form = body.querySelector("form");
    const workspaceFiles = whole ? () => [] : bindFixtureEditor(form);
    if (batch?.evaluator.check) {
      form.elements.expected.value = batch.evaluator.check.expected;
      form.elements.comparison.value = batch.evaluator.check.comparison;
    }
    form.querySelector("[data-ev-cancel]").addEventListener("click", cancel);
    const datasetInput = form.elements.dataset;
    const suggestions = form.querySelector("datalist");
    let lookupTimer, lookupRequest;
    function lookup() {
      lookupRequest?.abort();
      const request = new AbortController();
      lookupRequest = request;
      const params = new URLSearchParams({ owner: evidence.owner, limit: "12" });
      if (datasetInput.value.trim()) params.set("q", datasetInput.value.trim());
      api(`${endpoint}/datasets?${params}`, "GET", undefined, undefined, request.signal)
        .then(({ datasets }) => {
          if (request.signal.aborted || !dialog.open) return;
          suggestions.replaceChildren(...datasets.map(({ name }) => new Option(name, name)));
        })
        .catch(() => {
          if (!request.signal.aborted) suggestions.replaceChildren();
        });
    }
    datasetInput.addEventListener("input", () => {
      lookupRequest?.abort();
      clearTimeout(lookupTimer);
      lookupTimer = setTimeout(lookup, 200);
    });
    dialog.addEventListener("close", () => {
      lookupRequest?.abort();
      clearTimeout(lookupTimer);
    }, { once: true });
    datasetInput.focus();
    lookup();
    let previous;
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const submit = form.querySelector("[type=submit]");
      if (submit.disabled) return;
      const data = new FormData(form);
      const fixture = workspaceFiles();
      const payload = {
        dataset: data.get("dataset").trim(),
        name: data.get("name").trim() || null,
        turn: { session_id, turn_id },
        include_input: whole || data.has("include_input"),
        ...(whole ? {session_snapshot:true} : {}),
        check: { expected: data.get("expected"), comparison: data.get("comparison") },
        ...(batch ? { batch_id: batch.id } : {}),
        ...(fixture.length ? { workspace_fixture: fixture } : {}),
      };
      const snapshot = JSON.stringify(payload);
      if (previous?.snapshot !== snapshot) previous = { snapshot, key: crypto.randomUUID() };
      const error = form.querySelector(".ev-error");
      error.textContent = "";
      submit.disabled = true;
      submit.textContent = "Saving…";
      try {
        const saved = await api(`${endpoint}/cases`, "POST", payload, previous.key, signal);
        if (!dialog.open || signal.aborted) return;
        dialog.close();
        location.hash = datasetHref(saved.dataset_id);
      } catch (failure) {
        if (!signal.aborted) error.textContent = errorText(failure);
      } finally {
        submit.disabled = false;
        submit.textContent = "Save case";
      }
    });
  } catch (error) {
    if (!signal.aborted && dialog.open) {
      body.innerHTML = `<p class="ev-error" role="alert">${esc(errorText(error))}</p>`;
    }
  }
}

const pill = (kind, name) => `<span class="ev-pill ev-${kind}"><i></i>${esc(name)}</span>`;
const sessionCases = dataset => dataset.cases.filter(entry => entry.turn.scope === "session");
const caseName = (entry) => esc(entry.turn.name || "Agent response");
function renderIndex(root, view, canRun) {
  root.innerHTML = `
    <header class="ev-heading">
      <div><h1>Evals</h1><p>Evaluate captured agent responses.</p></div>
      <a class="button" href="${canRun ? evalSelectionLink() : "#observability"}">${canRun ? "Evaluate tagged turns" : "Open tracing"}</a>
    </header>
    ${evalTabs(view)}
    <section class="ev-section" data-eval-list></section>`;
}

function renderDataset(root, dataset, canRun, view) {
  root.innerHTML = `
    <nav class="ev-breadcrumb" aria-label="Evaluation breadcrumb"><a href="#evals">Evals</a><span aria-hidden="true">/</span><span>${esc(dataset.name)}</span></nav>
    <header class="ev-heading">
      <div><h1>${esc(dataset.name)}</h1><p>${count(dataset.cases.length, "case")} · Version ${dataset.version}</p></div>
      ${canRun && dataset.cases.length ? `<div class="ev-actions"><a class="button" href="#evals/schedules?${new URLSearchParams({dataset:dataset.id,version:dataset.version})}">Schedule</a>
        <button class="button primary" type="button" data-ev-run>${sessionCases(dataset).length ? "Check final-answer text" : "Run eval"}</button></div>` : ""}
    </header>
    <p class="ev-error ev-run-error" role="alert"></p>
    ${canRun && sessionCases(dataset).length ? `<section class="ev-section" data-session-rubric><h2>Evaluate a session</h2><form class="ev-capture">
      <label>Saved session<select name="case">${sessionCases(dataset).map(e => `<option value="${esc(e.id)}">${caseName(e)}</option>`).join("")}</select></label>
      <label>Judge model<select name="profile" required></select></label>
      <label>Rubric<textarea name="instructions" rows="4" maxlength="4000" placeholder="Enter one criterion per line, up to eight. The judge checks each against the saved conversation and tool results." required></textarea></label>
      <fieldset class="ev-receipt-fields">
        <legend>Required tool receipt</legend>
        <label class="ev-check"><input type="checkbox" name="requireReceipt"> Require a matching tool result for this run to pass</label>
        <div class="ev-capture" data-receipt-fields hidden>
          <label>Receipt criterion<input name="receiptLabel" maxlength="200" placeholder="Rollback drill completed"></label>
          <label>Tool name<input name="receiptTool" maxlength="128" placeholder="read_file"></label>
          <label>Match tool arguments <small>Optional JSON object</small><input name="receiptArguments" maxlength="1000" placeholder='{"path":"drill-receipt.md"}'></label>
          <div class="ev-receipt-value">
            <label>Result field <small>JSON pointer</small><input name="receiptPointer" maxlength="200" placeholder="/completed"></label>
            <label>Expected JSON value<input name="receiptEquals" maxlength="1000" placeholder="true"></label>
          </div>
        </div>
      </fieldset>
      <div class="ev-actions"><span role="alert" class="ev-error"></span><button class="button primary" disabled>Run session rubric</button></div>
      </form></section>` : ""}
    ${canRun && dataset.cases.length && !sessionCases(dataset).length ? replayForm() : ""}
    ${evalTabs(view, dataset.id)}
    ${view === "runs" ? '<section class="ev-section" data-eval-list></section>' : `<section class="ev-section" aria-labelledby="ev-cases">
      <div class="ev-section-head"><h2 id="ev-cases">Cases</h2><a href="#observability">Add from trace ↗</a></div>
      <form class="ev-versions"><label>Dataset version <input type="number" name="version" min="1" max="${dataset.latest_version}" value="${dataset.version}" required></label>
        <button class="button" type="submit">View version</button>
        ${dataset.version === dataset.latest_version ? "" : `<a href="${datasetHref(dataset.id)}">Back to latest version</a>`}</form>
      <div class="ev-list">
        ${dataset.cases.map((entry) => `
          <details class="ev-case" data-case="${esc(entry.id)}">
            <summary><span>${caseName(entry)}</span><small>${entry.turn.scope === "session" ? "Session snapshot" : checkLabel(entry.check)}</small></summary>
            <div class="ev-case-detail"><div data-ev-evidence><p class="ev-muted" role="status">Loading captured evidence…</p></div></div>
          </details>`).join("")}
      </div>
    </section>`}`;
}

function renderCase(target, item, editable) {
  const fixture = item.evidence.workspace_fixture || [];
  target.innerHTML = `
    <dl><dt>Check</dt><dd>${checkLabel(item.check)}</dd>
        <dt>Expected</dt><dd>${textBlock(item.check.expected)}</dd>
        <dt>Captured response</dt><dd>${textBlock(item.evidence.output)}</dd>
        ${item.evidence.input == null ? "" : `<dt>Captured request</dt><dd>${textBlock(item.evidence.input)}</dd>`}</dl>
    ${item.evidence.session ? `<details class="ev-disclosure"><summary>Session snapshot · ${count(item.evidence.session.turns.length, "turn")}</summary>${textBlock(JSON.stringify(item.evidence.session.turns, null, 2))}</details>` : ""}
    <a href="${traceLink(item.turn)}">Open source ${item.evidence.session ? "session" : "turn"} ↗</a>
    ${item.turn.batch_id ? `<a href="${jobHref(null, item.turn.batch_id)}">Open source evaluation ↗</a>` : ""}
    ${fixture.length ? `<details class="ev-disclosure ev-case-edit"><summary>Workspace fixture · ${fixture.length} ${fixture.length === 1 ? "file" : "files"}</summary>
      <dl>${fixture.map(({ path, text }) => `<dt><code>${esc(path)}</code></dt><dd>${textBlock(text)}</dd>`).join("")}</dl></details>` : ""}
    ${editable ? `<details class="ev-disclosure ev-case-edit"><summary>Edit or archive case</summary>
      <form class="ev-capture">
        <label>Case name<input name="name" maxlength="100" value="${esc(item.turn.name)}" required></label>
        <label>${whole ? "Expected text for the final-answer check" : "Expected response"}<textarea name="expected" rows="3" maxlength="4000" required></textarea></label>
        <label>Text comparison<select name="comparison"><option value="contains">Contains text</option><option value="equals">Exact match</option></select></label>
        ${fixtureEditor()}
        <p class="ev-error" role="alert"></p>
        <footer class="ev-actions"><button class="button" type="submit" value="archive" formnovalidate>Archive case</button>
          <button class="button primary" type="submit">Save revision</button></footer>
      </form></details>` : ""}`;
}

const criterionOutcome = (criterion) => criterion.outcome || (criterion.passed ? "pass" : "fail");

function renderSessionRubric(root, dataset, job, { turn, result, criteria = [] }) {
  const counts = { pass: 0, fail: 0, insufficient_evidence: 0 };
  for (const criterion of criteria) counts[criterionOutcome(criterion)] += 1;
  const [status, label] = result.status === "error" ? ["error", "Evaluator error"]
    : counts.fail > 0 ? ["failed", "Failed"]
      : counts.insufficient_evidence > 0 ? ["needs-evidence", "Needs evidence"]
        : outcome(result);
  const summary = [
    [counts.pass, "passed"], [counts.fail, "failed"], [counts.insufficient_evidence, "needs evidence"],
  ].filter(([number]) => number).map(([number, label]) => number + " " + label).join(" · ");
  const receipt = job.evaluator.required_receipt;
  const rubric = job.evaluator.judge.instructions;

  root.innerHTML = `<nav class="ev-breadcrumb" aria-label="Evaluation breadcrumb">
    <a href="#evals">Evals</a> / <a href="${datasetHref(dataset.id)}">${esc(dataset.name)}</a> / Run
  </nav>
  <header class="ev-heading"><div><h1>${esc(turn.name || dataset.name)}</h1>
    <p>Session evaluation · ${esc(date(job.created_ms))}</p></div>${pill(status, label)}
  </header>
  <section class="ev-section ev-session-verdict"><div class="ev-section-head"><h2>Rubric results</h2>
    <span class="ev-muted">${esc(job.resolved_model)}</span></div>
    <p class="ev-session-reason"><strong>${esc(result.status === "error" ? result.explanation : summary || result.explanation)}</strong></p>
    ${criteria.map((criterion) => {
      const outcome = criterionOutcome(criterion);
      const [tone, label] = outcome === "pass" ? ["passed", "Pass"]
        : outcome === "fail" ? ["failed", "Fail"] : ["needs-evidence", "Needs evidence"];
      return `<div class="ev-rubric-criterion">${pill(tone, label)}
        <div><strong>${esc(criterion.criterion)}</strong>
          ${criterion.required_receipt ? '<span class="ev-receipt-label">Required tool receipt</span>' : ""}
          <p>${esc(criterion.reason)}</p>
          ${criterion.evidence?.length ? `<details class="ev-rubric-evidence" data-refs="${esc(criterion.evidence.join(" "))}">
            <summary>View evidence</summary><div data-ev-citations></div></details>` : ""}
        </div></div>`;
    }).join("")}
  </section>
  <section class="ev-section"><div class="ev-section-head"><h2>Saved session</h2><a href="${traceLink(turn)}">Open trace ↗</a></div>
    <p>Dataset v${esc(job.dataset_version)} · ${count(turn.turn_count, "turn")} · ${esc(turn.tool_calls)} completed tool calls</p>
    <details class="ev-disclosure"><summary>Final assistant reply</summary><div data-session-answer></div></details>
    <details class="ev-disclosure"><summary>Grading inputs</summary>
      <div class="ev-citation">
        <strong>Rubric used for this run</strong>
        ${textBlock(rubric)}
        ${receipt ? `<strong>Required tool receipt</strong>
          <p>${esc(receipt.label)}</p>
          ${textBlock(JSON.stringify({
            tool: receipt.tool,
            ...(receipt.arguments ? { arguments: receipt.arguments } : {}),
            resultField: receipt.pointer,
            expected: receipt.equals,
          }, null, 2))}` : ""}
      </div>
    </details>
  </section>`;
}

function showEvidenceReference(reference, session, source) {
  const [, turnNumber, kind, eventNumber] = /^t(\d+)\.(reply|request|tool)(?:\.(\d+))?$/.exec(reference) || [];
  const turn = session?.turns?.[Number(turnNumber) - 1];
  if (!turn) return "";
  const trace = traceLink({ session_id: source.session_id, turn_id: turn.turn_id });
  let label, text;
  if (kind === "tool") {
    const event = turn.tool_events?.[Number(eventNumber) - 1];
    if (!event) return "";
    const result = event.receipt?.result;
    const item = result?.content?.length === 1 && result.content[0].type === "text" ? result.content[0].text : result;
    const data = event.event === "tool_started" ? event.receipt?.arguments : (result?.structuredContent ?? item);
    label = (event.receipt?.name || "Tool") + (event.event === "tool_started" ? " arguments" : " result");
    if (typeof data === "string") {
      text = data;
      try {
        text = JSON.stringify(JSON.parse(data), null, 2);
      } catch {
        // A tool can return plain text.
      }
    } else {
      text = JSON.stringify(data, null, 2);
    }
  } else {
    label = kind === "reply" ? "Assistant reply" : "User request";
    text = turn[kind];
  }
  return `<div class="ev-citation"><strong>Turn ${esc(turnNumber)} · ${esc(label)}</strong>
    ${textBlock(text)}<a href="${trace}">Open turn ↗</a></div>`;
}

function bindSessionEvidence(root, source, get, signal, datasetId) {
  let saved;
  for (const details of root.querySelectorAll(".ev-rubric-evidence, [data-session-answer]")) {
    const disclosure = details.matches("details") ? details : details.closest("details");
    const content = details.querySelector("[data-ev-citations]") || details;
    disclosure.addEventListener("toggle", async () => {
      if (!disclosure.open || content.dataset.loaded) return;
      content.dataset.loaded = "true";
      content.textContent = "Loading saved evidence…";
      try {
        saved ??= get(pathFor(datasetId) + "/cases/" + id(source.dataset_case));
        const { evidence } = await saved;
        if (signal.aborted) return;
        content.innerHTML = details.dataset.refs
          ? details.dataset.refs.split(" ").map(ref => showEvidenceReference(ref, evidence.session, source)).join("")
            || '<p class="ev-muted">The cited evidence is unavailable.</p>'
          : textBlock(evidence.output);
      } catch (error) {
        saved = undefined;
        delete content.dataset.loaded;
        if (!signal.aborted) content.textContent = errorText(error);
      }
    }, { signal });
  }
}

function renderJob(root, dataset, job, canRun) {
  const cases = new Map((dataset?.cases || []).map((entry) => [entry.id, entry]));
  const results = job.results || [];
  if (dataset && job.evaluator?.judge && job.status === "completed" && results.length === 1) {
    renderSessionRubric(root, dataset, job, results[0]);
    return;
  }
  const states = results.map(({ result }) => outcome(result)[0]);
  root.innerHTML = `
    <nav class="ev-breadcrumb" aria-label="Evaluation breadcrumb"><a href="#evals?view=runs">Evals</a><span aria-hidden="true">/</span>
      ${dataset ? `<a href="#evals/${id(dataset.id)}">${esc(dataset.name)}</a>`
        : `<a href="${evalSelectionLink(job.selection.tag)}">Tagged turns</a>`}
      <span aria-hidden="true">/</span><span>Run</span></nav>
    <header class="ev-heading">
      <div><h1>Evaluation run</h1><p>${esc(date(job.created_ms))} · ${dataset ? "Dataset version " + job.dataset_version
        : esc(job.evaluator.name) + " · v" + job.evaluator.version}</p></div>
      ${runStatus(job.status)}
    </header>
    ${dataset ? "" : `<section class="ev-section ev-run-selection">
      <details class="ev-disclosure"><summary>${job.targets.length} ${job.targets.length === 1 ? "turn" : "turns"} · ${esc(job.selection.tag)}</summary>
        ${job.evaluator.judge ? `<p>Judge model · ${esc(job.resolved_model)}</p>${textBlock(job.evaluator.judge.instructions)}`
          : `<p>Check: ${checkLabel(job.evaluator.check)}</p>${textBlock(job.evaluator.check.expected)}`}
        ${job.selection.from_ms == null ? "" : `<p>Tag applied since ${esc(date(job.selection.from_ms))}</p>`}
        ${job.status === "completed" ? "" : `<ul>${job.targets.map((turn) =>
          `<li><a href="${traceLink(turn)}">${esc(turn.name || "Agent turn")}</a> · ${esc(turn.status)}</li>`).join("")}</ul>`}
      </details>
    </section>`}
    ${job.status !== "completed" ? `<div class="ev-section ev-empty" role="status"><h3>Waiting for results</h3><p>${job.progress?.total ? `${job.progress.completed} of ${job.progress.total} ${dataset ? "cases" : "turns"} scored.` : "This page updates as the cluster finishes the eval."}</p></div>` : `
      <div class="ev-metrics">${[["passed", "Passed"], ["failed", "Failed"], ["error", "Evaluator errors"]].map(([kind, label]) => `
        <div><span>${label}</span><strong>${states.filter((state) => state === kind).length}</strong></div>`).join("")}</div>
      <section class="ev-section" aria-labelledby="ev-results">
        <div class="ev-section-head"><h2 id="ev-results">Results</h2>
          ${canRun && job.evaluator?.judge && states.includes("error") ? '<button type="button" class="button" data-retry-judge>Retry evaluator errors</button>' : ""}</div>
        <p class="ev-error" role="alert" data-retry-message></p>
        <div class="ev-list">${results.map(({ turn, result }, index) => {
          const entry = cases.get(result.dataset_case);
          return `<details class="ev-case" ${entry ? `data-case="${esc(entry.id)}"` : ""}>
            <summary><span>${entry ? caseName(entry) : esc(turn.name || "Agent turn")}</span>${pill(...outcome(result))}</summary>
            <div class="ev-case-detail">
              ${result.explanation ? `<p class="ev-result-note">${esc(result.explanation)}</p>` : ""}
              ${result.evaluator.model ? `<p class="ev-muted">Judge · ${esc(result.evaluator.model)} · ${result.evaluator.usage ?
                `${result.evaluator.usage.input ?? "—"} input tokens · ${result.evaluator.usage.output ?? "—"} output tokens` : "Usage unavailable"}</p>` : ""}
              ${turn.status ? `<p class="ev-muted">Turn status · ${esc(turn.status)}</p>` : ""}
              <div data-ev-evidence>${entry ? '<p class="ev-muted" role="status">Loading captured evidence…</p>' : `<a href="${traceLink(turn)}">Open source turn ↗</a>`}</div>
              ${!dataset && canRun ? `<button class="button ev-case-edit" type="button" data-promote="${index}">Add to dataset</button>` : ""}
            </div>
          </details>`;
        }).join("")}</div>
      </section>`}`;
}

export function mountEvals(root, { api, datasetId, jobId, canRun, query }) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let timer;
  const view = query.get("view") === "runs" ? "runs" : "datasets";
  const loadList = () => mountEvalList(root.querySelector("[data-eval-list]"), {
    api, view, datasetId, query, signal, errorText,
  });
  const get = (path) => api(path, "GET", undefined, undefined, signal);
  const showError = (error) => {
    if (signal.aborted) return;
    root.innerHTML = `<header class="ev-heading"><div><h1>Evals</h1><p role="alert">${esc(errorText(error))}</p></div><a class="button" href="#observability">Open tracing</a></header>`;
  };
  function loadCaseEvidence(dataset, editable = false) {
    root.querySelectorAll("details[data-case]").forEach((node) => {
      node.addEventListener("toggle", async () => {
        if (!node.open || node.dataset.loaded) return;
        node.dataset.loaded = "true";
        const detail = node.querySelector("[data-ev-evidence]");
        try {
          const item = await get(`${pathFor(datasetId)}/cases/${id(node.dataset.case)}`);
          if (signal.aborted) return;
          renderCase(detail, item, editable);
          const editor = detail.querySelector("form");
          if (!editor) return;
          editor.elements.expected.value = item.check.expected;
          editor.elements.comparison.value = item.check.comparison;
          const workspaceFiles = bindFixtureEditor(editor, item.evidence.workspace_fixture);
          let previous;
          editor.addEventListener("submit", async (event) => {
            event.preventDefault();
            const archive = event.submitter.value === "archive";
            const data = new FormData(editor);
            const body = archive ? { archive: true } : {
              name: data.get("name").trim(),
              check: { expected: data.get("expected"), comparison: data.get("comparison") },
              workspace_fixture: workspaceFiles(),
            };
            const snapshot = JSON.stringify(body);
            if (previous?.snapshot !== snapshot) previous = { snapshot, key: crypto.randomUUID() };
            const buttons = [...editor.querySelectorAll("button")];
            buttons.forEach((button) => button.disabled = true);
            try {
              await api(`${pathFor(datasetId)}/cases/${id(node.dataset.case)}`, "POST", body, previous.key, signal);
              if (!signal.aborted) {
                if (location.hash === datasetHref(dataset.id)) await load();
                else location.hash = datasetHref(dataset.id);
              }
            } catch (error) {
              if (!signal.aborted) editor.querySelector("[role=alert]").textContent = errorText(error);
            } finally {
              buttons.forEach((button) => button.disabled = false);
            }
          }, { signal });
        } catch (error) {
          if (signal.aborted) return;
          detail.textContent = errorText(error);
          delete node.dataset.loaded;
        }
      });
    });
  }
  async function load() {
    try {
      if (datasetId === "replays") {
        mountReplays(root,{api,jobId,signal});
        return;
      }
      if (datasetId === "schedules") {
        mountSchedules(root,{api,query,canRun,signal});
        return;
      }
      if (datasetId === "selection" && !jobId) {
        mountEvalSelection(root, { api, query, signal, canRun });
        return;
      }
      if (!datasetId) {
        renderIndex(root, view, canRun);
        loadList();
        return;
      }
      const batch = datasetId === "batch" && jobId;
      const requestedVersion = query.get("version");
      const dataset = batch || jobId ? null : await get(pathFor(datasetId) + (requestedVersion ? "?version=" + id(requestedVersion) : ""));
      if (signal.aborted) return;
      if (jobId) {
        const poll = async () => {
          try {
            const job = await get(batch ? `${endpoint}/batches/${id(jobId)}` : `${pathFor(datasetId)}/jobs/${id(jobId)}`);
            if (signal.aborted) return;
            const snapshot = batch ? null : await get(pathFor(datasetId) + "?version=" + job.dataset_version);
            if (signal.aborted) return;
            renderJob(root, snapshot, job, canRun);
            if (job.status === "completed") {
              loadCaseEvidence(snapshot);
              if (snapshot && job.results[0]?.turn.dataset_case) {
                bindSessionEvidence(root, job.results[0].turn, get, signal, datasetId);
              }
              root.querySelectorAll("[data-promote]").forEach((button) => button.addEventListener("click", () => {
                captureEvalCase(root, api, job.results[Number(button.dataset.promote)].turn, signal, job);
              }, { signal }));
              const retry=root.querySelector("[data-retry-judge]");
              const retryKey=retry ? crypto.randomUUID() : null;
              retry?.addEventListener("click",async()=>{
                retry.disabled=true;
                try {
                  const queued=await api(`${endpoint}/batches/${id(job.id)}/retry`,"POST",{},retryKey,signal);
                  if (!signal.aborted) location.hash=jobHref(null,queued.id);
                } catch (error) {
                  if (!signal.aborted) root.querySelector("[data-retry-message]").textContent=errorText(error);
                } finally { retry.disabled=false; }
              }, {signal});
            }
            if (job.status !== "completed") timer = setTimeout(poll, 1500);
          } catch (error) { showError(error); }
        };
        await poll();
        return;
      }
      renderDataset(root, dataset, canRun, view);
      const sessionForm = root.querySelector("[data-session-rubric] form");
      if (sessionForm) {
        const { profiles } = await get(endpoint + "/judge-profiles");
        if (signal.aborted) return;
        const fields = sessionForm.elements;
        fields.profile.replaceChildren(...profiles.map(profile => new Option(profile, profile)));
        const submit = sessionForm.querySelector("button");
        const alert = sessionForm.querySelector("[role=alert]");
        submit.disabled = !profiles.length;
        if (submit.disabled) alert.textContent = "Enable a registered judge model on the cluster to run a session rubric.";
        const receiptFields = sessionForm.querySelector("[data-receipt-fields]");
        fields.requireReceipt.addEventListener("change", () => {
          const enabled = fields.requireReceipt.checked;
          receiptFields.hidden = !enabled;
          for (const input of receiptFields.querySelectorAll("input")) {
            input.required = enabled && input !== fields.receiptArguments;
          }
        }, { signal });
        let previous;
        sessionForm.addEventListener("submit", async event => {
          event.preventDefault();
          if (submit.disabled) return;
          alert.textContent = "";
          const body = {
            dataset_version: dataset.version,
            session_case: fields.case.value,
            rubric: { profile: fields.profile.value, instructions: fields.instructions.value.trim(), max_cases: 1 },
          };
          if (fields.requireReceipt.checked) {
            try {
              const args = JSON.parse(fields.receiptArguments.value.trim() || "{}");
              const equals = JSON.parse(fields.receiptEquals.value);
              if (!args || Array.isArray(args) || typeof args !== "object"
                  || !["string", "number", "boolean"].includes(typeof equals)) throw Error("Invalid receipt");
              body.required_receipt = {
                label: fields.receiptLabel.value.trim(), tool: fields.receiptTool.value.trim(),
                arguments: args, pointer: fields.receiptPointer.value.trim(), equals,
              };
            } catch {
              alert.textContent = "Enter a JSON object for tool arguments and a string, number, or boolean for the expected value.";
              return;
            }
          }
          submit.disabled = true;
          const fingerprint = JSON.stringify(body);
          if (previous?.fingerprint !== fingerprint) previous = { fingerprint, key: crypto.randomUUID() };
          try {
            const job = await api(pathFor(datasetId) + "/jobs", "POST", body, previous.key, signal);
            if (!signal.aborted) location.hash = jobHref(datasetId, job.id);
          } catch (error) {
            if (!signal.aborted) alert.textContent = errorText(error);
          } finally {
            submit.disabled = false;
          }
        }, { signal });
      }
      bindReplayForm(root.querySelector("[data-replay-config]"),{api,dataset,signal});
      if (view === "runs") loadList();
      else loadCaseEvidence(dataset, canRun && dataset.version === dataset.latest_version);
      root.querySelector(".ev-versions")?.addEventListener("submit", (event) => {
        event.preventDefault();
        location.hash = datasetHref(dataset.id) + "?version=" + event.currentTarget.elements.version.value;
      }, { signal });
      const key = crypto.randomUUID();
      const run = root.querySelector("[data-ev-run]");
      run?.addEventListener("click", async () => {
        run.disabled = true;
        run.textContent = "Queuing…";
        const message = root.querySelector(".ev-run-error");
        message.textContent = "";
        try {
          const job = await api(`${pathFor(datasetId)}/jobs`, "POST", { dataset_version: dataset.version }, key, signal);
          if (!signal.aborted) location.hash = jobHref(datasetId, job.id);
        } catch (error) {
          if (!signal.aborted) message.textContent = errorText(error);
        } finally {
          run.disabled = false;
          run.textContent = sessionCases(dataset).length ? "Check final-answer text" : "Run eval";
        }
      });
    } catch (error) { showError(error); }
  }
  root.innerHTML = '<p class="ev-muted" role="status">Loading evaluations…</p>';
  load();
  return () => {
    lifetime.abort();
    clearTimeout(timer);
  };
}
