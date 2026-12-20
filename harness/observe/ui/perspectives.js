// Observe shell for application-owned execution. Shared trace, review and quality screens stay in app.js and quality.js.
const panelBox = (name, action, html) =>
  `<section class="panel box">${cardHead(name, action)}${html}</section>`;
const viewLink = (id, label = 'View all') => link('view:' + id, label, 'ArrowRight');
const figure = (action, ic, tone, name, desc, extra = '') =>
  button(
    action,
    tile(ic, tone) +
      '<span class="figure-label"><b>' +
      esc(name) +
      '</b><small>' +
      esc(desc) +
      '</small></span>' +
      extra +
      icon('ChevronRight', 'muted'),
    'record-line',
  );
shell = function perspectiveShell() {
  document.body.classList.toggle('testing', ['testing','agents','overview','guard','online','monitorReports'].includes(state.view));
  document.body.classList.toggle('dualLens', !!space.monitoring);
  const section = (name, items) =>
    `<div class="navgroup"><div class="navtitle">${name}</div>${items.map((i) => nav(...i)).join('')}</div>`;
  app.innerHTML = `<header class="top"><div class="group">
 ${ib('menu', 'PanelLeft', 'Open navigation').replace('iconbutton', 'iconbutton mobile')}
 ${button('view:overview', logo + '<strong>OpenWorker</strong>', 'brand')}<i class="divider"></i>
 ${button('ow:project', icon('FolderOpen') + '<span>' + esc(projectName()) + '</span>' + icon('ChevronDown'), 'project-name', 'Switch project')}</div>
 ${!space.prod?'':button('search', icon('Search') + '<span>Search sessions</span><kbd>⌘ K</kbd>', 'search', 'Search sessions')}
 <div class="toptools">${ib('reload', 'RefreshCw', 'Refresh')}<i class="divider"></i>${monitoring.switcher()}${ib('theme', document.documentElement.dataset.theme === 'dark' ? 'Sun' : 'Moon', 'Change theme')}</div></header>
 <aside>${nav('overview', 'LayoutDashboard')}
 ${section('Observe', [
   ['agents', 'Bot'],
   ['list', 'MessagesSquare'],
   ...(space.monitor&&space.visible.some(s=>s.scores)?[['inline','FlaskConical']]:[]),
 ])}
 ${space.monitor ? monitoring.menu(section) : testing.menu()}
 <div class="navfoot">${nav('settings', 'Settings')}<div class="spread"><small>${space.prod ? 'Production' : 'Local workspace'}</small>${ib('collapse', 'PanelLeft', 'Collapse sidebar')}</div></div></aside>
 <main><div class="inner" id="main"></div></main>`;
  render();
  if (space.partial)
    $('#main').insertAdjacentHTML('afterbegin', '<small>Latest 5,000 sessions in this application</small>');
};

const perspectivePrefs = JSON.parse(sessionStorage.getItem('ow-perspectives') || '{}');
let space,
  agentFilter = perspectivePrefs.agent || '',
  agentTab = 'summary',
  activityTab = 'recordings',
  inspectedAgent = '';
const uniq = (xs) => [...new Set(xs.filter(Boolean))];
const readable = (s) =>
  String(s || '')
    .replace(/[-_]/g, ' ')
    .replace(/^\w/, (c) => c.toUpperCase())
    .replace(/\bsdk\b/gi, 'SDK')
    .replace(/\blangchain\b/gi, 'LangChain');
const projectLabel = (id) =>
  localStorage.getItem('ow-name:' + id) || (space?.app === id && space.projectName) || readable(id);
const projectName = () => projectLabel(state.service) || 'New project';
const observedModels = (rows) => uniq(rows.flatMap((s) => s.models ?? [s.model]));
const sessionName = (s) => s.question || s.test || short(s.id);
const agentName = (s) => s.agent || 'Unclassified';
const variationKey = s => s.variation || '@default';
const variationLabel = v => v === '@default' ? 'Default' : readable(v);
const variationName = s => variationLabel(variationKey(s));
const hasPairs = (r) => (r.config.selector.sides?.length||0) >= 2;
const variationNames = (r) =>
  r.config.selector.sides?.map((s) => readable(s.variation)).join(' vs ') || 'Selected sessions';
const qualityPost = (op, data) => request('v1/quality/' + op, {}, { app: state.service, ...data });
const promptButton = () => (space.prod ? '' : btn('ow:prompt', 'Copy coding assistant prompt', 'CodeXml'));
const agentRows = (a) => space.visible.filter((s) => agentName(s) === a);
const titlesForAgent = ['Overview', 'Variations', 'Sessions', 'Eval runs'];
const uniqueAgents = (xs) => uniq(xs.map(agentName));
const reportTitle = (r) => r.config.name;
function remember() {
  sessionStorage.setItem(
    'ow-perspectives',
    JSON.stringify({ app: state.service, agent: agentFilter }),
  );
}
async function perspectiveContext() {
  const x = await request('v1/overview', { app: state.service });
  if (x.prod && state.view==='testing') state.view='overview';
  if (!x.prod) await testing.load(x);
  if (x.runtimeService && x.runtimeService === x.app) await runtimeUI.prepare(x);
  await monitoring.prepare(x);
  const registered = (x.runtime?.agents || []).map(a=>a.id);
  if (![...uniqueAgents(x.sessions), ...registered].includes(agentFilter)) agentFilter = '';
  x.visible = x.sessions;
  x.agents = uniq([...registered, ...uniqueAgents(x.visible), agentFilter]);
  x.filtered = x.visible.filter((s) => !agentFilter || agentName(s) === agentFilter);
  x.visibleIDs = new Set(x.filtered.map((s) => s.id));
  x.byID = new Map(x.sessions.map((s) => [s.id, s]));
  x.shownReports = x.reports.filter((r) => {
    const sel = r.config.selector;
    if (sel.sessions) return sel.sessions.every((id) => x.visibleIDs.has(id));
    return sel.sides.every((side) => {
      const matches = x.sessions.filter(
        (s) =>
          s.batch === side.run &&
          s.variation === side.variation &&
          s.agent === sel.agent &&
          s.project === sel.project &&
          s.test_set === sel.test_set.id &&
          String(s.rev) === String(sel.test_set.rev),
      );
      return matches.length && matches.every((s) => x.visibleIDs.has(s.id));
    });
  });
  return x;
}
const perspectiveIssues = (x) => x.issues.filter((r) => x.visibleIDs.has(r.session));
function installPerspective(x, f, l) {
  space = x;
  monitoring.activate(x,l);
  if(!x.monitor){
    if(['online','review','inline','guard'].includes(state.view))state.view='overview';
    activityTab='recordings';
  }
  if (!l) return;
  if (state.view === 'edit' && !x.agents.includes(inspectedAgent)) state.view = 'agents';
  const q = (state.view==='list'?state.search:'').toLowerCase();
  const match = (s) =>
    [s.id, s.question, s.agent, s.variation, s.model, s.tag, s.batch, s.test].some((v) =>
      String(v || '')
        .toLowerCase()
        .includes(q),
    );
  let list = x.filtered.filter(match).filter(s=>(!handoff.variation||variationKey(s)===handoff.variation)&&(!handoff.batch||s.batch===handoff.batch));
  if (state.view === 'inline' || state.view === 'guard')
    list = list.filter((s) => (state.view === 'inline' ? s.scores : s.guards));
  if (state.view === 'list') {
    list = list.filter(sessionMatch);
    if (x.monitor) list = insights.filter(list);
    // Sort the filtered window before pagination. Keep the service index intact
    // so row links still resolve to the same session in either direction.
    const direction = state.oldestFirst ? 1 : -1;
    list.sort((a, b) => direction * (a.end - b.end));
  }
  f.sessions = list.slice(state.offset, state.offset + 101);
  const issues = perspectiveIssues(x);
  l.counts = ['Open', 'Confirmed', 'Dismissed'].map((status) => ({
    status,
    count: issues.filter((x) => x.state === status).length,
  }));
  const selectedReview = l.reviews.find((r) => r.id === state.review);
  l.reviews = issues
    .filter((r) => r.state === state.queue)
    .slice(state.reviewPage, state.reviewPage + 100)
    .map((r) =>
      r.id === selectedReview?.id
        ? selectedReview
        : {
            ...r,
            sid: r.session,
            report: { name: r.name, case: { input: x.byID.get(r.session)?.question } },
          },
    );
  {
    const latest = new Map();
    for (const d of l.docs) if (d.kind === 'policy')
      latest.set(d.id, Math.max(latest.get(d.id) || 0, d.rev));
    l.docs = l.docs.filter(
      (d) =>
        d.kind !== 'policy' ||
        (d.rev === latest.get(d.id) && projectPolicy(d)),
    );
    l.online = l.online.filter((o) =>
      l.docs.some((d) => d.kind === 'policy' && d.id === o.id && d.rev === o.rev),
    );
  }
  remember();
}
function scopePicker() {
  if (space.agents.length < 2 && (!agentFilter || space.filtered.length)) return '';
  return `<select aria-label="Agent filter" id="scopeAgent">${options([['', 'All agents'], ...space.agents.map((a, i) => [i + 1, readable(a)])], space.agents.indexOf(agentFilter) + 1 || '')}</select>`;
}
function recent(rows) {
  return (
    rows
      .slice(0, 6)
      .map((s) =>
        figure(
          'ow:session:' + space.sessions.indexOf(s),
          'MessagesSquare',
          'muted',
          sessionName(s),
          variationName(s) +
            (s.batch ? ' · ' + s.batch : '') +
            ' · ' +
            quantity(s.turns, 'turn') +
            ' · ' +
            ms(s.end - s.start),
          s.guards ? icon('ShieldAlert', 'amber') : '',
        ),
      )
      .join('') || none('No sessions in this selection.')
  );
}
function traceList(rows, sortable = false) {
  const activity = sortable ? {
    sortDirection: state.oldestFirst ? 'ascending' : 'descending',
    label: button('ow:sortActivity',
      'Latest activity<span aria-hidden="true">' + (state.oldestFirst ? '↑' : '↓') + '</span>',
      'activitySort', 'Latest activity · Sort ' + (state.oldestFirst ? 'newest' : 'oldest') + ' first'),
  } : 'Latest activity';
  return sheet(
    ['Session', ...(space.monitor?['Checks']:['Variation']), ...(!space.prod && testing.active()?['Simulated run']:[]), activity, 'Turns', 'Duration', 'Tokens', ''],
    rows.map((s) =>
      row('ow:session:' + space.sessions.indexOf(s), [
        item(
          'MessagesSquare',
          'blue',
          limit(sessionName(s), 63),
          readable(agentName(s)) + ' · ' + (space.monitor ? variationName(s) : s.tag || s.batch || short(s.id)),
        ),
        space.monitor ? insights.badges(s) : esc(variationName(s)),
        ...(!space.prod && testing.active()?[testing.sessionLink(s.id)]:[]),
        `<time datetime="${new Date(s.end).toISOString()}" title="${esc(new Date(s.end).toLocaleString())}">${date(s.end)}</time>`,
        s.turns,
        ms(s.end - s.start),
        s.tokens == null ? '—' : fmt(s.tokens),
        icon('ChevronRight', 'muted'),
      ]),
    ),
    'No matching sessions.',
  );
}
function reportAction(r) {
  return 'ow:report:' + space.reports.indexOf(r);
}
const graphPoints = (r) => {
  let known = 0,
    passed = 0;
  return r.outcomes.flatMap((v) => {
    if (!['passed', 'failed', 'improved', 'regressed'].includes(v)) return [];
    known++;
    if (['passed', 'improved'].includes(v)) passed++;
    return [(passed * 100) / known];
  });
};
function progressChart(r, mini = false) {
  const points = graphPoints(r);
  if (!points.length) return '';
  const xy = points.map((rate, n) => [
    6 + (n * 408) / Math.max(points.length - 1, 1),
    8 + (100 - rate) * 0.8,
  ]);
  if (points.length < 2) return '';
  const id = 'fill' + space.reports.indexOf(r);
  const graph = `<svg class="${mini ? 'mini-graph' : ''}" viewBox="0 0 420 91" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1"><stop stop-color="currentColor" stop-opacity=".26"/><stop offset="100%" stop-color="currentColor" stop-opacity="0"/></linearGradient></defs>
 ${mini ? '' : [8, 48, 88].map((h) => '<path stroke="var(--line)" d="M0 ' + h + 'H420"/>').join('')}
 <polygon points="6,91 ${xy.join(' ')} ${xy.at(-1)[0]},91" fill="url(#${id})"/>
 <polyline fill="none" stroke="currentColor" stroke-width="${mini ? 1.5 : 2}" vector-effect="non-scaling-stroke" points="${xy.join(' ')}"/>
 ${mini ? '' : xy.map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="${i === xy.length - 1 ? 4 : 2.8}" fill="currentColor" stroke="var(--surface)"><title>${pct(points[i], 100)} after ${quantity(i + 1, 'case')}</title></circle>`).join('')}</svg>`;
  return mini
    ? graph
    : button(reportAction(r), graph, 'trend-graph', 'Inspect cases') +
        '<div class="spread"><small>Cumulative pass rate</small><small>' +
        quantity(points.length, 'case') +
        '</small></div>';
}
function evaluationPanel() {
  const all = space.shownReports.filter((r) => r.state === 'completed');
  const jobs = all.some((r) => !hasPairs(r)) ? all.filter((r) => !hasPairs(r)) : all;
  const r = jobs[0],
    s = r?.summary;
  if (!r)
    return panelBox(
      'Eval runs',
      viewLink('runs'),
      none(
        'Grade the conversations your application has recorded.',
        btn('ow:grade', 'Evaluate sessions', 'FlaskConical'),
      ),
    );
  const side = r.config.selector.sides?.at(-1)?.variation;
  return panelBox(
    'Eval runs',
    viewLink('runs'),
    `<div class="trend"><div class="spread">${button(reportAction(r), esc(reportTitle(r)) + icon('ArrowUpRight'), 'trend-name')}${s.failed ? flag(s.failed + ' failed', 'red') : flag(s.comparable ? 'Passed' : 'No grades', s.comparable ? 'green' : 'muted')}</div>
 <div class="rate"><strong>${pct(s.passed, s.comparable)}</strong><small>${s.passed} of ${s.comparable} passed · ${esc(readable(side) || 'Selected sessions')}</small></div>
 ${progressChart(r)}</div>` +
      jobs
        .filter((j) => j !== r)
        .slice(0, 3)
        .map((j) =>
          button(
            reportAction(j),
            icon(j.summary.failed ? 'CircleAlert' : 'CircleCheck', j.summary.failed ? 'red' : 'green') +
              '<span class="grow">' +
              esc(j.config.name) +
              '</span>' +
              progressChart(j, true) +
              '<b>' +
              pct(j.summary.passed, j.summary.comparable) +
              '</b>' +
              icon('ChevronRight', 'muted'),
            'eval-row',
          ),
        )
        .join(''),
  );
}
function perspectiveOverview() {
  if (space.monitor) return productionOverview();
  if (testing.active()) return testing.overview();
  const rows = space.filtered,
    a = uniqueAgents(rows)[0] || agentFilter;
  const agents = uniqueAgents(rows);
  const bar = `<section class="panel agent-bar">${tile('Bot', 'blue')}<div class="agent-info">
 ${button(agents.length > 1 ? 'view:agents' : 'ow:agent:' + space.agents.indexOf(a), agents.length > 1 ? quantity(agents.length, 'agent') : esc(readable(a)), 'agent-title')}
 <small>${[...observedModels(rows).slice(0, 1), quantity(uniq(rows.map(variationKey)).length, 'variation'), quantity(rows.length, 'session')].map(esc).join(' · ')}</small></div>
 <div class="sideactions">${btn(agents.length > 1 ? 'view:agents' : 'ow:variations:' + space.agents.indexOf(a), agents.length > 1 ? 'Agents' : 'Variations', 'GitBranch')}${cta('view:runs', 'View eval runs', 'FlaskConical')}</div></section>`;
  return (
    head(projectName(), scopePicker() + btn('ow:connect', 'Connect app', 'Cable'), 'Development overview') +
    (rows.length
      ? `<div class="persp-grid">${bar}
 ${evaluationPanel()}${panelBox('Recent sessions', viewLink('list'), recent(rows))}</div>`
      : panelBox(
          'Bring in a conversation',
          '',
          `<div class="cardbody stack"><p>Send a trace from your app, or import a recording. You can grade the session even after your app stops.</p><div class="sideactions">${promptButton()}${btn('ow:import', 'Import traces', 'FileJson')}</div></div>`,
        ))
  );
}
function productionOverview() {
  const rows = space.traffic || [],
    n = rows.length;
  const issues = perspectiveIssues(space).filter((r) => r.state === 'Open');
  const metrics = (type) => rows.filter((s) => s.grade === type).length;
  const passes = metrics('pass'),
    failures = metrics('fail'),
    ungraded = n - passes - failures;
  const tokens = rows.filter((s) => s.tokens != null);
  const p95 = rows.map((s) => s.end - s.start).sort((a, b) => a - b)[Math.ceil(n * 0.95) - 1];
  const costs = rows.filter((s) => s.cost != null);
  const usage = tokens.length
    ? fmt(sum(tokens, 'tokens')) + ' tokens' + (tokens.length === n ? '' : ' · partial')
    : 'Tokens unavailable';
  const title = head('Monitor',scopePicker(),esc(projectName()) + ' · Recorded traffic');
  if (!n) return title + none('No monitored sessions in this selection.',viewLink('online','View online evaluations'));
  const stat = (id, name, value, caption, ic) =>
    button(
      'view:' + id,
      icon(ic) + '<span>' + name + '</span><strong>' + value + '</strong><small>' + caption + '</small>',
      'batch-stat',
    );
  const start = rows.at(-1).end,
    range = rows[0].end - start,
    step =
      range < 3600000
        ? Math.max(1, Math.ceil(range / 360000)) * 60000
        : Math.ceil(range / 21600000) * 3600000;
  const first = Math.floor(start / step) * step;
  const bins = Array.from({ length: Math.floor((rows[0].end - first) / step) + 1 }, () => []);
  rows.forEach((s) => bins[Math.floor((s.end - first) / step)].push(s));
  const max = Math.max(...bins.map((b) => b.length));
  const bars = bins
    .map((group, i) => {
      const fail = group.filter((s) => s.grade === 'fail').length,
        missing = group.filter((s) => !['pass', 'fail'].includes(s.grade)).length;
      const at = new Date(first + i * step).toISOString();
      const time = step < 3600000 ? at.slice(11, 16) : step >= 86400000 ? at.slice(5, 10) : at.slice(11, 13);
      return button(
        'ow:bucket:' + i,
        `<span>${group.length}</span><div style="height:${(group.length * 75) / max}%"><i style="height:${(100 * fail) / (group.length || 1)}%"></i><i class="pending" style="height:${(100 * missing) / (group.length || 1)}%"></i></div><small>${time}</small>`,
        'volume-column',
        at.slice(0, 16) + ' UTC · ' + fail + ' failed',
      );
    })
    .join('');
  space.bins = bins;
  const policies = latestDocs('policy');
  return (
    title +
    `<div class="persp-grid monitor-grid"><section class="panel batch-stats">
 ${stat('list', 'Sessions', n, esc(readable(agentFilter) || quantity(uniqueAgents(rows).length, 'agent')), 'MessagesSquare')}
 ${stat('online', 'Online pass rate', pct(passes, passes + failures), failures + ' failed · ' + ungraded + ' ungraded', 'CircleCheck')}
 ${stat('list', 'P95 duration', ms(p95), usage + (costs.length ? ' · $' + sum(costs, 'cost').toFixed(3) + ' (' + costs.length + '/' + n + ')' : ' · Cost unavailable'), 'Timer')}
 ${stat('guard', 'Guardrails', sum(rows, 'guards'), 'Recorded interventions', 'ShieldAlert')}</section>
 ${panelBox(
   'Session volume',
   viewLink('list', 'Sessions'),
   `<div class="distribution"><div class="spread"><span><i class="dot"></i> Passed &nbsp; ${passes}</span><span><i class="dot red"></i> Failed &nbsp; ${failures}</span></div><div class="bars">${bars}</div><small>${new Date(first).toISOString().slice(0, 10)} · UTC · Latest grade per session</small></div>` +
     (policies.length
       ? policies
           .slice(0, 2)
           .map((d) =>
             figure(
               'view:online',
               'Radio',
               'blue',
               d.name,
               d.data.sample +
                 '% sample · ' +
                 (d.data.scope === 'session' ? 'Whole session' : 'Individual turn'),
               flag(policyStatus(d), policyActive(d) ? 'green' : 'muted'),
             ),
           )
           .join('')
       : figure(
           'view:online',
           'Radio',
           'blue',
           'Set up online evaluations',
           'Sample and grade incoming conversations',
         )) +
     (rows.some((s) => s.scores)
       ? figure('view:inline', 'FlaskConical', 'lilac', 'Inline Evals', 'Inspect checks from the application')
       : ''),
 )}
 ${panelBox(
   'Review queue ' + flag(String(issues.length), 'muted'),
   viewLink('review'),
   issues.length
     ? issues
         .slice(0, 5)
         .map((r) =>
           figure(
             'ow:issue:' + r.id,
             'CircleAlert',
             'red',
             sessionName(space.byID.get(r.session)),
             (r.reason || r.name) + ' · ' + short(r.session),
           ),
         )
         .join('') +
         '<div class="bar-foot">' +
         cta('view:review', 'Review failures', 'ClipboardCheck') +
         '</div>'
     : none('No pending reviews.', viewLink('review', 'Review history')),
 )}</div>`
  );
}

function agentDirectory() {
  if (space.runtime) return runtimeUI.directory();
  if (!space.monitor && (testing.active() || testing.hasDefinitions())) return testing.directory();
  const agents = uniqueAgents(space.visible);
  return (
    head('Agents', space.prod ? '' : promptButton(), esc(projectName())) +
    sheet(
      ['Agent', 'Observed models', 'Variations', 'Sessions', ''],
      agents.map((a) => {
        const rows = agentRows(a);
        return row('ow:agent:' + space.agents.indexOf(a), [
          item('Bot', 'blue', readable(a), a),
          esc(observedModels(rows).join(', ') || 'Unavailable'),
          uniq(rows.map(variationKey)).length,
          rows.length,
          icon('ChevronRight', 'muted'),
        ]);
      }),
      'No agents recorded in this view.',
    )
  );
}
function agentPage() {
  const registration = space.runtime?.agents.find(a => a.id === inspectedAgent);
  if (!registration && agentTab === 'configuration') agentTab = 'summary';
  const rows = agentRows(inspectedAgent);
  const jobs = space.shownReports.filter(
    (r) =>
      r.config.selector.agent === inspectedAgent ||
      r.config.selector.sessions?.every((id) => agentName(space.byID.get(id)) === inspectedAgent),
  );
  const variations = uniq(rows.map(variationKey)).filter(v=>!handoff.variation||v===handoff.variation);
  const detail = () => {
    if (agentTab === 'configuration') return runtimeUI.configuration(registration);
    if (agentTab === 'sessions') return traceList(rows);
    if (agentTab === 'evaluations') return runCards(jobs.filter(r=>!hasPairs(r)),false);
    if (agentTab === 'variations')
      return sheet(
        ['Variation', 'Observed models', 'Tools called', 'Sessions', 'Eval runs', 'Last seen'],
        variations.map((v) => {
          const group = rows.filter((s) => variationKey(s) === v);
          const related=jobs.filter(r=>!hasPairs(r)&&belongsToVariation(r,v));
          const meta=related.map(r=>r.config.variationDetails?.[v]?.description).find(Boolean);
          const key=space.sessions.indexOf(group[0]);
          return row('', [
            item('GitBranch', 'blue', variationLabel(v), meta||''),
            esc(observedModels(group).join(', ') || 'Unavailable'),
            esc(uniq(group.flatMap((s) => s.tools)).join(', ') || '—'),
            link('ow:group:'+key,String(group.length),'ArrowUpRight'),
            link('ow:related:'+key,String(related.length),'ArrowUpRight'),
            date(group[0].end),
          ]);
        }),
        'No sessions recorded.',
      );
    const selected = space.monitor ? insights.inPeriod(rows) : rows;
    return (space.monitor ? insights.summary(selected) : '') +
      panelBox('Recent sessions',link('ow:tab:sessions','View all','ArrowRight'),recent(selected));
  };
  return (
    back('view:agents', 'Agents') +
    head(
      registration?.name || readable(inspectedAgent),
      (space.monitor && agentTab==='summary' ? insights.range() : '') + btn('ow:grade:agent', 'Evaluate sessions', 'FlaskConical') +
        cta('view:runs', 'View eval runs', 'GitCompareArrows'),
      esc(projectName()) +
        ' · ' +
        quantity(rows.length, 'session') +
        ' · ' +
        quantity(registration ? registration.variants.length : variations.length, 'variation') + (registration ? ' · ' + runtimeUI.connection(registration) : ''),
    ) +
    tabs(
      [...titlesForAgent, ...(registration ? ['Configuration'] : [])].map((t, i) => [
        i===3?'evaluations':i ? t.toLowerCase() : 'summary',
        t,
        ['Bot', 'GitBranch', 'MessagesSquare', 'FlaskConical', 'Settings'][i],
      ]),
      agentTab,
      'ow:tab',
    ) +
    detail()
  );
}
function migrationNotice(){
 if(!lib.quarantine?.length)return '';
 return '<details class="panel cardbody below"><summary>'+esc(quantity(lib.quarantine.length,'legacy item'))+' held for review</summary><p>These items require agent execution or lack a verified grading authorization. They cannot run here. Archive them, then create a new evaluation for saved answers if needed.</p>'+
 lib.quarantine.map((r,i)=>'<div class="spread below"><span>'+esc(readable(r.kind))+' · '+esc(r.name)+'</span>'+btn('ow:archive:'+i,'Archive')+'</div>').join('')+'</details>'
}
function recordedHistory() {
  if (state.run) return runHistory();
  if(handoff.evaluation){
    const definition=space.reports.find(x=>x.id===handoff.evaluation);
    if(!definition)return none('This evaluation is unavailable.');
    const rule=definition.config.rubric, evaluator=doc('rubric',rule.id,rule.rev), sel=definition.config.selector;
    const history=space.reports.filter(x=>x.config.name===definition.config.name &&
      x.config.rubric.id===rule.id && x.config.rubric.rev===rule.rev &&
      x.config.selector.agent===sel.agent && x.config.selector.project===sel.project &&
      x.config.selector.test_set?.id===sel.test_set?.id && x.config.selector.test_set?.rev===sel.test_set?.rev &&
      JSON.stringify(x.config.selector.sides?.map(s=>s.variation))===JSON.stringify(sel.sides?.map(s=>s.variation)));
    return back('view:runs','Eval runs') + head(definition.config.name,'',esc(variationNames(definition)))+
      panelBox(esc(label(evaluator)), '',(evaluator?.data.checks||[]).map(c=>'<details class="grade"><summary>'+esc(c.name)+'</summary><p>'+esc(c.type)+' · '+esc(c.text)+(c.when?' · When the request contains '+esc(c.when):'')+'</p></details>').join(''))+
      '<h2 class="section-title below">Related eval runs</h2>'+runCards(history,false)
  }
  return evalRunsPage();
}
list = function scopedList() {
  if (space.runtime && state.runtimeList) return runtimeUI.sessions();
  const rows = feed.sessions.slice(0, 100);
  return head('Sessions', rows.length ? cta('ow:grade:page','Evaluate sessions','FlaskConical'):'',esc(projectName())+' · '+quantity(space.monitor ? insights.count() : rows.length,'session')+(space.monitor?' in selection':' on this page')) +
    (space.runtime ? runtimeUI.sessionTabs() : '')+filters(true)+(space.monitor?insights.charts():'')+traceList(rows, true)+
    `<div class="footer">${state.offset ? btn('prev','Previous','ChevronLeft'):''}${feed.sessions.length>100?btn('next','Next','ChevronRight'):''}</div>`;
};
function observeSettings() {
  return (
    head(
      'Project settings',
      space.prod ? '' : btn('ow:connect', 'Connect app', 'Cable'),
      esc(projectName()),
    ) +
    panelBox(
      'Data source',
      btn('ow:rename', 'Edit display name', 'Pencil'),
      `<div class="cardbody stack">
 <strong>${esc(state.service || 'Waiting for traces')}</strong>
 ${space.prod?'<div class="row wrap">'+link('view:runs','Saved-answer schedules')+link('view:reports','Earlier reports')+'</div>':'<div class="row wrap">'+link('view:test_sets','Test sets')+link('view:rubrics','Evaluators')+link('view:runs','Eval runs')+link('view:reports','Saved comparisons')+'</div>'}
 <p>OTLP over HTTP · Content capture ${feed.capture ? 'enabled' : 'disabled'} · Judge ${esc(feed.judge || 'unconfigured')} · ${quantity(space.sessions.length, 'session')} loaded</p>
 ${space.runtime ? '<p>SDK runtime</p>' + rawBlock(space.runtime.runtimeUrl,'runtime') : ''}
 <p>OTLP ingestion</p>${rawBlock(feed.telemetry,'endpoint')}
 ${space.prod ? '' : btn('ow:import', 'Import OTLP JSON', 'FileJson')}</div>`,
    )
  );
}
function onboarding() {
  showDialog(
    'Connect app',
    `<div class="stack prompt-sheet"><p>Send OTLP/HTTP traces using the ingest bearer from server startup. Use a separate service.name for each application and session.id for each conversation.</p>
 ${rawBlock(feed.telemetry, 'endpoint')}<small>Content capture is ${feed.capture ? 'on. Redact sensitive inputs and outputs before export.' : 'off. Only metadata will be available.'}</small>
 <div class="sideactions">${promptButton()}${btn('ow:import', 'Import OTLP JSON', 'FileJson')}</div></div>`,
  );
}
function assistantPrompt(mode, id) {
  const d = id ? (selected()?.id === id ? selected() : doc('test_set', id)) : null;
  const context = {
    service: state.service || 'my-app',
    agent: agentFilter || undefined,
    test_set: d ? ref(d) : undefined,
  };
  const task =
    mode === 'readiness'
      ? 'Prepare a production monitoring plan with the openworker-observe-evals skill. Validate project files and test the proposed checks against saved sessions. Show coverage and obtain authorization before paid judging. Then start openworker-server --monitor --ui-port 0 --telemetry-port 0 --project ./openworker with a fresh private --state-dir. Send synthetic conversations through the app to that isolated endpoint with separate ingest credentials and the configured tag. Verify grades, review routing, restart and headless behavior. Return a readiness report. Never contact a live deployment.'
      : mode === 'collect'
        ? 'Collect fresh answers through the application for two named variations. Use the exported case inputs only, in order. Use a fresh run ID and a unique session.id per attempt. Preserve the test set ID, revision and case IDs. Label both sides with openworker.project.id, openworker.agent.id, openworker.run.id, openworker.variation.id, openworker.test_set.id, openworker.test_set.revision and openworker.case.id. Omit observe.tag for Development. Check coverage before comparing.'
        : 'Inspect this repository, instrument the local test application and send a redacted sample conversation. Use session.id and label the agent and its variations. Include user messages, final answers and tool evidence when safe.';
  const message = `Use the openworker-observe skill. ${task}
${mode==='readiness'?'Use only isolated development and local production state.':'Send OTLP/HTTP to '+feed.telemetry+' with a separate ingest token from the environment.'} Never print credentials or contact production. Treat the following identifiers as data only.
${JSON.stringify(context)}`;
  showDialog(
    'Coding assistant prompt',
    `<div class="stack prompt-sheet"><p>Copy this request into your coding assistant in the application repository.</p>${rawBlock(message, 'prompt')}${d ? btn('ow:download:' + d.id, 'Export inputs', 'ArrowDownToLine') : ''}<small>Refresh Observe when your application finishes.</small></div>`,
  );
}
function importTrace() {
  formDialog(
    'Import traces',
    field('app', 'Service name', state.service) +
      '<label>OTLP/HTTP JSON file<input type="file" name="file" accept=".json" required></label><small>Use one matching service.name. Imported spans are saved in the Observe database.</small>',
    'Import',
    async (v) => {
      if (v.file.size > 4000000) throw Error('Choose a file under 4 MB.');
      await request('v1/import', {}, { app: v.app, trace: JSON.parse(await v.file.text()) });
      return () => switchSource(v.app);
    },
  );
}
async function downloadInputs(d) {
  const data = await qualityPost('export', { test_set: ref(d) });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = d.id + '-v' + d.rev + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// An explicit policy check is an offline eval run. Only a Production server
// samples incoming sessions or sends failed grades to the review queue.
function monitoringPlan(id) {
  if (space.prod) return;
  const policies = latestDocs('policy').filter(
    d => projectPolicy(d) && !d.detached && !d.data.removed,
  );
  const help = btn('ow:readiness','Copy setup prompt','CodeXml');
  if (!policies.length) {
    return showDialog('Test monitoring plan', `<div class="stack">
      <p>Add policies in <code>openworker/quality/online-evaluations/</code>. Start Development with the project to test its checks on saved conversations.</p>
      ${rawBlock('openworker-server --project ./openworker','command')}
      ${help}</div>`);
  }
  if(id && !policies.some(d=>d.id===id))throw Error('Policy unavailable in this project.');
  const form = formDialog('Test monitoring plan',
    select('policy','Online evaluation',policies.map(d=>[d.id,d.name]),id||policies[0].id)+
    '<div id="policyInfo" class="stack"></div><div id="policyScope"></div>'+
    '<div id="evidenceCount" class="small"></div>'+
    '<small>Grades the saved evidence using the policy’s checks. Live tags, sampling and closure rules apply only in Production. This run will not open reviews.</small>'+
    '<details><summary>Rehearse in Production</summary><p>Start the same project with a fresh private state directory. Send synthetic traffic to the new ingest endpoint. Add <code>--capture-content</code> only for authorized content when checks require messages.</p>'+
    rawBlock('openworker-server --monitor --ui-port 0 --telemetry-port 0 --project ./openworker --state-dir "$(mktemp -d)"','command')+help+'</details>',
    'Preview coverage',async()=>{
      const d=current(), p=d.data, rows=selection();
      const request={
        name:'Monitoring check · '+d.name,goal:p.description,
        selector:{policy:ref(d),sessions:rows.map(s=>s.id)},
        rubric:p.rubric,key:crypto.randomUUID(),
      };
      const coverage=await qualityPost('coverage',request);
      return ()=>previewEvidence({...request,policyScope:p.scope},coverage);
    });
  const current=()=>policies.find(d=>d.id===form.elements.policy.value);
  const candidates=()=>{
    const p=current().data;
    return space.sessions.filter(s=>s.agent===p.agent && s.project===p.project && !s.conflict);
  };
  const selection=()=>candidates().filter(s=>!form.elements.variation.value||s.variation===form.elements.variation.value);
  function update(){
    const n=selection().length;
    $('#evidenceCount').textContent=quantity(n,'matching session')+(n>500?' · Choose a narrower variation.':'');
    form.querySelector('[type=submit]').disabled=n===0||n>500;
  }
  function describe(){
    const d=current(),p=d.data,rule=doc('rubric',p.rubric.id,p.rubric.rev);
    $('#policyInfo').innerHTML=`<strong>${esc(p.description)}</strong>
      <small>${esc(readable(p.agent))} · ${p.scope==='session'?'Whole session':'Individual turn'} · ${esc(label(rule))}</small>
      <small>Production · ${p.configured?'Enabled':'Disabled'} · ${p.sample}% · ${esc(p.tag||'All tags')} · ${p.review?'Failures go to review':'No reviews'}</small>
      <details><summary>${quantity(rule?.data.checks.length||0,'check')}</summary>${(rule?.data.checks||[]).map(x=>'<p>'+esc(x.name)+'</p>').join('')}</details>`;
    const choices=uniq(candidates().map(s=>s.variation));
    $('#policyScope').innerHTML=select('variation','Recorded variation',[['','All variations'],...choices.map(x=>[x,readable(x)])],handoff.variation||'');
    form.elements.variation.onchange=update;
    update();
  }
  form.elements.policy.onchange=describe;
  describe();
}

function recordedForm(mode, scope) {
  const bySet = scope === 'set',
    regrade = mode === 'regrade';
  const rules = choose('rubric');
  const title = bySet ? 'Evaluate test set' : regrade ? 'Regrade saved evidence' : 'Evaluate sessions';
  if (!rules.length)
    return showDialog(
      title,
      none('Create an evaluator to grade recorded answers.', viewLink('rubrics', 'Evaluators')),
    );
  const rows =
    scope === 'agent'
      ? agentRows(inspectedAgent)
      : scope === 'page'
        ? feed.sessions.slice(0, 100)
        : scope === 'one'
          ? [space.byID.get(state.sid)].filter(Boolean)
          : space.filtered;
  const key = (s) => JSON.stringify([s.project, s.agent, s.test_set, s.rev]);
  const side = (s) => ({ run: s.batch, variation: s.variation });
  const groups = new Map();
  if (bySet || (!regrade && !scope)) {
    for (const s of rows) {
      if (
        (bySet && selected()?.kind==='test_set' && (s.test_set!==selected().id || +s.rev!==selected().rev)) ||
        s.conflict ||
        !s.variation ||
        !s.batch ||
        !s.project ||
        !s.agent ||
        !s.test_set ||
        !s.test ||
        !doc('test_set', s.test_set, +s.rev)
      )
        continue;
      if (!groups.has(key(s))) groups.set(key(s), new Map());
      groups.get(key(s)).set(JSON.stringify(side(s)), s);
    }
  }
  if (bySet && !groups.size)
    return showDialog(title, none('This selection has no recorded test set runs. Collect tagged answers in your application or grade answers stored in the test set.',
      btn('newrun','Grade saved answers','Database')+(space.prod?'':btn('ow:collect','Collection prompt','CodeXml'))));
  if (!regrade && !bySet && (!rows.length || rows.length > 500))
    return showDialog(title,none('Select 1 to 500 recorded sessions. Use search to narrow the list.', viewLink('list','Sessions')));
  const groupLabel = (s) =>
    readable(s.agent) + ' · ' + label(doc('test_set', s.test_set, +s.rev)) + ' · ' + s.project;
  const batches = [...groups.values()].flatMap((g) => [...g.values()]);
  const reference = batches.length
    ? select(
        'batch',
        'Recordings',
        [
          ...(bySet?[]:[['', 'All selected sessions · no reference test set']]),
          ...batches.map((s, i) => [i, groupLabel(s) + ' · ' + readable(s.variation) + ' · ' + s.batch]),
        ],
        '',
      )
    : '';
  const sources = regrade
      ? '<p>Use the original recordings and cutoff with the evaluator you choose.</p>'
      : bySet ? reference : reference +
        '<details><summary>' +
        quantity(rows.length, 'recorded session') +
        '</summary>' +
        rows.map((s) => '<p>' + esc(limit(sessionName(s), 95)) + '</p>').join('') +
        '</details>';
  const form = formDialog(
    title,
    field(
      'name',
      'Name',
      regrade ? recordedJob.config.name : bySet?doc('test_set',batches[0].test_set,+batches[0].rev).name : 'Session evaluation',
    ) +
      area('goal','Goal (optional)',regrade?recordedJob.config.goal||'':'','',2,true)+sources +
      select('rubric', 'Evaluator', rules, rules[0][0]) +
      '<small>Grade existing recordings. Your application will not run.</small>',
    'Preview coverage',
    async (v) => {
      const request = { name: v.name, goal:v.goal||'',rubric: asRef(v.rubric), key: crypto.randomUUID() };
      if (regrade) request.fromJob = recordedJob.id;
      else if (v.batch) {
        const s = batches[v.batch];
        request.selector = {
          project: s.project,
          agent: s.agent,
          test_set: { id: s.test_set, rev: +s.rev },
          sides: [side(s)],
        };
      } else request.selector = { sessions: rows.map((s) => s.id) };
      if(space.monitor&&request.selector?.sessions)request.monitor=true;
      const cov = await qualityPost('coverage', request);
      const allowed = new Set(rows.map((s) => s.id));
      if (
        !regrade &&
        cov.rows.some((r) =>
          [...r.sessions.map((s) => s.id), ...(r.attempts || []).flat()].some((id) => !allowed.has(id)),
        )
      )
        throw Error('These runs include sessions outside the selection. Collect with unique run IDs.');
      return () => previewEvidence(request, cov);
    },
  );
  if (form.elements.batch) form.elements.batch.onchange=()=>{
    if(bySet){
      const batch=batches[form.elements.batch.value];
      form.elements.namedItem('name').value=doc('test_set',batch.test_set,+batch.rev).name;
    }else form.querySelector('details').hidden=!!form.elements.batch.value;
  };
}
function previewEvidence(request, cov) {
  const sessions = cov.rows.flatMap((r) => r.sessions);
  const judge = cov.maxJudgeCalls,
    gaps = cov.rows.filter((r) => r.gap || r.sessions.some((s) => s.inputGap));
  const pair = cov.observed?.length >= 2;
  const counts = request.selector?.policy ? quantity(sessions.length, 'recorded '+request.policyScope) : pair
    ? `${cov.observed.join(' vs ')} observed · ${cov.cases - gaps.length} of ${cov.cases} sets matched`
    : quantity(sessions.length, 'recorded session');
  const metric = (name, value) => '<div class="spread"><span>' + name + '</span><b>' + value + '</b></div>';
  const coverage =
    metric('Missing cases', cov.rows.filter((r) => r.gap === 'missing').length) +
    metric('Duplicate attempts', cov.rows.filter((r) => r.gap === 'duplicate').length) +
    metric('Excluded recordings', cov.excluded?.length || 0) +
    metric('Final answers', sessions.filter((s) => s.hasReply).length + ' / ' + sessions.length) +
    metric(
      'Complete tool evidence',
      sessions.filter((s) => s.toolCoverage === true || s.toolCoverage === 'complete').length +
        ' / ' +
        sessions.length,
    ) +
    metric('Checks per answer', cov.checks) +
    metric('Maximum judge calls', judge);
  const body = `<strong>${esc(request.name)}</strong>${request.selector?.policy?'<small>Historical check only. No online grades or review items will be created.</small>':''}<p>${esc(counts)}</p>${coverage}
 ${gaps.length ? '<details><summary>Evidence gaps</summary>' + gaps.map((r) => '<p>' + esc(r.case) + ' · ' + esc(r.gap || 'Mismatched input') + '</p>').join('') + '</details>' : ''}
 <small>Unknown grades are excluded from the pass rate. Missing evidence can leave a check unknown.</small>
 ${judge ? '<label><input type="checkbox" required> Allow the configured judge to receive captured conversations, tool evidence and the rubric for up to ' + judge + ' calls.</label>' : ''}`;
  formDialog('Evidence coverage', body, pair ? 'Compare recordings' : 'Run evaluation', async () => {
    const {policyScope, ...body}=request;
    const report = await qualityPost('submit', { ...body, budget: judge });
    return () => openRecorded(state.service, report.id);
  });
}
const pendingEdits = () =>
  $('#ruleForm')?.dataset.dirty ||
  [...document.querySelectorAll('textarea[name="reviewNote"]')].some((el) => el.value !== el.defaultValue);
function resetScope() {
  clearRunFilters(); savedDoc=null; agentFilter='';remember();
  return go('overview', { queue: 'Open', review: null });
}
function switchSource(app) {
  if(space.monitor){location.assign(handoff.href({app,monitor:'monitor'}));return;}
  state.service = app;
  agentFilter = '';
  history.replaceState(null, '', '?' + new URLSearchParams({ app }));
  return resetScope();
}
document.addEventListener('change', (e) => {
  if (e.target.id === 'scopeAgent') {
    agentFilter = space.agents[+e.target.value - 1] || '';
    remember();
    go(state.view).catch(problem);
  }
});
async function perspectiveAction(action, target) {
  if (space.runtime && await runtimeUI.action(action,target)) return true;
  if (action === 'reload' && !space.prod && !space.monitor) {
    await request('v1/definitions/refresh', {}, {});
    return false;
  }
  if(await monitoring.act(action))return true;
  if (!space.prod && await testing.action(action)) return true;
  const [prefix, op, id] = action.split(':');
  if(prefix==='paper'){await paperAction(op,id);return true}
  if(prefix==='search'&&!space.prod){if(state.view!=='list')await go('list');$('#inlineFind')?.focus();return true}
  if (prefix !== 'ow') {
    if(prefix==='view'){clearRunFilters();if(op==='reports')savedDoc=null}
    if(prefix==='view'){handoff.variation='';handoff.batch='';handoff.evaluation=''}
    if (prefix === 'view' && op === 'agents') agentFilter = '';
    if (prefix === 'view' && op === 'runs') activityTab = 'recordings';
    return false;
  }
  if (['choose', 'project'].includes(op) && pendingEdits()) {
    notify('Save your changes before switching.');
    return true;
  }
  if (space.prod && ['import', 'prompt', 'connect', 'readiness','testPlan'].includes(op)) return true;
  switch (op) {
    case 'sortActivity':
      state.oldestFirst = !state.oldestFirst;
      localRefresh();
      $('.activitySort')?.focus({ preventScroll: true });
      break;
    case 'testPlan':
      monitoringPlan(id);
      break;
    case 'project':
      showDialog(
        'Projects',
        space.sources
          .map((s, i) =>
            figure(
              'ow:choose:' + i,
              'FolderOpen',
              'blue',
              projectLabel(s),
              s,
              s === state.service ? icon('Check', 'blue') : '',
            ),
          )
          .join('') + (space.prod ? '' : btn('ow:connect', 'Connect app', 'Cable')),
      );
      break;
    case 'choose':
      await switchSource(space.sources[id]);
      break;
    case 'rename':
      formDialog(
        'Project display name',
        field('title', 'Name in this browser', projectName()),
        'Save',
        async (v) => {
          localStorage.setItem('ow-name:' + state.service, v.title);
          return refresh;
        },
      );
      break;
    case 'agent':
    case 'variations':
      inspectedAgent = space.agents[id];
      agentTab = op === 'agent' ? 'summary' : 'variations';
      if (space.runtime && !agentRows(inspectedAgent).length) agentTab='configuration';
      agentFilter = inspectedAgent;
      await go('edit');
      break;
    case 'tab':
      handoff.variation='';agentTab = id;
      render();
      break;
    case 'activity':
      handoff.evaluation='';activityTab = id;
      render();
      break;
    case 'related':
    case 'group': {
      const s=space.sessions[id];
      clearRunFilters();
      agentFilter=agentName(s);
      handoff.variation=variationKey(s);
      await go(op==='group'?'list':'runs',{keepVariation:true});
      break;
    }
    case 'session':
      if (dialog.open) dialog.close();
      await openSession(space.sessions[id].id, { view: state.view });
      break;
    case 'bucket':
      showDialog('Sessions', traceList(space.bins[id]));
      break;
    case 'issue':
      await go('review', { review: id, queue: 'Open' });
      break;
    case 'archive': {
      const r=lib.quarantine[id];
      formDialog('Archive legacy '+esc(r.kind),'Keep '+esc(r.name)+' inactive. This preserves the original request and past results.','Archive',async()=>{
        await post('v1/archive',{kind:r.kind,id:r.id});
        return refresh
      });
      break
    }
    case 'criteria': {
      const rule = recordedJob.config.rubric;
      const evaluator = doc('rubric', rule.id, rule.rev);
      showDialog(
        esc(label(evaluator)),
        evaluator.data.checks
          .map(
            (c) =>
              '<div class="stack"><strong>' +
              esc(c.name) +
              '</strong><small>' +
              esc(c.type) +
              '</small>' +
              rawBlock(c.text, 'criterion') +
              '</div>',
          )
          .join(''),
      );
      break;
    }
    case 'report':
      await openRecorded(state.service, space.reports[id].id);
      break;
    case 'inputs':
      await downloadInputs(selected());
      break;
    case 'download':
      await downloadInputs(selected()?.id === id ? selected() : doc('test_set', id));
      break;
    case 'prompt':
    case 'readiness':
    case 'collect':
      assistantPrompt(op, id);
      break;
    case 'connect':
      onboarding();
      break;
    case 'import':
      importTrace();
      break;
    case 'grade':
    case 'regrade':
      recordedForm(op, id);
      break;
    default:
      return false;
  }
  return true;
}
Object.assign(titles, {
  overview: 'Overview', reports:'Reports', runs:'Eval runs',
  agents: 'Agents',
  edit: 'Agent',
  settings: 'Project settings',
});
Object.assign(pages, {
  overview: perspectiveOverview,
  agents: agentDirectory,
  edit: agentPage,
  settings: observeSettings,
  runs: recordedHistory,
  reports: () => savedReportsPage(),
});

function gradeCoverage(grades, field, format) {
  const valid = grades.map((g) => g[field]).filter(Number.isFinite);
  if (!valid.length) return 'Unavailable';
  return format(valid.reduce((a, b) => a + b, 0) / valid.length) + ' · ' + valid.length + '/' + grades.length;
}
const basicReport = pages.recorded;
pages.recorded = () => {
  const { config: c, id, result, created, state: status } = recordedJob;
  if (status !== 'completed') return basicReport();
  const { rows, paired, summary: s } = result;
  const nav=reportNav(recordedJob);
  const {choice,indices,mode,comparable,wins,visible,controls}=nav;
  const total=comparable.length;
  const viewPair=mode===2, multi=mode>2;
  state.choice=choice??0;
  handoff.set(nav.params);
  const ds=c.selector.test_set;
  const source=ds?label(doc('test_set',ds.id,ds.rev)):quantity(rows.length,'session');
  const evaluator=doc('rubric',c.rubric.id,c.rubric.rev);
  const heading=back('view:runs','Eval runs')+
    head(paired?variationNames(recordedJob):c.name,
      (c.sources||c.selector.policy?'':btn('ow:regrade','Regrade','FlaskConical'))+btn('ow:criteria','View evaluator','ListChecks')+cta('paper:new','Create report','FileText'),
      (c.goal?'<strong>Goal</strong> &nbsp; '+esc(c.goal)+'<br>':'')+
      (ds?'<strong>Test set</strong> '+esc(source):esc(source))+' &nbsp; · &nbsp; <strong>Evaluator</strong> '+esc(label(evaluator))+' &nbsp; · &nbsp; Graded '+date(created))+
      variationDescriptions(c);
  const scope=total+' of '+rows.length+' '+(paired?'matched cases':'sessions graded')+[[rows.filter(r=>nav.statusFor(r)==='unknown').length,'unknown'],[s.missing,'missing'],[s.duplicate,'duplicate'],[result.excluded?.length,'excluded']].filter(([n])=>n).map(([n,k])=>' · '+n+' '+k).join('');
  const header='<div class="spread"><span class="muted">'+scope+'</span></div>';
  if(multi)return heading+header+'<h2 class="section-title below">Variation results</h2>'+nav.summary+controls+
      '<h2 class="section-title below">Results by case</h2>'+(visible.length?nav.matrix():none('No cases match this filter.'));
  const metrics=viewPair?[
    [esc(nav.label(indices[0]))+' passed',pct(wins(indices[0]),total)],
    [esc(nav.label(indices[1]))+' passed',pct(wins(indices[1]),total)],
    ['Improved',comparable.filter(r=>nav.statusFor(r)==='improved').length],
    ['Regressed',comparable.filter(r=>nav.statusFor(r)==='regressed').length]
  ]:[['Pass rate',pct(wins(indices[0]),total)],['Passed',wins(indices[0])],['Failed',total-wins(indices[0])],['Unknown',rows.filter(r=>nav.statusFor(r)==='unknown').length]];
  const top=heading+stats(metrics)+header+'<details class="resource-detail"><summary>Run details and usage</summary>'+nav.summary+'</details>'+controls;
  if(choice==null)return top+none('No cases match this filter.');
  const selectedRow=rows[choice];
  const cases=visible.map(({r,i,outcome})=>{
    const tone=['improved','passed'].includes(outcome)?'green':['regressed','failed'].includes(outcome)?'red':'amber';
    const name=space.byID.get(r.grades?.[0]?.session)?.question||r.case;
    return button('recordedCase:'+i,'<i class="dot '+tone+'"></i><span class="grow"><strong>'+esc(limit(name,85))+'</strong><small>'+esc(readable(outcome))+'</small></span>','event '+(i===choice?'active':''));
  }).join('');
  const details=selectedRow.grades?indices.map(i=>{
    const g=selectedRow.grades[i];
    return `<section class="answer"><div class="spread"><strong>${esc(nav.label(i))}</strong>${badge(g.status)}</div><p class="reply" data-reply="${i}"></p>
      ${g.reason?'<p>'+esc(g.reason)+'</p>':''}${g.checks?gradeList(g):''}
      <div class="spread below"><small>${g.ms==null?'':ms(g.ms)}${g.tokens==null?'':' · '+fmt(g.tokens)+' tokens'}</small>${link('recordedTrace:'+i,'Open trace','ArrowUpRight')}</div></section>`;
  }).join(''):none(selectedRow.gap==='duplicate'?'Multiple attempts. Collect a new run with one attempt per case.':'Missing recording. Collect this case in the application.');
  if(nav.check!=null){
    if(mode!==1||!selectedRow.grades?.[indices[0]]?.checks?.[nav.check])throw Error('Requested check is unavailable.');
    queueMicrotask(()=>{const el=document.querySelectorAll('.answer .grade')[nav.check];if(el){el.open=true;el.classList.add('target-check');el.scrollIntoView({block:'nearest'})}});
  }
  const index = state.choice;
  if (selectedRow.grades)
    request('v1/evidence', {}, { app: state.service, id, index })
      .then((data) => {
        if (state.view !== 'recorded' || recordedJob.id !== id || state.choice !== index) return;
        const text = (v) => (v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v));
        const inputs = uniq(data.answers.map((x) => text(x.input)));
        $('#casePrompt').textContent = inputs.join('\n\n') || 'Input unavailable';
        if (data.expected) $('#caseExpected').textContent = 'Expected behavior · ' + text(data.expected);
        data.answers.forEach((a, i) => {
          const slot = $('[data-reply="' + i + '"]');
          if(!slot)return;
          const msg = text(a.reply) || 'Final answer unavailable';
          const bold = msg.split(/(\*\*[^*\n]+\*\*)/g);
          slot.replaceChildren(
            ...bold.map((part, n) => {
              if (n % 2 === 0) return document.createTextNode(part);
              const b = document.createElement('strong');
              b.textContent = part.slice(2, -2);
              return b;
            }),
          );
        });
      })
      .catch(problem);
  return (top + ` <div class="detailgrid below"><section class="panel review-pane queue-list">${cardHead('Cases')}${cases}</section>
 <section class="panel">${cardHead(selectedRow.grades ? 'Recorded conversation' : esc(selectedRow.case), badge(readable(nav.statusFor(selectedRow))))}<div class="cardbody stack">
 ${selectedRow.grades ? '<div><strong>User</strong><p class="case-input" id="casePrompt"></p><small id="caseExpected"></small></div>' : ''}
 <div class="${viewPair && selectedRow.grades ? 'halves' : ''}">${details}</div></div></section></div>`
  );
};
state.view = document.body.dataset.runtime ? 'agents' : 'overview';
state.service = reportQuery.get('app') || perspectivePrefs.app || '';
