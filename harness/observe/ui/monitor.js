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
      .map((g) => ({
        ...g,
        hits: g.hits.filter(
          (h) => !testing.forSession(h.sid) && (!agentFilter || space.visibleIDs.has(h.sid)),
        ),
      }))
      .filter((g) => g.hits.length);
    return (
      head('Guardrails', range(), 'Recorded interventions by rule, tool and action.') +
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
      <div class="explainRule">${g.hits.map((h) => figure('mon:hit:' + h.span, 'ShieldCheck', 'blue', space.byID.get(h.sid)?.question || h.sid, date(h.at), icon('ArrowUpRight'))).join('')}</div></details>`,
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
              [['', 'All variations'], ...uniq(rows.map((s) => s.variation)).map((v) => [v, readable(v)])],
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
              .filter((s) => !v.variation || s.variation === v.variation)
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
        const hit = data.guards.flatMap((g) => g.hits).find((h) => h.span === c);
        if (hit) {
          await openSession(hit.sid, { view: 'guard' });
          for (const [i, g] of state.detail.groups.entries()) {
            const j = g.rows.findIndex((s) => s.span_id === c);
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
