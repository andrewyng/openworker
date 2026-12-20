// Test is a development view over recorded evidence. No agent execution in the browser.
const testing = (() => {
  const labels = {
    plans: ['Test plans', 'ClipboardList'],
    guards: ['Guardrails', 'ShieldCheck'],
    checks: ['Post-run checks', 'ListChecks'],
    runs: ['Simulated runs', 'FlaskConical'],
    reports: ['Test reports', 'FileText'],
  };
  const values = Object.entries;
  let membership = new Map();
  let index = { catalogs: [], runs: [], reports: [] },
    batches = [],
    loaded = [],
    pairs = [],
    paper,
    transcript;
  let route = {},
    service,
    selectedAgent = '',
    expanded = new Set(),
    openPlan = -1,
    bSearch = '',
    layout = 'list',
    agentOpen = new Set();
  const filters = ['runGrade', 'runFilter', 'runDate', 'runSessionFilter'];
  const runFor = (n) => loaded.find((r) => r.num === +n) || batches.find((r) => r.num === +n);
  const readSelection = () => loaded;
  const outcome = (s) => s.status || 'unknown';
  const countState = (ss, t) => ss.filter((x) => outcome(x) === t).length;
  const totalHits = (ss) => ss.reduce((n, s) => n + (s.hits?.length ?? s.hits ?? 0), 0);
  // The compact history has server counts. A full run has per-call guard indices.
  function guardRatio(r) {
    const hits = r.guardsHit ?? new Set(r.sessions.flatMap(s => s.hits.map(h => h.guard))).size;
    return hits + ' of ' + (r.guardCount ?? r.guards.length);
  }
  const nLabel = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
  const symbol = (t, txt) =>
    t === 'unknown' ? flag(txt || 'Ungraded', 'amber', 'CircleDashed') : score(t === 'pass', txt);
  const stamp = (ms) =>
    new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const timeOf = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const snapshotNote = () => hint('Recorded evidence');
  let pickedRuns = [],
    runQuery = '',
    runFilter = 'all',
    runDate = 'all',
    runGrade = 'all',
    deltaFilter = 'All',
    runSessionFilter = 'all';
  const choice = (id, aria, arr, val) =>
    `<select class="choice" aria-label="${aria}" id="${id}">${options(arr, val)}</select>`;
  const ruleMap = (checks) =>
    Object.fromEntries(
      (checks || []).map((x, i) => [
        i,
        [
          x.name,
          x.type,
          x.when ? 'When input includes ' + x.when : 'All sessions',
          x.type === 'Tool count' ? 'Exactly '+x.count+' calls to '+x.text : x.type === 'Tool result'
            ? 'One successful ' +
              x.tool +
              ' call on turn ' +
              x.turn +
              ' with a result starting with ' +
              x.text
            : x.text,
        ],
      ]),
    );
  function normalize(r) {
    const sessions = r.sessions.map((s, i) => ({
      ...s,
      id: r.num + '-' + i,
      sid: s.id,
      batch: r.num,
      hit: s.hits?.length ? String(s.hits[0].guard) : null,
      checks: (s.grades || []).map((g, key) => ({ ...g, key })).filter((g) => g.status !== 'skipped'),
    }));
    return {
      ...r,
      sessions,
      day: stamp(r.started),
      time: timeOf(r.started),
      purpose: r.goal,
      agent: readable(r.agent),
      guards: r.guards || [],
      rules: ruleMap(r.checks),
    };
  }
  function agents() {
    return uniq([...(index.definitions || []).map((d) => d.id), ...index.catalogs.map((c) => c.agent), ...space.agents]);
  }
  const filterAgent = () =>
    choice(
      'testAgent',
      'Agent',
      [['', 'All agents'], ...agents().map((a) => [a, readable(a)])],
      selectedAgent,
    );
  const visible = () => index.catalogs.filter((c) => !selectedAgent || c.agent === selectedAgent);
  function catalog(guard) {
    const title = guard ? 'Guardrails' : 'Post-run checks';
    const blocks = visible().map((c) => {
      const entries = values(guard ? c.guards : ruleMap(c.checks));
      return panel(
        esc(readable(c.agent)),
        entries.map(([k, g]) => catalogEntry(k, g, guard)).join('') || none('No rules configured.'),
        hint(entries.length + ' configured'),
      );
    });
    return (
      head(
        title,
        filterAgent(),
        guard
          ? 'Rules the application enforces during a conversation.'
          : 'Checks applied after a conversation ends.',
      ) +
      stack(
        ...blocks,
        blocks.length
          ? hint('Current project definitions · Each simulated run retains its own configuration.')
          : none(
              'Add an agent file in quality/test-plans and refresh to load its checks.',
              btn('sim:prompt', 'Coding agent prompt', 'CodeXml'),
            ),
      )
    );
  }
  function plans() {
    const all = index.catalogs.flatMap((c) => c.plans.map((p) => ({ ...p, agent: c.agent })));
    const active = all[openPlan];
    if (route.test === 'scenario' && active) return bCase(active, +route.case);
    const shown = all.map((p, i) => [p, i]).filter(([p]) => !selectedAgent || p.agent === selectedAgent);
    return (
      head(
        'Test plans',
        filterAgent(),
        nLabel(shown.length, 'plan') + ' · Expand a plan to inspect its groups and scenarios.',
      ) +
      stack(
        `<div class="panel planList"><div class="planLine planLabels"><span>Test plan</span><span>Agent</span><span class="planCount">Groups</span><span class="planCount">Cases</span><span class="planVersion">Status</span></div>${shown.map(([p, i]) => `<section class="planUnit planCover"><button class="planLine" data-do="testPlan:${i}" aria-expanded="${openPlan === i}"><span class="planTitle">${icon(openPlan === i ? 'ChevronDown' : 'ChevronRight')}<span>${esc(p.name)}</span></span><span class="planOwner">${icon('Bot')}${esc(readable(p.agent))}</span><span class="planCount">${p.groups.length}</span><span class="planCount">${p.cases.length}</span><span class="planVersion">${flag(p.cases.length ? 'Ready' : 'Draft', 'blue')}</span></button>${openPlan === i ? `<div class="planBody"><div class="planPurpose">${esc(p.goal)}</div>${supportGroups(p)}</div>` : ''}</section>`).join('') || none('No plans configured. A simulated run can start without one.', btn('sim:prompt', 'Coding agent prompt', 'CodeXml'))}</div>`,
        hint('Plans describe expected behavior. Open Simulated runs for historical results.'),
      )
    );
  }
  function currentPlan() {
    return index.catalogs.flatMap((c) => c.plans)[openPlan];
  }

  const panel = (title, body, actions = '') =>
    `<section class="panel">${title ? cardHead(title, actions) : ''}${body}</section>`;
  const grid = (cols, rs, cls = '') =>
    `<div class="gridtable ${cls}"><table><thead><tr>${cols.map((x) => '<th>' + x + '</th>').join('')}</tr></thead><tbody>${rs.join('')}</tbody></table>${rs.length ? '' : none('No matching items.')}</div>`;
  const wrap = (x) => `<div class="pad12">${x}</div>`,
    stack = (...items) => `<div class="flow">${items.join('')}</div>`,
    duo = (l, r) => `<div class="duo">${l}${r}</div>`;
  const sub = (x) => `<span class="caption12">${x}</span>`,
    strong = (x) => `<span class="strong">${x}</span>`,
    hint = (x) => `<span class="hint">${x}</span>`,
    info = (x, i = 'Info') => `<div class="callout12">${icon(i)}<div>${x}</div></div>`;
  const crumb = (dest, txt, tail) =>
    `<div class="trail">${link(dest, txt, 'ArrowLeft')}${tail ? icon('ChevronRight') + tail : ''}</div>`;
  const line = (id, main, caption = '', right = '', ic = '') =>
    button(
      id,
      (ic ? tile(ic, 'blue') : '') +
        `<span class="fill12">${strong(main)}${sub(caption)}</span>${right}${icon('ChevronRight')}`,
      'dataLine',
    );
  const metrics = (items) =>
    `<div class="panel kpis">${items.map(([n, v, label, ic]) => `<div><div class="row">${icon(ic)}${n}</div><b>${v}</b>${hint(label)}</div>`).join('')}</div>`;
  function supportGroups(B) {
    return `<div class="planTools spread wrap"><label class="field"><input id="findB" type="search" value="${esc(bSearch)}" placeholder="Search scenarios" aria-label="Search scenarios"></label>${link('b:toggle', bSearch ? 'Clear search' : expanded.size === B.groups.length ? 'Collapse all' : 'Expand all')}</div><div id="matrixB">${scenarioList(B)}</div>`;
  }
  function scenarioList(B) {
    const list = B.groups
      .map(([n, why], i) => {
        const rows = B.cases.filter(
          (c) =>
            c.group === i &&
            [c.id, c.title, c.expected, c.pre, ...c.messages, n]
              .join(' ')
              .toLowerCase()
              .replaceAll(',', '')
              .includes(bSearch.trim().toLowerCase().replaceAll(',', '')),
        );
        if (!rows.length) return '';
        const open = expanded.has(i) || !!bSearch;
        return `<button class="agDisclosure" data-do="b:expand:${i}" aria-expanded="${open}">${icon(open ? 'ChevronDown' : 'ChevronRight')}<span class="grow">${strong(esc(n)) + sub(esc(why))}</span>${hint(nLabel(rows.length, 'scenario'))}</button>${open ? rows.map((c) => button('b:inspect:' + B.cases.indexOf(c), `<span class="scenarioId">${esc(c.id)}</span><span class="grow">${esc(c.title)}</span>${icon('ChevronRight')}`, 'scenarioLine')).join('') : ''}`;
      })
      .join('');
    return list || none('No scenarios match this search.');
  }
  function bCase(B, k) {
    const c = B.cases[k];
    if (!c) return none('Scenario unavailable.', link('b:return', 'Test plans'));
    const list = (guard) =>
      (c.checks || [])
        .filter(([t]) => (t === 'Guardrail assertion') === guard)
        .map(
          ([t, d]) =>
            `<div class="judgment">${icon(guard ? 'ShieldCheck' : t === 'LLM judge' ? 'BrainCircuit' : 'ListChecks', 'blue')}<div>${hint(esc(t))}<div>${esc(d)}</div></div></div>`,
        )
        .join('');
    return (
      crumb('b:return', 'Test plans', esc(B.groups[c.group][0]) + ' · ' + esc(c.id)) +
      head(
        c.title,
        (k ? ib('b:next:' + (k - 1), 'ChevronLeft', 'Previous scenario') : '') +
          hint(k + 1 + ' of ' + B.cases.length) +
          (k + 1 < B.cases.length ? ib('b:next:' + (k + 1), 'ChevronRight', 'Next scenario') : ''),
        esc(B.name),
      ) +
      duo(
        stack(
          panel('Preconditions', wrap(esc(c.pre || 'None specified'))),
          panel(
            'Scripted conversation',
            wrap(
              c.messages
                .map(
                  (m, i) =>
                    `<div class="bTurn">${hint('Turn ' + (i + 1) + ' · Customer')}<p>${esc(m)}</p></div>`,
                )
                .join(''),
            ),
          ),
          panel('Expected behavior', wrap(esc(c.expected))),
        ),
        stack(
          panel('Post-run checks', list(false)),
          panel('Guardrail expectations', list(true)),
          hint(
            'All mandatory checks must pass. Incomplete evidence leaves a scenario ungraded unless a check fails.',
          ),
        ),
      )
    );
  }
  function guardEntry(guard, caption) {
    const tool = `<code>${esc(guard.tool)}</code>`;
    const method = esc(guard.type);
    return `<details class="ruleEntry">
      <summary>${icon('ChevronRight', 'expandIcon')}<div class="grow">${strong(esc(guard.name))}${sub(tool + ' · ' + method)}</div>${caption || score(true, 'Enabled')}</summary>
      <div class="explainRule">
        <dl class="guardFacts">
          <div><dt>Tool call</dt><dd>${tool}</dd></div>
          <div><dt>Enforcement method</dt><dd>${method}</dd></div>
          <div><dt>On violation</dt><dd>${esc(guard.action)}</dd></div>
        </dl>
        <div class="hint">Enforcement rule</div><p>${esc(guard.text)}</p>
      </div>
    </details>`;
  }
  function catalogEntry(key, rule, guard, caption = '', extra = '') {
    if (guard) return guardEntry(rule, caption);
    const [name, type, scope, criteria] = rule;
    return `<details class="ruleEntry"><summary>${icon('ChevronRight', 'expandIcon')}<div class="grow">${strong(esc(name))}${sub([type, scope].map(esc).join(' · '))}</div>${caption || score(true, 'Enabled')}</summary>
 <div class="explainRule"><div class="hint">${type === 'Model judge' ? 'Judge instructions' : 'Required behavior'}</div><p>${esc(criteria)}</p>${extra}</div></details>`;
  }
  function runRow(r) {
    const ss = r.sessions,
      p = countState(ss, 'pass'),
      f = countState(ss, 'fail'),
      u = countState(ss, 'unknown');
    return `<div class="batchRow ${pickedRuns.includes(r.num) ? 'chosenBatch' : ''}">
 <label><input type="checkbox" aria-label="Select run ${r.num}" data-batch="${r.num}" ${pickedRuns.includes(r.num) ? 'checked' : ''}></label>
 <button class="batchMain" data-do="sim:run:${r.num}"><span class="batchWords"><span class="batchTitle"><span class="runNumber">#${r.num}</span> ${esc(r.name)}</span><span class="why">${esc(r.purpose)}</span>
 <span class="batchFacts">${r.time} · ${esc(r.agent)} · ${esc(r.model)} · ${nLabel(ss.length, 'session')} · ${guardRatio(r)} ${r.guardCount === 1 ? 'guardrail' : 'guardrails'} hit</span></span>
 <span class="batchScore">${r.state !== 'completed' ? flag(esc(r.state), 'amber') : symbol(f ? 'fail' : u ? 'unknown' : 'pass', p + ' of ' + ss.length + ' passed')}<span class="segBar">${ss.map((s) => `<i class="${outcome(s)}"></i>`).join('')}</span>${hint((f ? f + ' failed' : u ? 'Incomplete grades' : 'All checks passed') + (u ? ' · ' + u + ' ungraded' : ''))}</span>${icon('ChevronRight', 'expandIcon')}</button></div>`;
  }
  function historyList() {
    const list = batches.filter(
      (r) =>
        (runFilter === 'all' || r.origin === runFilter) &&
        (runDate === 'all' || r.day === runDate) &&
        (runGrade === 'all' || countState(r.sessions, runGrade) > 0) &&
        [r.name, r.num, r.agent, r.purpose, r.model]
          .join(' ')
          .toLowerCase()
          .includes(runQuery.toLowerCase().trim().replace(/^#/, '')),
    );
    const selected = pickedRuns.map(runFor);
    const hidden = selected.filter((x) => !list.includes(x)).length;
    const actions = `<div class="spread wrap selectionRow"><span class="hint">${selected.length ? 'Selected ' + pickedRuns.map((n) => '#' + n).join(', ') + (hidden ? ' · ' + hidden + ' hidden by filters' : '') : 'Select two or more runs to compare matching conversations.'}</span><div class="rail">${selected.length ? link('sim:clear', 'Clear selection') : ''}<button class="primary" data-do="sim:compare" ${selected.length < 2 ? 'disabled' : ''}>${icon('GitCompareArrows')}Compare runs${selected.length > 1 ? ' (' + selected.length + ')' : ''}</button></div></div>`;
    return (
      actions +
      ([...new Set(list.map((r) => r.day))]
        .map(
          (day) =>
            `<section class="batchDay"><div class="dayLabel">${icon('Clock')}${day}</div><div class="panel">${list
              .filter((r) => r.day === day)
              .map(runRow)
              .join('')}</div></section>`,
        )
        .join('') || none('No simulated runs match these filters.', btn('sim:reset', 'Clear filters')))
    );
  }
  function runHistory() {
    return (
      head(
        'Simulated runs',
        btn('sim:prompt', 'Coding agent prompt', 'CodeXml'),
        'Dated batches of conversations collected while building your agents.',
      ) +
      `<div class="rail runFilters"><label class="field">${icon('Search')}<input id="runSearch" aria-label="Search runs" placeholder="Search runs or purpose" type="search" value="${esc(runQuery)}"></label>
 ${choice('runFilter', 'Input source', [['all', 'All inputs'], 'Scripted inputs', 'Exploratory'], runFilter)}
 ${choice('runDate', 'Date', [['all', 'All dates'], ...[...new Set(batches.map((r) => r.day))]], runDate)}
 ${choice(
   'runGrade',
   'Outcome',
   [
     ['all', 'All outcomes'],
     ['fail', 'Has failures'],
     ['unknown', 'Has ungraded'],
   ],
   runGrade,
 )}
 ${link('sim:reset', 'Clear')}</div><div id="runList">${historyList()}</div><div class="pastB spread">${snapshotNote()}<span class="hint">Times shown in your local time</span></div>`
    );
  }
  function liveChecks(r) {
    return panel(
      'Post-run checks',
      values(r.rules)
        .map(([k, v]) => {
          const results = r.sessions.filter((s) => s.checks.some((c) => String(c.key) === k));
          const affected = results.filter((s) => s.checks.find((c) => String(c.key) === k).status === 'fail');
          const num = results.filter(
            (s) => s.checks.find((c) => String(c.key) === k).status === 'pass',
          ).length;
          return catalogEntry(
            k,
            v,
            false,
            results.length
              ? symbol(
                  affected.length ? 'fail' : num < results.length ? 'unknown' : 'pass',
                  num + '/' + results.length + ' passed',
                )
              : hint('Not applicable'),
            results
              .map((s) =>
                line(
                  'sim:session:' + s.id,
                  esc(s.title),
                  esc(s.sid),
                  symbol(s.checks.find((c) => String(c.key) === k).status),
                ),
              )
              .join(''),
          );
        })
        .join(''),
      hint('Expand a check to inspect matching sessions'),
    );
  }
  function liveGuards(r) {
    const interventions = r.sessions.filter((x) => x.hit);
    return stack(
      panel(
        'Interventions',
        interventions
          .map((x) =>
            line(
              'sim:session:' + x.id,
              esc(x.title),
              esc(x.hits.map((h) => r.guards[h.guard].name).join(' · ')),
              flag('Blocked', 'amber', 'ShieldCheck'),
              'MessagesSquare',
            ),
          )
          .join('') || none('No guardrail hits in this batch.'),
        hint(nLabel(interventions.length, 'session')),
      ),
      panel(
        'Active during this run',
        values(r.guards)
          .map(([k, v]) =>
            catalogEntry(
              k,
              v,
              true,
              hint(
                nLabel(
                  interventions.flatMap((x) => x.hits).filter((h) => String(h.guard) === k).length,
                  'hit',
                ),
              ),
            ),
          )
          .join(''),
      ),
    );
  }
  function configView(r) {
    return stack(
      panel(
        'Agent instructions',
        wrap(esc(r.instructions || 'Not captured')),
        hint(esc(r.agent + ' · ' + r.model)),
      ),
      duo(
        panel(
          'Active guardrails',
          values(r.guards)
            .map(([k, v]) => catalogEntry(k, v, true, hint(esc(v.action))))
            .join(''),
        ),
        panel(
          'Applied check definitions',
          values(r.rules)
            .map(([k, v]) => catalogEntry(k, v, false, hint(esc(v[1]))))
            .join(''),
        ),
      ),
      hint(
        esc(
          'Observed models · ' +
            (r.models.join(', ') || 'Unavailable') +
            ' · Judge · ' +
            (r.judge || 'None') +
            ' · Completed ' +
            stamp(r.ended) +
            ' ' +
            timeOf(r.ended),
        ),
      ),
    );
  }
  const sessionBadge = (s) =>
    symbol(
      outcome(s),
      outcome(s) === 'unknown'
        ? 'Ungraded'
        : s.checks.filter((c) => c.status === 'pass').length + '/' + s.checks.length + ' passed',
    );
  function runSessions(r) {
    const ss = r.sessions.filter((s) => runSessionFilter === 'all' || outcome(s) === runSessionFilter);
    return panel(
      'Simulated conversations',
      grid(
        ['Scenario', 'Post-run checks', 'Guardrails', ''],
        ss.map((s) =>
          row('sim:session:' + s.id, [
            strong(esc(s.title)) + sub(esc(space.byID.get(s.sid)?.question || s.sid)),
            sessionBadge(s),
            s.hit ? flag(s.hits.length + ' blocked', 'amber', 'ShieldAlert') : '—',
            icon('ChevronRight'),
          ]),
        ),
      ),
      choice(
        'runSessionFilter',
        'Session outcome',
        [
          ['all', 'All sessions'],
          ['fail', 'Failed'],
          ['pass', 'Passed'],
          ['unknown', 'Ungraded'],
        ],
        runSessionFilter,
      ),
    );
  }
  function runDetail(r, tab) {
    const parts = { sessions: runSessions, checks: liveChecks, guards: liveGuards, config: configView };
    const ss = r.sessions,
      unk = countState(ss, 'unknown');
    return (
      crumb('go:runs', 'Simulated runs', r.day + ' · ' + r.time) +
      head(
        '#' + r.num + ' · ' + r.name,
        r.state === 'completed' ? btn('sim:save:' + r.num, 'Save report', 'FileText') : '',
        esc(r.purpose),
      ) +
      `<div class="spread wrap runMeta">${hint(esc(r.agent + ' · ' + r.model + ' · ' + r.origin))}${r.original === r.job ? snapshotNote() : link('sim:original', 'Regraded · View original grades', 'History')}</div>` +
      metrics([
        ['Sessions', ss.length, r.origin, 'MessagesSquare'],
        ['Passed', countState(ss, 'pass'), 'All applicable checks', 'CircleCheck'],
        ['Failed', countState(ss, 'fail'), unk + ' ungraded', 'CircleX'],
        ['Guardrails hit', guardRatio(r), nLabel(totalHits(ss), 'blocked tool call'), 'ShieldCheck'],
      ]) +
      `<div class="runTabs">${tabs(
        [
          ['sessions', 'Sessions', 'MessagesSquare'],
          ['checks', 'Post-run checks', 'ListChecks'],
          ['guards', 'Guardrails', 'ShieldCheck'],
          ['config', 'Configuration', 'Settings2'],
        ],
        tab,
        'runTab',
      )}</div>` +
      (r.state !== 'completed'
        ? info('Grading status · ' + esc(r.state) + ' · Refresh to check progress.')
        : parts[Object.hasOwn(parts, tab) ? tab : 'sessions'](r))
    );
  }
  function delta(pair) {
    const initial = outcome(pair[0]);
    return pair.every((s) => outcome(s) === initial)
      ? 'Unchanged'
      : initial === 'fail'
        ? 'Improved'
        : 'Regressed';
  }
  function bComparison() {
    const rs = readSelection();
    if (rs.length < 2) return runHistory();
    const shown = pairs.filter((a) => deltaFilter === 'All' || delta(a) === deltaFilter);
    const header =
      crumb('go:runs', 'Simulated runs', 'Comparison') +
      head(
        'Compare simulated runs',
        pairs.length ? btn('sim:save', 'Save report', 'FileText') : '',
        'Matched on the same user inputs, starting conditions and check definitions.',
      );
    if (!pairs.length)
      return (
        header + info('No unique, graded conversations match across all selected runs. Choose other batches.')
      );
    return (
      header +
      stack(
        panel(
          'Shared coverage',
          grid(
            ['Run', 'Sessions', 'Matched', 'Excluded', 'Passed', 'Failed'],
            rs.map((r, i) => {
              const set = pairs.map((arr) => arr[i]);
              return row('sim:run:' + r.num, [
                strong('#' + r.num + ' · ' + esc(r.name)) + sub(r.day),
                r.sessions.length,
                pairs.length,
                r.sessions.length - pairs.length,
                countState(set, 'pass'),
                countState(set, 'fail'),
              ]);
            }),
          ),
          snapshotNote(),
        ),
        `<div class="spread wrap"><label class="row">Reference ${choice(
          'simRef',
          'Reference',
          rs.map((r) => [r.num, 'Run #' + r.num]),
          rs[0].num,
        )}</label>${tabs(
          ['All', 'Improved', 'Regressed', 'Unchanged'].map((x) => [
            x,
            x + ' ' + pairs.filter((a) => x === 'All' || delta(a) === x).length,
          ]),
          deltaFilter,
          'simDiff',
          'seg',
        )}</div>`,
        panel(
          'Matching conversations',
          grid(
            ['Scenario', ...rs.map((x) => 'Run #' + x.num)],
            shown.map((arr) =>
              row('', [
                strong(esc(arr[0].title)) + sub(delta(arr)),
                ...arr.map((s) => button('sim:session:' + s.id, symbol(outcome(s)), 'smallBtn')),
              ]),
            ),
          ),
          hint('Open a grade to inspect the session'),
        ),
        hint(
          'Only unique graded matches are counted. A change in any selected run is relative to the reference. Excluded sessions remain available in each run.',
        ),
      )
    );
  }

  function session() {
    const r = loaded[0],
      s = r.sessions[+route.index];
    if (!s) return none('Session unavailable.');
    const checks = s.checks
      .map(
        (c) =>
          `<div class="judgment">${symbol(c.status, ' ')}<div>${strong(esc(c.name))}${sub(esc(c.reason))}</div></div>`,
      )
      .join('');
    const turns = transcript.messages.map((m, i) => {
      const tools = transcript.tools.filter((t) => t.turn === m.turn);
      return panel(
        'Turn ' + (i + 1),
        wrap(
          `<div class="trace12"><div>${strong('User')}<p>${esc(m.input ?? 'Not captured')}</p></div>${tools.map((t) => `<details><summary>${icon('Wrench')} ${esc(t.tool)}${s.hits.some((h) => h.span === t.span) ? ' · Blocked by guardrail' : ''}</summary>${rawBlock(t, 'tool call')}</details>`).join('')}<div>${strong(esc(r.agent))}<p>${esc(m.output ?? 'Not captured')}</p></div></div>`,
        ),
        hint(nLabel(tools.length, 'tool call')),
      );
    });
    return (
      crumb(
        route.back ? 'sim:compare' : 'sim:run:' + r.num,
        route.back ? 'Comparison' : 'Run #' + r.num,
        'Simulated session · ' + esc(s.sid),
      ) +
      head(
        s.title,
        btn('sim:config:' + r.num, 'Run configuration', 'Settings2') +
          btn('sim:trace', 'Open trace', 'ArrowUpRight'),
        esc(r.day + ' · ' + r.model),
      ) +
      duo(
        stack(...turns),
        stack(
          ...s.hits.map((h) => info('Blocked · ' + esc(r.guards[h.guard].name), 'ShieldCheck')),
          panel('Post-run checks', checks || none('No applicable checks.'), sessionBadge(s)),
          panel('Starting conditions', wrap(esc(s.fixture || 'Not supplied'))),
          s.executionNote ? panel('Execution note', wrap(esc(s.executionNote))) : '',
          panel('Expected behavior', wrap(esc(s.expected || 'Not supplied'))),
        ),
      )
    );
  }
  function reports() {
    return (
      head(
        'Test reports',
        btn('go:runs', 'Simulated runs', 'History'),
        'Save findings from a batch or a comparison. Export a Markdown copy for Git.',
      ) +
      panel(
        'Saved reports',
        index.reports
          .map((s) =>
            line('sim:paper:' + s.id, esc(s.name), esc(s.scope) + ' · ' + stamp(s.created), '', 'FileText'),
          )
          .join('') || none('Open a simulated run or comparison to create a report.'),
      )
    );
  }
  function showReport() {
    const s = paper;
    return (
      crumb('go:reports', 'Test reports') +
      head(
        s.name,
        btn('sim:export', 'Export Markdown', 'ArrowDownToLine'),
        esc(s.scope) + ' · ' + stamp(s.created),
      ) +
      stack(
        s.notes ? panel('Findings', wrap(esc(s.notes))) : '',
        ...s.runs.map((x) =>
          panel(
            '#' + x.num + ' · ' + esc(x.title),
            wrap(
              esc(x.purpose) +
                sub(
                  esc(stamp(x.started) + ' · ' + x.model) +
                    ' · ' +
                    x.pass +
                    '/' +
                    s.rows.length +
                    ' passed · ' +
                    x.unknown +
                    ' ungraded · ' +
                    x.excluded +
                    ' excluded',
                ),
            ),
          ),
        ),
        panel(
          'Results',
          grid(
            ['Scenario', ...s.runs.map((x) => '#' + x.num)],
            s.rows.map(([n, ...grades]) => row('', [esc(n), ...grades.map((g) => symbol(g))])),
          ),
        ),
        panel('Markdown preview', wrap(rawBlock(s.content, 'report'))),
      )
    );
  }
  function saveReport(num) {
    const runs = num ? [+num] : pickedRuns;
    const title = num ? runFor(num).name : 'Comparison · ' + runs.map((n) => '#' + n).join(' vs ');
    showDialog(
      'Save test report',
      '<form class="formbox" id="saveTest">' +
        field('name', 'Report title', title.slice(0, 120)) +
        area('notes', 'Findings', '', 'What changed and what needs attention?', 4, true) +
        hint('The export includes captured instructions and check details. Review before sharing.') +
        saveBar('Save report') +
        '</form>',
    );
    const form = $('#saveTest');
    form.onsubmit = async (e) => {
      e.preventDefault();
      const submit = form.querySelector('[type=submit]');
      submit.disabled = true;
      try {
        const doc = await qualityPost('test-save', {
          ...Object.fromEntries(new FormData(form)),
          runs,
          jobs: runs.map((n) => runFor(n).job),
        });
        dialog.close();
        await navTo('report', { id: doc.id });
      } catch (err) {
        problem(err);
      } finally {
        submit.disabled = false;
      }
    };
  }
  const variationIds = (definition, sessions) => uniq([
    ...(definition?.variations || []).map((v) => v.id),
    ...sessions.map((s) => s.variation),
  ]);
  const definitionFor = (id) => index.definitions?.find((d) => d.id === id);
  function facts(tools, rows) {
    const models = observedModels(rows);
    return `<dl class="guardFacts agentFacts">
      <div><dt title="Models reported in recorded sessions">Observed models</dt>
        <dd>${esc(models.join(', ') || (rows.length ? 'Not reported' : 'No sessions yet'))}</dd></div>
      <div><dt>Tools</dt><dd>${esc(tools.join(', ') || 'None')}</dd></div>
    </dl>`;
  }
  function definitionBody(d, sessions, expanded) {
    return `<div class="pad12 agentInfo">
      <p>${esc(d.description)}</p>
      ${facts(d.tools, sessions)}
    </div>
    <details class="ruleEntry agentInstructions" ${expanded ? 'open' : ''}>
      <summary>${icon('ChevronRight', 'expandIcon')}${strong('Instructions')}</summary>
      <div class="raw-block">${ib('copyRaw','Copy','Copy instructions')}<pre>${esc(d.instructions)}</pre></div>
    </details>`;
  }
  function directory() {
    const names = agents();
    return (
      head(
        'Agents',
        tabs(
          [
            ['list', 'List', 'List'],
            ['tiles', 'Tiles', 'LayoutDashboard'],
          ],
          layout,
          'testLayout',
          'seg',
        ),
        esc(projectName()) + ' · ' + nLabel(names.length, 'agent'),
      ) +
      `<div class="agGrid ${layout}">${names
        .map((a, i) => {
          const sessions = agentRows(a),
            d = definitionFor(a),
            vs = variationIds(d, sessions),
            open = agentOpen.has(a);
          const recent = batches.find((r) => r.agent === readable(a));
          const count = nLabel(sessions.length, 'session');
          const source = d ? hint('agents/' + esc(d.id) + '.json') : '';
          const rows = (open ? vs : []).map((id, j) => {
            const group = sessions.filter((s) => s.variation === id);
            const v = d?.variations.find((item) => item.id === id);
            const label = nLabel(group.length, 'session');
            const action = 'testSessions:' + i + ':' + j;
            if (v) {
              const tools = v.snapshot?.tools ?? [...d.tools, ...v.addTools];
              return `<details class="ruleEntry">
                <summary>${icon('ChevronRight', 'expandIcon')}<span class="grow">${strong(esc(v.name))}${sub(esc(v.hypothesis))}</span>${hint(label)}</summary>
                <div class="explainRule">${facts(tools, group)}
                  ${strong(v.snapshot ? 'Instructions' : 'Additional instructions')}
                  <p class="agCopy">${esc(v.snapshot?.instructions ?? v.appendInstructions)}</p>
                  ${group.length ? link(action,'View sessions','ArrowRight') : ''}
                </div></details>`;
            }
            return button(
              action,
              `<span class="agLabel">${strong(esc(readable(id)))}</span><span class="agCopy">${esc(observedModels(group).join(', '))}</span><span class="agCount">${label} ${icon('ChevronRight')}</span>`,
              'agVariant',
            );
          });
          return `<section class="panel agentCard">
            <div class="panelhead"><h2>${icon('Bot', 'blue')}${esc(d?.name || readable(a))} ${source}</h2>
            ${sessions.length ? link('testSessions:' + i, count, 'MessagesSquare') : hint(count)}</div>
            ${d ? definitionBody(d, sessions, names.length === 1) : ''}
            ${recent ? wrap(link('sim:config:' + recent.num, 'Latest configuration · Run #' + recent.num, 'Settings2'))
              : d ? '' : wrap(esc(observedModels(sessions).join(', ') || 'No recordings yet'))}
            ${vs.length ? `<button class="agDisclosure" data-do="testExpand:${i}" aria-expanded="${open}">${icon(open ? 'ChevronDown' : 'ChevronRight')} Variations ${hint(vs.length)}</button>`
              : '<div class="agDisclosure">' + icon('GitBranch') + hint('No variations yet') + '</div>'}
            ${rows.join('')}
          </section>`;
        })
        .join('')}</div>`
    );
  }
  const parent = () =>
    ({ scenario: 'plans', compare: 'runs', run: 'runs', session: 'runs', report: 'reports' })[route.test] ||
    route.test;
  function menu() {
    return (
      '<div class="navgroup"><div class="navtitle">Test</div>' +
      values(labels)
        .map(([key, [name, ic]]) =>
          button(
            'go:' + key,
            icon(ic) + '<span>' + name + '</span>',
            'navlink ' + (state.view === 'testing' && parent() === key ? 'active' : ''),
          ),
        )
        .join('') +
      '</div>'
    );
  }
  function page() {
    const pages = {
      runs: runHistory,
      guards: () => catalog(true),
      checks: () => catalog(false),
      plans,
      scenario: plans,
      run: () => runDetail(loaded[0], route.tab || 'sessions'),
      session,
      compare: bComparison,
      reports,
      report: showReport,
    };
    document.title = (labels[parent()]?.[0] || 'Test') + ' · ' + projectName() + ' · OpenWorker Observe';
    return state.service && Object.hasOwn(pages, route.test)
      ? pages[route.test]()
      : none('Connect an application to see its test workspace.', btn('ow:connect', 'Connect app', 'Cable'));
  }
  function reset() {
    pickedRuns = [];
    selectedAgent = runQuery = bSearch = '';
    runGrade = runDate = runFilter = runSessionFilter = 'all';
    deltaFilter = 'All';
    expanded.clear();
    agentOpen.clear();
    openPlan = -1;
  }
  function fromURL(q) {
    const read = (k) => q.get(k) || '';
    route = { test: read('test') };
    for (const k of ['runs', 'id', 'tab', 'index', 'plan', 'case', 'back']) if (q.has(k)) route[k] = read(k);
    if (q.has('plan')) openPlan = Number(route.plan);
  }
  async function load(ctx) {
    if (ctx.prod) return;
    if (!ctx.app) {
      index = { catalogs: [], runs: [], reports: [] };
      batches = [];
      service = '';
      membership.clear();
      return;
    }
    const post = (op, extra = {}) => request('v1/quality/' + op, {}, { app: ctx.app, ...extra });
    const current = route;
    const data = await post('test-index');
    if (current !== route) return;
    if (service !== ctx.app) {
      const first = !service;
      reset();
      service = ctx.app;
      if (first && current.plan != null) openPlan = Number(current.plan);
    }
    index = data;
    batches = data.runs.map(normalize);
    membership = new Map();
    for (const r of batches)
      for (const s of r.sessions) if (!membership.has(s.sid)) membership.set(s.sid, { r, s });
    loaded = [];
    pairs = [];
    transcript = paper = null;
    if (state.view !== 'testing') return;
    const ids = (current.runs || '')
      .split(',')
      .map(Number)
      .filter((n) => Number.isSafeInteger(n) && n > 0);
    if (['compare', 'run', 'session'].includes(current.test)) {
      if (!ids.length || (current.test !== 'compare' && ids.length !== 1))
        throw Error('Select a recorded batch.');
      const data = await post('test-runs', { runs: ids });
      if (current !== route) return;
      loaded = data.runs.map(normalize);
      pairs = data.pairs.map((indices) => indices.map((i, j) => loaded[j].sessions[i]));
      if (current.test === 'compare') pickedRuns = ids;
      if (current.test === 'session') {
        if (!Number.isInteger(+current.index) || !loaded[0].sessions[+current.index])
          throw Error('Unknown simulated session.');
        if (current.back)
          pickedRuns = current.back
            .split(',')
            .map(Number)
            .filter((n) => runFor(n));
        const message = await post('test-evidence', { num: ids[0], index: +current.index });
        if (current === route) transcript = message;
      }
    }
    if (current.test === 'report') {
      const doc = await post('test-report', { id: current.id });
      if (current === route) paper = doc;
    }
  }
  async function navTo(test, params = {}) {
    route = { test, ...params };
    agentFilter = '';
    await go('testing');
  }
  async function action(action) {
    const [a, b, c] = action.split(':');
    if (a === 'go') {
      document.body.classList.remove('showmenu');
      if (b === 'plans') {
        openPlan = -1;
        expanded.clear();
        bSearch = '';
      }
      await navTo(b);
      return true;
    }
    if (a === 'testLayout') {
      layout = b;
      render();
      return true;
    }
    if (a === 'testExpand') {
      const key = agents()[+b];
      if (agentOpen.has(key)) agentOpen.delete(key);
      else agentOpen.add(key);
      render();
      return true;
    }
    if (a === 'testSessions') {
      clearRunFilters();
      agentFilter = agents()[+b];
      handoff.variation = variationIds(definitionFor(agentFilter), agentRows(agentFilter))[+c] || '';
      await go('list', { keepVariation: true });
      return true;
    }
    if (a === 'testPlan') {
      openPlan = openPlan === +b ? -1 : +b;
      expanded.clear();
      bSearch = '';
      route = openPlan < 0 ? { test: 'plans' } : { test: 'plans', plan: openPlan };
      render();
      return true;
    }
    if (a === 'b') {
      if (b === 'expand') {
        if (expanded.has(+c)) expanded.delete(+c);
        else expanded.add(+c);
      }
      if (b === 'toggle') {
        if (bSearch) bSearch = '';
        else if (expanded.size === currentPlan().groups.length) expanded.clear();
        else expanded = new Set(currentPlan().groups.keys());
      }
      if (b === 'inspect' || b === 'next') await navTo('scenario', { plan: openPlan, case: c });
      else if (b === 'return') await navTo('plans', { plan: openPlan });
      else render();
      return true;
    }
    if (a === 'runTab') {
      runSessionFilter = 'all';
      route = { ...route, tab: b };
      render();
      return true;
    }
    if (a === 'simDiff') {
      deltaFilter = b;
      render();
      return true;
    }
    if (a !== 'sim') return false;
    switch (b) {
      case 'original':
        await openRecorded(state.service, loaded[0].original);
        break;
      case 'run':
      case 'config':
        runSessionFilter = 'all';
        await navTo('run', { runs: c, tab: b === 'config' ? 'config' : 'sessions' });
        break;
      case 'session': {
        const [runs, index] = c.split('-');
        await navTo('session', { runs, index, back: route.test === 'compare' ? pickedRuns.join(',') : '' });
        break;
      }
      case 'trace':
        await openSession(loaded[0].sessions[+route.index].sid, { view: 'testing' });
        break;
      case 'clear':
        pickedRuns = [];
        render();
        break;
      case 'reset':
        runQuery = '';
        runFilter = runGrade = runDate = 'all';
        render();
        break;
      case 'compare':
        deltaFilter = 'All';
        if (!route.back) pickedRuns.sort((x, y) => x - y);
        await navTo('compare', { runs: pickedRuns.join(',') });
        break;
      case 'save':
        saveReport(c);
        break;
      case 'paper':
        await navTo('report', { id: c });
        break;
      case 'export': {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([paper.content], { type: 'text/markdown' }));
        a.download = 'test-' + paper.id + '.md';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        break;
      }
      case 'prompt':
        showDialog(
          'Give this to a coding agent',
          stack(
            wrap(
              rawBlock(
                'Use the Observe development server for ' +
                  state.service +
                  '. Drive 10 synthetic sessions through the app in a sandbox. Give the batch a purpose. Read quality/test-plans/<agent>.json and resolve quality/evaluators by ID. Use quality test-index to get the pinned rubric, then quality coverage and submit with simulation metadata and the exact session IDs. Pin the rubric and check the authorized judge budget. Use quality wait and send me links.simulation. Compare only matching evidence with quality test-runs. If asked, use test-save and test-export to prepare a Markdown report for review.',
                'prompt',
              ),
            ),
            hint('The app runs the conversations. Observe grades the evidence.'),
          ),
        );
        break;
    }
    return true;
  }
  document.addEventListener('input', (e) => {
    if (state.view !== 'testing') return;
    const t = e.target;
    if (t.id === 'runSearch') {
      runQuery = t.value;
      $('#runList').innerHTML = historyList();
    }
    if (t.id === 'findB') {
      bSearch = t.value;
      $('#matrixB').innerHTML = scenarioList(currentPlan());
      $('[data-do="b:toggle"]').textContent = bSearch
        ? 'Clear search'
        : expanded.size === currentPlan().groups.length
          ? 'Collapse all'
          : 'Expand all';
    }
  });
  document.addEventListener('change', (e) => {
    if (state.view !== 'testing') return;
    const t = e.target,
      v = t.value;
    if (t.dataset.batch) {
      const n = Number(t.dataset.batch);
      if (t.checked && pickedRuns.length >= 8) {
        t.checked = false;
        notify('Compare up to eight runs.');
        return;
      }
      pickedRuns = t.checked ? [...pickedRuns, n] : pickedRuns.filter((x) => x !== n);
      $('#runList').innerHTML = historyList();
      return;
    }
    if (t.id === 'simRef') {
      pickedRuns = [+v, ...pickedRuns.filter((x) => x !== +v)];
      navTo('compare', { runs: pickedRuns.join(',') }).catch(problem);
      return;
    }
    if (t.id === 'testAgent') {
      selectedAgent = v;
      openPlan = -1;
      delete route.plan;
      render();
      return;
    }
    if (!filters.includes(t.id)) return;
    if (t.id === 'runGrade') runGrade = v;
    if (t.id === 'runDate') runDate = v;
    if (t.id === 'runFilter') runFilter = v;
    if (t.id === 'runSessionFilter') runSessionFilter = v;
    render();
  });
  function sessionLink(sid) {
    const record = membership.get(sid);
    if (!record) return '—';
    const { r, s } = record;
    return button('sim:session:' + s.id, '#' + r.num + ' ' + symbol(outcome(s)), 'link');
  }
  function overview() {
    return (
      head(projectName(), btn('ow:connect', 'Connect app', 'Cable'), 'Test overview') +
      stack(
        panel(
          'Simulated runs',
          batches
            .slice(0, 3)
            .map((r) =>
              line(
                'sim:run:' + r.num,
                esc(r.name),
                esc(r.day + ' · ' + r.time + ' · ' + r.agent),
                hint(countState(r.sessions, 'pass') + '/' + r.sessions.length + ' passed'),
                'FlaskConical',
              ),
            )
            .join('') || none('No simulations yet.'),
          link('go:runs', 'All runs', 'ArrowRight'),
        ),
        panel('Recent sessions', recent(space.filtered), viewLink('list')),
      )
    );
  }
  return {
    load,
    menu,
    sessionLink,
    action,
    page,
    fromURL,
    directory,
    overview,
    active: () => batches.length || index.catalogs.length,
    hasDefinitions: () => Boolean(index.definitions?.length),
    route: () => route,
    forSession: (id) => membership.get(id),
  };
})();
pages.testing = testing.page;
