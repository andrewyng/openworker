// Observe owns the session inspector and its actions. Serve owns navigation and the read-only lists.
const serveView = (() => {
  let agents = [],
    sessions = [],
    snapshot = {},
    sequence = 0;
  const byAgent = (id) => agents.find((a) => a.id === id);
  const names = { agents: ['Agents', 'Bot'], sessions: ['Sessions', 'MessagesSquare'] };
  const panel = (name, html, actions = '') =>
    '<section class="panel">' + (name ? cardHead(name, actions) : '') + html + '</section>';
  const lines = (pairs) =>
    pairs.map(([k, v]) => '<div class="sinfo"><span>' + k + '</span><div>' + v + '</div></div>').join('');
  const copyBlock = (value) =>
    '<div class="smono"><pre>' + esc(value) + '</pre>' + ib('copy', 'Copy', 'Copy text') + '</div>';
  const pageTitle = (k) => names[k]?.[0] || 'Agents';
  const choose = (label, id, items, value) =>
    '<select id="' + id + '" aria-label="' + label + '">' + options(items, value) + '</select>';
  function shell(active) {
    const nav = (k) =>
      button(
        'go:' + k,
        icon(names[k][1]) + '<span>' + pageTitle(k) + '</span>',
        'navlink ' + (active === k ? 'active' : ''),
        pageTitle(k),
      );
    app.innerHTML = `<header class="top"><div class="group">
  ${ib('menu', 'PanelLeft', 'Open navigation').replace('iconbutton', 'iconbutton mobile')}
  ${button('go:agents', logo + '<strong>OpenWorker</strong>', 'brand')}</div>
  <div class="toptools">${ib('refreshServe', 'RefreshCw', 'Refresh')}${ib('copyurl', 'Copy', 'Copy page link').replace('iconbutton', 'iconbutton copyurl')}
  <i class="divider"></i><span class="serve-label">${icon('Server')}Serve</span>${ib('theme', document.documentElement.dataset.theme === 'dark' ? 'Sun' : 'Moon', 'Change theme')}</div></header>
  <aside>${nav('agents')}${nav('sessions')}
  <div class="navfoot">${button('settings', icon('Settings') + '<span>Server settings</span>', 'navlink', 'Server settings')}<div class="spread"><small>Local server</small>${ib('compact', document.body.classList.contains('compact') ? 'PanelRightOpen' : 'PanelLeft', document.body.classList.contains('compact') ? 'Expand sidebar' : 'Collapse sidebar')}</div></div></aside>
  <main><div class="inner" id="main"></div></main>`;
  }
  const windows = [
    ['1', 'Last hour'],
    ['24', 'Last 24 hours'],
    ['168', 'Last 7 days'],
  ];
  const statuses = ['Active', 'Completed', 'Failed', 'Cancelled'];
  const signals = [
    ['', 'All events'],
    ['guard', 'Guardrail hits'],
    ['eval', 'Inline eval failures'],
  ];
  const age = (n) =>
    n < 1
      ? 'Just now'
      : n < 60
        ? n + ' min ago'
        : n < 1440
          ? Math.floor(n / 60) + ' hr ago'
          : Math.floor(n / 1440) + ' days ago';
  const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
  const duration = (ms) => (ms == null ? '—' : (ms / 1000).toFixed(2) + 's');
  const panelInfo = (title, values) => panel(title, lines(values));
  const arrow = icon('ChevronRight', 'twist');
  const statusTag = (s) =>
    flag(s.state, s.state === 'Completed' ? 'green' : s.state === 'Active' ? 'blue' : 'red');
  const connected = (a) => a.variants.some((v) => v.online);

  let route, params, visible, scoped;
  function p95(rows) {
    const times = rows
      .flatMap((s) => s.turns)
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    return duration(times[Math.ceil(times.length * 0.95) - 1]);
  }
  function urlFor(page, values = {}) {
    const query = new URLSearchParams({ hours: params.hours, ...values });
    for (const [key, value] of [...query])
      if (!value || (key === 'hours' && value === '24')) query.delete(key);
    query.set('view', page);
    return '?' + query;
  }
  function goTo(page, values = {}, replace = false) {
    const url = urlFor(page, values);
    if (replace) history.replaceState(null, '', url);
    else if (url !== location.search) history.pushState(null, '', url);
    load();
  }
  const timeSelect = () => choose('Time window', 'hours', windows, params.hours);
  function readRoute() {
    const raw = location.search,
      page = new URLSearchParams(raw).get('view');
    route = page === 'sessions' ? 'sessions' : 'agents';
    const rawParams = Object.fromEntries(new URLSearchParams(raw));
    params = { hours: windows.some(([id]) => id === rawParams.hours) ? rawParams.hours : '24' };
    visible = agents;
    scoped = sessions;
    const a = selectable().find((a) => a.id === rawParams.agent);
    if (a) {
      params.agent = a.id;
    }
    if ((a ? [a] : selectable()).some((x) => x.variants.some((v) => v.name === rawParams.variation)))
      params.variation = rawParams.variation;
    if (route === 'sessions') {
      if (statuses.includes(rawParams.status)) params.status = rawParams.status;
      if (signals.some(([id]) => id === rawParams.event)) params.event = rawParams.event;
      if (rawParams.q) params.q = rawParams.q.slice(0, 160);
      if (/^[a-f0-9]{32}$/.test(rawParams.session)) params.session = rawParams.session;
    }
  }
  function kpi(symbol, title, value, extra = '') {
    return `<div class="metric"><div class="metric-name">${icon(symbol)}${title}</div><div class="metric-data"><b>${value}</b>${extra}</div></div>`;
  }
  function toolsFor(v) {
    return v.tools
      .map(
        (
          tool,
        ) => `<details class="entry"><summary>${arrow}${icon('Wrench', 'aqua')}<code>${esc(tool.name)}</code><small class="push">${v.online ? 'Available' : 'Unavailable'}</small></summary>
    <div class="bodyText">${esc(tool.description)}<div class="schemaTitle">Input schema</div>${copyBlock(JSON.stringify(tool.inputSchema, null, 2))}</div></details>`,
      )
      .join('');
  }
  function guardsFor(v) {
    return (
      v.rules
        .map((tool) => {
          const [name, toolName, method, rule] = [
            tool.guard.name,
            tool.name,
            tool.guard.method,
            tool.guard.description,
          ].map(esc);
          return `<details class="entry"><summary>${arrow}${icon('ShieldCheck', 'blue')}<b>${name}</b><code class="push">${toolName}</code>${flag(method, 'muted')}</summary>
      <div class="bodyText">${rule}${lines([
        ['Tool call', '<code>' + toolName + '</code>'],
        ['Enforcement', method],
        ['Timing', 'Before tool call'],
        ['Action', 'Block'],
      ])}</div></details>`;
        })
        .join('') || '<div class="bodyText">No guardrails registered for this variation.</div>'
    );
  }
  function inspector(a, rows) {
    const index = Math.max(
      0,
      a.variants.findIndex((v) => v.name === params.variation),
    );
    const v = a.variants[index],
      count = rows.filter((s) => s.variation === v.name).length;
    return `<div class="inspector">
    ${v.online ? '' : '<p class="offline">' + icon('Info') + 'Last known configuration. Application tools are unavailable while disconnected.</p>'}
    <div class="spread wrap"><div class="row wrap"><label for="registered" class="muted">Variation</label>
    ${choose(
      'Registered variation',
      'registered',
      a.variants.map((v, i) => [i, v.name]),
      index,
    )}</div>
    ${link('variationSessions:' + a.id + ':' + index, 'View ' + plural(count, 'session'), 'ArrowRight')}</div>
    <div class="definition">${lines([
      ['Last seen', age(v.seen)],
      ['Model', esc(v.model)],
      ['Instructions', esc(v.prompt)],
      ...(v.requireApproval ? [['Approval', 'Before each turn']] : []),
      ['Inline evals', v.checks.map(esc).join(', ') || 'None'],
    ])}</div>
    <div class="resources"><details><summary>${arrow}Tools ${flag(v.tools.length, 'muted')}</summary>${toolsFor(v)}</details>
    <details><summary>${arrow}Guardrails ${flag(v.rules.length, 'muted')}</summary>${guardsFor(v)}</details></div>
    </div>`;
  }
  function agentRow(a) {
    const rows = scoped.filter((s) => s.agent === a.id),
      expanded = params.agent === a.id;
    const hits = sum(rows, 'hits'),
      fails = sum(rows, 'failures'),
      evaluated = rows.some((s) => s.evaluated);
    const count = (value, event, label, tone) =>
      value
        ? button(
            'drill:' + a.id + ':' + event,
            String(value),
            'num ' + tone,
            'View ' + esc(a.name) + ' ' + label,
          )
        : '<span class="muted">' + value + '</span>';
    return `<div class="registration ${expanded ? 'open' : ''}">
    <div class="agentRow" data-expand="${a.id}">
    <button type="button" data-do="expand:${a.id}" aria-expanded="${expanded}" class="who">
    ${arrow}${tile('Bot', 'blue')}<span><b>${esc(a.name)}</b><small><i class="dot ${connected(a) ? 'green' : 'muted'}"></i>${connected(a) ? 'Connected' : 'Offline · ' + age(a.seen)}</small></span></button>
    <span class="nvar muted">${a.variants.length}</span>
    <span>${count(rows.length, '', 'sessions', 'blue')}</span>
    <span>${count(hits, 'guard', 'guardrail hits', 'amber')}</span>
    <span>${evaluated ? count(fails, 'eval', 'inline eval failures', 'red') : '<span title="No inline evaluations reported" class="muted">—</span>'}</span>
    <span>${p95(rows)}</span></div>
    ${expanded ? inspector(a, rows) : ''}
  </div>`;
  }
  function agentsPage() {
    return (
      head('Agents', timeSelect(), 'Agents seen by this server during the selected period.') +
      `<section class="metrics panel">
    ${kpi('Bot', 'Connected now', visible.filter(connected).length, '<small>of ' + visible.length + '</small>')}
    ${kpi('MessagesSquare', 'Sessions', scoped.length)}
    ${kpi('ShieldCheck', 'Guardrail hits', sum(scoped, 'hits'))}
    ${kpi('Timer', 'P95 latency', p95(scoped))}
    </section>
    <section class="panel registry"><div class="agentRow labels"><span>Agent</span><span class="nvar">Variations</span><span>Sessions</span><span>Guardrail hits</span><span>Inline eval<br>failures</span><span>P95 latency</span></div>
    ${visible.map(agentRow).join('') || none('No agents seen in this period. Connect your application and refresh.')}</section>
    <div class="spread wrap footnote"><small>— &nbsp; No data reported</small>${link('metrics', 'About these metrics', 'Info')}</div>`
    );
  }
  function filtered() {
    const q = (params.q || '').trim().toLowerCase();
    return scoped.filter(
      (s) =>
        (!params.agent || s.agent === params.agent) &&
        (!params.variation || s.variation === params.variation) &&
        (!params.status || params.status === s.state) &&
        (!params.event || (params.event === 'guard' ? s.hits : s.failures)) &&
        [s.id, s.text, s.title, s.variation, s.model].join(' ').toLowerCase().includes(q),
    );
  }
  function sessionRows() {
    const rows = filtered();
    return `<div class="sessionHeader spread"><small>${plural(rows.length, 'session')}</small><small>Newest first</small></div><section class="panel">
    ${
      rows
        .map((s) =>
          button(
            'trace:' + s.id,
            tile('MessagesSquare', 'blue') +
              '<span class="grow"><b>' +
              esc(chatText(s.text) || 'Session ' + short(s.id)) +
              '</b><small>' +
              esc(s.title) +
              ' · ' +
              esc(s.variation) +
              ' · ' +
              plural(s.turns.length, 'turn') +
              '</small></span>' +
              (s.hits ? flag('Guardrail hit', 'amber', 'ShieldBan') : '') +
              (s.failures ? flag('Inline eval failed', 'red', 'CircleX') : '') +
              '<span class="state">' +
              statusTag(s) +
              '</span><small class="stamp">' +
              age(s.age) +
              '</small>' +
              icon('ChevronRight', 'muted'),
            'sessionRow',
          ),
        )
        .join('') || none('No sessions match these filters.', link('clear', 'Clear filters'))
    }
    </section>`;
  }
  function sessionsPage() {
    const list = selectable(),
      a = list.find((x) => x.id === params.agent);
    const vars = (
      a ? a.variants : [...new Map(list.flatMap((a) => a.variants).map((v) => [v.name, v])).values()]
    ).map((v) => v.name);
    return (
      head('Sessions', timeSelect(), 'Inspect conversations, model calls and application tools.') +
      `<div class="controls"><label class="field">${icon('Search')}<input type="search" aria-label="Search sessions" id="search" maxlength="160" placeholder="Search sessions" value="${esc(params.q || '')}"></label>
    ${choose('Agent', 'agent', [['', 'All agents'], ...list.map((a) => [a.id, a.name])], params.agent || '')}
    ${choose('Variation', 'variation', [['', 'All variations'], ...vars], params.variation || '')}
    ${choose('Status', 'status', [['', 'All statuses'], ...statuses], params.status || '')}
    ${choose('Event', 'event', signals, params.event || '')}${link('clear', 'Clear')}</div>
    <div id="results">${sessionRows()}</div>`
    );
  }
  // A session can outlive a registration. Keep its pinned variation filterable.
  function selectable() {
    const list = new Map(agents.map((a) => [a.id, { ...a, variants: [...a.variants] }]));
    for (const s of sessions) {
      if (!list.has(s.agent)) list.set(s.agent, { id: s.agent, name: s.title, variants: [] });
      const a = list.get(s.agent);
      if (!a.variants.some((v) => v.name === s.variation)) a.variants.push({ name: s.variation });
    }
    return [...list.values()];
  }
  function renderSession() {
    const m = state.detail.meta;
    const current = byAgent(m.agent)?.variants.some((v) => v.pin === m.pin);
    const title = esc(m.title) + ' · ' + esc(m.variation);
    const description =
      (current ? link('definition:' + m.agent, title, 'GitBranch') : title + ' · ' + esc(m.pin)) +
      ' &nbsp; · &nbsp; ' +
      esc(m.model) +
      ' &nbsp; · &nbsp; ' +
      date(m.last);
    const status = m.status[0].toUpperCase() + m.status.slice(1);
    $('#main').innerHTML = detail((name) =>
      head(name, statusTag({ state: statuses.includes(status) ? status : 'Active' }), description),
    );
  }
  // The combined dashboard owns its own navigation. Share just the read-only inspector.
  if (document.body.dataset.runtime) {
    return { connected, p95, statusTag, inspect(a, rows, variation) {
      params = {variation};
      return inspector(a, rows);
    }, copy: el => action('copy',el) };
  }
  feed = { sdk: true, builtin: true, renderSession };
  state.service = 'serve';
  async function load() {
    const requestId = ++sequence;
    ++epoch;
    readRoute();
    document.body.classList.remove('showmenu');
    shell(route);
    document.title = pageTitle(route) + ' · OpenWorker Serve';
    try {
      const data = await request('serve', { hours: params.hours });
      if (requestId !== sequence) return;
      snapshot = data;
      agents = data.agents;
      for (const a of agents) for (const v of a.variants) v.rules = v.tools.filter((t) => t.guard);
      sessions = data.sessions;
      readRoute();
      if (params.session) return await openSession(params.session, { view: 'list' });
      const warning = data.truncated
        ? '<p class="offline">Showing the latest 1,000 active sessions. Counts and latency cover this subset.</p>'
        : '';
      $('#main').innerHTML = warning + (route === 'agents' ? agentsPage() : sessionsPage());
    } catch (error) {
      if (requestId === sequence)
        $('#main').innerHTML = none(
          error.message.replace('printed by Observe', 'printed by Serve'),
          link('refreshServe', 'Retry'),
        );
    }
  }
  window.addEventListener('popstate', () => {
    dialog.close();
    load();
  });
  document.addEventListener('change', ({ target: t }) => {
    if (t.id === 'registered')
      return goTo('agents', { ...params, variation: byAgent(params.agent).variants[+t.value].name });
    if (!['hours', 'agent', 'variation', 'status', 'event'].includes(t.id)) return;
    const next = { ...params, [t.id]: t.value };
    if (t.id === 'agent') delete next.variation;
    goTo(route, next);
  });
  document.addEventListener('input', ({ target: t }) => {
    if (t.id !== 'search') return;
    params.q = t.value;
    history.replaceState(null, '', urlFor(route, params));
    $('#results').innerHTML = sessionRows();
  });
  document.addEventListener('click', (e) => {
    const row = e.target.closest('[data-expand]');
    if (row && !e.target.closest('[data-do]')) row.querySelector('.who').click();
  });
  async function action(name, el) {
    const [command, arg, n] = name.split(':');
    switch (command) {
      case 'refreshServe':
        load();
        break;
      case 'search':
        $('#search')?.focus();
        break;
      case 'go':
        goTo(arg);
        break;
      case 'expand':
        goTo('agents', { agent: params.agent === arg ? '' : arg });
        break;
      case 'variationSessions':
        goTo('sessions', { agent: arg, variation: byAgent(arg).variants[n].name });
        break;
      case 'definition':
        goTo('agents', { agent: arg, variation: state.detail.meta.variation });
        break;
      case 'drill':
        goTo('sessions', { agent: arg, event: n });
        break;
      case 'trace':
        goTo('sessions', { ...params, session: arg });
        break;
      case 'back':
        goTo('sessions', { ...params, session: '' });
        break;
      case 'clear':
        goTo('sessions');
        break;
      case 'compact': {
        const compact = document.body.classList.toggle('compact');
        el.innerHTML = icon(compact ? 'PanelRightOpen' : 'PanelLeft');
        el.title = compact ? 'Expand sidebar' : 'Collapse sidebar';
        el.setAttribute('aria-label', el.title);
        break;
      }
      case 'settings':
        showDialog(
          'Server settings',
          panelInfo('Serve', [
            ['Runtime', esc(snapshot.runtimeUrl)], ['Dashboard', esc(location.origin)],
            ['Registration', 'Agent harness SDK'],
            ['Tool execution', 'Connected application'],
            ['Storage', 'Local SQLite'],
            ['Message and tool content', snapshot.capture ? 'Visible for captured turns' : 'Hidden'],
            ['Trace export', snapshot.export ? 'OTLP over HTTP' : 'Off'],
          ]),
        );
        break;
      case 'metrics':
        showDialog(
          'About these metrics',
          lines([
            [
              'Connected now',
              'Agents with an active SDK connection. Offline rows retain their last registered configuration.',
            ],
            ['Sessions', 'Conversations with turns started during the selected period.'],
            ['Guardrail hits', 'Tool calls blocked before execution.'],
            [
              'Inline eval failures',
              'Failed checks reported by the application. A dash indicates no graded checks.',
            ],
            [
              'P95 latency',
              '95% of completed turns finished within this time, including queueing, tools and inline checks.',
            ],
          ]),
        );
        break;
      case 'copy':
      case 'copyurl': {
        const value =
          command === 'copy'
            ? el.previousElementSibling.textContent
            : location.origin + location.pathname + location.search;
        try {
          await navigator.clipboard.writeText(value);
          el.innerHTML = icon('Check', 'green');
          setTimeout(() => (el.innerHTML = icon('Copy')), 1500);
        } catch {
          showDialog('Copy text', '<textarea readonly rows="7">' + esc(value) + '</textarea>');
          $('dialog textarea').select();
        }
        break;
      }
      default:
        return false;
    }
    return true;
  }
  load();
  return { action };
})();
if (!document.body.dataset.runtime) window.perspectiveAction = serveView.action;
