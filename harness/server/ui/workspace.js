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
 <div class="row">${cta('dev:open:' + workspace.focus, 'Open playground', 'Play')}${btn('dev:variantList', 'View variations', 'Layers')}</div></div>
 <div class="illustration" aria-hidden="true"><div class="stage">${icon('MessagesSquare')}<span>Conversation</span>${icon('CircleCheck', 'green')}</div><div class="stem"></div><div class="stage">${icon('Wrench')}<span>Tool call</span>${icon('CircleCheck', 'green')}</div><div class="stem"></div><div class="stage">${icon('ListChecks')}<span>Evaluation</span>${icon('CircleCheck', 'green')}</div></div></div>
 <div class="section-title spread"><h2>Continue working</h2>${link('dev:help', 'Workspace guide', 'CircleHelp')}</div>
 <div class="pathways">${nextStep('view:review', 'ClipboardCheck', 'Review a flagged session', reviewCount('Open') + ' open', 'amber')}${nextStep('view:test_sets', 'Database', 'Explore the test set', latestDocs('test_set')[0]?.name || 'Create or import test cases', 'aqua')}${nextStep('view:comparisons', 'GitCompareArrows', 'Compare variations', focused.variants.length + ' available · ' + focused.name, 'lilac')}</div>
 <div class="section-title spread"><h2>Recent sessions</h2>${link('view:list', 'View all sessions', 'ArrowRight')}</div>${sessionTable(feed.sessions.slice(0, 5))}`
  );
}
function directory() {
  return (
    head(
      'Agents',
      cta('dev:new', workspace.draft ? 'Resume draft' : 'New agent'),
      'Choose an agent to configure, try or compare.',
    ) +
    filterbar('agents') +
    sheet(
      ['Agent', 'Default variation', 'Model', 'Variations', 'Tools', ''],
      workspace.agents.flatMap((a, i) => {
        if (!hub.visible(a)) return [];
        const v = a.variants[a.active];
        return row('dev:open:' + i, [
          item('Bot', 'blue', a.name, a.draft ? 'Private draft' : (a.project || 'Local agent')),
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
    : '<span id="savechange">' +
      (v.dirty ? cta('dev:save', 'Save changes', 'Check') : '') +
      '</span>' +
      btn('dev:duplicate', 'Create variation', 'Plus') +
      (a.active !== workspace.selected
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
      String(workspace.tab),
      'devtab',
    ) +
    [
      playground,
      variationList,
      () => `<div class="below">${agentSessions(a)}</div>`,
      () =>
        `<div class="pathways below">${nextStep('view:test_sets', 'Database', 'Test sets', 'Review and edit test cases')}${nextStep('dev:eval', 'FlaskConical', 'Run evaluation', 'Choose a test set and evaluator')}${nextStep('dev:compare', 'GitCompareArrows', 'Compare variations', 'Use identical cases for both')}</div>`,
    ][workspace.tab]()
  );
}
function variationList() {
  if(agentNow().project)return hub.variations([agentNow()]);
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
  const form= `<div class="formbox config">${agentNow().draft ? field('agentName', 'Agent name', agentNow().name) : ''}
 <div class="spread">${tag(v)}${link('dev:models', 'Add model', 'Plus')}</div>
 ${select('model', 'Model', workspace.models, v.model)}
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
 <small>Tools use a local example order and test case ledger. Save changes to create a revision.</small></div>`;
 if(!v.managed)return form;
 return form.replaceAll('<select ','<select disabled ').replaceAll('<textarea ','<textarea readonly ').replaceAll('<input ','<input disabled ').replace('Save changes to create a revision.','Managed in the repository. Create a variation to try edits.');
}
function playground() {
  const a = agentNow(),
    v = chosen(),
    last = v.chat.at(-1);
  return `<div class="studio"><section class="rail"><div class="railhead">${icon('Settings2')}<b>Configuration</b><span class="grow"></span><span class="muted saved">${a.draft ? 'Draft' : v.dirty ? 'Unsaved changes' : 'Saved locally'}</span></div>
 ${configure(v)}</section>
 <section class="chatspace"><div class="railhead">${icon('MessagesSquare')}<b>Try agent</b><span class="grow"></span><select aria-label="Variation" id="variation">${options(
   a.variants.map((x, i) => [i, x.name]),
   workspace.selected,
 )}</select>${ib('dev:clear', 'RefreshCw', 'Start a new chat')}</div>
 <div class="dialogue" id="messages">${
   v.chat.length
     ? v.chat
         .map(
           (m, i) =>
             `<article><strong>You</strong><p>${esc(m.input)}</p>${m.redacted ? flag('Sensitive data redacted', 'amber', 'ShieldCheck') : ''}<div class="row who">${tile('Bot', 'blue')}<strong>${esc(a.name)}</strong></div><p>${replyText(m.reply)}</p><div class="sideactions"><small>${esc(m.tokens ?? '—')} tokens · ${ms(m.ms)}</small>${link('dev:trace:' + i, 'Open trace', 'ArrowUpRight')}${link('dev:capture:' + i, 'Save case', 'Plus')}</div></article>`,
         )
         .join('')
     : `<div class="emptychat">${tile('MessagesSquare', 'blue')}<h2>Start a conversation</h2><p>Test ${esc(v.name)} with a sample message or write your own.</p>${btn('dev:sample', 'I was charged twice. Can you help?', 'ArrowUpRight')}${btn('dev:pii', 'Try an example with a card number', 'ShieldCheck')}</div>`
 }</div>
 <form class="composer" id="compose"><textarea aria-label="Message" placeholder="Message ${esc(a.name)}…" rows="2" maxlength="3000" required></textarea><div class="spread"><small>${esc(v.model)} · ${workspace.capture ? 'Content capture on' : 'Metadata only'}</small><button class="primary" aria-label="Send message" type="submit">${icon('ArrowUp')}</button></div></form>
 </section>
 <section class="inspector"><div class="railhead">${icon('ListTree')}<b>Activity</b></div>
 ${
   last
     ? `<div class="stack activity"><small>Latest turn · ${ms(last.ms)}</small>${last.effects
         .filter((e) => e.rule)
         .map((e) => flag(esc(e.rule + ' · ' + e.action), 'amber', 'ShieldCheck'))
         .join(
           '',
         )}<b>${last.tools.length} tool calls</b>${last.tools.map((name, i) => `<details class="fold"><summary>${icon('Wrench')}<code>${esc(name)}</code>${icon('ChevronDown')}</summary><p>${esc(last.calls[i].outcome)}</p>${rawBlock(last.calls[i], 'call')}</details>`).join('')}
 ${link('dev:trace:' + (v.chat.length - 1), 'Full trace', 'ArrowUpRight')}</div>`
     : `<div class="activity"><p>Tool calls and guardrail decisions will appear here.</p><div class="stack">${v.tools.map((i) => `<small class="row">${icon('Wrench')}${catalogue[i][0]}</small>`).join('')}</div></div>`
 }</section></div>`;
}
function resources() {
  const model = state.view === 'models',
    policy = state.view === 'policies',
    skill = state.view === 'skills',
    v = chosen();
  const list = model
    ? workspace.models.map((m, i) => [m, workspace.modelHost])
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
          esc(
            model
              ? desc
              : policy
                ? i === 3
                  ? 'Agent output'
                  : 'User input'
                : skill
                  ? 'With instructions'
                  : kind,
          ),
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
  if (agentNow().variants[index].pin !== cfg.pins?.[1])
    return '<small>Configuration changed · compare again</small>';
  return btn('dev:winner:' + index, 'Make default', 'Check');
}

function connection(kind = 0) {
  const names = ['Agent harness SDK', 'LangChain', 'OpenAI Agents SDK', 'OpenTelemetry'];
  const snippets = [
    'const service = await Harness.connect({\n  url: process.env.OW_SERVER_URL,\n  namespace: "default",\n  credentials: { tokenEnv: "OW_APP_TOKEN" }\n});\nconst agent = await service.agent("support-assistant");\nconst chat = await agent.newSession();\nawait chat.send("Check a duplicate payment");',
    'from openinference.instrumentation.langchain import LangChainInstrumentor\nfrom openinference.instrumentation import using_session\n\nLangChainInstrumentor().instrument(tracer_provider=provider)\nwith using_session(session_id="conversation-42"):\n    chain.invoke("Check a duplicate payment")',
    'from openinference.instrumentation.openai_agents import OpenAIAgentsInstrumentor\nfrom openinference.instrumentation import using_session\n\nOpenAIAgentsInstrumentor().instrument(tracer_provider=provider)\nwith using_session(session_id="conversation-42"):\n    Runner.run_sync(agent, "Check a duplicate payment")',
    'OTEL_SERVICE_NAME=billing-demo\nOTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf\nOTEL_EXPORTER_OTLP_TRACES_ENDPOINT=$OW_SERVER_URL/v1/traces\nOTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Bearer%20$INGEST_TOKEN',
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
 ${rawBlock(snippets[kind].replace('support-assistant', agentNow().id || 'support-assistant'), 'snippet')}
 ${kind ? `<small>Use one session ID per conversation. ${link('dev:collector', 'See exporter settings', 'ArrowRight')}</small>` : link('dev:collector', 'Already running your own agent? Forward traces.', 'ArrowRight')}
 <small>Use the private setup values printed by your server.</small><div id="verify">${cta('dev:verify', 'Check for sessions', 'Play')}</div></div>`,
  );
}
function editAgent(i) {
  hub.selectOne();
  workspace.focus = i;
  state.service = agentNow().service || 'draft';
  workspace.selected = agentNow().active;
  workspace.tab = 0;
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
      select('model', 'Model', workspace.models, v.model) +
      area('prompt', 'System instructions', v.prompt, '', 7) +
      `<div>${link('dev:suggest', 'Add billing handoff instructions', 'Plus')}</div><label class="option"><input type="checkbox" name="handoff" ${v.tools.includes(2) ? 'checked' : ''}>Enable open_case</label>`,
    'Create variation',
    async (x) => {
      const name = x.name.trim();
      if (!name || a.variants.some((t) => t.name.toLowerCase() === name.toLowerCase()))
        throw Error('Choose a unique variation name.');
      const tools = v.tools.filter((t) => t !== 2);
      if (x.handoff) tools.push(2);
      const copy = {
        ...v,
        managed: false,
        tools,
        name,
        description: x.description,
        prompt: x.prompt,
        model: x.model,
        pin: null,
      };
      await publish(a, copy);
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
      await update(
        { action: 'default', family: a.id, pin: v.pin, expected: a.variants[a.active].pin },
        a.id,
        v.name,
      );
      workspace.tab = 1;
      return () => go('edit');
    },
  );
}
async function developerAction(action, b) {
  const a = agentNow(),
    v = chosen(),
    i = Number(b);
  switch (action) {
    case 'help':
    case 'project':
      return guide();
    case 'connect':
      return connection();
    case 'collector':
      return connection(3);
    case 'verify':
      return verify();
    case 'new': {
      let n = workspace.agents.findIndex((g) => g.draft);
      if (n < 0)
        n =
          workspace.agents.push({
            name: 'Untitled agent',
            draft: true,
            active: 0,
            variants: [
              {
                name: 'Original',
                model: workspace.models.at(-1),
                description: 'First configuration',
                prompt: '',
                tools: [],
                skills: [],
                rules: [],
                chat: [],
              },
            ],
          }) - 1;
      workspace.draft = true;
      return editAgent(n);
    }
    case 'save':
      return saveCurrent();
    case 'edit':
      workspace.tab = 0;
      return go('edit');
    case 'open':
      return editAgent(i);
    case 'variantList':
      workspace.tab = 1;
      return go('edit');
    case 'select':
      workspace.selected = i;
      workspace.tab = 0;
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
      if (a.draft) return notify('Save the agent first.');
      if (a.variants.some((x) => x.dirty)) return notify('Save changes before comparing.');
      if (a.variants.length < 2) return duplicate();
      if (feed.versions.length < 2)
        return notify('Two runnable variations are required. Check the provider and approval settings.');
      return newRun(null, true);
    case 'eval':
      return newRun();
    case 'promote':
      if (v.dirty) return notify('Save changes before promoting.');
      return promote(workspace.selected);
    case 'winner':
      return promote(i);
    case 'clear':
      v.chat = [];
      v.session = null;
      persist();
      return render();
    case 'sample':
      return addMessage('I was charged twice for a $149 annual plan. Can you help?');
    case 'pii':
      return addMessage('Please check the duplicate charge on test card 4111 1111 1111 1111.');
    case 'trace':
      return openSession(v.chat[i].sid, { view: 'edit' });
    case 'capture':
      return capture((await request('session', { app: a.service, sid: v.chat[i].sid })).case);
    case 'toggle': {
      if (v.managed) return notify('Change this variation in the project files, then plan and apply.');
      if (state.view === 'models') v.model = workspace.models[i];
      else {
        const k = { tools: 'tools', skills: 'skills', policies: 'rules' }[state.view];
        v[k] = v[k].includes(i) ? v[k].filter((n) => n !== i) : [...v[k], i];
      }
      if (!a.draft) await publish(a, v);
      else persist();
      return refresh();
    }
    case 'testRule': {
      showDialog(
        'Test input redaction',
        `<div class="formbox">${area('sample', 'Sample input', 'Please check card 4111 1111 1111 1111.', '', '3')}<small>Uses the input rules enabled on ${esc(v.name)}.</small><div class="mini" id="outcome"></div>${btn('dev:checkRule', 'Test again', 'Play')}</div>`,
      );
      return developerAction('checkRule');
    }
    case 'checkRule':
      $('#outcome').textContent = (
        await post('workspace/test', {
          input: $('[name=sample]').value,
          rules: v.rules.map((n) => presets[n]),
        })
      ).text;
      return;
    case 'models':
      return modelDialog();
    case 'groups':
      return groupsDialog();
  }
}
function replyText(value) {
  return esc(value)
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replaceAll('\n', '<br>');
}
const standardAct = act;
act = async (action, target) => {
  if (action.startsWith('app:')) {
    const service = feed.services[Number(action.split(':')[1])];
    const index = workspace.agents.findIndex((a) => a.service === service);
    if (index !== -1) {
      workspace.focus = index;
      workspace.selected = agentNow().active;
      persist();
    }
  }
  if (
    action.startsWith('view:') &&
    ['agents', 'overview', 'tools', 'skills', 'policies', 'models'].includes(action.split(':')[1])
  )
    state.service = agentNow().service || 'draft';
  if (action.startsWith('dev:')) {
    const [, name, b] = action.split(':');
    if (busy && ['clear', 'save', 'duplicate', 'toggle', 'new', 'winner', 'promote'].includes(name))
      return notify('Wait for this turn to finish.');
    return developerAction(name, b);
  }
  if (action.startsWith('devtab:')) {
    workspace.tab = Number(action.split(':')[1]);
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
  if (!agentNow().draft) {
    v.dirty = true;
    $('.saved').textContent = 'Unsaved changes';
    $('#savechange').innerHTML = cta('dev:save', 'Save changes', 'Check');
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
  if (text) addMessage(text).catch(problem);
});

function agentSessions(a) {
  const rows = feed.sessions;
  return sessionTable(rows).replace(
    /data-do="session:(\d+)"/g,
    (_, i) => 'data-do="session:' + feed.sessions.indexOf(rows[i]) + '"',
  );
}
