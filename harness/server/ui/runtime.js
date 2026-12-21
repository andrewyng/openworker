// Execution state comes exclusively from the SDK registry. A telemetry producer
// cannot create a connected agent by sending a span with the same label.
const runtimeUI = (() => {
  let hours = '24',
    selected = '',
    event = '',
    status = '',
    query = '';
  const connection = (a) =>
    serveView.connected(a) ? flag('Connected', 'green', 'Radio') : flag('Offline', 'muted');
  const rowAgent = (a) => space.runtime.sessions.filter((s) => s.agent === a.id);
  const windowPicker = () =>
    '<select class="choice" id="runtimeHours" aria-label="Runtime window">' +
    options(
      [
        ['1', 'Last hour'],
        ['24', 'Last 24 hours'],
        ['168', 'Last 7 days'],
      ],
      hours,
    ) +
    '</select>';
  const warning = () =>
    space.runtime.truncated
      ? '<p class="hint">Runtime metrics include only the latest 1,000 sessions in this window.</p>'
      : '';
  async function prepare(x) {
    x.runtime = await request('serve', { hours });
    for (const session of x.runtime.sessions) session.text = chatText(session.text);
    for (const session of x.sessions) session.question = chatText(session.question);
    for (const a of x.runtime.agents) for (const v of a.variants) v.rules = v.tools.filter((t) => t.guard);
  }
  function directory() {
    const { agents, sessions } = space.runtime;
    const rows = agents.map((a) => {
      const group = rowAgent(a),
        i = space.agents.indexOf(a.id);
      const count = (value, kind) => (value ? link('rt:' + kind + ':' + i, String(value)) : String(value));
      return row('ow:agent:' + i, [
        item('Bot', 'blue', a.name, a.id),
        connection(a),
        a.variants.length,
        count(group.length, 'all'),
        count(sum(group, 'hits'), 'guard'),
        group.some((s) => s.evaluated) ? count(sum(group, 'failures'), 'eval') : '—',
        serveView.p95(group),
      ]);
    });
    const extra = space.agents.filter((id) => !agents.some((a) => a.id === id));
    return (
      head('Agents', windowPicker(), 'Inspect SDK registrations and follow their traffic.') +
      '<section class="panel runtimeStats">' +
      stats([
        ['Connected now', agents.filter(serveView.connected).length + ' of ' + agents.length],
        ['Runtime sessions', sessions.length],
        ['Guardrail hits', sum(sessions, 'hits')],
        ['P95 latency', serveView.p95(sessions)],
      ]) +
      '</section>' +
      warning() +
      sheet(
        ['Agent', 'Connection', 'Variations', 'Sessions', 'Guardrail hits', 'Inline failures', 'P95 latency'],
        rows,
        'No agents have registered in this window.',
      ) +
      (extra.length
        ? '<h2 class="section-title below">Other observed agents</h2>' +
          sheet(
            ['Agent', 'Observed models', 'Sessions'],
            extra.map((id) => {
              const group = agentRows(id);
              return row('ow:agent:' + space.agents.indexOf(id), [
                item('Bot', 'blue', readable(id)),
                esc(observedModels(group).join(', ')),
                group.length,
              ]);
            }),
          )
        : '')
    );
  }
  function configuration(a) {
    const variation = a.variants.some((v) => v.name === selected) ? selected : a.variants[0].name;
    return '<div class="runtimePane panel">' + serveView.inspect(a, rowAgent(a), variation) + '</div>';
  }
  function sessionTabs() {
    return tabs(
      [
        ['monitor', 'Monitored', 'ChartNoAxesCombined'],
        ['runtime', 'Runtime', 'Server'],
      ],
      state.runtimeList ? 'runtime' : 'monitor',
      'rt',
    );
  }
  function matches(s) {
    return (
      (!agentFilter || s.agent === agentFilter) &&
      (!handoff.variation || s.variation === handoff.variation) &&
      (!status || s.state === status) &&
      (!event || (event === 'guard' ? s.hits : s.failures)) &&
      [s.id, s.title, s.text, s.variation, s.model]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase())
    );
  }
  function runtimeRows() {
    return sheet(
      ['Conversation', 'State', 'Guardrail hits', 'Inline failures', 'Turns', 'Latest activity'],
      space.runtime.sessions.flatMap((s, i) =>
        matches(s)
          ? [
              row('rt:trace:' + i, [
                item('MessagesSquare', 'blue', limit(s.text || s.id, 68), s.title + ' · ' + s.variation),
                serveView.statusTag(s),
                s.hits || '—',
                s.evaluated ? s.failures : '—',
                s.turns.length,
                date(s.last),
              ]),
            ]
          : [],
      ),
      'No runtime sessions match these filters.',
    );
  }
  function sessions() {
    const picker = (id, title, values, v) =>
      '<select class="choice slim" id="' +
      id +
      '" aria-label="' +
      title +
      '">' +
      options([['', title], ...values], v) +
      '</select>';
    const list = space.runtime.sessions;
    return (
      head(
        'Sessions',
        windowPicker(),
        'Execution history includes active sessions and turns recorded before monitoring began.',
      ) +
      sessionTabs() +
      warning() +
      '<div class="runtimeFilters row wrap"><label class="field">' +
      icon('Search') +
      '<input type="search" id="runtimeFind" placeholder="Search sessions" aria-label="Search runtime sessions" value="' +
      esc(query) +
      '"></label>' +
      picker('rtAgent', 'All agents', uniq([...space.agents, ...list.map((s) => s.agent)]), agentFilter) +
      picker(
        'rtVariation',
        'All variations',
        uniq([
          ...list.filter((s) => !agentFilter || agentFilter === s.agent).map((s) => s.variation),
          handoff.variation,
        ]),
        handoff.variation,
      ) +
      picker('rtState', 'All states', ['Active', 'Completed', 'Failed', 'Cancelled'], status) +
      picker(
        'rtEvent',
        'All events',
        [
          ['guard', 'Guardrail hits'],
          ['eval', 'Inline eval failures'],
        ],
        event,
      ) +
      link('rt:clear', 'Clear') +
      '</div><div id="runtimeRows">' +
      runtimeRows() +
      '</div>'
    );
  }
  function hasSession(id) {
    return (
      (state.runtimeList && /^[a-f0-9]{32}$/.test(id)) ||
      space.runtime.sessions.some((s) => s.id === id && s.pin === space.byID.get(id)?.revision)
    );
  }
  async function read(sid) {
    const data = await request('serve/session', { sid });
    if (space.byID.get(sid)?.revision === data.meta.pin) {
      const recorded = await request('session', { sid, app: state.service });
      data.online = recorded.online;
      data.case = recorded.case;
    } else data.runtimeOnly = true;
    return data;
  }
  const description = (m) =>
    [
      esc(m.title),
      esc(m.variation),
      esc(m.model),
      date(m.last),
      serveView.statusTag({ state: ['failed','completed','cancelled'].includes(m.status) ? readable(m.status) : 'Active' }),
    ].join(' · ');
  document.addEventListener('input', ({ target: t }) => {
    if (t.id === 'runtimeFind') {
      query = t.value;
      $('#runtimeRows').innerHTML = runtimeRows();
    }
  });
  document.addEventListener('change', ({ target: t }) => {
    if (!space?.runtime) return;
    switch (t.id) {
      case 'runtimeHours':
        hours = t.value;
        return refresh().catch(problem);
      case 'registered':
        selected = space.runtime.agents.find((a) => a.id === inspectedAgent).variants[+t.value].name;
        break;
      case 'rtAgent':
        agentFilter = t.value;
        handoff.variation = '';
        break;
      case 'rtVariation':
        handoff.variation = t.value;
        break;
      case 'rtEvent':
        event = t.value;
        break;
      case 'rtState':
        status = t.value;
        break;
      default:
        return;
    }
    render();
  });
  async function action(name, el) {
    const [prefix, op, key] = name.split(':');
    if (prefix === 'copy' && el.closest('.runtimePane')) return serveView.copy(el);
    if (prefix !== 'rt' && prefix !== 'variationSessions') return false;
    if (prefix === 'rt' && op === 'trace') {
      await openSession(space.runtime.sessions[key].id, { view: 'list' });
      return true;
    }
    event = status = query = '';
    if (prefix === 'variationSessions') {
      agentFilter = op;
      handoff.variation = space.runtime.agents.find((a) => a.id === op).variants[key].name;
    } else if (['guard', 'eval', 'all'].includes(op)) {
      agentFilter = space.agents[key];
      handoff.variation = '';
      if (op !== 'all') event = op;
    } else if (op === 'clear') {
      agentFilter = handoff.variation = '';
    }
    await go('list', { runtimeList: prefix !== 'rt' || op !== 'monitor', keepVariation: true });
    return true;
  }
  return {
    prepare,
    connection,
    directory,
    configuration,
    sessionTabs,
    sessions,
    hasSession,
    read,
    description,
    action,
  };
})();
