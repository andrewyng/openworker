const catalogue = [
  ['list_charges', 'Check the two payments on example order EX-41', 'Local billing'],
  ['get_refund_policy', 'Read the duplicate payment policy', 'Local billing'],
  ['open_case', 'Create a case in the local test ledger. No external ticket.', 'Local billing'],
];
const presets = ['Redact card numbers', 'Redact SSNs', 'Remove API secrets', 'Block refund promises'];
const handoff =
  ' For a duplicate, call list_charges first, then get_refund_policy, then open_case. Include the actual case ID from the tool in your final answer.';
const names = { tools: catalogue.map((t) => t[0]), rules: presets, skills: tutorials };
let workspace,
  writing = Promise.resolve(),
  saveDelay,
  busy = false;
const agentNow = () => workspace.agents[workspace.focus];
const chosen = () => agentNow().variants[workspace.selected];
const externalService = () => state.service !== agentNow().service;
const slug = (a) =>
  a.name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
function install(data, family, variation) {
  const prev = workspace;
  for (const a of data.agents) {
    for (const v of a.variants) {
      for (const k of Object.keys(names))
        v[k] = v[k].map((val) => names[k].indexOf(val)).filter((i) => i >= 0);
      const old = prev?.agents.find((item) => item.id === a.id)?.variants.find((x) => x.pin === v.pin);
      v.chat = old?.chat || [];
      v.session = old?.session;
    }
  }
  if (data.draft?.draft && data.draft.variants?.length === 1) {
    data.agents.push(data.draft);
  }
  workspace = {
    ...data,
    focus: Math.max(
      0,
      data.agents.findIndex((a) => (family ? a.id === family : a.draft)),
    ),
    tab: prev?.tab || 0,
  };
  const n = agentNow().variants.findIndex((v) => v.name === variation);
  workspace.selected = n >= 0 ? n : agentNow().active;
  state.service = agentNow().service || 'draft';
}
function persist() {
  const a = agentNow();
  sessionStorage.setItem('ow-focus', JSON.stringify([a.id, chosen().name]));
  if (!a.draft) return;
  clearTimeout(saveDelay);
  saveDelay = setTimeout(() => storeDraft(a), 180);
}
function storeDraft(a) {
  const body = structuredClone(a);
  writing = writing.catch(() => {}).then(() => request('workspace', {}, { action: 'draft', body }));
  writing.catch(problem);
}
async function update(change, family, variation) {
  clearTimeout(saveDelay);
  const draft = workspace.agents.find((a) => a.draft);
  if (draft && !change.from_draft) storeDraft(draft);
  await writing.catch(() => {});
  const data = await request('workspace', {}, change);
  install(data, family, variation);
  persist();
}
async function publish(a, v) {
  if (!v.prompt.trim() || !a.name.trim()) throw Error('Enter an agent name and instructions.');
  const family = a.id || slug(a);
  if (!family) throw Error('Include a letter or number in the agent name.');
  const config = {
    action: 'save',
    family,
    title: a.name.trim(),
    variation: v.name,
    description: v.description,
    model: v.model,
    prompt: v.prompt,
    base: v.pin || null,
    from_draft: !!a.draft,
  };
  for (const k of Object.keys(names)) config[k] = v[k].map((i) => names[k][i]);
  await update(config, family, v.name);
  workspace.tab = 0;
}
async function saveCurrent() {
  await publish(agentNow(), chosen());
  await go('edit');
  notify('Saved on the local server.');
}
function guide() {
  showDialog(
    'Developer workspace',
    `<div class="stack"><p>Choose an agent to configure and test. Your server is connected to ${esc(workspace.modelHost)}. ${workspace.capture ? 'Authorized content capture is on.' : 'Only trace metadata is captured.'}</p>
 <a href="/guide" target="_blank" rel="noopener noreferrer">Read the project and evaluation guide ↗</a>
 ${workspace.agents.map((a, i) => nextStep('dev:open:' + i, 'Bot', a.name, a.draft ? 'Resume draft' : a.id)).join('')}
 ${nextStep('dev:connect', 'CodeXml', 'Connect application', 'Use the SDK or export traces.')}
 ${nextStep('services', 'Network', 'Browse trace sources', 'Open an application that sends OTLP traces.')}</div>`,
  );
}
async function verify() {
  const data = await request('sessions', { app: state.service });
  $('#verify').innerHTML =
    flag(
      data.sessions.length ? 'Sessions available' : 'No sessions yet',
      data.sessions.length ? 'green' : 'muted',
    ) + link('services', 'View sources', 'ArrowRight');
}
function modelDialog() {
  return formDialog(
    'Add model',
    field('name', 'Model ID', '', 'Model served by this endpoint') +
      `<small>Use an existing model ID on ${esc(workspace.modelHost)}. The server checks the provider’s model list before saving.</small>`,
    'Add model',
    async (x) => {
      await update({ action: 'model', model: x.name.trim() }, agentNow().id, chosen().name);
      return refresh;
    },
  );
}
async function groupsDialog() {
  const data = await request('library', { app: state.service, run_kind: 'comparison' });
  lib.recorded = data.recorded;
  showDialog('Compare recorded groups', recordedTraffic());
  bindTraffic();
}
async function serviceApi(path, body, key = crypto.randomUUID()) {
  const r = await fetch('/v1/sessions' + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'idempotency-key': key },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok)
    throw Error(
      r.status === 409
        ? 'Another turn is active. Check the session before retrying.'
        : 'Server rejected this request. Check your session and revision.',
    );
  return r.json();
}
const waitFor = (ms) => new Promise((done) => setTimeout(done, ms));
async function addMessage(message) {
  if (busy) return;
  const v = chosen(),
    a = agentNow();
  if (a.draft || v.dirty) return notify('Save changes before running the agent.');
  if (!v.available) return notify('This model endpoint is no longer configured.');
  busy = true;
  const form = $('#compose');
  const status = form.querySelector('small'),
    old = status.textContent;
  status.textContent = 'Waiting for the model…';
  form.querySelector('button').disabled = true;
  try {
    if (!v.session) v.session = (await serviceApi('', { agent: v.pin, origin: 'playground' })).sessionId;
    const sid = v.session,
      base = '/' + sid;
    const turn = await serviceApi(base + '/turns', { text: message });
    const start = Date.now();
    let result;
    for (;;) {
      result = await serviceApi(base + '/turns/' + turn.submissionId);
      if (result.status === 'interrupted') {
        const item = result.interruptions[0];
        const decision = confirm('Allow this message to be sent to the configured model once?')
          ? 'once'
          : 'deny';
        const binding = Object.fromEntries(
          ['bundle_digest', 'schema_digest', 'policy_digest', 'resource_policy_digest'].map((k) => [
            k,
            item[k],
          ]),
        );
        await serviceApi(base + '/controls', {
          runId: turn.runId,
          action: { kind: 'response', interaction_id: item.id, response: decision, binding },
        });
      } else if (result.status !== 'running') break;
      await waitFor(500);
    }
    if (result.status !== 'completed') throw Error(result.failure || 'Turn cancelled.');
    const effects = result.effects || [],
      calls = effects.filter((x) => x.tool);
    const redacted = effects.some((e) => e.action === 'redacted');
    let data, span;
    for (let n = 0; n < 20; n++) {
      try {
        data = await request('session', { app: a.service, sid });
        span = data.steps.find((s) => s.turn_hash === turn.runId && s.operation === 'agent.turn');
        if (span) break;
      } catch {}
      await waitFor(250);
    }
    const usage = span?.usage;
    v.chat.push({
      sid,
      input: span?.input ?? (redacted ? '[REDACTED]' : message),
      reply: result.finalOutput,
      ms: span?.duration_us / 1000 || Date.now() - start,
      tokens: usage?.input != null && usage?.output != null ? usage.input + usage.output : null,
      tools: calls.map((c) => c.tool),
      calls,
      redacted,
      effects,
    });
    if (agentNow() === a && chosen() === v && state.view === 'edit') {
      await refresh();
      const m = $('#messages');
      if (m) m.scrollTop = m.scrollHeight;
      $('#compose textarea')?.focus();
    }
  } finally {
    busy = false;
    form.querySelector('button').disabled = false;
    status.textContent = old;
  }
}
async function boot() {
  const data = await request('workspace');
  await hub.load();
  const first=data.agents.find(a=>a.project===hub.first())||data.agents.find(a=>a.project);
  const recent = JSON.parse(sessionStorage.getItem('ow-focus') || 'null')||[first?.id||'support-assistant'];
  install(data, ...recent);
  hub.init();
  state.view = first&&agentNow().project&&!hub.registered()?'runs':'overview';
  await startQuality();
}
