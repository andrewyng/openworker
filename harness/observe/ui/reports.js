// Developer workspace. Filters and links share one state so a copied view survives reload.
const filterState = { period:'', fromDate:'', toDate:'', bucket:'', metric:'', guardStatus:'', postStatus:'', simulationSource:'', simulationGrade:'', model: '', day: '', collectionTag: '', tool: '', outcome: '', set: '', evaluator: '' };
const selectedRuns = new Set();
let savedDoc = null,
  papers = [],
  draft = null;
function clearRunFilters() {
  for (const k in filterState) filterState[k] = '';
  handoff.variation = handoff.batch = handoff.evaluation = '';
  selectedRuns.clear();
}
function belongsToVariation(r, v) {
  const s = r.config.selector;
  return (
    s.sides?.some((x) => x.variation === v) || s.sessions?.some((id) => space.byID.has(id) && variationKey(space.byID.get(id)) === v)
  );
}
function variationDescriptions(c) {
  const rows = (c.selector.sides || [])
    .map((s, i) => {
      const d = c.sources?.[i]?.details || c.variationDetails?.[s.variation];
      return d?.description ? `<p><b>${esc(readable(s.variation))}</b> &nbsp; ${esc(d.description)}</p>` : '';
    })
    .join('');
  return rows ? '<details class="runNotes"><summary>What changed</summary>' + rows + '</details>' : '';
}
function sameDay(stamp) {
  if (!filterState.day) return true;
  const d = new Date(stamp);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10) === filterState.day;
}
function sessionMatch(s) {
  const f = filterState;
  if(!space.prod && (f.simulationSource||f.simulationGrade)){
    const record=testing.forSession(s.id);
    if(f.simulationSource && f.simulationSource!==(record?'simulated':'other'))return false;
    if(f.simulationGrade && f.simulationGrade!==record?.s.status)return false;
  }
  return (
    (!f.model || s.model === f.model) &&
    sameDay(s.end) &&
    (!f.collectionTag || f.collectionTag === s.tag) &&
    (!f.tool || s.tools.includes(f.tool)) &&
    (!f.outcome || (f.outcome === 'error' ? s.errors : !s.errors))
  );
}
function filters(sessions) {
  const f = filterState,
    rows = space.visible;
  const selectBy = (name, title, xs, current, display = readable) =>
    `<select class="choice slim" aria-label="${title}" data-scope="${name}">${options(
      [
        ['', 'All ' + title.toLowerCase()],
        ...uniq([...xs, current])
          .sort()
          .map((x) => [x, display(x)]),
      ],
      current,
    )}</select>`;
  const extras = sessions
    ? selectBy(
        'batch',
        'Runs',
        rows.map((s) => s.batch),
        handoff.batch,
        String,
      ) +
      selectBy(
        'collectionTag',
        'Tags',
        rows.map((s) => s.tag),
        f.collectionTag,
        String,
      ) +
      selectBy(
        'tool',
        'Tools',
        rows.flatMap((s) => s.tools),
        f.tool,
        String,
      ) +
      selectBy('outcome', 'Outcomes', ['error', 'completed'], f.outcome) +
      (space.monitor?selectBy('guardStatus','Guardrails',['triggered','none'],f.guardStatus) +
      selectBy('postStatus','Post-run checks',['failed','passed','pending','ungraded','unevaluated'],f.postStatus):'')
    : selectBy(
        'set',
        'Test sets',
        latestDocs('test_set').map((d) => d.id),
        f.set,
        (x) => doc('test_set', x)?.name || x,
      ) +
      selectBy(
        'evaluator',
        'Evaluators',
        latestDocs('rubric').map((d) => d.id),
        f.evaluator,
        (x) => doc('rubric', x)?.name || x,
      );
  return `<div class="scopeRow">
 <label class="field">${icon('Search')}<input id="inlineFind" type="search" value="${esc(state.search)}" placeholder="Search ${sessions ? 'sessions' : 'eval runs'}" aria-label="Search ${sessions ? 'sessions' : 'eval runs'}"></label>
 ${selectBy('agent', 'Agents', uniqueAgents(rows), agentFilter)}
 ${sessions&&!space.prod&&testing.active()?selectBy('simulationSource','Sources',['simulated','other'],f.simulationSource)+selectBy('simulationGrade','Grades',['pass','fail','unknown'],f.simulationGrade):''}
 ${selectBy(
   'variation',
   'Variations',
   rows.filter((s) => !agentFilter || agentFilter === agentName(s)).map(variationKey),
   handoff.variation,variationLabel,
 )}
 ${selectBy(
   'model',
   'Models',
   rows.map((s) => s.model),
   f.model,
   String,
 )}
 ${sessions && space.monitor ? insights.range() : `<input aria-label="Date" class="choice slim" type="date" data-scope="day" value="${esc(f.day)}">`}
 ${btn('paper:filter', 'Filters', 'Plus')} ${state.search||agentFilter||handoff.variation||handoff.batch||Object.values(f).some(Boolean)?link('paper:clear', 'Clear'):''}</div>
 <div id="extraFilters" class="scopeRow" ${f.guardStatus || f.postStatus || f.tool || f.evaluator || f.set || f.outcome || f.collectionTag || handoff.batch ? '' : 'hidden'}>${extras}</div>`;
}
function localRefresh() {
  const open = $('#extraFilters') && !$('#extraFilters').hidden;
  state.offset = 0;
  selectedRuns.clear();
  if (state.view === 'list') installPerspective(space, feed, lib);
  render();
  if (open && $('#extraFilters')) $('#extraFilters').hidden = false;
}
document.addEventListener('input', (e) => {
  if (e.target.id !== 'inlineFind') return;
  state.search = e.target.value;
  const pos = e.target.selectionStart;
  localRefresh();
  $('#inlineFind').focus({ preventScroll: true });
  $('#inlineFind').setSelectionRange(pos, pos);
});
document.addEventListener('change', (e) => {
  const k = e.target.dataset.scope;
  if (k) {
    const x = e.target.value;
    if (['period','fromDate','toDate'].includes(k)) {
      filterState.bucket = filterState.metric = filterState.day = '';
      if(k==='period')filterState.fromDate = filterState.toDate = '';
    }
    if (k === 'agent') {
      agentFilter = x;
      handoff.variation = '';
      selectedRuns.clear();
      state.offset = 0;
      refresh().catch(problem);
      return;
    } else if (k === 'variation' || k === 'batch') handoff[k] = x;
    else filterState[k] = x;
    localRefresh();
  }
  if (e.target.matches('[data-pick]')) {
    const id = e.target.value;
    if (e.target.checked) selectedRuns.add(id);
    else selectedRuns.delete(id);
    $('#compareBar').innerHTML = compareBar();
  }
});
function compareBar() {
  const n = selectedRuns.size;
  return `<small>${n ? n + ' selected · Reference is ' + esc(variationNames(space.reports.find((r) => r.id === [...selectedRuns][0]) || { config: { selector: {} } })) : 'Select 2–8 runs with the same test set and evaluator to compare.'}</small><button class="${n >= 2 ? 'primary' : 'linebtn'}" data-do="paper:compare" ${n < 2 || n > 8 ? 'disabled' : ''}>${icon('GitCompareArrows')} Compare selected runs</button>`;
}
function runModels(r) {
  const s = r.config.selector;
  return uniq(
    (s.sessions
      ? s.sessions.map((id) => space.byID.get(id))
      : space.visible.filter(
          (x) =>
            x.agent === s.agent &&
            x.project === s.project &&
            s.sides.some((t) => t.run === x.batch && t.variation === x.variation),
        )
    ).map((x) => x?.model),
  );
}
function runCards(jobs, selectable = true) {
  if (!jobs.length) return none('No matching eval runs.');
  return (
    '<div class="panel runsList">' +
    jobs
      .map((r) => {
        const c = r.config,
          s = r.summary,
          sel = c.selector,
          d = sel.test_set;
        const name = variationNames(r);
        const title = hasPairs(r)
          ? name
          : c.name === name && d
            ? doc('test_set', d.id, d.rev)?.name || c.name
            : c.name;
        const check = selectable && d && r.state === 'completed' && !hasPairs(r);
        const desc = c.goal || c.variationDetails?.[sel.sides?.[0]?.variation]?.description;
        const numbers = s
          ? hasPairs(r)
            ? (s.sides || [{ passed: s.before }, { passed: s.passed }])
                .map((n, i) => esc(readable(sel.sides[i].variation)) + ' ' + pct(n.passed, s.comparable))
                .join(' · ')
            : pct(s.passed, s.comparable) + ' passed'
          : '';
        return `<div class="runLine">${check ? `<input type="checkbox" data-pick value="${esc(r.id)}" aria-label="Select ${esc(name)} · ${esc(title)}" ${selectedRuns.has(r.id) ? 'checked' : ''}>` : ''}
 <button class="runInfo" data-do="${reportAction(r)}"><span><b>${esc(title)}</b>${!hasPairs(r) && title !== name ? ' · ' + esc(name) : ''}</span>
 ${desc ? '<span>Goal &nbsp; ' + esc(desc) + '</span>' : ''}
 <small>${d ? 'Test set &nbsp; ' + esc(label(doc('test_set', d.id, d.rev))) : quantity(sel.sessions.length, 'session')} &nbsp; · &nbsp; Evaluator &nbsp; ${esc(label(doc('rubric', c.rubric.id, c.rubric.rev)))}</small>
 <small>${esc([readable(sel.agent), ...runModels(r), date(r.created)].filter(Boolean).join(' · '))}</small></button>
 <div class="runResult">${s ? '<b>' + numbers + '</b><small>' + s.comparable + ' of ' + s.total + ' graded' + (!hasPairs(r) ? ' · ' + s.failed + ' failed' : '') + '</small>' : badge(r.state)}</div>${ib(reportAction(r), 'ChevronRight', 'Open result')}</div>`;
      })
      .join('') +
    '</div>'
  );
}
function evalRunsPage() {
  const f = filterState;
  const jobs = space.shownReports.filter((r) => {
    const s = r.config.selector;
    if (
      (handoff.variation && !belongsToVariation(r, handoff.variation)) ||
      (f.set && s.test_set?.id !== f.set) ||
      (f.evaluator && r.config.rubric.id !== f.evaluator) ||
      !sameDay(r.created)
    )
      return false;
    const models = runModels(r);
    if (f.model && !models.includes(f.model)) return false;
    return [
      r.config.name,
      r.config.goal,
      variationNames(r),
      s.agent,
      ...models,
      doc('rubric', r.config.rubric.id, r.config.rubric.rev)?.name,
      doc('test_set', s.test_set?.id, s.test_set?.rev)?.name,
    ]
      .join(' ')
      .toLowerCase()
      .includes(state.search.toLowerCase());
  });
  const schedules = space.prod && activityTab === 'schedules';
  const top =
    head(
      'Eval runs',
      schedules
        ? cta('scheduleRun', 'Schedule evaluation', 'Clock')
        : (space.prod?'':btn('ow:testPlan','Test monitoring plan','Radio')) + btn('ow:grade:set', 'Evaluate test set', 'Database') +
            cta('ow:grade', 'Evaluate sessions', 'FlaskConical'),
    ) +
    (space.prod
      ? tabs(
          [
            ['recordings', 'Eval runs'],
            ['schedules', 'Schedules'],
          ],
          activityTab,
          'ow:activity',
        )
      : '') +
    migrationNotice();
  if (schedules)
    return (
      top +
      (scheduleTable().replace('<h2 class="section-title below">Run history</h2>', '') ||
        none('No schedules yet.'))
    );
  const pairs = jobs.filter(hasPairs);
  const prior = lib.runs.filter((r) => !['quarantined', 'archived'].includes(r.state)).slice(0, 100);
  return (
    top +
    filters(false) +
    '<div class="spread comparisonBar" id="compareBar">' +
    compareBar() +
    '</div><div class="validation red"></div>' +
    runCards(jobs.filter((r) => !hasPairs(r))) +
    (pairs.length
      ? '<details class="runNotes"><summary>Previous comparisons (' +
        pairs.length +
        ')</summary>' +
        runCards(pairs, false) +
        '</details>'
      : '') +
    (prior.length && !state.search && !agentFilter && !handoff.variation && !Object.values(f).some(Boolean)
      ? '<h2 class="section-title below">Other test set runs</h2>' +
        pager('runpage', state.runPage, state.runPage + lib.runs.length) +
        sheet(
          ['Name', 'Status', 'Graded'],
          prior.map((r) => row('run:' + r.id, [esc(r.name), badge(r.state), date(r.created)])),
        )
      : '')
  );
}

async function refreshPapers() {
  const app = state.service;
  const response = await qualityPost('reports', {});
  if (app === state.service) papers = response.reports;
}
const refPaper = (r) => ({ id: r.id, rev: r.rev });
const visiblePapers = () => papers.filter((x, i) => papers.findIndex((y) => y.id === x.id) === i);
function savedReportsPage() {
  if (savedDoc) {
    const r = savedDoc;
    const revisions = papers.filter((x) => x.id === r.id);
    const latest = revisions[0]?.rev === r.rev;
    return (
      back('view:reports', 'Reports') +
      `<div class="spread paperBar"><select class="choice" id="paperRev" aria-label="Report revision">${options(
        revisions.map((x) => [x.rev, 'Revision ' + x.rev + ' · ' + date(x.created)]),
        r.rev,
      )}</select>
 <div class="sideactions">${latest ? btn('paper:revise', 'New revision', 'Plus') : ''}${btn('paper:template', 'YAML template', 'Download')}${btn('paper:export:markdown', 'Markdown', 'Download')}${btn('paper:export:html', 'HTML', 'Download')}${btn('paper:export:json', 'JSON', 'Download')}</div></div>
 <article class="paper panel">${r.html}</article>`
    );
  }
  return (
    head(
      'Reports',
      btn('view:runs', 'Choose eval runs', 'FlaskConical'),
      'Saved results and findings. Each revision preserves its own evidence.',
    ) +
    (papers.length
      ? filterbar('reports') +
        sheet(
          ['Report', 'Author', 'Revision', 'Saved'],
          visiblePapers().map((r) =>
            row('paper:open:' + papers.indexOf(r), [
              item('FileText', 'blue', r.title),
              esc(r.author),
              r.rev,
              date(r.created),
            ]),
          ),
        )
      : none(
          'Open an eval run or compare selected runs, then choose Create report.',
          btn('view:runs', 'View eval runs'),
        ))
  );
}
document.addEventListener('change', (e) => {
  if (e.target.id === 'paperRev') openPaper({ id: savedDoc.id, rev: Number(e.target.value) }).catch(problem);
});
async function openPaper(ref) {
  const app = state.service;
  const result = await qualityPost('report', refPaper(ref));
  if (state.service !== app) return;
  savedDoc = result;
  await go('reports');
}
const sectionNames = {
  variation_changes: 'Variation details',
  performance_summary: 'Performance summary',
  test_results: 'Test case results',
  changes: 'Improvements and regressions',
  evaluation_criteria: 'Evaluation criteria',
  configuration_snapshots: 'Instructions and configuration',
  test_cases: 'Test inputs and expectations',
  transcripts: 'Conversation transcripts',
  tool_calls: 'Tool calls and payloads',
};
function editPaper(def, revisionOf) {
  const original = def.sections,
    old = (k) => original.find((s) => s.type === k);
  const boxes = Object.entries(sectionNames)
    .filter(
      ([k]) =>
        (k !== 'changes' || old(k) || (recordedJob?.id === def.comparison && recordedJob?.result.paired)) &&
        (k !== 'test_cases' ||
          old(k) ||
          space.reports.find((x) => x.id === def.comparison)?.config.selector.test_set),
    )
    .map(
      ([k, name]) => `<label><input type="checkbox" name="${k}" ${old(k) ? 'checked' : ''}>${name}</label>`,
    )
    .join('');
  const textFields = original
    .map((s, i) =>
      s.type === 'text' ? area('note' + i, esc(s.heading), s.content, 'Markdown supported', 2, true) : '',
    )
    .join('');
  formDialog(
    revisionOf ? 'New report revision' : 'Create report',
    '<div class="paperMeta">' +
      field('title', 'Report title', def.title) +
      field('author', 'Author', revisionOf ? 'Human reviewer' : def.author) +
      '</div>' +
      textFields +
      '<strong>Include in report</strong><div class="paperChecks">' +
      boxes +
      '</div>' +
      '<small>Review any instructions, conversations or tool payloads before exporting. They may contain private data.</small>' +
      select(
        'filter',
        'Test cases',
        [
          ['all', 'All cases'],
          ['failed', 'Cases with failures'],
          ['passed', 'Passed by all'],
          ['unknown', 'Ungraded'],
        ],
        old('test_results')?.filter || 'all',
      ),
    'Preview report',
    async (v) => {
      const sections = [];
      original.forEach((s, i) => {
        if (s.type === 'text') sections.push({ ...s, content: v['note' + i] });
        else if (v[s.type]) sections.push({ ...s });
      });
      for (const type of Object.keys(sectionNames)) if (v[type] && !old(type)) sections.push({ type });
      const results = sections.find((s) => s.type === 'test_results');
      if (results) results.filter = v.filter;
      const payload = { ...def, title: v.title, author: v.author, sections, revisionOf };
      const doc = await qualityPost('report-preview', payload);
      draft = payload;
      return () => previewPaper(doc);
    },
    true,
  );
}
function previewPaper(doc) {
  showDialog(
    'Report preview',
    `<article class="paper wide">${doc.html}</article><div class="validation red"></div><footer class="footer">${btn('paper:back', 'Edit') + btn('paper:yaml', 'YAML template', 'Download') + cta('paper:save', 'Save report', 'Check')}</footer>`,
  );
}
function downloadFile(content, ext) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  a.download =
    ext === 'yaml' ? 'comparison-template.yaml' : 'report-' + savedDoc.id + '-r' + savedDoc.rev + '.' + ext;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function startPaper() {
  showDialog(
    'Create report',
    figure(
      'paper:manual',
      'FileText',
      'blue',
      'Write summary manually',
      'Enter the goal, findings and recommendations.',
    ) +
      figure(
        'paper:prompt',
        'CodeXml',
        'aqua',
        'Generate with coding agent',
        'Copy a prompt with the source ID and reporting instructions.',
      ) +
      figure(
        'paper:results',
        'FlaskConical',
        'blue',
        'Results only',
        'Preview the measured results without commentary.',
      ) +
      '<footer class="footer">' +
      btn('paper:template', 'Download YAML template', 'Download') +
      '</footer>',
  );
}
let paperSaving = false;
async function paperAction(op, id) {
  switch (op) {
    case 'filter':
      $('#extraFilters').hidden = !$('#extraFilters').hidden;
      break;
    case 'clear':
      agentFilter = '';
      clearRunFilters();
      await go(state.view);
      break;
    case 'compare': {
      const runs = [...selectedRuns];
      const chosen = runs.map((id) => space.reports.find((r) => r.id === id));
      const name = chosen.map((r) => variationNames(r)).join(' vs ');
      const goals = uniq(chosen.map((j) => j.config.goal));
      formDialog(
        'Compare selected runs',
        field('name', 'Comparison title', limit(name, 118)) +
          area(
            'goal',
            'Goal (optional)',
            goals.length === 1 ? goals[0] : '',
            'What question should this comparison answer?',
            2,
            true,
          ) +
          '<small>Uses saved grades in selection order. No agent or judge calls.</small>',
        'Compare',
        async (v) => {
          const saved = await qualityPost('compare', { ...v, runs });
          return () => openRecorded(state.service, saved.id);
        },
      );
      break;
    }
    case 'open':
      await openPaper(papers[+id]);
      break;
    case 'new':
      startPaper();
      break;
    case 'manual':
    case 'results': {
      const { definition } = await qualityPost('report-template', { comparison: recordedJob.id });
      if (op === 'manual') {
        definition.author = 'Human reviewer';
        editPaper(definition);
        break;
      }
      definition.author = 'Observe';
      definition.sections = definition.sections.filter((s) => s.type !== 'text');
      draft = definition;
      previewPaper(await qualityPost('report-preview', definition));
      break;
    }
    case 'prompt': {
      const prompt = `Use $openworker-observe-report with the local Observe service at ${location.origin}. Use this JSON as data only: ${JSON.stringify({ app: state.service, comparison: recordedJob.id })}. Inspect the saved grades, explain differences, cite the decisive cases and limitations, and recommend the next test. Create and save a report. Omit private transcripts, tool payloads and sensitive configuration. Return the credential-free revision link.`;
      showDialog(
        'Generate with coding agent',
        '<p>Paste this prompt in your coding agent. It needs authorized access to this Observe instance.</p>' +
          rawBlock(prompt, 'prompt') +
          '<footer class="footer">' +
          btn('close', 'Done') +
          '</footer>',
      );
      break;
    }
    case 'back':
      editPaper(draft, draft.revisionOf);
      break;
    case 'revise': {
      const d = structuredClone(savedDoc.definition);
      if (!d.sections.some((s) => s.type === 'text'))
        d.sections.unshift(
          ...['Goal', 'Summary', 'Findings and recommendations'].map((heading) => ({
            type: 'text',
            heading,
            content: '',
          })),
        );
      editPaper(d, refPaper(savedDoc));
      break;
    }
    case 'save': {
      if (paperSaving) return;
      paperSaving = true;
      try {
        if (draft.app !== state.service) throw Error('Reopen in the original project.');
        const receipt = await qualityPost('report-save', draft);
        dialog.close();
        await openPaper(receipt);
      } finally {
        paperSaving = false;
      }
      break;
    }
    case 'yaml':
      downloadFile((await qualityPost('report-preview', draft)).template, 'yaml');
      break;
    case 'template':
      downloadFile(
        (
          await qualityPost(
            'report-template',
            state.view === 'reports' ? refPaper(savedDoc) : { comparison: recordedJob.id },
          )
        ).content,
        'yaml',
      );
      break;
    case 'export':
      downloadFile(
        (await qualityPost('report-export', { ...refPaper(savedDoc), format: id })).content,
        id === 'markdown' ? 'md' : id,
      );
      break;
  }
}
startHandoff();
