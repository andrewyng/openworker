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
function checkField(index, text = '') {
  if (index === 0) return area('spec', ruleHints[0], text, 'Describe the grading criteria.', 2);
  const input = field('spec', ruleHints[index], text);
  return index === 1 ? input.replace('<input ', '<input list="recordedTools" ') : input;
}
function toolSuggestions() {
  if (typeof space === 'undefined' || !space) return '';
  const tools = [...new Set(space.filtered.flatMap(s => s.tools || []))].sort();
  return '<datalist id="recordedTools">'+tools.map(t => '<option value="'+esc(t)+'"></option>').join('')+'</datalist>';
}
function blockHTML(c, opened) {
  const index = ruleTypes.indexOf(c.type);
  return `<details class="ruleblock" ${opened ? 'open' : ''}><summary>${icon('ChevronRight')}<span class="grow">${esc(c.name || 'New check')}</span><small>${c.type}</small></summary>
 <div class="formbox"><div class="halves">${field('label', 'Check name', c.name, 'Name this check')}${select('type', 'Check type', ruleTypes, c.type)}</div><div class="spec">${checkField(index,c.text)}</div>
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
const openDoc = (kind, r) => go(kind === 'test_set' ? 'test_sets' : 'rubrics', { doc: { kind, ...ref(r) } });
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
function test_setsPage() {
  const d = selected();
  if (!d) {
    const all = latestDocs('test_set');
    return (
      head('Test sets', btn('import', 'Import JSONL', 'ArrowDownToLine') + cta('newset', 'New test set')) +
      filterbar('test sets', `<small>${all.length} test sets</small>`) +
      sheet(
        ['Test set', 'Cases', 'Version', 'Latest run', 'Updated', ''],
        all.map((d) => {
          const run = lib.runs.find((r) => r.config.test_set.id === d.id);
          return row('test_set:' + d.id, [
            item('Database', 'blue', d.name),
            d.count,
            'v' + d.rev,
            run ? link('run:' + run.id, esc(run.name)) : '—',
            date(d.created),
            icon('ChevronRight'),
          ]);
        }),
        'Create a test set or save a session from its trace.',
      )
    );
  }
  const cases = d.data.cases,
    live = !d.id.startsWith('repo-') && doc('test_set', d.id).rev === d.rev;
  const actions =
    (typeof perspectiveContext==='function' && cases.length?(!space.prod?btn('ow:collect:'+d.id,'Collect new answers','CodeXml'):'')+btn('ow:inputs','Export inputs','ArrowDownToLine'):'')+versionPicker(d) + (live ? btn('newcase', 'Add case', 'Plus') : '') + (cases.length ? runActions() : '');
  return (
    back('view:test_sets', 'Test sets') +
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
    upload ? 'Import test set' : 'New test set',
    field('name', 'Test set name', '', 'Billing regression') +
      (upload
        ? `<label>JSONL file<input type="file" accept=".jsonl,.ndjson,.txt" id="file"></label>${area('jsonl', 'Or paste JSONL', '', '{"input":"Question","expected":"Expected behavior","reply":"Saved answer"}', 6, true)}<small>One object per line. Include input and expected. Provide reply to grade a saved answer. Up to 500 cases.</small>`
        : ''),
    upload ? 'Import' : 'Create test set',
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
      const saved = await save('test_set', null, v.name, { cases });
      return () => openDoc('test_set', saved);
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
    live = !d.id.startsWith('repo-') && doc('test_set', d.id).rev === d.rev;
  const form = formDialog(
    c ? 'Test case' : 'Add a case',
    field('name', 'Case name', c?.name || limit(c?.input, 100)) +
      (c?.source && c.messages?.length
        ? conversation(c, true)
        : area('input', 'User request', c?.input) +
          area(
            'reply',
            'Recorded answer (optional)',
            c?.reply == null ? '' : jsonValue(c.reply),
            'Leave blank for input-only cases',
            3,
            true,
          )) +
      area('expected', 'Expected behavior', c?.expected) +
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
        ...(!c?.source && c?.messages?.length?{messages:[{...c.messages[0],input:v.input},...c.messages.slice(1)]}:{}),
      };
      if (c) cases[index] = updated;
      else cases.unshift(updated);
      const saved = await save('test_set', d, d.name, { cases });
      return () => openDoc('test_set', saved);
    },
  );
  for (const el of form.querySelectorAll('input,textarea'))
    el.readOnly = !live || (!!c?.source && ['input', 'reply'].includes(el.name));
}
function capture(c, review) {
  if (!c?.input) return notify('No recorded input. Create a manual test from Test sets.');
  const list = latestDocs('test_set').filter((d) => !d.id.startsWith('repo-'));
  const form = formDialog(
    'Add to test set',
    select(
      'test_set',
      'Test set',
      [...list.map((d) => [d.id, label(d)]), ['new', 'Create new test set…']],
      list[0]?.id || 'new',
    ) +
      `<div id="newName"></div>` +
      field('name', 'Case name', limit(c.name || c.input, 100)) +
      conversation(c, true) +
      area('expected', 'Expected behavior', c.expected || review?.note || '') +
      '<small>Save the captured conversation and its tool calls with this case.</small>',
    'Save case',
    async (v) => {
      const d = v.test_set === 'new' ? null : doc('test_set', v.test_set);
      const full = d
        ? (
            await request('library', { app: state.service, compact: true, test_set: d.id, rev: d.rev })
          ).docs.find((x) => x.id === d.id && x.rev === d.rev)
        : null;
      const cases = [{ ...c, name: v.name, expected: v.expected }, ...(full?.data.cases || [])];
      const saved = await save('test_set', d, d?.name || v.newName, { cases }, { review: review?.id });
      return () => openDoc('test_set', saved);
    },
  );
  const sync = () =>
    ($('#newName').innerHTML =
      form.elements.test_set.value === 'new' ? field('newName', 'New test set name') : '');
  form.elements.test_set.onchange = sync;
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
  const live = !d || (!d.id.startsWith('repo-') && d.rev === doc('rubric', d.id).rev);
  const checks = d?.data.checks || [
    { name: '', type: feed.judge ? 'Model judge' : 'Text contains', text: '' },
  ];
  return (
    back('view:rubrics', 'Evaluators') +
    head(d?.name || 'New evaluator', d ? versionPicker(d) + runActions() : '') +
    `<div class="split"><section class="panel">${cardHead('Rubric', live ? link('addcheck', 'Add check', 'Plus') : '')}<form class="cardbody formbox" id="ruleForm">${toolSuggestions()}<fieldset class="formbox" ${live ? '' : 'disabled'}>${field('ruleName', 'Evaluator name', d?.name)}<small>Model judge · ${esc(feed.judge || 'Not configured. Model checks will be ungraded.')}</small><div id="blocks" class="stack">${checks.map((c, i) => blockHTML(c, !i)).join('')}</div></fieldset>${live ? saveBar(d ? 'Save as v' + (d.rev + 1) : 'Save evaluator', 'view:rubrics') : '<small>Read-only revision</small>'}</form></section>
 <section class="panel">${cardHead('Preview a session')}<div class="cardbody formbox">${select(
   'previewSession',
   'Recorded session',
   feed.sessions.slice(0, 100).map((s) => [s.id, short(s.id) + ' · ' + date(s.end)]),
 )}<div id="rulePreview"></div><small>Model checks send the selected evidence to the configured judge.</small>${btn('preview', 'Preview checks', 'Play')}</div></section></div>`
  );
}


const cadence = [[0,'Once'],[60,'Hourly'],[1440,'Daily'],[10080,'Weekly']];
function scheduleFields(){
 const start=new Date(Date.now()+300000);
 const localTime=new Date(start.getTime()-start.getTimezoneOffset()*60000).toISOString().slice(0,16);
 return `<div class="halves"><label>First run · local time<input type="datetime-local" name="at" value="${localTime}" required></label>${select('minutes','Repeat',cadence,0)}</div>
 <small>Runs use these saved revisions. Repeats use fixed intervals. If the server stops, one missed run starts when it returns.</small>
 <label class="checkline"><input type="checkbox" name="authorized" required>Allow scheduled runs. Model and judge calls can incur charges.</label>`;
}
function scheduleTable(){
 if(!lib.schedules?.length)return '';
 return '<h2 class="section-title below">Schedules</h2>'+sheet(['Evaluation','Test set · Evaluator','Next run','Last run',''],lib.schedules.map(s=>{
   const c=s.config;
   const subtitle=c.versions.length?c.versions[0]+' · '+c.pins[0]:'Saved answers';
   const revision=k=>esc(label(doc(k,c[k].id,c[k].rev)));
   const active=s.status==='active', finished=s.status==='finished';
   const next=active?date(s.next):s.status==='judge changed'?'Paused · judge changed':finished?'Ended':'Paused';
   const toggle=btn('scheduleToggle:'+s.id+':'+(active?'pause':'resume'),active?'Pause':'Resume');
   return row('',[item('Clock','blue',c.name,subtitle),revision('test_set')+' · '+revision('rubric'),
     next+'<span class="sub">'+cadence.find(([n])=>n===s.minutes)[1]+'</span>',
     s.run?link('run:'+s.run,esc(s.lastState),'ArrowUpRight'):'—',
     '<div class="row">'+(finished?'':toggle)+ib('removeSchedule:'+s.id,'X','Remove schedule')+'</div>']);
 }))+'<h2 class="section-title below">Run history</h2>';
}

function runActions() {
  return (
    btn(typeof perspectiveContext==='function'&&selected()?.kind==='test_set'?'ow:grade:set':'newrun', 'Evaluate', 'Play') + (lib.schedules&&(typeof perspectiveContext!=='function'||trial)?btn('scheduleRun','Schedule','Clock'):'') +
    (feed.versions.length >= 2 ? cta('compare', typeof comparisonHead==='function'?'Compare variations':'Compare versions', 'GitCompareArrows') : '')
  );
}
function newRun(prev, comparing = prev?.versions?.length === 2, scheduled = false) {
  const local=typeof comparisonHead==='function'&&!externalService();
  const title = scheduled ? 'Schedule evaluation' : comparing ? (local?'New comparison':'Compare versions') : 'Run evaluation';
  if (prev?.versions.some((v) => !feed.versions.includes(v)))
    return notify('A version used in this run is no longer connected.');
  const d = selected();
  const sets = choose('test_set'),
    rules = choose('rubric');
  if (!sets.length || !rules.length) {
    const need = sets.length ? 'an evaluator' : 'a test set';
    showDialog(
      title,
      `<p>Create ${need} to continue.</p>${cta(sets.length ? 'view:rubrics' : 'view:test_sets', sets.length ? 'Evaluators' : 'Test sets')}`,
    );
    return;
  }
  if ($('#ruleForm')?.dataset.dirty) {
    notify('Save rubric changes before running.');
    return;
  }
  const pick = (kind, list) =>
    prev ? prev[kind].id + ':' + prev[kind].rev : d?.kind === kind ? d.id + ':' + d.rev : list[0][0];
  const test = pick('test_set', sets),
    rule = pick('rubric', rules);
  const versions = feed.versions;
  const form = formDialog(
    title,
    field('name', comparing ? 'Comparison name' : 'Evaluation name', prev?.name || 'Regression test') +
      `<div class="halves">${select('test_set', 'Test set and revision', sets, test)}${select('rubric', 'Evaluator and revision', rules, rule)}</div>` +
      (comparing
        ? '<input type="hidden" name="mode" value="replay">'
        : select(
            'mode',
            'Action',
            [
              ['grade', 'Grade recorded answers'],
              ...(versions.length && (!scheduled||local) ? [['replay', local?'Run one variation':'Run one agent version']] : []),
            ],
            prev?.versions.length && versions.length ? 'replay' : 'grade',
          )) +
      `<div class="stack" id="execution"></div><div class="mini" id="estimate"></div>` + (scheduled?scheduleFields():''),
    title,
    async (v) => {
      const replay = v.mode === 'replay';
      const run = await post('experiment', {
        ...(scheduled ? {schedule:{at: new Date(v.at).getTime(), minutes:+v.minutes, authorized:!!v.authorized}} : {}),
        name: v.name,
        test_set: asRef(v.test_set),
        rubric: asRef(v.rubric),
        versions: replay ? [v.before, v.after].filter(Boolean) : [],
        ...(typeof perspectiveContext==='function'?{budget:Number(form.dataset.calls)}:{}),
        execute: !!v.execute,
        ...(local && replay ? {expectedPins:[v.before,v.after].filter(Boolean).map(label=>agentNow().variants.find(x=>x.name===label)?.pin)}:{}),
      });
      if(scheduled)return ()=>go('runs');
      return () => go(comparing ? 'comparisons' : 'runs', { run: run.id });
    },
    true,
  );
  const f = form.elements;
  function update() {
    const r = asRef(f.test_set.value),
      rule = asRef(f.rubric.value);
    const count = doc('test_set', r.id, r.rev).count;
    const checks = doc('rubric', rule.id, rule.rev).data.checks;
    const n = f.before?.value ? 2 : 1;
    const models = checks.filter((c) => c.type === 'Model judge').length;
    form.dataset.calls=String(models*n*count);
    $('#estimate').textContent =
      `${quantity(count,'case')} × ${n===1?'1 run':local?'2 variations':'2 versions'} · ${quantity(checks.length,'check')} per case · up to ${quantity(models * n * count,'judge call')}. ` +
      (f.mode.value === 'grade' ? 'Missing evidence will be marked unknown.' : '') +
      (scheduled && models ? ' Judge model · '+(feed.judge||'Unavailable') : '');
  }
  function renderMode() {
    $('#execution').innerHTML =
      f.mode.value === 'grade'
        ? '<small>Score the answers saved in the test set. The agent will not run again.</small>'
        : `${comparing ? (local?'<small>Both variations receive the same requests and use the same evaluator.</small>':'<small>Send each request to both versions. The same evaluator grades both answers.</small>') : ''}
        <div class="${comparing ? 'halves' : ''}">${comparing ? select('before', local?'Reference variation':'Reference version', versions, prev?.versions[0] || versions[0]) : ''}${select('after', local?'Test variation':'Test version', versions, prev?.versions.at(-1) || versions.at(-1))}</div>
        <label class="checkline"><input name="execute" type="checkbox" required>${local?'Run on the selected configurations. Model calls can incur charges. Local test tools only.':'Run requests on the configured executor. Tools may have side effects.'}</label>`;
    update();
  }
  f.mode.onchange = renderMode;
  form.onchange = update;
  renderMode();
}
function runHistory() {
  const paired = state.view === 'comparisons';
  const title = titles[state.view];
  const canCompare = feed.versions.length >= 2;
  if (!state.run) {
    const local = typeof comparisonHead==='function' && paired && !externalService();
    const intro = local ? comparisonHead() : head(
      title,
      paired
        ? canCompare
          ? cta('compare', 'Compare versions', 'GitCompareArrows')
          : ''
        : (lib.schedules?btn('scheduleRun','Schedule','Clock'):'')+cta('newrun', 'Run evaluation', 'Play'),
      paired
        ? canCompare
          ? 'Run two agent versions on the same cases to see which improved or regressed. You can also compare recorded traffic.'
          : 'Compare how often two groups passed the same checks on recorded traffic.'
        : feed.versions.length
          ? typeof comparisonHead==='function'?'Grade saved answers or test one variation on a test set.':'Grade saved answers or run one agent version on a test set with an evaluator.'
          : 'Grade the answers saved in a test set with an evaluator.',
    );
    const reports = lib.reports?.length ? '<h2 class="below section-title">Recorded results</h2>'+sheet(['Name','Created','Status'],lib.reports.map((j,i)=>row('recordedOpen:'+i,[esc(j.name),date(j.created),badge(j.state)]))) : '';
    const content = intro + reports + (paired && !local ? recordedTraffic() : '');
    if (paired && !canCompare && !lib.runs.length) return content;
    return (
      content + (!paired?scheduleTable():'') +
      (paired && !local ? '<h2 class="below section-title">Version comparisons</h2>' : '') +
      filterbar(paired ? local?'comparisons':'version comparisons' : 'evaluations') +
      sheet(
        [
          paired ? 'Comparison' : 'Evaluation',
          'Test set',
          'Evaluator',
          paired ? local?'Variations':'Versions' : 'Source',
          paired ? local?'Test variation passed':'Test version passed' : 'Passed',
          ...(paired ? ['Regressions'] : []),
          '',
        ],
        lib.runs.slice(0, 100).map((r) => {
          const cfg = r.config,
            rev = (k) => esc(label(doc(k, cfg[k].id, cfg[k].rev)));
          return row('run:' + r.id, [
            item('GitCompareArrows', 'lilac', r.name, (cfg.scheduleId?'Scheduled · ':'')+date(r.created)),
            rev('test_set'),
            rev('rubric'),
            esc(cfg.versions.join(' → ') || 'Saved answers'),
            r.summary ? pct(r.summary.passed, r.summary.total) : badge(r.state),
            ...(paired ? [r.summary?.regressed ?? '—'] : []),
            icon('ChevronRight'),
          ]);
        }),
        paired ? 'No comparisons yet.' : 'No evaluations yet.',
      ) +
      pager('runpage', state.runPage, state.runPage + lib.runs.length)
    );
  }
  const cfg = job.request;
  const heading =
    back('view:' + state.view, title) +
    head(
      cfg.name,
      (job.result&&typeof comparedAction==='function'&&!externalService()?comparedAction(cfg):'')+btn('runinfo', 'Run details', 'ListChecks') +
        (cfg.versions.every((v) => feed.versions.includes(v)) ? cta('rerun', 'Run again', 'Play') : ''),
      ['test_set', 'rubric'].map((k) => esc(label(doc(k, cfg[k].id, cfg[k].rev)))).join(' &nbsp; / &nbsp; '),
    );
  if (!job.result) return heading + none('Run ' + job.state);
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
    `<div class="answer"><div class="spread"><strong>${esc(name)}</strong>${badge(g.status)}</div><p class="reply">${(typeof replyText==='function'?replyText:esc)(jsonValue(g.reply) ?? 'No reply')}</p><div class="last">${gradeList(g)}</div><div class="footer muted small">${g.ms != null ? ms(g.ms) : 'No timing'} · ${g.tokens != null ? fmt(g.tokens) + ' tokens' : 'No usage'}</div></div>`;
  return (
    heading +
    stats(summary) +
    `<div class="detailgrid"><section class="panel review-pane queue-list">${cardHead('Cases ' + visible.length, `<select class="choice slim" id="diff" aria-label="Filter cases">${options(filters, state.diff)}</select>`)}
 ${visible.map((r) => button('diffcase:' + r.i, `<i class="dot ${r.right.status === 'pass' ? 'green' : r.right.status === 'fail' ? 'red' : 'amber'}"></i><span class="grow"><strong>${esc(limit(r.name || r.input, 80))}</strong><small>${r.diff}</small></span>${icon('ChevronRight')}`, 'event ' + (r === selected ? 'active' : ''))).join('') || none('No matching cases.')}</section>
 ${selected ? `<section class="panel">${cardHead(esc(limit(selected.name || selected.input, 95)), selected.source ? link('runtrace:' + selected.i, 'Source trace', 'ArrowUpRight') : badge(selected.diff))}<div class="comparebox stack"><div class="casebody flush"><h3>User request</h3><p>${esc(selected.input)}</p><h3>Expected behavior</h3><p>${esc(selected.expected)}</p></div><div class="${compared ? 'halves' : ''}">${compared ? column(selected.left, cfg.versions[0]) : ''}${column(selected.right, cfg.versions.at(-1) || 'Recorded answer')}</div></div></section>` : ''}</div>`
  );
}
const productionView = () => typeof space !== 'undefined' && space?.prod;
const projectPolicy = d => d?.id.startsWith('repo-online-');
const policyStatus = d => d.detached ? 'Disconnected' : d.data.removed ? 'Removed' :
  d.paused ? 'Paused' : !d.data.active ? (projectPolicy(d) ? 'Disabled' : 'Paused') :
  d.judgeChanged ? (projectPolicy(d) ? 'Check judge' : 'Resave to approve judge') : 'Active';
const policyActive = d => policyStatus(d) === 'Active';
function online() {
  const all = latestDocs('policy');
  return (
    head('Online Evals', (typeof groupsDialog==='function'?btn('dev:groups','Compare groups','GitCompareArrows'):'')+(productionView()?'':cta('newpolicy', 'New online eval')), esc(state.service) + ' · Last 24 hours') +
    stats([
      ['Active evaluations', all.filter(policyActive).length],
      ['Scored', sum(lib.online, 'passed') + sum(lib.online, 'failed')],
      ['Ungraded', sum(lib.online, 'unknown')],
      ['Awaiting review', link('view:review', quantity(reviewCount('Open'),'session'), 'ArrowUpRight')],
    ]) +
    filterbar('online evals') +
    sheet(
      ['Evaluation', 'Evaluator', 'Tag', 'Sample', 'Judge calls / day', 'Passed', 'Status', ''],
      all.map((d) => {
        const p = d.data,
          r = p.rubric,
          v = lib.online.find((x) => x.id === d.id && x.rev === d.rev);
        return row('policy:' + d.id, [
          item(
            'Radio',
            policyActive(d) ? 'aqua' : 'muted',
            d.name,
            `${projectPolicy(d) ? 'Project · v'+d.rev+' · ' : ''}${p.scope} · ${p.inactivityMinutes ? p.inactivityMinutes + ' min idle' : 'marker'} · scan every ${p.interval} min`,
          ),
          esc(label(doc('rubric', r.id, r.rev))),
          esc(p.tag || 'All tags'),
          p.sample + '%',
          p.budget || 'Code only',
          v ? pct(v.passed, v.passed + v.failed) : '—',
          badge(policyStatus(d)),
          policyActive(d) ? btn('scan:' + d.id, 'Scan now', 'Play') : '',
        ]);
      }),
      'No online evaluations yet.',
    )
  );
}
function inspectPolicy(d) {
  const p = d.data, rule = doc('rubric',p.rubric.id,p.rubric.rev);
  const control = projectPolicy(d) && p.active && !d.detached
    ? btn('policytoggle:'+d.id+':'+d.rev, d.paused ? 'Resume evaluation' : 'Pause evaluation') : '';
  showDialog(esc(d.name), `<div class="stack">
    <div>${badge(policyStatus(d))} · Revision ${d.rev} · ${esc(p.owner || 'Local policy')}</div>
    <p>${esc(p.description || d.name)}</p>
    ${projectPolicy(d) ? `<div>Managed in <code>${esc(p.file)}</code></div>
      <small>${esc(p.project)} / ${esc(p.agent)} · ${esc(state.service)}</small>` : ''}
    <div>${p.sample}% of ${p.scope === 'session' ? 'sessions' : 'turns'} · ${esc(p.tag || 'All tags')} · every ${p.interval} min</div>
    <small>${p.inactivityMinutes ? 'Completion or '+p.inactivityMinutes+' min idle' : 'Completion marker'} · ${p.review ? 'Failures go to review' : 'No review routing'}</small>
    <strong>${esc(label(rule))}</strong>
    ${(rule?.data.checks || []).map(c=>`<details><summary>${esc(c.name)}</summary>${rawBlock(c,'check')}</details>`).join('')}
    ${control ? '<small>Pause prevents new grading. Resuming can pick up eligible sessions in the lookback window.</small>'+control : ''}
  </div>`);
}
function exportTrial(d) {
  const p = d.data, rule = doc('rubric',p.rubric.id,p.rubric.rev);
  formDialog('Export saved policy', field('id','Policy ID','billing-check') +
    field('agent','Agent ID',space.agents.length===1 ? space.agents[0] : '') +
    field('owner','Owner') + field('description','Purpose') + field('tag','Production tag'),
    'Prepare files',async v=>{
      if(![v.id,v.agent].every(k=>/^[a-z][a-z0-9-]{0,39}$/.test(k)) || /^trial[-:]/.test(v.tag))
        throw Error('Use lowercase IDs with hyphens and a non-trial production tag.');
      const config = {...v,name:d.name,service:state.service,evaluator:v.id,scope:p.scope,trialTag:p.tag,
        sampling:{percentage:p.sample},scanMinutes:p.interval,lookbackHours:p.hours,
        ...(p.scope==='session'?{inactivityTimeoutMinutes:p.inactivityMinutes||10}:{}),
        reviewOnFailure:p.review,enabled:false};
      return ()=>showDialog('Project files', '<p>Copy both files into your project. Review and validate before enabling.</p>'+
        '<code>quality/online-evaluations/'+esc(v.id)+'.json</code>'+rawBlock(config,'policy')+
        '<code>quality/evaluators/'+esc(v.id)+'.json</code>'+rawBlock({id:v.id,name:rule.name,checks:rule.data.checks},'evaluator'));
    });
}
function policyEditor(d) {
  if (d && typeof handoff!=='undefined'){
    handoff.set({policy:d.id});
    dialog.addEventListener('close',()=>{if(state.view==='online')handoff.saved()},{once:true});
  }
  if (projectPolicy(d) || productionView()) return d && inspectPolicy(d);
  const rules = choose('rubric');
  if (!rules.length) {
    showDialog('New online eval', '<p>Save an evaluator first.</p>' + btn('view:rubrics', 'Open evaluators'));
    return;
  }
  const p = d?.data || {
    tag: typeof trialTag==='function'?trialTag():'',
    scope: 'session',
    sample: 10,
    hours: 24,
    interval: 5,
    budget: 100,
    active: true,
    review: true,
  };
  const num = (k, title, min, max) =>
    `<label>${title}<input type="number" name="${k}" value="${p[k] ?? (k === 'inactivityMinutes' ? 10 : min)}" min="${min}" max="${max}" required></label>`;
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
 <div class="halves">${num('hours', 'Completed in last (hours)', 1, 720)}${num('interval', 'Scan every (minutes)', 1, 10080)}</div><div id="inactivity" class="stack">${num('inactivityMinutes', 'Inactivity timeout (minutes)', 1, 43200)}
 <small>${d && p.scope === 'session' && !p.inactivityMinutes ? 'Currently marker-only. Saving enables the timeout. ' : ''}Use a stable session ID. Grade once after inactivity or an earlier completion marker. Later messages stay in the trace and won’t trigger another grade.</small></div>
 <small id="turnHint">Individual turns require a completion marker.</small><div id="budget">${num('budget', 'Maximum judge calls per UTC day', 1, 100000)}</div>
 ${toggle('review', 'Send failed grades to the review queue')}${toggle('active', 'Enable this evaluation')}
 <small>Changes create a new policy revision that can grade the matching window again. Pause stops new scheduling.</small>`,
    d ? 'Save revision' : 'Create online eval',
    async (v) => {
      const rubric = asRef(v.rule);
      if(typeof trialTag==='function' && trialTag() && v.tag!==trialTag())throw Error('Keep the selected trial tag to isolate test traffic.');
      await save('policy', d, v.name, {
        rubric,
        scope: v.scope,
        ...(p.expected !== undefined ? { expected: p.expected } : {}),
        ...(v.scope === 'session' ? { inactivityMinutes: +v.inactivityMinutes } : {}),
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
  if (d && typeof trialTag === 'function' && trialTag())
    form.insertAdjacentHTML('beforeend', btn('policyexport:'+d.id, 'Export saved policy'));
  const sync = () => {
    const turn = form.elements.scope.value === 'turn';
    $('#inactivity').hidden = turn;
    $('#turnHint').hidden = !turn;
    form.elements.inactivityMinutes.disabled = turn;
    const r = asRef(form.elements.rule.value);
    const judge=doc('rubric', r.id, r.rev).data.checks.some((c) => c.type === 'Model judge');
    $('#budget').hidden = !judge;
    form.elements.budget.disabled = !judge;
    if(judge && form.elements.budget.value==='0')form.elements.budget.value='';
  };
  form.elements.rule.onchange = form.elements.scope.onchange = sync;
  sync();
}
function closureInfo(report) {
  const source = report.file ? `<small>${esc(report.file)} · v${esc(report.revision)}</small>` : '';
  return source + (report.closedBy === 'inactivity'
    ? `<small>Graded after ${esc(report.inactivityMinutes)} min of inactivity · snapshot closed ${date(report.closedAt)}</small>`
    : '');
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

function turnGroups(c) {
  const groups = new Map();
  function group(key) {
    if (!groups.has(key)) groups.set(key, { messages: [], tools: [] });
    return groups.get(key);
  }
  for (const m of c.messages ?? []) {
    if (m && typeof m === 'object') group(m.turn ?? Symbol()).messages.push(m);
  }
  for (const t of c.tools ?? []) {
    if (t) group(t.turn ?? null).tools.push(t);
  }
  return Array.from(groups.values());
}
function quantity(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}
function toolEvent(call) {
  const name = typeof call === 'string' ? call : call.tool || 'Unnamed tool';
  const output = decoded(call.output);
  const result =
    output?.structuredContent ??
    (output?.content?.length === 1 ? (decoded(output.content[0]?.text) ?? output) : output);
  const status = call.outcome === 'ok' ? 'Succeeded' : call.outcome;
  return `<li class="conversation-event"><span class="event-icon">${icon('Wrench')}</span>
  <details class="tool-event"><summary>${icon('ChevronRight')}<code>${esc(name)}</code>${status ? flag(esc(status), status === 'Succeeded' ? 'green' : blocked(call) ? 'amber' : 'muted') : ''}</summary>
  <div class="tool-payload"><h4>Arguments</h4>${rawBlock(decoded(call.input), 'arguments')}
  <h4>Result</h4>${rawBlock(result, 'result')}
  <details class="tool-raw"><summary>${icon('ChevronRight')}Raw tool call</summary>${rawBlock(call, 'raw tool call')}</details>
  </div></details></li>`;
}
function conversation(c, collapsed = false) {
  const groups = turnGroups(c);
  const count = quantity(groups.filter((g) => g.messages.length).length, 'turn');
  const lines = groups
    .map(({ messages, tools }, index) => {
      const segment = (
        user,
        values,
      ) => `<li class="conversation-event"><span class="event-icon ${user ? '' : 'blue'}">${icon(user ? 'UserRound' : 'Bot')}</span><div>
     <strong>${user ? 'User' : 'Agent'}</strong>${user ? '' : ` <small>· ${esc(state.service)}</small>`}
     ${values.length ? values.map((v) => show(decoded(v))).join('') : '<div><small>Not captured</small></div>'}
    </div></li>`;
      const input = messages.map((m) => m.input).filter((v) => v != null);
      const output = messages.map((m) => m.output).filter((v) => v != null);
      return `<section class="conversation-turn"><h3>${messages.length ? 'Turn ' + (index + 1) : 'Calls without a captured message'}</h3>
      <ol>${messages.length ? segment(true, input) : ''}${tools.map(toolEvent).join('')}${messages.length ? segment(false, output) : ''}</ol></section>`;
    })
    .join('');
  const timeline = `<div class="conversation">${lines || none('No conversation captured.')}</div>`;
  return collapsed
    ? `<details class="ruleblock capture-timeline"><summary>${icon('ChevronRight')}Captured conversation · ${count} · ${quantity(c.tools?.length || 0, 'tool call')}</summary>${timeline}</details>`
    : timeline;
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
  const failed = g.checks.filter((x) => x.status === 'fail');
  const decision =
    r.state === 'Open'
      ? `
   <p>Did the agent make a mistake? Confirm it to keep a record for developers, or dismiss a false alarm.</p>
   ${area('reviewNote', 'Note for developers', r.note, 'What went wrong? What should the agent do instead?', 4, true)}
   <div class="sideactions">${cta('decision:Confirmed', 'Confirm failure', 'Check')}${btn('decision:Dismissed', 'Dismiss')}${link('decision:Open', 'Save note')}</div>`
      : `<div><small>Note for developers</small><p>${esc(r.note || 'No note saved.')}</p></div>
    ${r.state === 'Confirmed' && !r.added ? '<p>Add this conversation to a test set to check whether the next version fixes the issue.</p>' : ''}
    <div class="sideactions">${r.added ? btn('test_set:' + r.added, 'Open test set', 'Database') : r.state === 'Confirmed' ? cta('promote', 'Add to test set') : ''}${link('decision:Open', 'Reopen')}</div>`;
  return (
    title +
    `<div class="detailgrid"><section class="panel review-pane queue-list">${cardHead('Flagged sessions', `<small>${list.length}</small>`)}
 ${list.map((x) => button('review:' + x.id, `<i class="dot red"></i><span class="grow"><strong>${esc(limit(x.report.case.input || x.sid, 75))}</strong><small>${esc(typeof perspectiveContext==='function'?variationName(space.byID.get(x.sid)||{}):x.report.name)} · ${date(x.created)}</small></span>`, 'event ' + (r.id === x.id ? 'active' : ''))).join('')}</section>
 <section class="panel">${cardHead(esc(r.report.name), link('reviewtrace', 'Open trace', 'ArrowUpRight'))}<div class="cardbody stack">
 <div class="subline">${[esc(typeof perspectiveContext==='function'?variationName(space.byID.get(r.sid)||{}):c.release || ''), ms(c.ms), quantity(c.tools.length, 'tool call'), date(r.created)].filter(Boolean).join(' · ')}</div>
 <details class="review-reasons"><summary>${icon('ChevronRight')}${flag(`${failed.length} of ${g.checks.length} checks failed`, 'red')}<span>${esc(failed.map((c) => c.name).join(' · '))}</span></summary>
 <div>${closureInfo(r.report)}${gradeList(g)}</div></details>
 <div class="review-grid"><div><h2>Conversation</h2>${conversation(c)}</div>
 <div class="formbox reviewer"><h2>Review decision ${badge(r.state)}</h2>${decision}</div></div></div></section></div>`
  );
}

const pages = {
  test_sets: test_setsPage,
  rubrics: rubricsPage,
  runs: runHistory,
  comparisons: runHistory,
  online,
  review: reviewPage,
};
async function qualityAction(name, a, b, target) {
  const d = selected(),
    review = currentReview();
  switch (name) {
    case 'recordedOpen':
      return openRecorded(state.service,lib.reports[a].id);
    case 'refreshRecorded':
      return openRecorded(state.service,recordedJob.id);
    case 'recordedCase':
      if(typeof handoff!=='undefined'){
        const q=new URLSearchParams(location.search);
        q.set('case',a);q.delete('check');history.replaceState(null,'','?'+q)
      }
      state.choice=Number(a);
      return render();
    case 'recordedTrace':
      return openSession(recordedJob.result.rows[state.choice].grades[a].session,{view:'recorded',url:location.search});
    case 'test_set':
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
      return openSession(d.data.cases[a].source, { view: 'test_sets' });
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
    case 'compare':
      return newRun(null, true);
    case 'scheduleRun':
      return newRun(null,false,true);
    case 'scheduleToggle':{
      const s=lib.schedules.find(x=>x.id===a);
      if(b==='resume'&&s.next<=Date.now()&&!confirm('This evaluation is overdue. Resume and run it once now?'))return;
      await post('schedule',{id:a,action:b});
      return refresh();
    }
    case 'removeSchedule':
      return formDialog('Remove schedule','<p>Future runs will stop. Queued runs and saved results will stay in history.</p>','Remove schedule',async()=>{
        await post('schedule',{id:a,action:'remove'});
        return refresh;
      });
    case 'newrun':
      return newRun();
    case 'run':
      return go(lib.runs.find((r) => r.id === a)?.config.versions.length === 2 ? 'comparisons' : 'runs', {
        run: a,
      });
    case 'rerun':
      return newRun(job.request);
    case 'runinfo':
      return showDialog('Run details', show(job.request) + show(job.result?.rule) + show(job.result?.judge));
    case 'diffcase':
      state.choice = +a;
      render();
      return;
    case 'runtrace':
      return openSession(job.result.rows[a].source, { view: state.view });
    case 'policyexport':
      return exportTrial(doc('policy',a));
    case 'policytoggle': {
      const d = doc('policy',a,+b);
      await post('v1/policy',{...ref(d),action:d.paused?'resume':'pause'});
      await refresh();
      dialog.close();
      return;
    }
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
        assignee: review.assignee,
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
    const rows = [...el.closest('.listbar').nextElementSibling.querySelectorAll('tbody tr')];
    rows.forEach((r) => (r.hidden = !r.textContent.toLowerCase().includes(el.value.trim().toLowerCase())));
    el.closest('.listbar').nextElementSibling.querySelector('.empty').hidden = rows.some((r) => !r.hidden);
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
      checkField(idx);
  }
});
// Quality v1 links contain IDs only. The normal operator credential is still required.
const reportQuery = new URLSearchParams(location.search);
titles.recorded = 'Recorded evaluation';
let recordedJob;
async function openRecorded(app, id, index=0) {
  const report = await request('v1/quality/result', {}, {app, id});
  recordedJob = report;
  await go('recorded',{service:app,choice:index});
}
function updateRecordedLink(){
  const u = new URL(location.href);
  u.search = new URLSearchParams({app:recordedJob.app,recorded:recordedJob.id,case:state.choice});
  history.replaceState(null,'',u);
}
pages.recorded = () => {
  const {config, result, state:status, app, created} = recordedJob;
  const cfg=config.selector, ds=cfg.test_set;
  const title=head(config.name,btn('view:list','Sessions','MessagesSquare'),esc(app)+' · '+date(created)+' · '+esc(config.rubric.id)+' v'+config.rubric.rev+(ds?' · '+esc(ds.id)+' v'+ds.rev:''));
  if(status!=='completed')return title+none(esc(result?.error||status),btn('refreshRecorded','Refresh','RefreshCw'));
  const {summary:s, paired, rows}=result;
  if(!rows[state.choice])state.choice=0;
  updateRecordedLink();
  const r=rows[state.choice];
  const labels=cfg.sides?.map(d=>esc(d.variation))||['Recorded session'];
  const statsRows=paired?[[labels[0]+' passed',pct(s.before,s.comparable)],[labels[1]+' passed',pct(s.passed,s.comparable)],['Improved',s.improved],['Regressed',s.regressed]]:[['Pass rate',pct(s.passed,s.comparable)],['Passed',s.passed],['Failed',s.failed],['Unknown',s.unknown]];
  const detail=r.grades?.map((g,i)=>`<section class="answer"><div class="spread"><strong>${labels[i]}</strong>${badge(g.status)}</div><p>${esc(g.reason||'')}</p>${g.checks?gradeList(g):''}<div class="spread"><small>${g.ms==null?'':ms(g.ms)}${g.tokens==null?'':' · '+fmt(g.tokens)+' tokens'}</small>${link('recordedTrace:'+i,'Open trace','ArrowUpRight')}</div></section>`).join('')||none(r.gap==='duplicate'?'Multiple attempts. Choose an unambiguous run.':'Missing recorded session.');
  return title+stats(statsRows)+`<p class="below">${s.comparable} of ${s.total} ${paired?'pairs compared':'sessions graded'} · ${s.unknown} unknown · ${s.missing} missing · ${s.duplicate} duplicate · ${result.excluded?.length||0} excluded recordings</p>
  <div class="detailgrid below"><section class="panel">${cardHead('Cases')}
  ${rows.map((row,i)=>button('recordedCase:'+i,'<span class="grow"><strong>'+esc(row.case)+'</strong><small>'+esc(row.outcome||row.gap)+'</small></span>','event '+(i===state.choice?'active':''))).join('')}</section>
  <section class="panel">${cardHead(esc(r.case))}<div class="cardbody stack">${detail}</div></section></div>`;
};
function startQuality(){
  if(reportQuery.has('recorded')&&reportQuery.has('app'))return openRecorded(reportQuery.get('app'),reportQuery.get('recorded'),Number(reportQuery.get('case')));
  return refresh();
}
if(!document.currentScript?.dataset.workspace && !document.currentScript?.dataset.perspectives) startQuality().catch(problem);


function cohorts() {
  const groups = new Map();
  for (const entry of lib.recorded) {
    const key = entry.id + ':' + entry.rev;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return [...groups.values()].filter((g) => g.length >= 2);
}
function recordedTraffic() {
  const choices = cohorts();
  if (!choices.length)
    return `<section class="panel">${cardHead('Recorded traffic')}<div class="cardbody"><p>Use the same online evaluation revision for two groups in the last 30 days. Send <code>service.version</code> or <code>gen_ai.agent.version</code> with your traces.</p>${link('view:online', 'Open Online Evals', 'ArrowUpRight')}</div></section>`;
  const labels = choices.map(([r], i) => [i, label(doc('policy', r.id, r.rev))]);
  return `<section class="panel">${cardHead('Recorded traffic', flag('Last 30 days', 'muted'))}<div class="cardbody stack">
 <p>These grades come from different sessions. Traffic can differ between groups. No new agent or judge calls.</p><div class="halves formbox">${select('cohort', 'Online evaluation', labels, 0)}<div id="releases" class="halves"></div></div><div id="rates" class="stack"></div></div></section>`;
}
function bindTraffic() {
  const target = $('#rates');
  if (!target) return;
  const picker = $('[name=cohort]');
  const groups = cohorts();
  function pick() {
    const data = groups[picker.value];
    const options = data.map((v, i) => [i, v.release]);
    const selectors = $('#releases');
    selectors.innerHTML = select('left', 'Group A', options, 0) + select('right', 'Group B', options, 1);
    function update() {
      const left = $('[name=left]').value,
        right = $('[name=right]').value;
      target.innerHTML =
        left === right
          ? none('Choose two different groups.')
          : sheet(
              ['Group', 'Samples', 'Passed', 'Failed', 'Unknown', 'Pass rate'],
              [data[left], data[right]].map((v) =>
                row(null, [
                  esc(v.release),
                  v.total,
                  v.passed,
                  v.failed,
                  v.unknown,
                  `<strong>${pct(v.passed, v.passed + v.failed)}</strong>`,
                ]),
              ),
            ) + '<small>Pass rate excludes unknown grades.</small>';
    }
    selectors.onchange = update;
    update();
  }
  picker.onchange = pick;
  pick();
}
