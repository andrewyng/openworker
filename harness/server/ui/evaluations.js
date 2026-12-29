(() => {
  let all = [],
    inspectEpoch = 0;
  const reports = new Map();
  const sourceNote = () =>
    `<div class="ev-footer ev-flex">${icon('GitBranch')}<span>${esc(chosenEvaluation()?.path || agentNow().project || 'Local workspace')}</span>${chosenEvaluation() ? ` · revision ${chosenEvaluation().rev} · ${esc(chosenEvaluation().pin)}` : ''}</div>`;
  function fullHistory(withButton = true) {
    return (
      (withButton ? btn('newrun', 'One-off evaluation', 'Play') : '') +
      sheet(
        ['Evaluation', 'Run date · UTC', 'Trigger', 'Passed', 'Status', ''],
        lib.runs
          .slice(0, 100)
          .map((r) =>
            row('run:' + r.id, [
              item(
                'FlaskConical',
                'blue',
                r.name,
                r.config.evaluation ? 'Revision ' + r.config.evaluation.rev : 'One-off',
              ),
              pretty(r.created),
              r.config.scheduleId ? 'Scheduled' : 'Manual',
              r.summary ? r.summary.passed + ' / ' + r.summary.total : '—',
              badge(r.state),
              icon('ChevronRight'),
            ]),
          ),
        'No runs yet.',
      ) +
      pager('runpage', state.runPage, state.runPage + lib.runs.length)
    );
  }
  function toggle(e) {
    if (!e.schedule) return '';
    return e.scheduleRow
      ? link('evPause:' + e.id, e.paused ? 'Resume' : 'Pause')
      : link('evSchedule:' + e.id, 'Enable', 'Clock');
  }
  function schedules() {
    const proposed = all.filter((e) => e.schedule && !e.scheduleRow);
    return (
      btn('scheduleRun', 'Schedule a one-off evaluation', 'Clock') +
      (proposed.length
        ? '<h2 class="ev-section">Proposed schedules</h2>' +
          sheet(
            ['Evaluation', 'Reason', 'Frequency', ''],
            proposed.map((e) => row('evOpen:' + e.id, [esc(e.name), esc(e.reason), times(e), toggle(e)])),
          )
        : '') +
      (lib.schedules.length
        ? scheduleTable().replace('<h2 class="section-title below">Run history</h2>', '')
        : none('No enabled schedules.'))
    );
  }
  function cases(e, r, failedOnly = false) {
    const report = r && reports.get(r.id);
    if (r && !report)
      return none('Open the completed run to inspect evidence.', btn('run:' + r.id, 'Open run'));
    const rows = e.cases
      .map((c, i) => ({ c, i, g: report?.rows[i]?.right }))
      .filter(({ g }) => !failedOnly || (g && g.status !== 'pass'));
    return `<div class="panel">${cardHead(failedOnly ? 'Needs attention · ' + rows.length : 'Test cases · ' + rows.length, failedOnly ? link('evTab:cases', 'View all cases', 'ArrowRight') : `<small>${esc(e.dataset.name)} · v${e.datasetRef.rev}</small>`)}
 ${
   rows
     .map(({ c, i, g }) => {
       const failed = g?.checks?.find((k) => k.status === 'fail' || k.status === 'unknown');
       return button(
         'evCase:' + i,
         `${icon(!g ? 'CircleDashed' : g.status === 'pass' ? 'CircleCheck' : 'CircleAlert', !g ? 'muted' : g.status === 'pass' ? 'green' : g.status === 'unknown' ? 'amber' : 'red')}<span><strong>${esc(c.name || c.input)}</strong><small>${esc(failed ? failed.name + ' · ' + limit(failed.reason, 115) : c.expected)}</small></span>${icon('ChevronRight', 'muted')}`,
         'ev-issue',
       );
     })
     .join('') || none(r ? 'Every case passed.' : 'No results yet.')
 }</div>`;
  }
  function inspectCase(e, i, r) {
    const c = e.cases[i],
      g = r && reports.get(r.id)?.rows[i]?.right;
    showDialog(
      esc(c.name || 'Test case'),
      `<div class="stack wide ev-evidence">
 ${g ? `<div class="ev-split">${badge(g.status)}<small>${pretty(r.at)} UTC</small></div>${gradeList(g)}` : ''}
 <h3>User request</h3>${(c.messages?.length ? c.messages : [c]).map((m) => show(m.input)).join('')}
 <h3>Expected behavior</h3><p>${esc(c.expected)}</p>
 ${g ? `${g.tools?.length ? `<h3>Tool calls</h3><section class="conversation-turn"><ol>${g.tools.map(toolEvent).join('')}</ol></section>` : ''}<h3>Agent reply</h3>${show(g.reply)}` : ''}
 <div class="footer">${link('evTab:criteria', 'View criteria', 'ListChecks')}${btn('close', 'Done')}</div></div>`,
    );
  }
  function newDefinition() {
    const sets = choose('test_set'),
      rules = choose('rubric');
    if (!sets.length || !rules.length)
      return showDialog(
        'New evaluation',
        `<p>Start with ${sets.length ? 'an evaluator' : 'a test set'}.</p>` +
          btn(
            sets.length ? 'view:rubrics' : 'view:test_sets',
            sets.length ? 'Open evaluators' : 'Open test sets',
          ),
      );
    return formDialog(
      'New evaluation',
      field('name', 'Evaluation name') +
        area('purpose', 'Purpose', '', 'What should the assistant do?', 2) +
        area('why', 'Why this matters', '', 'What happens if this fails?', 2) +
        `<div class="halves">${select(
          'pin',
          'Variation',
          agentNow().variants.map((v) => [v.pin, v.name]),
          chosen().pin,
        )}${field('owner', 'Owner')}</div><div class="halves">${select('test_set', 'Test set', sets)}${select('rubric', 'Evaluator', rules)}</div>` +
        field('target', 'Minimum pass rate (%)', '95') +
        '<small>Saved in this workspace for manual runs.</small>',
      'Create evaluation',
      async (v) => {
        const entry = await post('evaluations', {
          name: v.name,
          purpose: v.purpose,
          why: v.why,
          owner: v.owner,
          reason: 'Run manually when reviewing changes.',
          pin: v.pin,
          minimumPassRate: Number(v.target),
          test_setRef: asRef(v.test_set),
          rubricRef: asRef(v.rubric),
        });
        return async () => {
          await refresh();
          await detail(entry.id);
        };
      },
      true,
    );
  }
  function confirmRun(e, schedule) {
    const calls = e.rubric.checks.filter((c) => c.type === 'Model judge').length * e.cases.length;
    const title = schedule ? 'Enable schedule' : 'Run evaluation';
    return formDialog(
      title,
      `<b>${esc(e.name)} · v${e.rev}</b><small>${esc(e.variation.name)} · ${esc(e.pin)}</small><p>${quantity(e.cases.length, 'case')} · ${quantity(e.rubric.checks.length, 'check')} per case · up to ${quantity(calls, 'judge call')} per run</p>
 ${schedule ? `<b>${times(e)}</b><small>${esc(e.reason)}</small>` : ''}
 <label class="checkline"><input type="checkbox" required name="execute">Allow ${schedule ? 'recurring' : 'this run’s'} model and judge calls. Charges may apply.</label>`,
      title,
      async (v) => {
        const req = { execute: !!v.execute, evaluation: { id: e.id, rev: e.rev } };
        if (schedule) {
          const now = new Date(),
            [hour, minute] = e.schedule.time.split(':').map(Number);
          const next = new Date(now);
          next.setUTCHours(hour, minute, 0, 0);
          const weekly = e.schedule.repeat === 'weekly';
          if (weekly) next.setUTCDate(next.getUTCDate() + ((8 - next.getUTCDay()) % 7));
          if (next.getTime() <= Date.now() + 2000) next.setUTCDate(next.getUTCDate() + (weekly ? 7 : 1));
          req.schedule = { at: next.getTime(), authorized: true, minutes: weekly ? 10080 : 1440 };
        }
        const response = await post('experiment', req);
        return schedule ? refresh : () => go('runs', { run: response.id });
      },
    );
  }

  const pretty = (ts) =>
    new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'UTC',
    }).format(ts);
  const pctOf = (n, total) => Math.round((n * 1000) / total) / 10;
  const result = (e, r = e.runs.at(-1)) =>
    !r
      ? 'Not run'
      : r.unknown
        ? 'Incomplete'
        : r.pass * 100 >= e.minimumPassRate * e.cases.length
          ? 'Passing'
          : 'Below target';
  const tint = (v) => (v === 'Not run' ? 'muted' : v === 'Passing' ? 'green' : 'red');
  const statusIcon = (v) =>
    v === 'Not run' ? 'CircleDashed' : v === 'Passing' ? 'CircleCheck' : 'CircleAlert';
  const pill = (v) => `<span class="ev-pip ${tint(v)}">${icon(statusIcon(v))}${esc(v)}</span>`;
  const chosenEvaluation = () => all.find((t) => t.id === screen.id);
  const screen = {
    id: null,
    tab: 'overview',
    mode: 'list',
    filter: 'All',
    query: '',
    variant: 'All',
    selectedRun: null,
  };
  const topTabs = () =>
    tabs(
      [
        ['list', 'Evaluations', 'FlaskConical'],
        ['history', 'Run history', 'History'],
        ['schedules', 'Schedules', 'Clock'],
      ],
      screen.mode,
      'evTop',
    );
  const detailTabs = () =>
    tabs(
      [
        ['overview', 'Overview', 'LayoutDashboard'],
        ['cases', 'Test cases', 'Database'],
        ['criteria', 'Criteria', 'ListChecks'],
        ['history', 'Runs', 'History'],
        ['config', 'Configuration', 'FileCode'],
      ],
      screen.tab,
      'evTab',
    );
  const times = (e) =>
    e.schedule
      ? (e.schedule.repeat === 'daily' ? 'Daily' : 'Mondays') + ' · ' + e.schedule.time + ' UTC'
      : 'Manual';
  const sourceLink = () => btn('evFiles', 'View source', 'FileCode');
  const variationNames = () => [...new Set(all.map((e) => e.variation.name))];
  const counts = () =>
    ['All', 'Passing', 'Below target', 'Not run', 'Incomplete']
      .map((label, i) => {
        const n = all.filter((e) => i === 0 || result(e) === label).length;
        return button(
          'evFilter:' + i,
          `<span>${icon(i ? statusIcon(label) : 'Layers', i ? tint(label) : 'blue')}${i ? label : 'Evaluations'}</span><strong>${n}</strong>`,
          screen.filter === label ? 'chosen' : '',
        );
      })
      .join('');
  function spark(e) {
    const runs = e.runs.slice(-12);
    if (runs.length < 2) return '';
    const color = tint(result(e));
    const points = runs
      .map((r, i) => `${2 + (i * 80) / (runs.length - 1)},${3 + (100 - r.rate) * 0.24}`)
      .join(' ');
    return `<svg viewBox="0 0 84 30" aria-hidden="true" class="ev-spark ${color}"><path fill="currentColor" opacity=".08" d="M${points} L82,29 L2,29Z"/><polyline points="${points}" stroke="currentColor" fill="none" stroke-linejoin="round" stroke-width="1.65"/><circle cx="82" cy="${3 + (100 - runs.at(-1).rate) * 0.24}" r="2.7" fill="currentColor"/></svg>`;
  }
  function listRows() {
    const matches = all.filter(
      (e) =>
        (screen.filter === 'All' || screen.filter === result(e)) &&
        (screen.variant === 'All' || screen.variant === e.variation.name) &&
        [e.name, e.purpose, e.variation.name, e.owner, e.dataset.name, e.rubric.name]
          .join(' ')
          .toLowerCase()
          .includes(screen.query.trim().toLowerCase()),
    );
    return `<div class="ev-table">${sheet(
      ['Evaluation', 'Variation', 'Pass rate', 'Target', 'Status', 'Last run · UTC', ''],
      matches.map((e) => {
        const r = e.runs.at(-1);
        return row('evOpen:' + e.id, [
          `<span class="ev-text">${esc(e.name)}</span><span class="sub">${esc(e.purpose)}</span>`,
          `<span class="ev-state">${icon('GitBranch', 'muted')}${esc(e.variation.name)}</span>`,
          r ? `<span class="ev-flex"><strong class="ev-rate">${r.rate}%</strong>${spark(e)}</span>` : '—',
          e.minimumPassRate + '%',
          pill(result(e)) +
            (e.pending ? `<span class="sub">${esc(e.pending.state)} · latest attempt</span>` : ''),
          `<span style="white-space:nowrap">${r ? pretty(r.at) : '—'}</span><span class="sub">${e.paused ? 'Paused' : e.schedule && !e.scheduleRow ? 'Manual' : e.schedule ? (e.schedule.repeat === 'weekly' ? 'Weekly' : 'Daily') : 'Manual'}</span>`,
          icon('ChevronRight', 'muted'),
        ]);
      }),
      'No evaluations match these filters.',
    )}</div>`;
  }
  function history(entries) {
    return sheet(
      ['Evaluation', 'When · UTC', 'Trigger', 'Passed', 'Pass rate', 'Status', ''],
      entries
        .flatMap((e) => e.runs.map((r, i) => ({ e, r, i })))
        .sort((a, b) => b.r.at - a.r.at)
        .map(({ e, r, i }) =>
          row('evRun:' + e.id + ':' + i, [
            esc(e.name),
            pretty(r.at),
            r.trigger,
            `${r.pass} of ${e.cases.length}`,
            r.rate + '%',
            pill(result(e, r)),
            icon('ChevronRight'),
          ]),
        ),
      'No completed runs yet.',
    );
  }
  function dashboard() {
    return `<div class="ev-top"><h1>Evaluations</h1><div class="row">${btn('evFiles', 'View configuration', 'FileCode')}${cta('evNew', 'New evaluation')}</div></div>
 <p class="ev-desc">${esc(agentNow().name)} · Track the behaviors you care about and see where the agent falls short.</p>${topTabs()}
 ${
   screen.mode === 'list'
     ? `<div class="ev-summary panel" style="grid-template-columns:repeat(5,1fr)">${counts()}</div>
 <div class="ev-filters ev-split"><label class="field">${icon('Search')}<input id="ev-search" type="search" aria-label="Search evaluations" placeholder="Search evaluations" value="${esc(screen.query)}"></label>
 <div class="row"><select id="ev-variant" aria-label="Filter variation">${options([['All', 'All variations'], ...variationNames()], screen.variant)}</select>${screen.filter !== 'All' || screen.variant !== 'All' ? link('evReset', 'Clear filters', 'X') : ''}</div></div><div id="ev-list">${listRows()}</div>`
     : screen.mode === 'history'
       ? fullHistory()
       : schedules()
 }${sourceNote()}`;
  }
  function delta(e) {
    const r = e.runs.at(-1),
      old = e.runs.at(-2);
    if (!old) return '';
    const diff = +(r.rate - old.rate).toFixed(1);
    return `<span class="ev-delta ${diff < 0 ? 'red' : diff > 0 ? 'green' : 'muted'}">${diff ? `${diff > 0 ? '↑' : '↓'} ${Math.abs(diff)} percentage points` : 'No change'} since previous run</span>`;
  }
  function chart(e) {
    const rs = e.runs.slice(-12),
      r = rs.at(-1);
    if (!r) return none('No completed runs for this revision.', btn('evTry', 'Run evaluation', 'Play'));
    const min = Math.max(
      0,
      Math.floor((Math.min(e.minimumPassRate, ...rs.map((r) => r.rate)) - 3) / 20) * 20,
    );
    const y = (v) => 12 + (128 * (100 - v)) / (100 - min),
      x = (i) => 40 + (rs.length > 1 ? (i * 518) / (rs.length - 1) : 259);
    const points = rs.map((r, i) => x(i) + ',' + y(r.rate)).join(' ');
    const dx = rs.length > 1 ? 518 / (rs.length - 1) : 400;
    return `<div class="ev-chart"><div class="ev-split"><b>Pass rate</b><span class="ev-small">${rs.length === 1 ? '1 run' : 'Last ' + rs.length + ' runs'}</span></div>
 <div class="ev-flex" style="margin:8px 0 6px"><strong class="ev-big">${r.rate}%</strong>${delta(e)}</div>
 <svg viewBox="0 0 612 175" class="plot" role="group" aria-label="Pass rate history. Select a point to inspect a run."><defs><linearGradient id="blueFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="var(--accent)" stop-opacity=".22"/><stop offset="1" stop-color="var(--accent)" stop-opacity=".015"/></linearGradient></defs>
 ${Array.from({ length: 5 }, (_, i) => 100 - (i * (100 - min)) / 4)
   .map(
     (n) =>
       `<text x="0" y="${y(n) + 4}">${Math.round(n)}%</text><path stroke="var(--line)" d="M40 ${y(n)}h518"/>`,
   )
   .join('')}
 ${rs.length > 1 ? `<polygon points="40,140 ${points} 558,140" fill="url(#blueFill)"/>` : ''}
 <line x1="40" y1="${y(e.minimumPassRate)}" x2="558" y2="${y(e.minimumPassRate)}" stroke="var(--yellow)" stroke-dasharray="5 4"/><text x="569" y="${y(e.minimumPassRate) + 3}" style="fill:var(--yellow)">${e.minimumPassRate}%</text>
 <polyline points="${points}" fill="none" stroke="var(--accent)" stroke-width="2.2" stroke-linejoin="round"/>
 ${rs.map((r, i) => `<g role="button" tabindex="0" data-do="evRun:${e.id}:${e.runs.indexOf(r)}" aria-label="${pretty(r.at)}, ${r.rate}%"><title>${pretty(r.at)} · ${r.pass}/${e.cases.length} passed</title><rect x="${x(i) - dx / 2}" width="${dx}" height="146" fill="transparent"/><circle cx="${x(i)}" cy="${y(r.rate)}" r="${i === rs.length - 1 ? 5 : 3.1}" fill="${i === rs.length - 1 && result(e) === 'Below target' ? 'var(--red)' : 'var(--accent)'}" stroke="var(--surface)" stroke-width="1.6"/>${(i % 2 === 0 && i !== rs.length - 2) || i === rs.length - 1 ? `<text x="${x(i)}" y="162" text-anchor="middle">${pretty(r.at).split(',')[0]}</text>` : ''}</g>`).join('')}</svg>
 <div class="ev-split ev-small"><span class="ev-flex"><span style="color:var(--yellow)">┄┄</span> Target ≥ ${e.minimumPassRate}%</span><span>${r.pass} of ${e.cases.length} cases passed</span></div></div>`;
  }
  function overviewPanel(e) {
    const r = e.runs.at(-1);
    return `<div class="ev-layout"><div class="ev-stack"><section class="panel">${chart(e)}</section>${cases(e, r, true)}</div>
 <section class="panel"><div class="ev-body"><h2>Why this matters</h2><p>${esc(e.why)}</p></div><div class="ev-body ev-border"><h2>What’s tested</h2><dl class="ev-dl">
 <dt>Agent</dt><dd>${esc(e.agent.name)}</dd><dt>Variation</dt><dd>${link('evVariant', esc(e.variation.name), 'GitBranch')}</dd>
 <dt>Test set</dt><dd>${link('evTab:cases', esc(e.dataset.name))}</dd>
 <dt>Evaluator</dt><dd>${link('evTab:criteria', esc(e.rubric.name))}</dd>
 <dt>Target</dt><dd>At least ${e.minimumPassRate}% passing</dd>
 <dt>Owner</dt><dd>${esc(e.owner)}</dd></dl></div>
 <div class="ev-body ev-border"><div class="ev-split"><h2>${e.paused ? 'Paused · ' : e.schedule && !e.scheduleRow ? 'Proposed · ' : ''}${times(e)}</h2>${toggle(e)}</div><p>${esc(e.reason)}</p></div>
 <div class="ev-body ev-border">${link('evTab:config', e.local ? 'Export definition' : 'Repository configuration', 'FileCode')}</div></section></div>`;
  }
  function sourceView(e) {
    const opts = Object.keys(e.files);
    return `<div class="ev-source ev-stack"><div class="ev-split"><span class="ev-flex">${icon(e.local ? 'Pencil' : 'GitBranch')}${e.local ? 'Workspace definition' : 'Repository · openworker/'}</span>${btn('evDownload', 'Download file', 'ArrowDownToLine')}</div>
 <select aria-label="Configuration file" id="ev-source">${options(opts, e.path)}</select><div id="ev-code">${rawBlock(e.files[e.path], 'configuration')}</div>
 <span class="ev-small">${e.local ? 'Workspace snapshot · editing the downloaded copy does not change this evaluation.' : 'Revision digest · ' + esc(e.revision) + ' · Edit the file in the repository and apply a reviewed plan.'}</span></div>`;
  }
  function criteria(e) {
    return `<div class="panel">${cardHead('Grading criteria · ' + e.rubric.checks.length, link('evTab:config', 'View configuration', 'FileCode'))}<div class="ev-body"><p>All applicable checks must pass for a case to pass. The evaluation needs ${Math.ceil((e.minimumPassRate * e.cases.length) / 100)} of ${e.cases.length} passing cases to meet its ${e.minimumPassRate}% target.</p></div><div class="ev-checks ev-border">${e.rubric.checks.map((c) => `<details open><summary class="ev-flex">${icon('ChevronDown', 'muted')}<b>${esc(c.name)}</b><span class="ev-pip ${c.type === 'Model judge' ? 'lilac' : 'aqua'}">${esc(c.type)}</span></summary><p>${c.type === 'Model judge' ? esc(c.text) : `<code>${esc(c.text)}</code>`}</p></details>`).join('')}</div></div>`;
  }
  function detailPage(e) {
    const r = e.runs.at(-1);
    const active = screen.selectedRun === null ? null : e.runs[screen.selectedRun];
    let content = active
      ? `<div class="ev-section ev-split">${link('evTab:history', 'All runs', 'ArrowLeft')}<b>${pretty(active.at)} UTC · ${active.trigger}</b><span class="ev-flex">${active.pass}/${e.cases.length} passed ${pill(result(e, active))}</span></div>` +
        cases(e, active)
      : screen.tab === 'cases'
        ? cases(e, r)
        : screen.tab === 'criteria'
          ? criteria(e)
          : screen.tab === 'history'
            ? history([e])
            : screen.tab === 'config'
              ? `<div class="ev-layout"><div class="ev-body panel">${sourceView(e)}</div><section class="ev-body panel"><h2>What gets deployed?</h2><p>The app reads the agent and its variations. Evaluation files stay in the developer workspace. Model access and tool permissions belong to the host.</p><br><h2>Change management</h2><p>Review the proposed definition in version control. Apply a reviewed plan to create a new revision. Existing runs keep their previous settings.</p></section></div>`
              : overviewPanel(e);
    return `${back('evBack', 'Evaluations')}<div class="ev-top"><h1>${esc(e.name)}</h1>${pill(result(e))}<div class="row">${screen.tab === 'config' ? '' : sourceLink()}${cta('evTry', 'Run evaluation', 'Play')}</div></div><p class="ev-desc">${esc(e.purpose)}</p>
 <div class="ev-small ev-flex" style="margin-top:8px">${icon('Clock')}${r ? 'Last run · ' + pretty(r.at) + ' UTC' : 'No runs yet'} · ${esc(e.variation.name)} · ${quantity(e.cases.length, 'case')}${e.pending ? ' · ' + link('run:' + e.pending.id, esc(e.pending.state)) : ''}</div>${detailTabs()}${content}${sourceNote()}`;
  }
  async function detail(id, tab = 'overview', run = null) {
    const entry = all.find((v) => v.id === id);
    const latest = run === null ? entry.runs.at(-1) : entry.runs[run];
    const epoch = ++inspectEpoch;
    if (latest && !reports.has(latest.id)) {
      const report = await request('run/' + latest.id);
      if (epoch !== inspectEpoch || state.view !== 'runs' || state.run) return;
      reports.clear();
      reports.set(latest.id, report.result);
    }
    Object.assign(screen, { id, tab, selectedRun: run });
    if (dialog.open) dialog.close();
    render();
    window.scrollTo(0, 0);
  }
  function fileData(e) {
    const path = $('#ev-source').value;
    const data = e.files[path];
    return {
      path,
      content: path.endsWith('.jsonl')
        ? data.map((c) => JSON.stringify(c)).join('\n')
        : JSON.stringify(data, null, 2),
    };
  }
  const oldRuns = pages.runs;
  pages.runs = () => {
    if (state.run || externalService() || agentNow().draft) return oldRuns();
    if (!lib.evaluations.length) {
      all = [];
      return (
        head(
          'Evaluations',
          btn('scheduleRun', 'Schedule', 'Clock') +
            btn('newrun', 'Run once', 'Play') +
            cta('evNew', 'New evaluation'),
          'Create a named evaluation to track progress across runs.',
        ) +
        scheduleTable() +
        fullHistory(false)
      );
    }
    all = lib.evaluations
      .map((e) => {
        const rows = lib.history.filter((x) => x.evaluation?.id === e.id && x.evaluation.rev === e.rev);
        const runs = rows
          .filter((x) => x.summary)
          .reverse()
          .map((r) => ({
            id: r.id,
            pass: r.summary.passed,
            unknown: r.summary.unknown,
            at: r.at,
            rate: pctOf(r.summary.passed, r.summary.total),
            trigger: r.scheduled ? 'Scheduled' : 'Manual',
          }));
        const scheduleRow = lib.schedules.find(
          (x) => x.config.evaluation?.id === e.id && x.config.evaluation.rev === e.rev,
        );
        return {
          ...e,
          runs,
          scheduleRow,
          paused: scheduleRow && scheduleRow.status !== 'active',
          pending: !rows[0]?.summary ? rows[0] : null,
        };
      })
      .sort((a, b) => (b.runs.at(-1)?.at || 0) - (a.runs.at(-1)?.at || 0) || a.name.localeCompare(b.name));
    const entry = chosenEvaluation();
    return entry ? detailPage(entry) : dashboard();
  };
  const oldAction = act;
  act = async (action, el) => {
    const [k, a, b] = action.split(':'),
      e = chosenEvaluation();
    if (k==='hubReset') {inspectEpoch++; all=[]; reports.clear(); Object.assign(screen,{id:null,tab:'overview',mode:'list',filter:'All',query:'',variant:'All',selectedRun:null});return;}
    if (!k.startsWith('ev')) {
      if (action.startsWith('view:')) inspectEpoch++;
      if (action === 'view:runs') {
        screen.id = null;
        screen.mode = 'list';
        screen.query = '';
        screen.filter = 'All';
        screen.variant = 'All';
      }
      return oldAction(action, el);
    }
    document.body.classList.remove('showmenu');
    switch (k) {
      case 'evTop':
        screen.mode = a;
        screen.id = null;
        break;
      case 'evBack':
        screen.id = null;
        screen.selectedRun = null;
        break;
      case 'evFilter':
        screen.filter = ['All', 'Passing', 'Below target', 'Not run', 'Incomplete'][+a];
        break;
      case 'evReset':
        screen.filter = 'All';
        screen.query = '';
        screen.variant = 'All';
        break;
      case 'evOpen':
        return detail(a);
      case 'evTab':
        return detail(e.id, a);
      case 'evRun':
        return detail(a, 'history', +b);
      case 'evCase':
        return inspectCase(e, +a, screen.selectedRun === null ? e.runs.at(-1) : e.runs[screen.selectedRun]);
      case 'evTry':
        return confirmRun(e, false);
      case 'evSchedule':
        return confirmRun(
          all.find((t) => t.id === a),
          true,
        );
      case 'evPause': {
        const item = all.find((t) => t.id === a);
        return oldAction(
          'scheduleToggle:' + item.scheduleRow.id + ':' + (item.paused ? 'resume' : 'pause'),
          el,
        );
      }
      case 'evNew':
        return newDefinition();
      case 'evVariant':
        return showDialog(
          esc(e.variation.name),
          `<div class="ev-stack"><p>${esc(e.variation.hypothesis)}</p>${rawBlock(e.variation.id ? e.variation : e.agent)}${link('evTab:config', 'Inspect all files', 'FileCode')}</div>`,
        );
      case 'evFiles':
        if (e) return detail(e.id, 'config');
        return showDialog(
          'Evaluation definitions',
          `<div class="ev-stack"><p>${icon('FolderOpen')} Source paths</p>${all.map((t) => button('evFile:' + t.id, `${icon('FileCode')}<code>${esc(t.path)}</code>${icon('ChevronRight')}`, 'ev-issue')).join('')}<small>Open a file to inspect the linked agent, variation, evaluator and dataset.</small></div>`,
        );
      case 'evFile':
        return detail(a, 'config');
      case 'evDownload': {
        const { path, content } = fileData(e);
        const url = URL.createObjectURL(new Blob([content + '\n'], { type: 'text/plain' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = path.split('/').pop();
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        return;
      }
    }
    if (dialog.open) dialog.close();
    render();
  };
  document.addEventListener('input', (event) => {
    if (event.target.id === 'ev-search') {
      screen.query = event.target.value;
      $('#ev-list').innerHTML = listRows();
    }
  });
  document.addEventListener('change', (event) => {
    if (event.target.id === 'ev-variant') {
      screen.variant = event.target.value;
      render();
    }
    if (event.target.id === 'ev-source')
      $('#ev-code').innerHTML = rawBlock(fileData(chosenEvaluation()).content, 'configuration');
  });
  document.addEventListener('keydown', (event) => {
    if (['Enter', ' '].includes(event.key) && event.target.matches('.plot g[data-do]')) {
      event.preventDefault();
      act(event.target.dataset.do, event.target).catch(problem);
    }
  });
})();
