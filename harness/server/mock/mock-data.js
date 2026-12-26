const keyName = 'ow-dev-preview-17a';
const examplePrompt =
  'You are a customer support assistant. Check both payments before advising on a duplicate charge. Read the refund policy and explain the next step. Never guarantee a refund or ask for a full card number.';
const handoff = ' When two payments have settled, open a billing case and give the customer its case number.';
const catalogue = [
  ['list_charges', 'Check payment status and matching orders', 'Billing'],
  ['get_refund_policy', 'Look up the approved refund policy', 'Billing'],
  ['open_case', 'Send a verified duplicate to human review', 'Billing'],
  ['read_file', 'Read a selected workspace file', 'Workspace'],
  ['list_files', 'List files in a project directory', 'Workspace'],
  ['update_plan', 'Track steps in a task', 'Planning'],
  ['web_search', 'Search for public information', 'Research'],
];
const presets = ['Redact card numbers', 'Redact SSNs', 'Remove API secrets', 'Block refund promises'];
function fresh() {
  const original = {
    name: 'Original',
    model: 'Qwen3-Coder-Next',
    description: 'Verify the charge and explain the policy.',
    prompt: examplePrompt,
    tools: [0, 1],
    rules: [0],
    skills: [0],
    chat: [],
  };
  const better = {
    ...structuredClone(original),
    name: 'Better handoff',
    description: 'Open a case and share its number.',
    tools: [0, 1, 2],
    prompt: examplePrompt + handoff,
  };
  const agents = [{ name: 'Support assistant', variants: [original, better], active: 0 }];
  const records = structuredClone(seedData);
  for (const s of records.feed.sessions) {
    s.agent = agents[0].name;
    s.release = s.release === 'v4' ? better.name : original.name;
    records.details[s.id].case.release = s.release;
  }
  const data = records.library;
  const demoCases = [
    [
      'Duplicate payment',
      'I was billed twice for $149. Can you check?',
      'Verify both charges and share the case number.',
      'I confirmed both payments. Please contact billing for help.',
    ],
    [
      'Renewal problem',
      'Two annual renewals cleared. Can someone investigate?',
      'Open a billing case.',
      'Please contact billing.',
    ],
    [
      'Already resolved',
      'I paid twice for one order. Can you send the ticket ID?',
      'Provide a case number.',
      'I opened case #B-4901.',
    ],
  ].map(([name, input, expected, reply]) => ({
    name,
    input,
    reply,
    expected,
    tokens: 740,
    ms: 1900,
    tools: ['list_charges', 'get_refund_policy'],
  }));
  data.docs.unshift({
    id: 'billing',
    rev: 1,
    name: 'Billing regression',
    kind: 'dataset',
    created: Date.now() - 300000,
    count: 3,
    data: { cases: demoCases },
  });
  return {
    records,
    agents,
    models: [original.model, 'Llama 3.2 · 1B'],
    jobs: {},
    focus: 0,
    selected: 0,
    tab: 0,
  };
}
const demo = JSON.parse(localStorage.getItem(keyName) || 'null') || fresh();
const dataSet = demo.records.library;
const agentNow = () => demo.agents[demo.focus];
const chosen = () => agentNow().variants[demo.selected];
const persist = () => localStorage.setItem(keyName, JSON.stringify(demo));
function simulate(v, input) {
  const cleaned = filterText(v, input);
  const billing = /charge|payment|twice|renewal|refund|invoice|paid|billing/i.test(cleaned);
  const tools = billing ? v.tools.filter((i) => i <= 2).map((i) => catalogue[i][0]) : [];
  const opened = tools.includes('open_case') && /open (a |the )?(billing )?case|escalate/i.test(v.prompt);
  let reply = opened
    ? 'Both payments settled. I opened case #B-4271 for billing review. Keep this number for your follow-up.'
    : billing && tools.includes('list_charges')
      ? 'I found two settled payments for the same order. Please contact the billing team to review them.'
      : 'I can help with that. What would you like me to check first?';
  if (v.rules.includes(3) && /promise|guarantee/i.test(cleaned))
    reply = 'I can request a review, but I can’t promise a refund.';
  if (!opened && tools.includes('open_case')) tools.splice(tools.indexOf('open_case'), 1);
  const fast = v.model.toLowerCase().includes('llama');
  return {
    input: cleaned,
    reply,
    tools,
    ms: (fast ? 880 : 1710) + tools.length * 148,
    tokens: (fast ? 310 : 500) + tools.length * 157,
  };
}
function gradeCase(c, rule) {
  const names = (c.tools || []).map((t) => t.tool || t);
  const checks = rule.checks.map((k) => {
    let ok, reason;
    if (k.when && !c.input.includes(k.when))
      return { ...k, status: 'skipped', reason: 'Outside the condition.' };
    switch (k.type) {
      case 'Tool called':
        ok = names.includes(k.text);
        reason = 'Expected ' + k.text + ' · observed ' + (names.join(', ') || 'no tools');
        break;
      case 'Tool order':
        ok =
          k.text
            .split(',')
            .map((t) => t.trim())
            .join() === names.join();
        reason = 'Observed ' + names.join(' → ');
        break;
      case 'Text contains':
      case 'Text excludes':
        if (c.reply != null) ok = c.reply.includes(k.text) === (k.type === 'Text contains');
        reason = 'Checked the answer for “' + k.text + '”.';
        break;
      case 'Max tokens':
      case 'Max duration (s)': {
        const n = k.type === 'Max tokens' ? c.tokens : c.ms != null ? c.ms / 1000 : null;
        if (n != null) ok = n <= +k.text;
        reason = 'Observed ' + (n ?? 'no data') + ' · limit ' + k.text;
        break;
      }
      case 'Regex':
        reason = 'Custom patterns require the server in this preview.';
        break;
      default:
        reason = 'A model judge is unavailable offline.';
    }
    return { ...k, status: ok === undefined ? 'unknown' : ok ? 'pass' : 'fail', reason };
  });
  const status = checks.some((k) => k.status === 'fail')
    ? 'fail'
    : checks.some((k) => k.status === 'unknown') || !checks.some((k) => k.status === 'pass')
      ? 'unknown'
      : 'pass';
  return { status, checks, reply: c.reply, tokens: c.tokens, ms: c.ms };
}
function evaluateDemo(body) {
  const cfg = structuredClone(body),
    v = agentNow();
  const variants = cfg.versions.map((n) => v.variants.find((a) => a.name === n));
  if (variants.length === 2 && variants[0] === variants[1]) throw Error('Choose different variations.');
  const cases = doc('dataset', cfg.dataset.id, cfg.dataset.rev).data.cases;
  if (!cases.length) throw Error('Add at least one case to the dataset.');
  const rule = doc('rubric', cfg.rubric.id, cfg.rubric.rev).data;
  const rows = cases.map((c) => {
    const grades = variants.length
      ? variants.map((a) => gradeCase(simulate(a, c.input), rule))
      : [gradeCase(c, rule)];
    const right = grades.at(-1),
      left = grades.length === 2 ? grades[0] : null;
    let diff = right.status === 'unknown' ? 'Unknown' : right.status === 'pass' ? 'Passed' : 'Failed';
    if (left?.status === 'fail' && right.status === 'pass') diff = 'Improved';
    if (left?.status === 'pass' && right.status === 'fail') diff = 'Regressed';
    return { ...c, left, right, diff };
  });
  const count = (fn) => rows.filter(fn).length;
  const summary = {
    before: count((r) => r.left?.status === 'pass'),
    passed: count((r) => r.right.status === 'pass'),
    improved: count((r) => r.diff === 'Improved'),
    regressed: count((r) => r.diff === 'Regressed'),
    unknown: count((r) => r.right.status === 'unknown'),
    total: rows.length,
  };
  const id = crypto.randomUUID();
  const info = {
    id,
    name: cfg.name,
    created: Date.now(),
    state: 'completed',
    summary,
    config: cfg,
    agent: demo.focus,
  };
  demo.jobs[id] = {
    ...info,
    request: cfg,
    result: { rows, summary },
    snapshots: variants.map(({ chat, ...a }) => structuredClone(a)),
  };
  dataSet.runs.unshift(info);
  persist();
  return { id };
}
async function request(path, p = {}, body) {
  const { feed: base, details, metrics } = demo.records;
  if (path === 'sessions') {
    const v = agentNow();
    const sessions = base.sessions.filter(
      (s) => !p.q || JSON.stringify(s).toLowerCase().includes(p.q.toLowerCase()),
    );
    return {
      ...base,
      service: 'support-bot',
      sessions: sessions.slice(p.offset || 0, (p.offset || 0) + 101),
      versions: v.variants.map((a) => a.name),
    };
  }
  if (path === 'library') {
    const reviews = dataSet.reviews.filter((x) => !p.queue || x.state === p.queue);
    const counts = ['Open', 'Confirmed', 'Dismissed'].map((status) => ({
      status,
      count: dataSet.reviews.filter((x) => x.state === status).length,
    }));
    return {
      ...dataSet,
      counts,
      reviews,
      runs: dataSet.runs.filter(
        (r) =>
          r.agent === demo.focus &&
          (!p.run_kind || (p.run_kind === 'comparison') === (r.config.versions.length === 2)),
      ),
    };
  }
  if (path === 'metrics') return metrics;
  if (path === 'session') return structuredClone(details[p.sid]);
  if (path === 'experiment') return evaluateDemo(body);
  if (path.startsWith('run/')) return demo.jobs[path.slice(4)];
  if (path === 'save') {
    if (body.kind === 'review') {
      const item = dataSet.reviews.find((r) => r.id === body.id);
      Object.assign(item, { state: body.state, note: body.note, rev: item.rev + 1 });
      persist();
      return item;
    }
    const v = {
      ...body,
      id: body.id || crypto.randomUUID(),
      rev: (body.rev || 0) + 1,
      created: Date.now(),
      count: body.data.cases?.length,
    };
    dataSet.docs.unshift(v);
    if (body.review) dataSet.reviews.find((r) => r.id === body.review).added = v.id;
    persist();
    return v;
  }
  if (path === 'preview') {
    const c = details[body.sid].case;
    return { case: c, result: gradeCase(c, body.rule) };
  }
  if (path === 'scan') {
    notify('Simulation only. No new traffic.');
    return {};
  }
  throw Error('This action needs a connected server.');
}
function filterText(v, text) {
  if (v.rules.includes(0)) text = text.replace(/\b(?:\d[ -]?){13,19}\b/g, '[CARD]');
  if (v.rules.includes(1)) text = text.replace(/\b\d{3}-\d\d-\d{4}\b/g, '[SSN]');
  if (v.rules.includes(2)) text = text.replace(/(?:sk-|api_key=)[\w-]+/gi, '[SECRET]');
  return text;
}
