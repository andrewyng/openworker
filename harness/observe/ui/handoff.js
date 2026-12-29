// Recorded-only workspace. Credentials never participate in navigation.
const handoff = {
  href(values) {
    const q = new URLSearchParams({ app: state.service });
    for (const [k, v] of Object.entries(values)) if (v != null && v !== '') q.set(k, v);
    return '/?' + q;
  },
  set(values) {
    const path = this.href(values);
    if (location.pathname + location.search !== path) history.replaceState(null, '', path);
  },
  async copy(path = location.pathname + location.search) {
    const dest = new URL(path, location.origin);
    if (dest.origin !== location.origin) throw Error('Invalid Observe link.');
    dest.hash = '';
    await navigator.clipboard.writeText(dest.href);
    notify('Link copied. Open it in an authorized Observe browser.');
  },
  authorize() {
    app.innerHTML =
      '<main><div class="inner"><section class="panel" style="max-width:520px;margin:12vh auto"><div class="cardbody stack"><h1>Connect to Observe</h1><p>Paste the private address printed by this local server. Your report will open in this tab. Keep the private address out of chat.</p><form class="formbox" id="connectBrowser"><label>Private server address<input name="url" type="password" autocomplete="off" required></label><span class="validation" role="alert"></span><button class="primary">Open requested view</button></form></div></section></div></main>';
    $('#connectBrowser').onsubmit = async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        const url = new URL(f.elements.url.value.trim());
        if (url.origin !== location.origin || !url.hash.slice(1)) throw Error();
        const resp = await fetch('/api/v1/overview', {
          headers: { Authorization: 'Bearer ' + url.hash.slice(1) },
        });
        if (!resp.ok) throw Error();
        sessionStorage.setItem('observe', url.hash.slice(1));
        location.reload();
      } catch {
        f.querySelector('.validation').textContent = 'Use the current private address for ' + location.origin;
      }
    };
  },
  saved() {
    if (state.view==='testing') return this.set(testing.route());
    const values = monitoring.query();
    if (space.runtime && state.runtimeList && ['list','detail'].includes(state.view)) values.runtime='1';
    if (agentFilter) values.agent = agentFilter;
    if (state.search) values.q = state.search;
    if (state.view === 'recorded') return;
    if(state.view==='reports'&&savedDoc){this.set({report:savedDoc.id,rev:savedDoc.rev});return}
    if(['runs','list'].includes(state.view))Object.assign(values,filterState,{variation:this.variation,batch:this.batch});
    if (state.view === 'detail') {
      const g = state.detail.groups[state.turn],
        s = g?.rows[state.pick];
      Object.assign(values, { session: state.sid, tab: state.tab, turn: g?.key, span: s?.span_id });
    } else if (state.view === 'edit') {
      Object.assign(values, { agent: inspectedAgent, tab: agentTab, variation: this.variation });
    } else if (state.doc?.id) {
      Object.assign(values, {
        [state.doc.kind === 'test_set' ? 'test_set' : 'evaluator']: state.doc.id,
        rev: state.doc.rev,
      });
    } else {
      values.view = state.view;
      if (state.view === 'list')
        Object.assign(values, { variation: this.variation, batch: this.batch, offset: state.offset, sort: state.oldestFirst ? 'oldest' : '' });
      if (state.view === 'runs') {
        if(space.prod)values.tab = activityTab;
        values.evaluation = this.evaluation;
      }
      if (state.view === 'review') Object.assign(values, { review: state.review, queue: state.queue });
    }
    this.set(values);
  },
  async boot() {
    const q = reportQuery,
      get = (k) => q.get(k);
    if (!get('app')) return refresh();
    state.runtimeList=get('runtime')==='1';
    agentFilter = get('agent') || '';
    state.search = get('q') || '';
    this.variation = get('variation') || '';
    this.batch = get('batch') || '';
    for(const k of Object.keys(filterState))filterState[k]=get(k)||'';
    if (get('test')) {
      testing.fromURL(q);
      state.view='testing';
      return refresh();
    }
    if(get('monitor')==='reports'){state.view='monitorReports';return refresh()}
    if(['continuous','scheduled','demand'].includes(get('monitor'))&&!get('policy')){state.view='online';return refresh()}
    if(get('report')){state.view='reports';savedDoc=await qualityPost('report',{id:get('report'),rev:Number(get('rev'))});return refresh()}
    if (get('evaluation')) {
      this.evaluation = get('evaluation');
      state.view = 'runs';
      activityTab = 'history';
      return refresh();
    }
    if (get('recorded')) return openRecorded(state.service, get('recorded'), Number(get('case') || 0));
    if (get('session') || get('review') || get('policy')) {
      const ctx = await request('v1/overview', { app: state.service });
      const match = ctx.issues.find((r) => r.id === get('review'));
      if(!ctx.monitoring && get('review'))throw Error('Review is available in Production.');
      if(!ctx.monitoring && get('policy')){
        state.view='runs';
        await refresh();
        monitoringPlan(get('policy'));
        return;
      }
      if (get('review')) {
        if (!match) throw Error('Review is unavailable in this project.');
        state.view = 'review';
        state.queue = match.state;
        state.review = match.id;
        const ids = new Set(
          ctx.sessions
            .filter(s=>!agentFilter||agentName(s)===agentFilter)
            .map((s) => s.id),
        );
        const pos = ctx.issues
          .filter((r) => ids.has(r.session) && r.state === match.state)
          .findIndex((r) => r.id === match.id);
        if (pos < 0) throw Error('Review is outside the available session window.');
        state.reviewPage = Math.floor(pos / 100) * 100;
        await refresh();
        if (state.review !== match.id) throw Error('Review changed. Reload the link.');
        return;
      }
      if (get('policy')) {
        const data = await request('library', { app: state.service, compact: true });
        const entry = data.docs
          .filter((d) => d.kind === 'policy' && d.id === get('policy'))
          .sort((a, b) => b.rev - a.rev)[0];
        if (!entry) throw Error('Unknown online evaluation.');
        state.view = 'online';
        await refresh();
        const d = doc('policy', entry.id);
        if (!d) throw Error('Policy is unavailable in this project.');
        policyEditor(d);
        return;
      }
      await refresh();
      await openSession(get('session'), { view: 'list' });
      const index = state.detail.groups.findIndex(
        (g) =>
          (!get('turn') || g.key === get('turn')) &&
          (!get('span') || g.rows.some((s) => s.span_id === get('span'))),
      );
      if (index < 0) throw Error('Requested turn or span is unavailable.');
      const group = state.detail.groups[index];
      state.turn = index;
      state.open = new Set([index]);
      state.pick = Math.max(
        0,
        group.rows.findIndex((s) => s.span_id === get('span')),
      );
      state.tab = ['tree', 'messages', 'eval', 'guard', 'checks'].includes(get('tab')) ? get('tab') : 'tree';
      render();
      return;
    }
    if (get('test_set') || get('evaluator')) {
      const ds = !!get('test_set');
      state.view = ds ? 'test_sets' : 'rubrics';
      state.doc = {
        kind: ds ? 'test_set' : 'rubric',
        id: get('test_set') || get('evaluator'),
        rev: +get('rev'),
      };
      if (!Number.isInteger(state.doc.rev) || state.doc.rev < 1)
        throw Error('A valid asset revision is required.');
      await refresh();
      if (!selected()) throw Error('Saved revision unavailable.');
      return;
    }
    const view = get('view');
    if (
      view &&
      [
        'overview',
        'list',
        'agents',
        'online',
        'review',
        'test_sets',
        'rubrics',
        'runs',
        'reports',
        'settings',
        'monitorReports',
        'inline',
        'guard',
      ].includes(view)
    ) {
      state.view = view;
      if (view === 'review' && ['Open', 'Confirmed', 'Dismissed'].includes(get('queue')))
        state.queue = get('queue');
      if (view === 'runs' && ['recordings', 'history', 'schedules'].includes(get('tab')))
        activityTab = get('tab');
      if (view === 'list') state.oldestFirst = get('sort') === 'oldest';
      if (view === 'list' && /^\d{1,6}$/.test(get('offset'))) state.offset = Number(get('offset'));
    } else if (agentFilter) {
      inspectedAgent = agentFilter;
      state.view = 'edit';
      agentTab = ['summary', 'variations', 'sessions', 'evaluations', 'configuration'].includes(get('tab'))
        ? get('tab')
        : 'summary';
    }
    await refresh();
  },
};
function reportNav(report) {
  const q = new URLSearchParams(location.search);
  const rows = report.result.rows,
    sides = report.config.selector.sides || [{ variation: 'Recorded sessions' }];
  const same = q.get('recorded') === report.id && q.get('app') === report.app;
  const number = (key, max) => {
    if (!same || !q.has(key)) return null;
    const raw = q.get(key);
    if (!/^\d+$/.test(raw) || Number(raw) >= max) throw Error('Invalid ' + key + ' in this link.');
    return Number(raw);
  };
  const count = sides.length,
    multi = count > 2;
  const selectedSide = number('side', count),
    left = number('left', count),
    right = number('right', count);
  const status = same ? q.get('status') || '' : '';
  const pair = left !== null && right !== null;
  if ((left === null) !== (right === null) || (pair && (left === right || selectedSide !== null)))
    throw Error('Choose two distinct variations.');
  const indices = selectedSide !== null ? [selectedSide] : pair ? [left, right] : sides.map((_, i) => i);
  const mode = indices.length;
  const href = (o) => handoff.href({ recorded: report.id, ...o });
  const statusFor = (r) => {
    if (!r.grades) return r.gap;
    const grades = indices.map((i) => r.grades[i].status);
    if (grades.includes('unknown')) return 'unknown';
    if (grades.every((s) => s === 'pass')) return 'passed';
    if (grades.every((s) => s === 'fail')) return 'failed';
    if (mode === 2) return grades[1] === 'pass' ? 'improved' : 'regressed';
    return 'mixed';
  };
  const filters = [
    '',
    'passed',
    'failed',
    ...(mode === 2 ? ['improved', 'regressed'] : []),
    ...(mode > 2 ? ['mixed'] : []),
    'unknown',
    'missing',
    'duplicate',
  ];
  if (!filters.includes(status)) throw Error('Unknown report filter.');
  const visible = rows
    .map((r, i) => ({ r, i, outcome: statusFor(r) }))
    .filter((x) => !status || x.outcome === status);
  const requested = number('case', rows.length);
  let choice = requested ?? visible[0]?.i;
  if (requested != null && !visible.some((x) => x.i === requested))
    throw Error('Requested case is outside this filter.');
  const check = number('check', 32);
  const params = {
    recorded: report.id,
    side: selectedSide,
    left,
    right,
    status,
    case: mode > 2 ? requested : choice,
    check,
  };
  const label = (i) =>
    readable(sides[i].variation) +
    (sides.filter((s) => s.variation === sides[i].variation).length > 1 ? ' · ' + sides[i].run : '');
  const sel = (name, idx) =>
    '<select aria-label="' +
    name +
    '" id="' +
    name +
    '" class="choice slim">' +
    options(
      sides.map((s, i) => [i, label(i)]),
      idx,
    ) +
    '</select>';
  const filterLabel = (f) => (mode > 1 && ['passed', 'failed'].includes(f) ? 'All ' + f : readable(f));
  const controls = `<div class="report-controls below">${multi ? '<a class="linebtn" href="' + esc(href({})) + '">All variations</a>' + sel('First', left ?? 0) + sel('Second', right ?? count - 1) + btn('drill', 'Compare pair', 'GitCompareArrows') : ''}
    <select aria-label="Case outcome" class="choice slim" id="outcomes">${options(
      filters.map((f) => [
        f,
        f
          ? filterLabel(f) + ' (' + rows.filter((r) => statusFor(r) === f).length + ')'
          : 'All cases (' + rows.length + ')',
      ]),
      status,
    )}</select>
    <small>${visible.length} shown</small>
    ${report.links?.evaluation ? '<a href="' + esc(report.links.evaluation) + '">Evaluation</a>' : ''}
    ${report.links?.test_set ? '<a href="' + esc(report.links.test_set) + '">Test set</a>' : ''}
    ${report.links?.evaluator ? '<a href="' + esc(report.links.evaluator) + '">Evaluator</a>' : ''}
    </div>`;
  const comparable = rows.filter((r) => r.grades && indices.every((i) => r.grades[i].status !== 'unknown'));
  const wins = (i) => comparable.filter((r) => r.grades[i].status === 'pass').length;
  const allStats = indices.map((i) => {
    const grades = comparable.map((r) => r.grades[i]);

    return row('', [
      '<a href="' + esc(href({ side: i })) + '">' + esc(label(i)) + '</a>',
      esc(sides[i].run || '—'),
      '<a href="' +
        esc(href({ side: i, status: 'passed' })) +
        '">' +
        wins(i) +
        ' / ' +
        grades.length +
        '</a>',
      '<a href="' + esc(href({ side: i, status: 'failed' })) + '">' + (grades.length - wins(i)) + '</a>',
      pct(wins(i), grades.length),
      gradeCoverage(grades, 'ms', ms),
      gradeCoverage(grades, 'tokens', (v) => fmt(Math.round(v))),
      gradeCoverage(grades, 'costUsd', (v) => '$' + v.toFixed(4)),
    ]);
  });
  const summary = sheet(
    ['Variation', 'Run', 'Passed', 'Failed', 'Pass rate', 'Mean duration', 'Mean tokens', 'Mean cost'],
    allStats,
  );
  const matrix = () =>
    sheet(
      ['Case', ...indices.map((i) => esc(label(i)))],
      visible.map(({ r, i }) =>
        row('', [
          '<span class="case-key">' +
            esc(r.case) +
            '</span><span class="sub">' +
            esc(limit(space.byID.get(r.grades?.[0]?.session)?.question || '', 88)) +
            '</span>',
          ...indices.map((side) => {
            const grade = r.grades?.[side];
            return grade
              ? '<a class="report-cell" href="' +
                  esc(href({ case: i, side })) +
                  '">' +
                  badge(grade.status) +
                  '</a>'
              : badge(r.gap);
          }),
        ]),
      ),
    );
  return {
    indices,
    visible,
    params,
    choice,
    controls,
    summary,
    matrix,
    comparable,
    wins,
    label,
    mode,
    statusFor,
    href,
    check,
  };
}
document.addEventListener('change', (e) => {
  if (e.target.id === 'outcomes') {
    const q = new URLSearchParams(location.search);
    q.delete('case');
    q.delete('check');
    q.set('status', e.target.value);
    history.replaceState(null, '', '?' + q);
    render();
  }
});
async function startHandoff() {
  try {
    await handoff.boot();
  } catch (err) {
    if (err.status === 401) {
      handoff.authorize();
      return;
    }
    app.innerHTML =
      '<main><div class="inner">' +
      none(err.message, btn('view:overview', 'Back to overview')) +
      '</div></main>';
  }
}
