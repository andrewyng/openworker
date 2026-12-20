// A perspective controls navigation only. Worker permissions come from the server.
const monitoring = (() => {
  const params = new URLSearchParams(location.search);
  let wanted = Boolean(
    params.get('monitor') ||
      params.has('review') ||
      params.has('policy') ||
      ['online', 'guard', 'review', 'monitorReports'].includes(params.get('view')),
  );
  let tab = ['continuous', 'scheduled', 'demand'].includes(params.get('monitor'))
    ? params.get('monitor')
    : 'continuous';
  let days = [1, 7, 30].includes(+params.get('days')) ? +params.get('days') : 7;
  let selected = params.get('comparePolicy'),
    snapshot = params.get('snapshot'),
    data,
    detail;
  const shared = ['list', 'detail', 'edit', 'agents', 'settings'];
  const api = (op, v = {}) => post('v1/monitor/' + op, v);
  const isMonitor = () => Boolean(space?.monitor);
  const range = () =>
    `<select class="choice" id="monitorDays" aria-label="Reporting period">${options(
      [
        [1, 'Last 24 hours'],
        [7, 'Last 7 days'],
        [30, 'Last 30 days'],
      ],
      days,
    )}</select>`;
  const source = () => latestDocs('policy').filter((d) => projectPolicy(d) && !d.detached && !d.data.removed);
  const download = (name, content, type = 'text/markdown') => {
    const a = document.createElement('a');
    a.download = name;
    a.href = URL.createObjectURL(new Blob([content], { type }));
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  function switcher() {
    const m = isMonitor();
    if (!space.monitoring) return button('go:runs', icon('FlaskConical') + 'Test', 'lens', 'Simulated runs');
    if (space.runtimeService) return flag('Serve + Monitor', 'green', 'Server');
    if (space.prod) return flag('Monitor', 'green', 'Radio');
    const item = (key, label, desc, ic, active) =>
      button(
        'mon:lens:' + key,
        icon(ic, 'blue') +
          '<span>' +
          label +
          '<small>' +
          desc +
          '</small></span>' +
          (active ? icon('Check', 'blue') : ''),
      );
    return `<details class="popbase"><summary class="lens ${m ? 'live' : ''}" title="Switch perspective">${icon(m ? 'Radio' : 'FlaskConical')}${m ? 'Monitor' : 'Test'}${icon('ChevronDown')}</summary>
    <div class="fly">${item('test', 'Test', 'Plans, checks and simulated runs', 'FlaskConical', !m)}${item('monitor', 'Monitor', 'Traffic, evaluations and review', 'Radio', m)}</div></details>`;
  }
  const menu = (section) =>
    section('Monitor', [
      ['guard', 'ShieldCheck'],
      ['online', 'ListChecks'],
    ]) +
    section('Review', [
      ['review', 'ClipboardCheck'],
      ['monitorReports', 'FileText'],
    ]);
  async function prepare(ctx) {
    ctx.monitor = !!(ctx.prod || (ctx.monitoring && wanted && state.view !== 'testing'));
    if (!ctx.monitor) return;
    if (state.view === 'testing') state.view = 'overview';
    if (!ctx.app) return;
    const get = (op, body = {}) => request('v1/monitor/' + op, {}, { app: ctx.app, days, ...body });
    ctx.activity = await get('activity');
    if (snapshot && state.view === 'monitorReports') ctx.report = await get('report', { id: snapshot });
    else if (selected && state.view === 'online')
      ctx.report = await get('compare', { policy: selected.id, rev: selected.rev });
  }
  function activate(ctx, library) {
    data = ctx.activity || { guards: [], reports: [], manual: [], policies: [] };
    detail = ctx.report;
    if (!ctx.monitor && state.view === 'monitorReports') state.view = 'overview';
    if (ctx.monitor && ctx.app) {
      const latest = new Map();
      for (const d of library?.docs || [])
        if (projectPolicy(d) && d.kind === 'policy' && (!latest.has(d.id) || latest.get(d.id).rev < d.rev))
          latest.set(d.id, d);
      const policies = [...latest.values()].filter((d) => !d.detached && !d.data.removed);
      const all = ctx.filtered.filter(
        (s) =>
          !testing.forSession(s.id) &&
          (ctx.prod ||
            !policies.length ||
            policies.some(
              ({ data: p }) =>
                !s.conflict && s.project === p.project && s.agent === p.agent && (!p.tag || p.tag === s.tag),
            )),
      );
      ctx.traffic = all;
    }
  }
  function query() {
    if (!isMonitor()) return {};
    const view = state.view;
    return {
      monitor: view === 'online' ? tab : view === 'monitorReports' ? 'reports' : 'monitor',
      days,
      comparePolicy: view === 'online' ? selected?.id : null,
      policyRev: view === 'online' ? selected?.rev : null,
      snapshot: view === 'monitorReports' ? snapshot : null,
    };
  }
  if (selected) selected = { id: selected, rev: Number(params.get('policyRev')) };
  function remember() {
    if (
      !state.service ||
      shared.includes(state.view) ||
      !['testing', 'online', 'guard', 'review', 'monitorReports', 'overview'].includes(state.view)
    )
      return;
    sessionStorage.setItem(
      'ow-last-' + state.service + '-' + (isMonitor() ? 'monitor' : 'test'),
      location.search,
    );
  }
  async function switchTo(key) {
    if (pendingEdits()) return notify('Save your changes before switching.');
    if (space.prod || !space.monitoring) return;
    wanted = key === 'monitor';
    if (shared.includes(state.view)) {
      if (state.view === 'detail') state.origin = { view: 'list' };
      return refresh();
    }
    const q = sessionStorage.getItem('ow-last-' + state.service + '-' + key);
    if (q && q.startsWith('?') && new URLSearchParams(q).get('app') === state.service) {
      location.assign(location.pathname + q);
      return;
    }
    clearRunFilters();
    agentFilter = '';
    selected = snapshot = null;
    return go('overview');
  }
  function evaluations() {
    if (detail && selected) return reportPage(detail, false);
    const scheduled = tab === 'scheduled';
    const policies = source().filter((d) => Boolean(d.data.scheduled) === scheduled);
    const guide = scheduled
      ? 'Grade new conversations on a schedule. Each eligible session or turn is graded once per revision.'
      : 'Check incoming conversations as they close. Follow flagged failures to the review queue.';
    const title = head(
      'Evaluators',
      range(),
      tab === 'demand'
        ? 'Evaluate a selection of recorded sessions now. These grades stay separate from continuous monitoring.'
        : guide,
    );
    const top =
      title +
      tabs(
        [
          ['continuous', 'Continuous', 'Radio'],
          ['scheduled', 'Scheduled', 'Clock'],
          ['demand', 'On-demand', 'Play'],
        ],
        tab,
        'monTab',
      );
    if (tab === 'demand') {
      return (
        top +
        panelBox(
          'Choose recorded sessions',
          btn('view:list', 'Filter sessions', 'ListFilter'),
          `<div class="cardbody stack">${esc(quantity(space.traffic?.length || 0, 'session'))} available in the current agent selection.${(space.traffic?.length || 0) > 0 ? cta('mon:demand', 'Evaluate sessions', 'FlaskConical') : ''}</div>`,
        ) +
        panelBox(
          'On-demand history',
          '',
          data.manual
            .map((j) =>
              figure(
                'mon:job:' + j.id,
                'ListChecks',
                'blue',
                j.name,
                date(j.created),
                j.summary ? badge(j.summary.passed + ' / ' + j.summary.total + ' passed') : badge(j.state),
              ),
            )
            .join('') || none('No evaluations in this period.'),
        )
      );
    }
    const blocks = policies.map((d) => {
      const p = d.data,
        r = data.policies.find((x) => x.key === d.id && x.rev === d.rev) || {
          total: 0,
          passed: 0,
          failed: 0,
          unknown: 0,
          reviews: 0,
          units: 0,
        };
      const controls =
        btn('policy:' + d.id, 'Details', 'Settings2') +
        (policyActive(d) && !scheduled ? btn('scan:' + d.id, 'Scan now', 'RefreshCw') : '');
      return panelBox(
        esc(d.name),
        '<div class="row">' + controls + '</div>',
        `<div class="cardbody stack"><div class="spread">${badge(policyStatus(d))}<small>${esc(p.agent)} · ${esc(p.tag || 'All tags')} · ${p.sample}% sample · Every ${quantity(p.interval, 'minute')}</small></div>
       <div>${esc(p.description)}</div><small>${esc(p.scope === 'session' ? 'Full session' : 'Each turn')} · ${esc(label(doc('rubric', p.rubric.id, p.rubric.rev)))} · ${p.budget ? r.units + ' judge calls in period · ' + p.budget + ' daily limit' : 'Code checks'}${r.last ? ' · Last scan ' + date(r.last) : ''}${scheduled && r.last && policyActive(d) ? ' · Next ' + date(r.last + p.interval * 60000) : ''}</small>
       ${stats([
         ['Graded', r.passed + r.failed],
         ['Pass rate', pct(r.passed, r.passed + r.failed)],
         ['Failed', r.failed],
         ['Ungraded', r.unknown],
         ['Flagged', link('view:review', String(r.reviews), 'ArrowUpRight')],
       ])}
       <div class="spread"><small>${esc(p.file)}</small>${r.total ? link('mon:compare:' + d.id, 'Compare variations', 'GitCompareArrows') : ''}</div></div>`,
      );
    });
    return (
      top +
      '<div class="flow below">' +
      (blocks.join('') || none(scheduled ? 'No scheduled evaluations.' : 'No continuous evaluations.')) +
      btn('mon:draft', scheduled ? 'Create draft schedule' : 'View configuration example', 'FileJson') +
      '</div>'
    );
  }
  function guards() {
    const rows = data.guards
      .map((g, groupIndex) => ({
        ...g,
        groupIndex,
        hits: g.hits
          .map((h, hitIndex) => ({ ...h, hitIndex }))
          .filter((h) => !testing.forSession(h.sid) && (!agentFilter || space.visibleIDs.has(h.sid))),
      }))
      .filter((g) => g.hits.length);
    return (
      head('Guardrails', scopePicker() + range(), 'Recorded interventions by rule, tool and action.') +
      insights.guardChart(
        rows,
        days,
        space.filtered.filter((s) => !testing.forSession(s.id)),
        data.partial || space.partial,
      ) +
      panelBox(
        'Interventions',
        flag(
          quantity(
            rows.reduce((n, g) => n + g.hits.length, 0),
            'event',
          ),
          'muted',
        ),
        rows
          .map(
            (
              g,
            ) => `<details class="ruleEntry"><summary>${icon('ChevronRight', 'expandIcon')}<span class="grow"><strong>${esc(g.name)}</strong><span class="caption12"><code>${esc(g.tool)}</code> · ${esc(readable(g.action))}</span></span>${flag(quantity(g.hits.length, 'hit'), 'amber')}</summary>
      <div class="explainRule">${g.hits.map((h) => figure('mon:hit:' + g.groupIndex + ':' + h.hitIndex, 'ShieldCheck', 'blue', space.byID.get(h.sid)?.question || h.sid, date(h.at), icon('ArrowUpRight'))).join('')}</div></details>`,
          )
          .join('') ||
          none(
            'No guardrail events were recorded in this period. Check intervention instrumentation before inferring safety.',
          ),
      ) +
      '<p class="hint">' +
      (data.partial ? 'Latest 5,000 events. ' : '') +
      'Post-run failures are counted separately.</p>'
    );
  }
  function reportPage(d, saved) {
    const groups = d.groups,
      base = groups[0];
    const rate = (g) => (g?.passed + g?.failed ? (100 * g.passed) / (g.passed + g.failed) : null);
    const diff = (g) =>
      rate(g) == null || rate(base) == null ? '—' : (rate(g) - rate(base)).toFixed(1) + ' pp';
    return (
      back(saved ? 'view:monitorReports' : 'mon:back', saved ? 'Reports' : 'Evaluators') +
      head(
        d.title,
        saved
          ? btn('mon:export', 'Export Markdown', 'ArrowDownToLine')
          : btn('mon:save', 'Save report', 'FileText'),
        esc(date(d.start) + ' – ' + date(d.end)),
      ) +
      `<div class="flow"><p>${esc(d.agent)} · ${esc(d.scope)} · ${esc(d.tag || 'All tags')} · ${d.sample}% sample · ${esc(d.rubric.id)} v${d.rubric.rev}</p>
      ${d.notes ? panelBox('Findings', '', wrapText(d.notes)) : ''}
      ${sheet(
        [
          'Variation',
          'Total',
          'Passed',
          'Failed',
          'Ungraded',
          'Pass rate',
          'vs first',
          'Flagged',
          'Confirmed',
        ],
        groups.map((g) =>
          row('', [
            esc(readable(g.variation)),
            g.total,
            g.passed,
            g.failed,
            g.unknown,
            pct(g.passed, g.passed + g.failed),
            g === base ? 'Reference' : diff(g),
            g.flagged,
            g.confirmed,
          ]),
        ),
      )}
      <small>These variations handled different traffic. Rates exclude ungraded observations. Differences in percentage points do not establish causality.</small></div>`
    );
  }
  const wrapText = (s) => '<div class="cardbody">' + esc(s) + '</div>';
  function reports() {
    if (detail && snapshot) return reportPage(detail, true);
    return (
      head(
        'Reports',
        btn('view:online', 'Evaluators', 'ListChecks'),
        'Saved snapshots of observed traffic and review outcomes.',
      ) +
      panelBox(
        'Saved monitoring reports',
        '',
        data.reports
          .map((r) =>
            figure(
              'mon:report:' + r.id,
              'FileText',
              'blue',
              r.title,
              date(r.created) + ' · ' + (r.notes || 'No notes'),
            ),
          )
          .join('') || none('Open an evaluator, compare variations and save a report.'),
      )
    );
  }
  function draft() {
    const d = source()[0],
      s = tab === 'scheduled';
    const cfg = {
      id: s ? 'hourly-check' : 'continuous-check',
      agent: d?.data.agent || agentFilter || 'support',
      service: state.service,
      evaluator: d?.data.rubric.id.split('.').at(-1) || 'outcomes',
      name: s ? 'Hourly session checks' : 'Session checks',
      owner: d?.data.owner || 'Support',
      description: 'Verify new conversations and flag failed checks for review.',
      scope: 'session',
      sampling: { percentage: 100 },
      [s ? 'scheduleMinutes' : 'scanMinutes']: s ? 60 : 1,
      lookbackHours: 24,
      reviewOnFailure: true,
      enabled: false,
    };
    const body = JSON.stringify(cfg, null, 2);
    showDialog(
      'Draft monitoring policy',
      `<p>Review the evaluator, scope and cost. Save under <code>quality/online-evaluations/${cfg.id}.json</code>. Set enabled to true and restart with your project to activate it.</p>${rawBlock(cfg, 'configuration')}${btn('mon:download', 'Download draft', 'ArrowDownToLine')}`,
    );
    draft.file = () => download(cfg.id + '.json', body, 'application/json');
  }
  async function act(action) {
    const [a, b, c] = action.split(':');
    if (a === 'mon' && b === 'lens') {
      await switchTo(c);
      return true;
    }
    if (!isMonitor()) return false;
    if (a === 'view') {
      selected = snapshot = null;
      if (b === 'online' && state.view !== 'online') tab = 'continuous';
      return false;
    }
    if (a === 'monTab') {
      tab = b;
      selected = null;
      await refresh();
      return true;
    }
    if (a !== 'mon') return false;
    if (b === 'interval' || b === 'rate' || b === 'segment') return insights.act(b, c, action.split(':')[3]);
    switch (b) {
      case 'back':
        selected = null;
        await refresh();
        break;
      case 'compare':
        selected = { id: c, rev: doc('policy', c).rev };
        await refresh();
        break;
      case 'save':
        formDialog(
          'Save monitoring report',
          area('notes', 'Findings', '', 'Describe what changed and who should follow up.', 4, true),
          'Save report',
          async (v) => {
            const doc = await api('save', { policy: selected.id, rev: selected.rev, days, notes: v.notes });
            return () => {
              selected = null;
              snapshot = doc.id;
              return go('monitorReports');
            };
          },
        );
        break;
      case 'report':
        snapshot = c;
        await refresh();
        break;
      case 'export':
        download('monitor-' + detail.id + '.md', detail.content);
        break;
      case 'draft':
        draft();
        break;
      case 'download':
        draft.file();
        break;
      case 'job':
        await openRecorded(state.service, c);
        break;
      case 'demand': {
        const rows = space.traffic || [];
        const choices = latestDocs('rubric');
        if (!choices.length) {
          notify('Configure an evaluator first.');
          break;
        }
        formDialog(
          'Evaluate recorded sessions',
          field('name', 'Name', 'On-demand check') +
            select(
              'variation',
              'Variation',
              [['', 'All variations'], ...uniq(rows.map(variationKey)).map((v) => [v, variationLabel(v)])],
              '',
            ) +
            select(
              'rule',
              'Evaluator',
              choices.map((d, i) => [i, d.name]),
              0,
            ) +
            '<small>Preview up to 500 recent recorded sessions. No new agent conversations or review items are created.</small>',
          'Preview coverage',
          async (v) => {
            const sessions = rows
              .filter((s) => !v.variation || variationKey(s) === v.variation)
              .slice(0, 500)
              .map((s) => s.id);
            const request = {
              key: crypto.randomUUID(),
              name: v.name,
              rubric: ref(choices[+v.rule]),
              monitor: true,
              selector: { sessions },
            };
            const cov = await qualityPost('coverage', request);
            return () => previewEvidence(request, cov);
          },
        );
        break;
      }
      case 'hit': {
        const hit = data.guards[c]?.hits[action.split(':')[3]];
        if (hit) {
          await openSession(hit.sid, { view: 'guard' }, 'checks');
          for (const [i, g] of state.detail.groups.entries()) {
            const j = g.rows.findIndex((s) => s.span_id === hit.span);
            if (j >= 0) {
              state.turn = i;
              state.pick = j;
              state.open = new Set([i]);
              render();
              break;
            }
          }
        }
        break;
      }
      case 'inputs': {
        const r = currentReview();
        if (!r || r.state !== 'Confirmed') break;
        const inputs = r.report.case.messages
          .map((m) => m.input)
          .filter((x) => typeof x === 'string' && x.trim());
        if (!inputs.length) {
          notify('No captured customer messages.');
          break;
        }
        showDialog(
          'Review regression inputs',
          '<p>Check these customer messages for private information before exporting.</p>' +
            rawBlock(inputs) +
            btn('mon:confirmExport', 'Export inputs', 'ArrowDownToLine'),
        );
        break;
      }
      case 'confirmExport': {
        const r = currentReview();
        if (!r || r.state !== 'Confirmed') break;
        const inputs = r.report.case.messages
          .map((m) => m.input)
          .filter((x) => typeof x === 'string' && x.trim());
        download(
          'regression-inputs.json',
          JSON.stringify({ id: 'review-' + r.id, inputs }, null, 2),
          'application/json',
        );
        dialog.close();
        break;
      }
    }
    return true;
  }
  document.addEventListener('change', (e) => {
    if (e.target.id === 'monitorDays') {
      days = Number(e.target.value);
      refresh().catch(problem);
    }
  });
  document.addEventListener('click', (e) => {
    const menu = $('.popbase');
    if (menu && !e.target.closest('.popbase')) menu.open = false;
  });
  return { prepare, activate, switcher, menu, query, remember, act, evaluations, guards, reports, isMonitor };
})();
titles.monitorReports = 'Reports';
titles.online = 'Evaluators';
pages.monitorReports = monitoring.reports;

// Charts and the paginated list use the same filtered session window.
const insights = (() => {
  const hour = 3600000,
    day = 24 * hour;
  const palette = ['#879eff', '#5ac6bc', '#efa95a', '#c495ef', '#f08594', '#69b1ef'];
  let source = [],
    count = 0,
    rate = false,
    segments = [];
  const tick = (t, hourly) =>
    new Date(t).toLocaleString(
      undefined,
      hourly ? { month: 'short', day: 'numeric', hour: 'numeric' } : { month: 'short', day: 'numeric' },
    );
  const period = () => {
    const f = filterState,
      now = Date.now(),
      n = Number(f.period);
    if (f.period === 'custom') {
      const from = Date.parse(f.fromDate + 'T00:00:00'),
        to = Date.parse(f.toDate + 'T23:59:59.999');
      return [Number.isFinite(from) ? from : now - 7 * day, Number.isFinite(to) ? to : now];
    }
    return [now - ([1, 7, 30].includes(n) ? n : 7) * day, now];
  };
  function range() {
    const f = filterState;
    return (
      '<select class="choice slim" data-scope="period" aria-label="Time range">' +
      options(
        [
          ['1', 'Last 24 hours'],
          ['7', 'Last 7 days'],
          ['30', 'Last 30 days'],
          ['custom', 'Custom range'],
        ],
        f.period || '7',
      ) +
      '</select>' +
      (f.period === 'custom'
        ? ['fromDate', 'toDate']
            .map(
              (k, i) =>
                '<label class="rangeDate">' +
                (i ? 'To' : 'From') +
                ' <input class="choice slim" type="date" data-scope="' +
                k +
                '" value="' +
                esc(f[k]) +
                '"></label>',
            )
            .join('')
        : '')
    );
  }
  function inPeriod(rows) {
    const [from, to] = period();
    return rows.filter((s) => s.start >= from && s.start <= to);
  }
  function grade(s) {
    const c = (s.checks || []).filter((v) => v !== 'skipped');
    const passed = c.filter((x) => x === 'pass').length;
    const status = !c.length
      ? 'unevaluated'
      : c.includes('fail')
        ? 'failed'
        : c.some((x) => ['running', 'queued', 'pending'].includes(x))
          ? 'pending'
          : c.length === passed
            ? 'passed'
            : 'ungraded';
    return { status, passed, total: c.length };
  }
  function badges(s) {
    const { status, passed, total } = grade(s);
    const known = s.guardCount != null && s.rulesHit <= s.guardCount && (!s.guards || s.rulesHit);
    const hits = known ? s.rulesHit + '/' + s.guardCount + ' hit' : quantity(s.guards, 'hit');
    const label =
      status === 'unevaluated'
        ? 'Unevaluated'
        : ['passed', 'failed'].includes(status)
          ? passed + '/' + total + ' passed'
          : readable(status);
    return (
      '<div class="miniChecks"><span class="' +
      (s.guards ? 'amber' : 'muted') +
      '" title="Guardrails · ' +
      quantity(s.guards, 'intervention') +
      '">' +
      icon('ShieldCheck') +
      hits +
      '</span><span class="' +
      (status === 'failed' ? 'red' : status === 'passed' ? 'green' : 'muted') +
      '" title="Post-run checks · ' +
      status +
      '">' +
      icon(status === 'failed' ? 'CircleX' : status === 'passed' ? 'CircleCheck' : 'Clock') +
      label +
      '</span></div>'
    );
  }
  function filter(rows) {
    const f = filterState;
    source = inPeriod(rows).filter(
      (s) =>
        (!f.guardStatus || (f.guardStatus === 'triggered') === !!s.guards) &&
        (!f.postStatus || grade(s).status === f.postStatus),
    );
    let selected = source;
    if (f.bucket) {
      const a = Number(f.bucket),
        b = a + hour;
      selected = source.filter((s) =>
        f.metric === 'tokens' ? s.meter.some(([t]) => t >= a && t < b) : s.start >= a && s.start < b,
      );
    }
    count = selected.length;
    return selected;
  }
  // Draw daily columns for longer windows. Keep the hourly data
  // for narrower selections. All labels use the browser's local time.
  function plot(rows, metric, interactive = true) {
    const [from, to] = period(),
      hourly = to - from <= 7 * day;
    const tokens = metric === 'tokens',
      step = hourly ? hour : day;
    const label = tokens ? 'Tokens' : 'Session starts';
    const origin = new Date(from);
    if (hourly) origin.setMinutes(0, 0, 0);
    else origin.setHours(0, 0, 0, 0);
    if (from > to || to - from > 367 * day) return none('Choose an ordered range of up to one year.');
    const bins = [];
    for (let t = +origin; t <= to; ) {
      const next = new Date(t);
      if (!hourly) next.setDate(next.getDate() + 1);
      const end = hourly ? t + step : +next;
      bins.push({ t, end, n: 0, ids: new Set() });
      t = end;
    }
    function add(t, n, sid) {
      const b = hourly ? bins[Math.floor((t - origin) / hour)] : bins.find((b) => t >= b.t && t < b.end);
      if (b && t <= to) {
        b.n += n;
        b.ids.add(sid);
      }
    }
    for (const s of rows) {
      if (tokens) for (const [t, n] of s.meter) add(t, n, s.id);
      else add(s.start, 1, s.id);
    }
    const max = Math.max(1, ...bins.map((b) => b.n)),
      total = sum(bins, 'n');
    const reported = !tokens || rows.some((s) => s.meter.length);
    const bars = bins
      .map((b) => {
        const tooltip = esc(tick(b.t, hourly) + ' · ' + fmt(b.n) + ' ' + label.toLowerCase());
        const mark = '<span style="height:' + (100 * b.n) / max + '%"></span>';
        const cls = 'timeBar' + (b.n ? ' hasData' : '') + (+filterState.bucket === b.t ? ' chosen' : '');
        return interactive && b.ids.size
          ? button('mon:interval:' + b.t + ':' + metric + (hourly ? '' : 'Day'), mark, cls, tooltip)
          : '<div class="' + cls + '" title="' + tooltip + '">' + mark + '</div>';
      })
      .join('');
    return (
      '<section class="panel usagePlot ' +
      metric +
      '"><div class="spread"><strong>' +
      label +
      ' per ' +
      (hourly ? 'hour' : 'day') +
      '</strong><b>' +
      (reported ? fmt(total) : '—') +
      '</b></div><div class="timeBars">' +
      bars +
      '</div><div class="spread axis">' +
      [bins[0], bins[Math.floor(bins.length / 2)], bins.at(-1)]
        .filter((b, i, a) => a.indexOf(b) === i)
        .map((b) => '<small>' + esc(tick(b.t, hourly && bins.length < 30)) + '</small>')
        .join('') +
      '</div></section>'
    );
  }
  function charts() {
    const f = filterState;
    return (
      '<div class="usagePair">' +
      plot(source, 'starts') +
      plot(source, 'tokens') +
      '</div>' +
      (f.bucket && Number.isFinite(+f.bucket)
        ? '<div class="scopeRow"><small>' +
          esc(tick(+f.bucket, true)) +
          ' · ' +
          (f.metric === 'tokens' ? 'Tokens' : 'Session starts') +
          '</small>' +
          link('mon:interval', 'Clear selection', 'X') +
          '</div>'
        : '')
    );
  }
  function summary(rows) {
    const checks = rows.flatMap((s) => s.checks).filter((v) => v === 'pass' || v === 'fail');
    const ids = new Set(rows.map((s) => s.id));
    const flagged = new Set(space.issues.filter((r) => ids.has(r.session)).map((r) => r.session)).size;
    const missing = rows.filter((s) => !s.model || s.tokens == null || !s.question).length;
    return (
      '<div class="agentStats">' +
      stats([
        ['Sessions', fmt(rows.length)],
        [
          'Avg. duration',
          rows.length ? ms(rows.reduce((n, s) => n + s.end - s.start, 0) / rows.length) : '—',
        ],
        ['Tokens', rows.some((s) => s.tokens != null) ? fmt(sum(rows, 'tokens')) : '—'],
        ['Post-checks passed', pct(checks.filter((c) => c === 'pass').length, checks.length)],
        ['Guardrail hits', sum(rows, 'guards')],
        ['Flagged', flagged],
      ]) +
      '</div>' +
      (missing
        ? '<p class="hint">' +
          quantity(missing, 'session') +
          ' with missing model, token or message data.</p>'
        : '') +
      '<div class="agentPlot">' +
      plot(rows, 'starts', false) +
      '</div>'
    );
  }
  function guardChart(groups, days, traffic, partial) {
    segments = [];
    const end = Date.now(),
      start = end - days * day,
      hourly = days === 1;
    const bins = Array.from({ length: hourly ? 24 : days }, (_, i) => ({
      start: start + i * (hourly ? hour : day),
      items: new Map(),
      traffic: new Set(),
    }));
    const bin = (t) => bins[Math.floor((t - start) / (hourly ? hour : day))];
    for (const s of traffic) if (s.end >= start) bin(s.end)?.traffic.add(s.id);
    const names = uniq(groups.map((g) => g.name));
    for (const g of groups)
      for (const hit of g.hits) {
        const b = bin(hit.at);
        if (!b) continue;
        if (!b.items.has(g.name)) b.items.set(g.name, []);
        b.items.get(g.name).push(hit);
      }
    const value = (n, b) => (rate ? (b.traffic.size ? (n * 100) / b.traffic.size : 0) : n);
    const max = Math.max(
      1,
      ...bins.map((b) =>
        value(
          [...b.items.values()].reduce((n, x) => n + x.length, 0),
          b,
        ),
      ),
    );
    const bars = bins
      .map(
        (b) =>
          '<div class="stackBar">' +
          names
            .map((name, i) => {
              const hits = b.items.get(name);
              if (!hits) return '';
              const v = value(hits.length, b);
              const id = segments.push({ name, hits, when: tick(b.start, hourly) }) - 1;
              const desc = esc(
                name +
                  ' · ' +
                  tick(b.start, true) +
                  ' – ' +
                  tick(b.start + (hourly ? hour : day), true) +
                  ' · ' +
                  quantity(hits.length, 'hit') +
                  (rate
                    ? ' · ' + (b.traffic.size ? v.toFixed(1) + ' per 100 sessions' : 'No completed sessions')
                    : ''),
              );
              return button('mon:segment:' + id, '', 'hitMark', desc).replace(
                '<button ',
                '<button style="background:' +
                  palette[i % palette.length] +
                  ';height:' +
                  (100 * v) / max +
                  '%" ',
              );
            })
            .join('') +
          '</div>',
      )
      .join('');
    const mode =
      button('mon:rate:count', 'Hits', rate ? '' : 'active') +
      button('mon:rate:rate', 'Per 100 sessions', rate ? 'active' : '');
    return (
      '<section class="panel hitsPlot">' +
      cardHead('Guardrail hits per ' + (hourly ? 'hour' : 'day'), '<div class="seg">' + mode + '</div>') +
      '<div class="cardbody"><div class="spread axis"><small>' +
      fmt(+max.toFixed(1)) +
      '</small><small>' +
      (rate ? 'Based on sessions ending in each interval' : 'Select a segment to see sessions') +
      '</small></div>' +
      '<div class="timeBars">' +
      bars +
      '</div><div class="spread axis"><small>' +
      esc(tick(start, hourly)) +
      '</small><small>' +
      esc(tick(end, hourly)) +
      '</small></div>' +
      '<div class="hitLegend">' +
      names
        .map(
          (name, i) =>
            '<span><i style="background:' + palette[i % palette.length] + '"></i>' + esc(name) + '</span>',
        )
        .join('') +
      '</div>' +
      (partial ? '<small>Limited to the most recent 5,000 events and sessions.</small>' : '') +
      '</div></section>'
    );
  }
  function act(op, k, metric) {
    if (op === 'rate') {
      rate = k === 'rate';
      render();
    }
    if (op === 'segment') {
      const s = segments[k],
        ids = new Set(s.hits.map((h) => h.sid));
      showDialog(esc(s.name) + ' · ' + esc(s.when), traceList(space.filtered.filter((r) => ids.has(r.id))));
    }
    if (op === 'interval') {
      if (metric?.endsWith('Day')) {
        const d = new Date(+k);
        const date = new Date(+d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
        Object.assign(filterState, {
          period: 'custom',
          fromDate: date,
          toDate: date,
          bucket: '',
          metric: '',
        });
      } else Object.assign(filterState, { bucket: k || '', metric: metric || '' });
      localRefresh();
    }
    return true;
  }
  return { filter, charts, badges, summary, range, inPeriod, guardChart, act, count: () => count };
})();
