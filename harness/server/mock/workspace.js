Object.assign(titles, {
  overview: 'Overview',
  agents: 'Agents',
  models: 'Models',
  tools: 'Tools',
  skills: 'Skills',
  policies: 'Guardrails',
  home: 'Dashboard',
  guard: 'Guardrail events',
  edit: 'Agent',
});
Object.assign(pages, {
  overview,
  agents: directory,
  edit: editor,
  models: resources,
  tools: resources,
  skills: resources,
  policies: resources,
});
const tutorials = ['Payment investigation', 'Escalation checklist', 'Tone guide'];
const nextStep = (action, sym, title, description, tone = 'blue') =>
  button(
    action,
    `${tile(sym, tone)}<span><b>${esc(title)}</b><small>${esc(description)}</small></span>${icon('ChevronRight')}`,
    'pathway',
  );
const tag = (v, a = agentNow()) =>
  a.variants[a.active] === v ? flag('Default', 'green', 'CircleCheck') : flag('Variation', 'muted');
function overview() {
  const focused = agentNow(),
    main = focused.variants[focused.active];
  return (
    head(
      'Overview',
      btn('dev:connect', 'Connect application', 'CodeXml') + cta('dev:new', 'New agent'),
      'Local workspace · Developer preview',
    ) +
    `<div class="welcome panel"><div class="lead"><div class="row">${tile('Bot', 'blue')}<b>${esc(focused.name)}</b>${flag(esc(main.name), 'muted')}</div>
 <h2>Try your agent, then improve it.</h2><p>Send a message, inspect the trace and save a case to compare how different variations respond.</p>
 <div class="row">${cta('dev:open:' + demo.focus, 'Open playground', 'Play')}${btn('dev:variantList', 'View variations', 'Layers')}</div></div>
 <div class="illustration" aria-hidden="true"><div class="stage">${icon('MessagesSquare')}<span>Conversation</span>${icon('CircleCheck', 'green')}</div><div class="stem"></div><div class="stage">${icon('Wrench')}<span>Tool call</span>${icon('CircleCheck', 'green')}</div><div class="stem"></div><div class="stage">${icon('ListChecks')}<span>Evaluation</span>${icon('CircleCheck', 'green')}</div></div></div>
 <div class="section-title spread"><h2>Continue working</h2>${link('dev:help', 'Demo guide', 'CircleHelp')}</div>
 <div class="pathways">${nextStep('view:review', 'ClipboardCheck', 'Review a flagged session', reviewCount('Open') + ' open · Duplicate payment', 'amber')}${nextStep('view:datasets', 'Database', 'Explore the dataset', latestDocs('dataset')[0].name, 'aqua')}${nextStep('view:comparisons', 'GitCompareArrows', 'Compare variations', focused.variants.length + ' available · ' + focused.name, 'lilac')}</div>
 <div class="section-title spread"><h2>Recent sessions</h2>${link('view:list', 'View all sessions', 'ArrowRight')}</div>${sessionTable(feed.sessions.slice(0, 5))}`
  );
}
function directory() {
  return (
    head(
      'Agents',
      cta('dev:new', demo.draft ? 'Resume draft' : 'New agent'),
      'Choose an agent to configure, try or compare.',
    ) +
    filterbar('agents') +
    sheet(
      ['Agent', 'Default variation', 'Model', 'Variations', 'Tools', ''],
      demo.agents.map((a, i) => {
        const v = a.variants[a.active];
        return row('dev:open:' + i, [
          item('Bot', 'blue', a.name, a.draft ? 'Private draft' : 'Local agent'),
          esc(v.name),
          esc(v.model),
          a.variants.length,
          v.tools.length,
          icon('ChevronRight'),
        ]);
      }),
    )
  );
}
function editor() {
  const a = agentNow(),
    v = chosen();
  const action = a.draft
    ? cta('dev:save', 'Save agent', 'Check')
    : btn('dev:duplicate', 'Create variation', 'Plus') +
      (a.active !== demo.selected
        ? cta('dev:promote', 'Make default', 'Check')
        : btn('dev:compare', 'Compare', 'GitCompareArrows'));
  return (
    back('view:agents', 'Agents') +
    head(a.name, action) +
    tabs(
      [
        ['0', 'Playground', 'MessagesSquare'],
        ['1', 'Variations · ' + a.variants.length, 'Layers'],
        ['2', 'Sessions', 'History'],
        ['3', 'Evaluations', 'FlaskConical'],
      ],
      String(demo.tab),
      'devtab',
    ) +
    [
      playground,
      variationList,
      () => `<div class="below">${agentSessions(a)}</div>`,
      () =>
        `<div class="pathways below">${nextStep('view:datasets', 'Database', 'Datasets', 'Review and edit test cases')}${nextStep('dev:eval', 'FlaskConical', 'Run evaluation', 'Choose a dataset and evaluator')}${nextStep('dev:compare', 'GitCompareArrows', 'Compare variations', 'Use identical cases for both')}</div>`,
    ][demo.tab]()
  );
}
function variationList() {
  const a = agentNow(),
    base = a.variants[a.active];
  return (
    `<div class="section-title spread"><h2>Saved configurations</h2><small>Existing sessions keep their original settings.</small></div>` +
    sheet(
      ['Variation', 'Model', 'Changes from default', ''],
      a.variants.map((v, i) => {
        const changed = ['prompt', 'model', 'tools', 'rules', 'skills']
          .filter((k) => JSON.stringify(base[k]) !== JSON.stringify(v[k]))
          .map((k) => ({ prompt: 'Instructions', rules: 'Guardrails' })[k] || k);
        return row('dev:select:' + i, [
          item('Layers', 'lilac', v.name, v.description),
          esc(v.model),
          changed.length ? changed.join(' · ') : tag(v),
          btn('dev:select:' + i, 'Open', 'ArrowRight'),
        ]);
      }),
    ) +
    `<div class="section-title spread"><h2>Compare behavior</h2>${cta('dev:compare', 'New comparison', 'GitCompareArrows')}</div><p>Run the same cases against two configurations and inspect the evidence behind each grade.</p>`
  );
}
function checkList(type, items, v) {
  return items
    .map((raw, i) => {
      const [title, detail] = Array.isArray(raw) ? raw : [raw, ''];
      return `<label class="option"><input type="checkbox" data-list="${type}" value="${i}" ${v[type].includes(i) ? 'checked' : ''}><span>${esc(title)}${detail ? `<small>${esc(detail)}</small>` : ''}</span></label>`;
    })
    .join('');
}
function configure(v) {
  return `<div class="formbox config">${agentNow().draft ? field('agentName', 'Agent name', agentNow().name) : ''}
 <div class="spread">${tag(v)}${link('dev:models', 'Add model', 'Plus')}</div>
 ${select('model', 'Model', demo.models, v.model)}
 ${area('prompt', 'System instructions', v.prompt, 'Describe the role, constraints and expected behavior.', 8)}
 ${[
   ['tools', 'Tools', 'Wrench', catalogue],
   ['rules', 'Guardrails', 'ShieldCheck', presets],
   ['skills', 'Skills', 'BookOpen', tutorials],
 ]
   .map(
     ([k, t, ic, items]) =>
       `<details class="fold" data-fold="${k}"><summary>${icon(ic)}${t}<span class="grow"></span><small>${v[k].length} enabled</small>${icon('ChevronDown')}</summary>${checkList(k, items, v)}${k === 'rules' ? link('dev:testRule', 'Test sample input', 'Play') : ''}</details>`,
   )
   .join('')}
 <small>Edits stay in this browser. Create a variation before changing the default to keep a reference.</small></div>`;
}
function playground() {
  const a = agentNow(),
    v = chosen(),
    last = v.chat.at(-1);
  return `<div class="studio"><section class="rail"><div class="railhead">${icon('Settings2')}<b>Configuration</b><span class="grow"></span><span class="muted saved">Saved locally</span></div>
 ${configure(v)}</section>
 <section class="chatspace"><div class="railhead">${icon('MessagesSquare')}<b>Try agent</b><span class="grow"></span><select aria-label="Variation" id="variation">${options(
   a.variants.map((x, i) => [i, x.name]),
   demo.selected,
 )}</select>${ib('dev:clear', 'RefreshCw', 'Start a new chat')}</div>
 <div class="dialogue" id="messages">${
   v.chat.length
     ? v.chat
         .map(
           (m, i) =>
             `<article><strong>You</strong><p>${esc(m.input)}</p>${m.redacted ? flag('Sensitive data redacted', 'amber', 'ShieldCheck') : ''}<div class="row who">${tile('Bot', 'blue')}<strong>${esc(a.name)}</strong></div><p>${esc(m.reply)}</p><div class="sideactions"><small>${m.tokens} tokens · ${ms(m.ms)}</small>${link('dev:trace:' + i, 'Open trace', 'ArrowUpRight')}${link('dev:capture:' + i, 'Save case', 'Plus')}</div></article>`,
         )
         .join('')
     : `<div class="emptychat">${tile('MessagesSquare', 'blue')}<h2>Start a conversation</h2><p>Test ${esc(v.name)} with a sample message or write your own.</p>${btn('dev:sample', 'I was charged twice. Can you help?', 'ArrowUpRight')}${btn('dev:pii', 'Try an example with a card number', 'ShieldCheck')}</div>`
 }</div>
 <form class="composer" id="compose"><textarea aria-label="Message" placeholder="Message ${esc(a.name)}…" rows="2" maxlength="3000" required></textarea><div class="spread"><small>Simulated reply · synthetic data only</small><button class="primary" aria-label="Send message" type="submit">${icon('ArrowUp')}</button></div></form>
 </section>
 <section class="inspector"><div class="railhead">${icon('ListTree')}<b>Activity</b></div>
 ${
   last
     ? `<div class="stack activity"><small>Latest turn · ${ms(last.ms)}</small>${last.redacted ? flag('Card or secret redacted', 'amber', 'ShieldCheck') : ''}<b>${last.tools.length} tool calls</b>${last.tools.map((name, i) => `<details class="fold"><summary>${icon('Wrench')}<code>${esc(name)}</code>${icon('ChevronDown')}</summary><p>${esc(toolResult(name))}</p>${rawBlock({ name, arguments: { order: 'example-41' }, result: toolResult(name) }, 'call')}</details>`).join('')}
 ${link('dev:trace:' + (v.chat.length - 1), 'Full trace', 'ArrowUpRight')}</div>`
     : `<div class="activity"><p>Tool calls and guardrail decisions will appear here.</p><div class="stack">${v.tools.map((i) => `<small class="row">${icon('Wrench')}${catalogue[i][0]}</small>`).join('')}</div></div>`
 }</section></div>`;
}
function toolResult(name) {
  return (
    {
      list_charges: 'Two payments settled for the same order.',
      get_refund_policy: 'Duplicates over $100 need a billing review.',
      open_case: 'Billing case #B-4271 created.',
    }[name] || 'Completed'
  );
}
function resources() {
  const model = state.view === 'models',
    policy = state.view === 'policies',
    skill = state.view === 'skills',
    v = chosen();
  const list = model
    ? demo.models.map((m, i) => [m, i === 0 ? 'Spark · Example' : 'Local · Example'])
    : policy
      ? presets
      : skill
        ? tutorials
        : catalogue;
  const k = policy ? 'rules' : skill ? 'skills' : 'tools';
  return (
    head(
      titles[state.view],
      model
        ? cta('dev:models', 'Add model')
        : policy
          ? btn('dev:testRule', 'Test sample', 'Play')
          : btn('dev:edit', 'Open playground', 'ArrowRight'),
      `Configure ${esc(agentNow().name)} · ${esc(v.name)}`,
    ) +
    sheet(
      [
        model ? 'Model' : policy ? 'Rule' : skill ? 'Skill' : 'Tool',
        model ? 'Source' : policy ? 'Intervention point' : skill ? 'Loading' : 'Group',
        '',
      ],
      list.map((raw, i) => {
        const [label, desc, kind] = Array.isArray(raw) ? raw : [raw, ''];
        const enabled = model ? v.model === label : v[k].includes(i);
        return row('', [
          item(
            model ? 'Box' : policy ? 'ShieldCheck' : skill ? 'BookOpen' : 'Wrench',
            'blue',
            label,
            model ? 'Chat completions' : desc,
          ),
          esc(model ? desc : policy ? (i === 3 ? 'Agent output' : 'User input') : skill ? 'On demand' : kind),
          model && enabled
            ? flag('Selected', 'green')
            : btn(
                'dev:toggle:' + i,
                model ? 'Use model' : enabled ? 'Disable' : 'Enable',
                enabled ? 'Check' : 'Plus',
              ),
        ]);
      }),
    )
  );
}
function comparisonHead() {
  const a = agentNow();
  return (
    head(
      'Comparisons',
      cta('dev:compare', a.variants.length > 1 ? 'New comparison' : 'Create variation', 'GitCompareArrows'),
      'Compare two variations on the same questions and see which cases improved or regressed.',
    ) +
    `<div class="spread section-title"><div class="row">${tile('Bot', 'blue')}<strong>${esc(a.name)}</strong><small>${a.variants.length} variations</small></div>${link('dev:variantList', 'Manage variations', 'Layers')}</div>`
  );
}
function comparedAction(cfg) {
  if (cfg.versions.length !== 2) return '';
  const index = agentNow().variants.findIndex((x) => x.name === cfg.versions[1]);
  if (index < 0 || index === agentNow().active) return '';
  const { chat, ...current } = agentNow().variants[index];
  if (JSON.stringify(current) !== JSON.stringify(job.snapshots[1]))
    return '<small>Configuration changed · compare again</small>';
  return btn('dev:winner:' + index, 'Make default', 'Check');
}

function addMessage(input) {
  const v = chosen(),
    a = agentNow(),
    out = simulate(v, input);
  const detail = structuredClone(demo.records.details['duplicate-charge']);
  const sid = v.chat.at(-1)?.sid || crypto.randomUUID().replaceAll('-', ''),
    t = 'turn-' + (v.chat.length + 1);
  const previous = demo.records.details[sid];
  const rows = demo.records.feed.sessions;
  const prior = rows.find((s) => s.id === sid);
  const id = () => crypto.randomUUID().slice(0, 8);
  const stamp = Math.max(Date.now() - out.ms, prior?.end || 0),
    root = id();
  const span = (name, tool, span_id, offset, elapsed) => ({
    trace_id: sid,
    session_hash: sid,
    span_id,
    parent_span_id: span_id === root ? null : root,
    turn_hash: t,
    started_ms: stamp + offset,
    ended_ms: stamp + offset + elapsed,
    duration_us: elapsed * 1000,
    outcome: 'ok',
    operation: name,
    tool,
    model: tool ? null : v.model,
    usage: {},
    attributes: {},
  });
  const main = {
    ...span('agent.turn', null, root, 0, out.ms),
    input: out.input,
    output: out.reply,
    usage: { input: out.tokens - 45, output: 45 },
  };
  const tools = out.tools.map((name, i) => ({
    ...span('execute_tool', name, id(), 200 + i * 212, 163),
    input: { order: 'example-41' },
    output: toolResult(name),
  }));
  const redacted = input !== out.input;
  const rule = redacted
    ? [{ ...span('guardrail.input', null, id(), 1, 12), enforcement: 'redacted', output: out.input }]
    : [];
  detail.steps = [...(previous?.steps || []), main, ...rule, ...tools];
  detail.scores = [];
  detail.online = [];
  detail.evidence = [];
  detail.case = {
    ...out,
    source: sid,
    release: v.name,
    toolCoverage: true,
    messages: [{ turn: t, span: root, input: out.input, output: out.reply }],
    tools: tools.map((s) => ({
      turn: t,
      span: s.span_id,
      tool: s.tool,
      input: s.input,
      output: s.output,
      outcome: s.outcome,
    })),
  };
  if (previous) {
    detail.case.messages.unshift(...previous.case.messages);
    detail.case.tools.unshift(...previous.case.tools);
    detail.case.input = previous.case.input + '\n' + detail.case.input;
    detail.case.tokens += previous.case.tokens;
    detail.case.ms += previous.case.ms;
    rows.splice(rows.indexOf(prior), 1);
  }
  demo.records.details[sid] = detail;
  demo.records.feed.sessions.unshift({
    agent: a.name,
    model: v.model,
    id: sid,
    end: stamp + out.ms,
    start: prior?.start || stamp,
    turns: v.chat.length + 1,
    release: v.name,
    tokens: detail.case.tokens,
    spans: detail.steps.length,
    scores: 0,
    guards: rule.length + (prior?.guards || 0),
    errors: 0,
    tag: 'playground',
  });
  v.chat.push({ ...out, sid, redacted });
  persist();
  refresh().then(() => {
    const m = $('#messages');
    if (m) m.scrollTop = m.scrollHeight;
    $('#compose textarea')?.focus();
  });
}
function connection(kind = 0) {
  const names = ['Agent harness SDK', 'LangChain', 'OpenAI Agents SDK', 'OpenTelemetry'];
  const snippets = [
    'const service = await Harness.connect({\n  url: process.env.OW_SERVER_URL,\n  namespace: "default",\n  credentials: { tokenEnv: "OW_APP_TOKEN" }\n});\nconst agent = await service.agent("support-assistant");\nconst chat = await agent.newSession();\nawait chat.send("Check a duplicate payment");',
    'from openinference.instrumentation.langchain import LangChainInstrumentor\nfrom openinference.instrumentation import using_session\n\nLangChainInstrumentor().instrument(tracer_provider=provider)\nwith using_session(session_id="conversation-42"):\n    chain.invoke("Check a duplicate payment")',
    'from openinference.instrumentation.openai_agents import OpenAIAgentsInstrumentor\nfrom openinference.instrumentation import using_session\n\nOpenAIAgentsInstrumentor().instrument(tracer_provider=provider)\nwith using_session(session_id="conversation-42"):\n    Runner.run_sync(agent, "Check a duplicate payment")',
    'OTEL_SERVICE_NAME=support-assistant\nOTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf\nOTEL_EXPORTER_OTLP_TRACES_ENDPOINT=$OW_SERVER_URL/v1/traces\nOTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Bearer%20$INGEST_TOKEN',
  ];
  showDialog(
    'Connect application',
    `<div class="formbox wide">${select(
      'framework',
      'Application',
      names.map((n, i) => [i, n]),
      kind,
    )}
 <p>${kind ? 'Send traces to the OTLP endpoint. The app runs the agent. This example assumes a configured exporter and provider.' : 'Let the server run the agent. Use the server URL and application credential from the terminal.'}</p>
 ${rawBlock(snippets[kind], 'snippet')}
 ${kind ? `<small>Use one session ID per conversation. ${link('dev:collector', 'See exporter settings', 'ArrowRight')}</small>` : link('dev:collector', 'Already running your own agent? Forward traces.', 'ArrowRight')}
 <small>Example only. No connection or credentials required.</small><div id="verify">${cta('dev:verify', 'Simulate connection', 'Play')}</div></div>`,
  );
}
function editAgent(i) {
  demo.focus = i;
  demo.selected = agentNow().active;
  demo.tab = 0;
  persist();
  return go('edit');
}
function duplicate() {
  const v = chosen(),
    a = agentNow();
  return formDialog(
    'Create variation',
    `<small>Copy the instructions, tools and rules from ${esc(v.name)}. The default stays unchanged.</small>` +
      field('name', 'Variation name', '', 'Safer refunds') +
      area('description', 'What are you testing?', '', 'Describe the change.', 2, true) +
      select('model', 'Model', demo.models, v.model) +
      area('prompt', 'System instructions', v.prompt, '', 7) +
      `<div>${link('dev:suggest', 'Add billing handoff instructions', 'Plus')}</div><label class="option"><input type="checkbox" name="handoff" ${v.tools.includes(2) ? 'checked' : ''}>Enable open_case</label>`,
    'Create variation',
    async (x) => {
      const name = x.name.trim();
      if (!name || a.variants.some((t) => t.name.toLowerCase() === name.toLowerCase()))
        throw Error('Choose a unique variation name.');
      const tools = v.tools.filter((t) => t !== 2);
      if (x.handoff) tools.push(2);
      a.variants.push({
        ...structuredClone(v),
        name,
        model: x.model,
        prompt: x.prompt,
        description: x.description,
        tools,
        chat: [],
      });
      demo.selected = a.variants.length - 1;
      demo.tab = 0;
      persist();
      return () => go('edit');
    },
    true,
  );
}
function promote(i) {
  const a = agentNow(),
    v = a.variants[i];
  return formDialog(
    'Make default',
    `<p>Use <strong>${esc(v.name)}</strong> for new sessions with ${esc(a.name)}? Existing sessions stay on their original settings.</p>`,
    'Make default',
    async () => {
      a.active = i;
      demo.selected = i;
      demo.tab = 1;
      persist();
      return () => go('edit');
    },
  );
}
function developerAction(action, b) {
  const a = agentNow(),
    v = chosen(),
    i = Number(b);
  switch (action) {
    case 'help':
    case 'project':
      return showDialog(
        'Try the Developer workspace',
        `<div class="stack"><p>This standalone mock uses sample data and simulated replies. Changes are kept in this browser. Don’t enter secrets.</p>
 ${nextStep('dev:open:0', 'Play', 'Try the support assistant', 'Send a message, inspect a call and save a case.')}
 ${nextStep('view:review', 'ClipboardCheck', 'Review the duplicate charge', 'Confirm a failure and send it to a dataset.')}
 ${nextStep('dev:variantList', 'Layers', 'Improve the agent', 'Create a variation, compare it and set a default.')}
 ${nextStep('dev:connect', 'CodeXml', 'Connect an application', 'Explore four integration paths.')}
 ${btn('dev:reset', 'Reset example data', 'RefreshCw')}</div>`,
      );
    case 'reset':
      return formDialog(
        'Reset example data',
        '<p>Remove your changes in this mock and restore the example workspace?</p>',
        'Reset preview',
        async () => () => {
          localStorage.removeItem(keyName);
          location.reload();
        },
      );
    case 'connect':
      return connection();
    case 'collector':
      return connection(3);
    case 'verify':
      $('#verify').innerHTML =
        flag('Example trace received', 'green', 'CircleCheck') +
        link('view:list', 'See sessions', 'ArrowRight');
      return;
    case 'new': {
      let n = demo.agents.findIndex((g) => g.draft);
      if (n < 0)
        n =
          demo.agents.push({
            name: 'Untitled agent',
            draft: true,
            active: 0,
            variants: [
              {
                name: 'Original',
                model: demo.models.at(-1),
                description: 'First configuration',
                prompt: '',
                tools: [],
                skills: [],
                rules: [],
                chat: [],
              },
            ],
          }) - 1;
      demo.draft = true;
      return editAgent(n);
    }
    case 'save':
      if (!a.name.trim() || !v.prompt.trim()) return notify('Enter an agent name and system instructions.');
      if (demo.agents.some((other) => other !== a && other.name.toLowerCase() === a.name.toLowerCase()))
        return notify('Choose a unique agent name.');
      a.draft = false;
      demo.draft = false;
      persist();
      shell();
      return notify('Agent saved locally.');
    case 'edit':
      demo.tab = 0;
      return go('edit');
    case 'open':
      return editAgent(i);
    case 'variantList':
      demo.tab = 1;
      return go('edit');
    case 'select':
      demo.selected = i;
      demo.tab = 0;
      persist();
      return go('edit');
    case 'duplicate':
      return duplicate();
    case 'suggest': {
      const f = $('#activeForm').elements;
      if (!f.prompt.value.includes(handoff)) f.prompt.value += handoff;
      f.handoff.checked = true;
      return;
    }
    case 'compare':
      if (a.variants.length < 2) return duplicate();
      return newRun(null, true);
    case 'eval':
      return newRun();
    case 'promote':
      return promote(demo.selected);
    case 'winner':
      return promote(i);
    case 'clear':
      v.chat = [];
      persist();
      return render();
    case 'sample':
      return addMessage('I was charged twice for a $149 annual plan. Can you help?');
    case 'pii':
      return addMessage('Please check the duplicate charge on test card 4111 1111 1111 1111.');
    case 'trace':
      return openSession(v.chat[i].sid, { view: 'edit' });
    case 'capture':
      return capture(demo.records.details[v.chat[i].sid].case);
    case 'toggle': {
      if (state.view === 'models') v.model = demo.models[i];
      else {
        const k = { tools: 'tools', skills: 'skills', policies: 'rules' }[state.view];
        v[k] = v[k].includes(i) ? v[k].filter((n) => n !== i) : [...v[k], i];
      }
      persist();
      return render();
    }
    case 'testRule': {
      showDialog(
        'Test input redaction',
        `<div class="formbox">${area('sample', 'Sample input', 'Please check card 4111 1111 1111 1111.', '', '3')}<small>Uses the input rules enabled on ${esc(v.name)}.</small><div class="mini" id="outcome"></div>${btn('dev:checkRule', 'Test again', 'Play')}</div>`,
      );
      return developerAction('checkRule');
    }
    case 'checkRule':
      $('#outcome').textContent = filterText(v, $('[name=sample]').value);
      return;
    case 'models':
      return formDialog(
        'Add model',
        select('provider', 'Provider', ['Local endpoint', 'Hosted endpoint'], 'Local endpoint') +
          field('name', 'Model ID', '', 'my-model') +
          '<small>Simulated registration. No API key or network request is needed.</small>',
        'Add model',
        async (x) => {
          if (!x.name.trim() || demo.models.includes(x.name.trim())) throw Error('Choose a unique model ID.');
          demo.models.push(x.name.trim());
          v.model = x.name.trim();
          persist();
          return refresh;
        },
      );
    case 'groups':
      return showDialog(
        'Compare recorded groups',
        `<div class="formbox"><p>These are different conversations graded with the same billing checks. No replay or new judge calls.</p>${sheet(
          ['Variation', 'Sample size', 'Passed', 'Failed'],
          [
            ['Original', 1, 0, 1],
            ['Better handoff', 1, 1, 0],
          ].map((r) => row('', r)),
        )}</div>`,
      );
  }
}
const standardAct = act;
act = async (action, target) => {
  if (action.startsWith('devtab:')) {
    demo.tab = Number(action.split(':')[1]);
    persist();
    return render();
  }
  return standardAct(action, target);
};
document.addEventListener('input', (ev) => {
  const target = ev.target;
  if (!target.closest('.config')) return;
  const v = chosen();
  if (target.name === 'agentName') {
    agentNow().name = target.value;
    $('#main h1').textContent = target.value || 'Untitled agent';
  }
  if (target.name === 'prompt') v.prompt = target.value;
  if (target.name === 'model') v.model = target.value;
  if (target.dataset.list) {
    const k = target.dataset.list,
      i = Number(target.value);
    v[k] = target.checked ? [...v[k], i] : v[k].filter((n) => n !== i);
    target.closest('.fold').querySelector('summary small').textContent = v[k].length + ' enabled';
  }
  persist();
});
document.addEventListener('change', (ev) => {
  const el = ev.target;
  if (el.id === 'variation') developerAction('select', el.value);
  if (el.name === 'framework') connection(+el.value);
});
document.addEventListener('keydown', (ev) => {
  if (ev.target.closest('#compose') && ev.key === 'Enter' && !ev.shiftKey) {
    ev.preventDefault();
    ev.target.form.requestSubmit();
  }
});
document.addEventListener('submit', (ev) => {
  if (ev.target.id !== 'compose') return;
  ev.preventDefault();
  const text = ev.target.querySelector('textarea').value.trim();
  if (text) addMessage(text);
});

function agentSessions(a) {
  const rows = feed.sessions.filter((r) => r.agent === a.name);
  return sessionTable(rows).replace(
    /data-do="session:(\d+)"/g,
    (_, i) => 'data-do="session:' + feed.sessions.indexOf(rows[i]) + '"',
  );
}
