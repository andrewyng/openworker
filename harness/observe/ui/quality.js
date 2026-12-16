const ruleTypes = [
  'Model judge',
  'Tool called',
  'Tool order',
  'Text contains',
  'Text excludes',
  'Max tokens',
  'Max duration (s)',
  'Regex',
];
const ruleHints = [
  'Judge instructions',
  'Tool name',
  'Exact tool sequence, separated by commas',
  'Required text',
  'Disallowed text',
  'Maximum tokens',
  'Maximum seconds',
  'Regular expression',
];
function blockHTML(c, opened) {
  const index = ruleTypes.indexOf(c.type);
  return `<details class="ruleblock" ${opened ? 'open' : ''}><summary>${icon('ChevronRight')}<span class="grow">${esc(c.name || 'New check')}</span><small>${c.type}</small></summary>
 <div class="formbox"><div class="halves">${field('label', 'Check name', c.name, 'Name this check')}${select('type', 'Check type', ruleTypes, c.type)}</div><div class="spec">${index === 0 ? area('spec', ruleHints[index], c.text, 'Describe the grading criteria.', 2) : field('spec', ruleHints[index], c.text)}</div>
 <label>Only if the request contains (optional)<input name="when" maxlength="100" value="${esc(c.when || '')}" placeholder="All requests"></label><div>${link('removecheck', 'Remove check', 'Minus')}</div></div></details>`;
}

const revisions = (kind, key) =>
  lib.docs.filter((x) => x.kind === kind && (!key || x.id === key)).sort((x, y) => y.rev - x.rev);
const doc = (kind, key, rev) => revisions(kind, key).find((x) => !rev || x.rev === rev);
const latestDocs = (kind) =>
  revisions(kind)
    .filter((x, i, all) => all.findIndex((y) => y.id === x.id) === i)
    .sort((x, y) => y.created - x.created);
const selected = () => state.doc && doc(state.doc.kind, state.doc.id, state.doc.rev);
const ref = (d) => ({ id: d.id, rev: d.rev });
const label = (d) => (d ? `${d.name} · v${d.rev}` : 'Unavailable');
const choose = (kind, preferred) =>
  latestDocs(kind).flatMap((d) => revisions(kind, d.id).map((v) => [v.id + ':' + v.rev, label(v)]));
const asRef = (key) => ({ id: key.split(':')[0], rev: +key.split(':')[1] });
const versionPicker = (d) =>
  `<select class="choice slim" aria-label="Revision" id="revision">${options(
    revisions(d.kind, d.id).map((x, i) => [x.rev, `Version ${x.rev}${i ? '' : ' · Latest'}`]),
    d.rev,
  )}</select>`;
const save = (kind, d, name, data, extra = {}) =>
  post('save', { kind, name, data, ...(d ? ref(d) : {}), ...extra });
const openDoc = (kind, r) => go(kind === 'dataset' ? 'datasets' : 'rubrics', { doc: { kind, ...ref(r) } });
const limit = (s, n) => (s?.length > n ? s.slice(0, n) + '…' : s);
function formDialog(title, body, saveTitle, submit, wide = false) {
  const service = state.service;
  showDialog(
    title,
    `<form class="formbox ${wide ? 'wide' : ''}" id="activeForm">${body}${saveBar(saveTitle)}</form>`,
  );
  const form = $('#activeForm');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const b = form.querySelector('[type="submit"]');
    b.disabled = true;
    try {
      if (service !== state.service) throw Error('Service changed. Reopen this form.');
      const after = await submit(Object.fromEntries(new FormData(form)), form);
      if (form.isConnected) dialog.close();
      if (after) await after();
    } catch (err) {
      if (dialog.open) form.querySelector('.validation').textContent = err.message;
      else problem(err);
    } finally {
      b.disabled = false;
    }
  };
  return form;
}
function datasetsPage() {
  const d = selected();
  if (!d) {
    const all = latestDocs('dataset');
    return (
      head('Datasets', btn('import', 'Import JSONL', 'ArrowDownToLine') + cta('newset', 'New dataset')) +
      filterbar('datasets', `<small>${all.length} datasets</small>`) +
      sheet(
        ['Dataset', 'Cases', 'Version', 'Latest experiment', 'Updated', ''],
        all.map((d) => {
          const run = lib.runs.find((r) => r.config.dataset.id === d.id);
          return row('dataset:' + d.id, [
            item('Database', 'blue', d.name),
            d.count,
            'v' + d.rev,
            run ? link('run:' + run.id, esc(run.name)) : '—',
            date(d.created),
            icon('ChevronRight'),
          ]);
        }),
        'Create a dataset or save a session from its trace.',
      )
    );
  }
  const cases = d.data.cases,
    live = doc('dataset', d.id).rev === d.rev;
  const actions =
    versionPicker(d) +
    (live ? btn('newcase', 'Add case', 'Plus') : '') +
    (cases.length ? cta('newrun', 'Run experiment', 'Play') : '');
  return (
    back('view:datasets', 'Datasets') +
    head(d.name, actions, `${cases.length} test cases · ${live ? 'Latest revision' : 'Read-only revision'}`) +
    filterbar('cases', btn('export', 'Export JSONL', 'ArrowDownToLine')) +
    sheet(
      ['Case', 'Expected behavior', 'Source', ''],
      cases.map((c, i) =>
        row('case:' + i, [
          item(
            c.source ? 'MessagesSquare' : 'FileText',
            c.source ? 'blue' : 'aqua',
            c.name || limit(c.input, 80),
            c.source ? 'Session' : 'Manual or imported',
          ),
          `<span class="case-excerpt">${esc(limit(c.expected, 180))}</span>`,
          c.source ? link('origin:' + i, 'Trace', 'ArrowUpRight') : '—',
          icon('ChevronRight'),
        ]),
      ),
      'Add your first case.',
    )
  );
}
function createSet(upload) {
  const form = formDialog(
    upload ? 'Import dataset' : 'New dataset',
    field('name', 'Dataset name', '', 'Billing regression') +
      (upload
        ? `<label>JSONL file<input type="file" accept=".jsonl,.ndjson,.txt" id="file"></label>${area('jsonl', 'Or paste JSONL', '', '{"input":"Question","expected":"Expected behavior","reply":"Saved answer"}', 6, true)}<small>One object per line. Include input and expected. Provide reply to grade a saved answer. Up to 500 cases.</small>`
        : ''),
    upload ? 'Import' : 'Create dataset',
    async (v) => {
      const cases = upload
        ? v.jsonl
            .trim()
            .split(/\r?\n/)
            .map((line, i) => {
              let c;
              try {
                c = JSON.parse(line);
              } catch {
                throw Error('Invalid JSON on line ' + (i + 1));
              }
              if (typeof c?.input !== 'string' || typeof c?.expected !== 'string')
                throw Error('Missing input or expected on line ' + (i + 1));
              return c;
            })
        : [];
      const saved = await save('dataset', null, v.name, { cases });
      return () => openDoc('dataset', saved);
    },
  );
  if (upload)
    $('#file').onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      if (file.size > 3500000) {
        form.querySelector('.validation').textContent = 'File exceeds 3.5 MB';
        return;
      }
      form.elements.jsonl.value = await file.text();
      if (!form.elements.name.value) form.elements.name.value = file.name.replace(/\.[^.]+$/, '');
    };
}
function editCase(index) {
  const d = selected(),
    c = d.data.cases[index],
    live = doc('dataset', d.id).rev === d.rev;
  const form = formDialog(
    c ? 'Test case' : 'Add a case',
    field('name', 'Case name', c?.name || limit(c?.input, 100)) +
      area('input', 'User request', c?.input) +
      area(
        'reply',
        'Recorded answer (optional)',
        c?.reply == null ? '' : jsonValue(c.reply),
        'Leave blank for replay only',
        3,
        true,
      ) +
      area('expected', 'Expected behavior', c?.expected) +
      (c?.source
        ? `<details><summary>Saved evidence</summary>${show(c.messages)}${show(c.tools)}</details>`
        : '') +
      (live
        ? `<small>Saving creates revision ${d.rev + 1}. Existing runs keep their original inputs.</small>`
        : ''),
    live ? 'Save new version' : 'Close',
    async (v) => {
      if (!live) return;
      const cases = d.data.cases.slice();
      const updated = {
        ...c,
        name: v.name,
        expected: v.expected,
        ...(c?.source ? {} : { input: v.input, reply: v.reply || null }),
      };
      if (c) cases[index] = updated;
      else cases.unshift(updated);
      const saved = await save('dataset', d, d.name, { cases });
      return () => openDoc('dataset', saved);
    },
  );
  for (const el of form.querySelectorAll('input,textarea'))
    el.readOnly = !live || (!!c?.source && ['input', 'reply'].includes(el.name));
}
function capture(c, review) {
  if (!c?.input) return notify('No recorded input. Create a manual test from Datasets.');
  const list = latestDocs('dataset');
  const form = formDialog(
    'Add to dataset',
    select(
      'dataset',
      'Dataset',
      [...list.map((d) => [d.id, label(d)]), ['new', 'Create new dataset…']],
      list[0]?.id || 'new',
    ) +
      `<div id="newName"></div>` +
      field('name', 'Case name', limit(c.name || c.input, 100)) +
      `<details class="ruleblock"><summary>${icon('ChevronRight')}Captured conversation · ${c.messages.length} exchanges</summary>${show(c.messages)}${show(c.tools)}</details>` +
      area('expected', 'Expected behavior', c.expected || review?.note || '') +
      '<small>Save the captured conversation and its tool calls with this case.</small>',
    'Save case',
    async (v) => {
      const d = v.dataset === 'new' ? null : doc('dataset', v.dataset);
      const full = d
        ? (
            await request('library', { app: state.service, compact: true, dataset: d.id, rev: d.rev })
          ).docs.find((x) => x.id === d.id && x.rev === d.rev)
        : null;
      const cases = [{ ...c, name: v.name, expected: v.expected }, ...(full?.data.cases || [])];
      const saved = await save('dataset', d, d?.name || v.newName, { cases }, { review: review?.id });
      return () => openDoc('dataset', saved);
    },
  );
  const sync = () =>
    ($('#newName').innerHTML =
      form.elements.dataset.value === 'new' ? field('newName', 'New dataset name') : '');
  form.elements.dataset.onchange = sync;
  sync();
}
function gradeList(g) {
  if (!g) return none('Awaiting a grade.');
  return g.checks
    .map(
      (c) =>
        `<details class="grade" ${['fail', 'unknown'].includes(c.status) ? 'open' : ''}><summary>${icon(c.status === 'pass' ? 'CircleCheck' : c.status === 'fail' ? 'CircleX' : 'CircleAlert', c.status === 'pass' ? 'green' : c.status === 'fail' ? 'red' : 'amber')}<span class="grow">${esc(c.name)}</span>${['unknown', 'skipped'].includes(c.status) ? badge(c.status) : ''}${icon('ChevronDown')}</summary><p>${esc(c.reason)}</p></details>`,
    )
    .join('');
}
function readRule() {
  const form = $('#ruleForm');
  const checks = [...form.querySelectorAll('.ruleblock')].map((el) => Object.fromEntries(blockValues(el)));
  return {
    checks: checks.map((c) => ({
      name: c.label.trim(),
      type: c.type,
      text: c.spec.trim(),
      when: c.when.trim(),
    })),
  };
}
function blockValues(el) {
  return [...el.querySelectorAll('[name]')].map((node) => [node.name, node.value]);
}
function rubricsPage() {
  const d = selected();
  if (!state.doc) {
    return (
      head('Evaluators', cta('newrule', 'New evaluator')) +
      filterbar('evaluators') +
      sheet(
        ['Evaluator', 'Version', 'Checks', 'Judge', 'Updated', ''],
        latestDocs('rubric').map((d) => {
          const judge = d.data.checks.some((c) => c.type === 'Model judge');
          return row('rubric:' + d.id, [
            item(judge ? 'Sparkles' : 'ListChecks', 'lilac', d.name),
            'v' + d.rev,
            d.data.checks.length,
            judge ? esc(feed.judge || 'Not configured') : 'Code checks',
            date(d.created),
            icon('ChevronRight'),
          ]);
        }),
        'Create an evaluator to define what a good answer looks like.',
      )
    );
  }
  const live = !d || d.rev === doc('rubric', d.id).rev;
  const checks = d?.data.checks || [
    { name: '', type: feed.judge ? 'Model judge' : 'Text contains', text: '' },
  ];
  return (
    back('view:rubrics', 'Evaluators') +
    head(d?.name || 'New evaluator', d ? versionPicker(d) + btn('newrun', 'Run experiment', 'Play') : '') +
    `<div class="split"><section class="panel">${cardHead('Rubric', live ? link('addcheck', 'Add check', 'Plus') : '')}<form class="cardbody formbox" id="ruleForm"><fieldset class="formbox" ${live ? '' : 'disabled'}>${field('ruleName', 'Evaluator name', d?.name)}<small>Model judge · ${esc(feed.judge || 'Not configured. Model checks will be ungraded.')}</small><div id="blocks" class="stack">${checks.map((c, i) => blockHTML(c, !i)).join('')}</div></fieldset>${live ? saveBar(d ? 'Save as v' + (d.rev + 1) : 'Save evaluator', 'view:rubrics') : '<small>Read-only revision</small>'}</form></section>
 <section class="panel">${cardHead('Preview a session')}<div class="cardbody formbox">${select(
   'previewSession',
   'Recorded session',
   feed.sessions.slice(0, 100).map((s) => [s.id, short(s.id) + ' · ' + date(s.end)]),
 )}<div id="rulePreview"></div><small>Model checks send the selected evidence to the configured judge.</small>${btn('preview', 'Preview checks', 'Play')}</div></section></div>`
  );
}

function newRun(prev) {
  const d = selected();
  const sets = choose('dataset'),
    rules = choose('rubric');
  if (!sets.length || !rules.length) {
    const need = sets.length ? 'an evaluator' : 'a dataset';
    showDialog(
      'Run experiment',
      `<p>Create ${need} before starting the experiment.</p>${cta(sets.length ? 'view:rubrics' : 'view:datasets', sets.length ? 'Evaluators' : 'Datasets')}`,
    );
    return;
  }
  if ($('#ruleForm')?.dataset.dirty) {
    notify('Save rubric changes before running.');
    return;
  }
  const pick = (kind, list) =>
    prev ? prev[kind].id + ':' + prev[kind].rev : d?.kind === kind ? d.id + ':' + d.rev : list[0][0];
  const test = pick('dataset', sets),
    rule = pick('rubric', rules);
  const versions = feed.versions;
  const form = formDialog(
    'Run experiment',
    field('name', 'Experiment name', prev?.name || 'Regression test') +
      `<div class="halves">${select('dataset', 'Dataset and revision', sets, test)}${select('rubric', 'Evaluator and revision', rules, rule)}</div>` +
      select(
        'mode',
        'Action',
        [
          ['grade', 'Grade recorded answers'],
          ...(versions.length ? [['replay', 'Run the agent again']] : []),
        ],
        prev?.versions.length && versions.length ? 'replay' : 'grade',
      ) +
      `<div class="stack" id="execution"></div><div class="mini" id="estimate"></div>`,
    'Run experiment',
    async (v) => {
      const replay = v.mode === 'replay';
      const run = await post('experiment', {
        name: v.name,
        dataset: asRef(v.dataset),
        rubric: asRef(v.rubric),
        versions: replay ? [v.before, v.after].filter(Boolean) : [],
        execute: !!v.execute,
      });
      return () => go('runs', { run: run.id });
    },
    true,
  );
  const f = form.elements;
  function update() {
    const r = asRef(f.dataset.value),
      rule = asRef(f.rubric.value);
    const count = doc('dataset', r.id, r.rev).count;
    const checks = doc('rubric', rule.id, rule.rev).data.checks;
    const n = f.before?.value ? 2 : 1;
    const models = checks.filter((c) => c.type === 'Model judge').length;
    $('#estimate').textContent =
      `${count} cases × ${n} ${n === 1 ? 'pass' : 'versions'} · ${checks.length} checks per case · up to ${models * n * count} judge calls. ` +
      (f.mode.value === 'grade' ? 'Missing evidence will be marked unknown.' : '');
  }
  function renderMode() {
    $('#execution').innerHTML =
      f.mode.value === 'grade'
        ? `<small>No agent tools will run. ${versions.length ? '' : 'Connect a trusted executor to compare live versions.'}</small>`
        : `<div class="halves">${select('before', 'Compare against', [['', 'No comparison'], ...versions], prev?.versions.length === 1 ? '' : prev?.versions[0] || '')}${select('after', 'Test version', versions, prev?.versions.at(-1) || versions.at(-1))}</div><label class="checkline"><input name="execute" type="checkbox" required>Run these requests on the configured executor. Tools may have side effects.</label>`;
    update();
  }
  f.mode.onchange = renderMode;
  form.onchange = update;
  renderMode();
}
function experiments() {
  if (!state.run)
    return (
      head('Experiments', cta('newrun', 'New experiment')) +
      filterbar('experiments') +
      sheet(
        ['Experiment', 'Dataset', 'Evaluator', 'Versions', 'Passed', 'Regressions', ''],
        lib.runs.slice(0, 100).map((r) => {
          const cfg = r.config,
            rev = (k) => esc(label(doc(k, cfg[k].id, cfg[k].rev)));
          return row('run:' + r.id, [
            item('GitCompareArrows', 'lilac', r.name, date(r.created)),
            rev('dataset'),
            rev('rubric'),
            esc(cfg.versions.join(' → ') || 'Saved answers'),
            r.summary ? pct(r.summary.passed, r.summary.total) : badge(r.state),
            r.summary?.regressed ?? '—',
            icon('ChevronRight'),
          ]);
        }),
        'No experiments yet.',
      ) +
      pager('runpage', state.runPage, state.runPage + lib.runs.length)
    );
  const cfg = job.request;
  const heading =
    back('view:runs', 'Experiments') +
    head(
      cfg.name,
      btn('runinfo', 'Run details', 'ListChecks') + cta('rerun', 'Run again', 'Play'),
      ['dataset', 'rubric'].map((k) => esc(label(doc(k, cfg[k].id, cfg[k].rev)))).join(' &nbsp; / &nbsp; '),
    );
  if (!job.result) return heading + none('Experiment ' + job.state);
  const { summary: s, rows } = job.result;
  const compared = cfg.versions.length === 2;
  const filters = [
    'All cases',
    ...(compared ? ['Improved', 'Regressed'] : []),
    'Passed',
    'Failed',
    'Unknown',
  ];
  const visible = rows
    .map((r, i) => ({ ...r, i }))
    .filter((r) => state.diff === 'All cases' || r.diff === state.diff);
  const selected = visible.find((r) => r.i === state.choice) || visible[0];
  const summary = compared
    ? [
        [esc(cfg.versions[0]) + ' pass rate', pct(s.before, s.total)],
        [esc(cfg.versions[1]) + ' pass rate', pct(s.passed, s.total)],
        ['Improved', `<span class="green">${s.improved}</span>`],
        ['Regressed', s.regressed],
      ]
    : [
        ['Pass rate', pct(s.passed, s.total)],
        ['Cases', s.total],
        ['Failed', s.total - s.passed - s.unknown],
        ['Unknown', s.unknown],
      ];
  const column = (g, name) =>
    `<div class="answer"><div class="spread"><strong>${esc(name)}</strong>${badge(g.status)}</div><p class="reply">${esc(jsonValue(g.reply) ?? 'No reply')}</p><div class="last">${gradeList(g)}</div><div class="footer muted small">${g.ms != null ? ms(g.ms) : 'No timing'} · ${g.tokens != null ? fmt(g.tokens) + ' tokens' : 'No usage'}</div></div>`;
  return (
    heading +
    stats(summary) +
    `<div class="detailgrid"><section class="panel review-pane queue-list">${cardHead('Cases ' + visible.length, `<select class="choice slim" id="diff" aria-label="Filter cases">${options(filters, state.diff)}</select>`)}
 ${visible.map((r) => button('diffcase:' + r.i, `<i class="dot ${r.right.status === 'pass' ? 'green' : r.right.status === 'fail' ? 'red' : 'amber'}"></i><span class="grow"><strong>${esc(limit(r.name || r.input, 80))}</strong><small>${r.diff}</small></span>${icon('ChevronRight')}`, 'event ' + (r === selected ? 'active' : ''))).join('') || none('No matching cases.')}</section>
 ${selected ? `<section class="panel">${cardHead(esc(limit(selected.name || selected.input, 95)), selected.source ? link('runtrace:' + selected.i, 'Source trace', 'ArrowUpRight') : badge(selected.diff))}<div class="comparebox stack"><div class="casebody flush"><h3>User request</h3><p>${esc(selected.input)}</p><h3>Expected behavior</h3><p>${esc(selected.expected)}</p></div><div class="${compared ? 'halves' : ''}">${compared ? column(selected.left, cfg.versions[0]) : ''}${column(selected.right, cfg.versions.at(-1) || 'Recorded answer')}</div></div></section>` : ''}</div>`
  );
}
function online() {
  const all = latestDocs('policy');
  return (
    head('Online Evals', cta('newpolicy', 'New online eval'), esc(state.service) + ' · Last 24 hours') +
    stats([
      ['Active evaluations', all.filter((d) => d.data.active).length],
      ['Scored', sum(lib.online, 'passed') + sum(lib.online, 'failed')],
      ['Ungraded', sum(lib.online, 'unknown')],
      ['Awaiting review', link('view:review', reviewCount('Open') + ' sessions', 'ArrowUpRight')],
    ]) +
    filterbar('online evals') +
    sheet(
      ['Evaluation', 'Evaluator', 'Tag', 'Sample', 'Judge calls / day', 'Passed', 'Status', ''],
      all.map((d) => {
        const p = d.data,
          r = p.rubric,
          v = lib.online.find((x) => x.id === d.id && x.rev === d.rev);
        return row('policy:' + d.id, [
          item('Radio', p.active ? 'aqua' : 'muted', d.name, `${p.scope} · every ${p.interval} min`),
          esc(label(doc('rubric', r.id, r.rev))),
          esc(p.tag || 'All tags'),
          p.sample + '%',
          p.budget || 'Code only',
          v ? pct(v.passed, v.passed + v.failed) : '—',
          badge(p.active ? 'Active' : 'Paused'),
          p.active ? btn('scan:' + d.id, 'Scan now', 'Play') : '',
        ]);
      }),
      'No online evaluations yet.',
    )
  );
}
function policyEditor(d) {
  const rules = choose('rubric');
  if (!rules.length) {
    showDialog('New online eval', '<p>Save an evaluator first.</p>' + btn('view:rubrics', 'Open evaluators'));
    return;
  }
  const p = d?.data || {
    scope: 'session',
    sample: 10,
    hours: 24,
    interval: 60,
    budget: 100,
    active: true,
    review: true,
  };
  const num = (k, title, min, max) =>
    `<label>${title}<input type="number" name="${k}" value="${p[k] || min}" min="${min}" max="${max}" required></label>`;
  const toggle = (k, title) =>
    `<label class="checkline"><input type="checkbox" name="${k}" ${p[k] ? 'checked' : ''}>${title}</label>`;
  const form = formDialog(
    d ? 'Edit online eval' : 'New online eval',
    field('name', 'Evaluation name', d?.name) +
      `<div class="halves">${select('rule', 'Evaluator and revision', rules, p.rubric ? p.rubric.id + ':' + p.rubric.rev : rules[0][0])}${select(
        'scope',
        'Grade',
        [
          ['session', 'Whole conversation'],
          ['turn', 'Individual turn'],
        ],
        p.scope,
      )}</div>
 <div class="halves"><label>Tag (optional)<input name="tag" value="${esc(p.tag || '')}" placeholder="All tags"></label>${num('sample', 'Sample of matching sessions (%)', 1, 100)}</div>
 <div class="halves">${num('hours', 'Completed in last (hours)', 1, 720)}${num('interval', 'Scan every (minutes)', 1, 10080)}</div><div id="budget">${num('budget', 'Maximum judge calls per UTC day', 1, 100000)}</div>
 ${toggle('review', 'Send failed grades to the review queue')}${toggle('active', 'Enable this evaluation')}
 <small>Requires a completion marker. Changes create a new policy revision that can grade the matching window again. Pause stops new scheduling.</small>`,
    d ? 'Save revision' : 'Create online eval',
    async (v) => {
      const rubric = asRef(v.rule);
      await save('policy', d, v.name, {
        rubric,
        scope: v.scope,
        tag: v.tag,
        sample: +v.sample,
        hours: +v.hours,
        interval: +v.interval,
        budget: $('#budget').hidden ? 0 : +v.budget,
        active: !!v.active,
        review: !!v.review,
      });
      return refresh;
    },
    true,
  );
  const sync = () => {
    const r = asRef(form.elements.rule.value);
    $('#budget').hidden = !doc('rubric', r.id, r.rev).data.checks.some((c) => c.type === 'Model judge');
  };
  form.elements.rule.onchange = sync;
  sync();
}
const currentReview = () => lib.reviews.find((r) => r.id === state.review);
function reviewCount(status) {
  return lib?.counts.find((c) => c.status === status)?.count || 0;
}
function pager(name, offset, total) {
  return offset || total > 100
    ? '<div class="footer">' +
        (offset ? btn(name + ':-100', 'Previous') : '') +
        (offset + 100 < total ? btn(name + ':100', 'Next') : '') +
        '</div>'
    : '';
}
function reviewPage() {
  const states = ['Open', 'Confirmed', 'Dismissed'];
  const list = lib.reviews.filter((r) => r.state === state.queue);
  if (!list.some((r) => r.id === state.review)) state.review = list[0]?.id;
  const r = currentReview();
  const title = head(
    'Review queue',
    pager('reviewpage', state.reviewPage, reviewCount(state.queue)) +
      tabs(
        states.map((v) => [v, v + ' ' + reviewCount(v)]),
        state.queue,
        'queue',
        'seg',
      ),
  );
  if (!r) return title + none('No matching reviews.');
  const c = r.report.case,
    g = r.report.grade;
  const msgs = c.messages
    .map((m, i) => `<div class="casebody"><h3>Exchange ${i + 1}</h3>${show(m.input)}${show(m.output)}</div>`)
    .join('');
  return (
    title +
    `<div class="detailgrid"><section class="panel review-pane queue-list">${cardHead('Flagged sessions', `<small>${list.length}</small>`)}
 ${list.map((x) => button('review:' + x.id, `<i class="dot red"></i><span class="grow"><strong>${esc(limit(x.report.case.input || x.sid, 75))}</strong><small>${esc(x.report.name)} · ${date(x.created)}</small></span>`, 'event ' + (r.id === x.id ? 'active' : ''))).join('')}</section>
 <section class="panel">${cardHead(esc(c.name), link('reviewtrace', 'Open trace', 'ArrowUpRight'))}<div class="cardbody stack">
 <div class="subline">${esc(c.release || '')} · ${ms(c.ms)} · ${c.tools.length} tool calls</div><div class="mini">${gradeList(g)}</div><div class="review-grid"><div>${msgs || none('Transcript unavailable.')}${c.tools.length ? `<details><summary>Tool calls</summary>${show(c.tools)}</details>` : ''}</div>
 <div class="formbox reviewer"><h2>Review ${badge(r.state)}</h2>${
   r.state === 'Open'
     ? `<label>Assigned to<input name="assignee" placeholder="Unassigned" value="${esc(r.assignee)}"></label>${area('reviewNote', 'Reviewer note', r.note, 'What should the agent do differently?', 4, true)}<div class="sideactions">${cta('decision:Confirmed', 'Confirm failure', 'Check')}${btn('decision:Dismissed', 'Dismiss')}${link('decision:Open', 'Save note')}</div>`
     : `<div class="mini">${esc(r.assignee || 'Unassigned')}<p>${esc(r.note)}</p></div><div class="sideactions">${r.added ? btn('dataset:' + r.added, 'Open dataset', 'Database') : r.state === 'Confirmed' ? cta('promote', 'Add to dataset') : ''}${link('decision:Open', 'Reopen')}</div>`
 }</div></div></div></section></div>`
  );
}

const pages = { datasets: datasetsPage, rubrics: rubricsPage, runs: experiments, online, review: reviewPage };
async function qualityAction(name, a, b, target) {
  const d = selected(),
    review = currentReview();
  switch (name) {
    case 'dataset':
    case 'rubric':
      return openDoc(name, doc(name, a));
    case 'newset':
    case 'import':
      return createSet(name === 'import');
    case 'case':
    case 'newcase':
      return editCase(+a);
    case 'capture':
      return capture(state.detail.case);
    case 'origin':
      return openSession(d.data.cases[a].source, { view: 'datasets' });
    case 'export': {
      const url = URL.createObjectURL(
        new Blob([d.data.cases.map((c) => JSON.stringify(c)).join('\n') + '\n'], {
          type: 'application/x-ndjson',
        }),
      );
      const el = document.createElement('a');
      el.download = d.name + '-v' + d.rev + '.jsonl';
      el.href = url;
      el.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return;
    }
    case 'newrule':
      return go('rubrics', { doc: { kind: 'rubric', id: 'new' } });
    case 'addcheck':
      $('#blocks').insertAdjacentHTML(
        'beforeend',
        blockHTML({ name: '', type: 'Tool called', text: '' }, true),
      );
      $('#blocks .ruleblock:last-child [name=label]').focus();
      dirty();
      return;
    case 'removecheck':
      target.closest('.ruleblock').remove();
      dirty();
      return;
    case 'preview': {
      const sid = $('[name=previewSession]').value;
      if (!sid) throw Error('Select a recorded session.');
      const slot = $('#rulePreview');
      slot.textContent = 'Grading…';
      target.disabled = true;
      try {
        const data = await post('preview', { sid, rule: readRule() });
        slot.innerHTML = `<div class="stack"><div class="mini"><strong>Recorded answer</strong>${show(data.case.reply)}</div>${gradeList(data.result)}</div>`;
      } catch (err) {
        slot.textContent = err.message;
      } finally {
        target.disabled = false;
      }
      return;
    }
    case 'newrun':
      return newRun();
    case 'run':
      return go('runs', { run: a });
    case 'rerun':
      return newRun(job.request);
    case 'runinfo':
      return showDialog('Run details', show(job.request) + show(job.result?.rule) + show(job.result?.judge));
    case 'diffcase':
      state.choice = +a;
      render();
      return;
    case 'runtrace':
      return openSession(job.result.rows[a].source, { view: 'runs' });
    case 'newpolicy':
    case 'policy':
      return policyEditor(a ? doc('policy', a) : null);
    case 'scan':
      await post('scan', { id: a });
      notify('Scan scheduled. Refresh to see new grades.');
      return;
    case 'review':
      return go('review', {
        review: a,
        queue: lib.reviews.find((r) => r.id === a).state,
        reviewPage: state.view === 'review' ? state.reviewPage : 0,
      });
    case 'queue':
      state.queue = a;
      state.reviewPage = 0;
      state.review = null;
      return refresh();
    case 'reviewpage':
      state.reviewPage += +a;
      state.review = null;
      return refresh();
    case 'runpage':
      state.runPage += +a;
      return refresh();
    case 'reviewtrace':
      return openSession(review.sid, { view: 'review' });
    case 'decision': {
      await post('save', {
        kind: 'review',
        ...ref(review),
        state: a,
        note: $('[name=reviewNote]')?.value ?? review.note,
        assignee: $('[name=assignee]')?.value ?? review.assignee,
      });
      if (state.queue !== a) state.reviewPage = 0;
      state.queue = a;
      return refresh();
    }
    case 'promote':
      return capture(review.report.case, review);
  }
}
function dirty() {
  $('#ruleForm').dataset.dirty = 1;
  $('#rulePreview').textContent = 'Preview to see updated results.';
}
document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'ruleForm') return;
  e.preventDefault();
  const submit = e.target.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    const saved = await save('rubric', selected(), e.target.elements.ruleName.value, readRule());
    await openDoc('rubric', saved);
  } catch (err) {
    problem(err);
  } finally {
    submit.disabled = false;
  }
});
document.addEventListener(
  'invalid',
  (e) => {
    const block = e.target.closest('.ruleblock');
    if (block) block.open = true;
  },
  true,
);
document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.id === 'sheetSearch') {
    const rows = [...document.querySelectorAll('.sheet tbody tr')];
    rows.forEach((r) => (r.hidden = !r.textContent.toLowerCase().includes(el.value.trim().toLowerCase())));
    $('.sheet .empty').hidden = rows.some((r) => !r.hidden);
  }
  if (el.closest('#ruleForm')) {
    dirty();
    if (el.name === 'label')
      el.closest('.ruleblock').querySelector('summary .grow').textContent = el.value || 'New check';
  }
});
document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.id === 'revision') {
    state.doc.rev = +el.value;
    refresh().catch(problem);
  }
  if (el.id === 'diff') {
    state.diff = el.value;
    render();
  }
  if (el.name === 'previewSession') $('#rulePreview').textContent = '';
  if (el.name === 'type') {
    const block = el.closest('.ruleblock'),
      idx = ruleTypes.indexOf(el.value);
    block.querySelector('summary small').textContent = el.value;
    block.querySelector('.spec').innerHTML =
      idx === 0
        ? area('spec', ruleHints[idx], '', 'Describe the grading criteria.', 2)
        : field('spec', ruleHints[idx]);
  }
});
refresh().catch(problem);
