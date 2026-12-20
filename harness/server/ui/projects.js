// Project-level navigation composes the existing agent, trace and quality pages.
const hub = (() => {
  Object.assign(titles, {
    settings: 'Project settings',
    sources: 'Data sources',
    variations: 'Variations',
    inspectSource: 'Temporary inspection',
  });
  let info,
    all = false,
    fly = null,
    temporary = null,
    importSpec,
    exportSpec;
  const oldAct = act,
    oldRefresh = refresh,
    oldRender = render;
  let sessionRows = [],
    loading = 0;
  const projectList = () => [...new Set(workspace.agents.map((a) => a.project || ''))];
  const group = () => agentNow().project || '';
  const reg = (key = group()) => info.items.find((p) => p.id === key);
  const label = (key) => reg(key)?.name || key || 'Local workspace';
  const visible = (a) => (a.project || '') === group() && (all || a === agentNow() || !group());
  const agents = () => workspace.agents.filter(visible);
  const index = (a) => workspace.agents.indexOf(a);
  const scoped = () => !!group() && all;
  const first = () => info.items.find((x) => x.active)?.id;
  async function load() {
    info = await request('projects');
  }
  function init() {
    all = !!reg() && sessionStorage.getItem('ow-scope') !== agentNow().id;
  }
  function selectOne() {
    all = false;
    sessionStorage.setItem('ow-scope', agentNow().id || '');
  }
  function shut() {
    fly?.remove();
    fly = null;
  }
  function header() {
    const choose = (id, text, sym = '') =>
      btn('hub:' + id, `<span>${esc(text)}</span>${icon('ChevronDown')}`, sym, 'crumb-btn');
    return (
      choose('projects', label(group()), 'FolderOpen') +
      '<span class="slash">/</span>' +
      choose(
        'agents',
        externalService() && !connected().some((s) => s.app === state.service)
          ? state.service
          : scoped()
            ? 'All agents'
            : agentNow().name,
      )
    );
  }
  function menu(projects, el) {
    if (fly) {
      shut();
      return;
    }
    fly = document.createElement('div');
    fly.className = 'fly panel';
    const entry = (id, title, desc, selected, sym) =>
      button(
        'hub:' + id,
        `${icon(sym, selected ? 'blue' : 'muted')}<span>${esc(title)}<small>${esc(desc)}</small></span>${selected ? icon('Check', 'blue') : ''}`,
        'hub-choice',
      );
    fly.innerHTML =
      '<small>' +
      (projects ? 'Projects' : 'Filter by agent') +
      '</small>' +
      (projects
        ? projectList()
            .map((k) => {
              const set = workspace.agents.filter((a) => (a.project || '') === k);
              return entry(
                'project:' + index(set[0]),
                label(k),
                quantity(set.length, 'agent') + (k ? ' · ' + k : ''),
                group() === k,
                'FolderOpen',
              );
            })
            .join('') +
          btn('hub:open', 'Open project', 'Plus', 'hub-choice') +
          btn('view:settings', 'Project settings', 'Settings', 'hub-choice')
        : (group() ? entry('all', 'All agents', label(group()), all, 'Layers') : '') +
          workspace.agents
            .map((a, i) =>
              (a.project || '') === group()
                ? entry('one:' + i, a.name, a.id || 'Draft', !scoped() && agentNow() === a, 'Bot')
                : '',
            )
            .join('') +
          btn('view:agents', 'View agents', 'Bot', 'hub-choice'));
    document.body.append(fly);
    fly.style.left = Math.max(6, Math.min(innerWidth - 275, el.getBoundingClientRect().left)) + 'px';
  }
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.fly,.crumb-btn')) shut();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') shut();
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open && dialog.classList.contains('hub-dialog')) {
      dialog.classList.remove('hub-dialog');
      dialog.replaceChildren();
    }
  });
  function modal(title, html) {
    dialog.classList.add('hub-dialog');
    showDialog(esc(title), `<div class="stack">${html}<div class="red validation"></div></div>`);
    dialog.scrollTop = 0;
  }
  function form(title, content, save, fn) {
    dialog.classList.add('hub-dialog');
    const f = formDialog(esc(title), content, save, fn, true);
    dialog.scrollTop = 0;
    return f;
  }
  const download = (file, str) => {
    const u = URL.createObjectURL(new Blob([str], { type: 'application/json' }));
    const l = document.createElement('a');
    l.href = u;
    l.download = file;
    l.click();
    setTimeout(() => URL.revokeObjectURL(u), 1500);
  };
  const block = (title, content, extra = '') =>
    `<section class="panel">${cardHead(title, extra)}${content}</section>`;
  const line = (name, value) => `<div class="kv"><small>${name}</small><span>${value}</span></div>`;
  const hint = (t, control = '', sym = 'Info') =>
    `<div class="hub-tip">${icon(sym)}<span class="fill">${t}</span>${control}</div>`;
  const actions = (buttons) => `<footer class="footer">${buttons}</footer>`;
  const record = (action, name, desc, status, sym) =>
    btn(
      action,
      `<span class="fill">${esc(name)}<small>${esc(desc)}</small></span>${status}${icon('ChevronRight', 'muted')}`,
      sym,
      'hub-record',
    );
  const config = (v) => ({
    model: v.model,
    prompt: v.prompt,
    ...Object.fromEntries(Object.entries(names).map(([key, list]) => [key, v[key].map((i) => list[i])])),
  });
  const changes = () =>
    agents().flatMap((a) => a.variants.filter((v) => v.conflict || v.duplicate).map((v) => ({ a, v })));
  const findPin = (p) => workspace.agents.flatMap((a) => a.variants).find((v) => v.pin === p);
  const identity = (a, v) => index(a) + ':' + a.variants.indexOf(v);
  const statsFor = (a) => info.summary[a.id] || { sessions: 0, evals: [] };
  const evaluations = () =>
    agents()
      .flatMap((a) => statsFor(a).evals.map((e) => ({ ...e, a })))
      .sort((a, b) => (b.last?.at || 0) - (a.last?.at || 0));
  const status = (e) => {
    const g = e.last?.grade;
    return !g
      ? flag('Not run', 'muted')
      : g.unknown
        ? flag('Incomplete', 'amber')
        : flag(
            Math.round((g.passed * 1000) / g.total) / 10 + '%',
            g.passed * 100 >= g.total * e.target ? 'green' : 'red',
            'Target',
          );
  };
  const connected = () => info.sources.filter((s) => agents().some((a) => a.id === s.family));
  const bindings = () =>
    info.bindings.filter(
      (v) =>
        v.project === group() &&
        (!v.agent || agents().some((a) => a.id === v.project + '--' + v.agent)) &&
        !connected().some((s) => s.path === v.path && s.family === v.project + '--' + v.agent),
    );
  const sources = () =>
    connected().concat(
      bindings().map((v) => ({
        ...v,
        kind: v.type,
        family: v.agent ? v.project + '--' + v.agent : '',
        pending: true,
      })),
    );
  const sourceName = (s) => (s.kind === 'otlp' ? s.path : s.path.split('/').pop());
  const sourceState = (s) =>
    s.pending
      ? flag('Review', 'blue')
      : s.issue
        ? flag('Unavailable', 'amber')
        : s.watch
          ? flag('Watching', 'green')
          : s.kind === 'otlp'
            ? flag('Linked', 'green')
            : flag('Imported', 'aqua');
  const sourceAgent = (s) => agents().find((a) => a.id === s.family);
  function overview() {
    const p = reg(),
      n = changes().length + (p?.changed ? 1 : 0);
    return (
      head(
        scoped() ? label(group()) : agentNow().name,
        btn('hub:sync', n ? `Review changes (${n})` : 'Check for changes', 'RefreshCw') +
          cta('hub:add', 'Add source'),
        `<span class="loc">${icon('Laptop')} Development · ${esc(p?.path || group())} ${link('view:settings', 'Project settings', 'Settings2')}</span>`,
      ) +
      (p?.error ? hint(esc(p.error), link('hub:open', 'Relink')) : '') +
      `<div class="spread cap"><h2>Agents <small>${agents().length}</small></h2>${link('hub:create', 'Create variation', 'GitBranch')}</div>` +
      sheet(
        ['Agent', 'Variations', 'Sessions', 'Evaluations', ''],
        agents().map((a) => {
          const i = index(a),
            local = a.variants.filter((v) => !v.managed).length;
          return row('dev:open:' + i, [
            item('Bot', 'blue', a.name, limit(a.variants[0].description || a.id, 78)),
            link('hub:variations:' + i, quantity(a.variants.length, 'variation')) +
              (local ? `<span class="sub">${local} local</span>` : ''),
            link(
              'hub:list:' + i,
              String(
                statsFor(a).sessions +
                  connected()
                    .filter((s) => s.family === a.id && s.kind !== 'dataset')
                    .reduce((n, s) => n + s.count, 0),
              ),
            ),
            link('hub:runs:' + i, String(statsFor(a).evals.length)),
            icon('ChevronRight'),
          ]);
        }),
      ) +
      `<div class="twos">${block(
        'Data sources',
        sources()
          .slice(0, 5)
          .map((s, i) =>
            record(
              'hub:source:' + i,
              sourceName(s),
              (sourceAgent(s)?.name || 'Choose agent') + ' · ' + kindName(s.kind),
              sourceState(s),
              s.kind === 'dataset' ? 'Database' : s.kind === 'otlp' ? 'Radio' : 'HardDrive',
            ),
          )
          .join('') ||
          none('Server sessions are recorded automatically.', link('hub:add', 'Connect external data')),
        link('view:sources', 'View all', 'ArrowRight'),
      )}
 ${block(
   'Recent evaluations',
   evaluations()
     .filter((e) => e.last)
     .slice(0, 5)
     .map((e) =>
       record(
         'hub:ev:' + index(e.a) + ':' + e.id,
         e.name,
         e.a.name + ' · ' + e.variation,
         status(e),
         'FlaskConical',
       ),
     )
     .join('') || none('No completed runs yet.', link('view:runs', 'View evaluations')),
   link('view:runs', 'View all', 'ArrowRight'),
 )}</div>`
    );
  }
  const settingsTabs = () =>
    tabs(
      [
        ['settings', 'General', 'Settings'],
        ['sources', 'Data sources', 'Cable'],
      ],
      state.view,
      'view',
    );
  function settings() {
    const p = reg();
    return (
      head('Project settings', btn('hub:open', 'Open project', 'FolderOpen'), esc(label(group()))) +
      settingsTabs() +
      info.warnings.map((w) => hint(esc(w))).join('') +
      info.unlinked.map((path, i) => hint(esc(path), link('hub:link:' + i, 'Review project'))).join('') +
      `<div class="twos">${block('Project files', `<div class="pad">${line('Project', esc(label(group())))}${line('ID', esc(group() || 'Local'))}${line('Location', esc(p?.path || 'No project directory linked'))}${p ? line('Status', esc(p.error || (p.changed ? 'Source changed' : 'Synchronized · ' + date(p.synced)))) : ''}</div>`, p?.manifest ? link('hub:manifest', 'View manifest', 'FileCode') : '')}
 ${block('Observe state', `<div class="pad">${line('Location', `<code>${esc(info.state)}</code>`)}${line('Stored here', 'Private drafts, recordings, grades, schedules and reviews')}${line('Read access', esc(info.allowed.join(', ') || 'Configured sources only'))}</div>`, link('hub:bindings', 'View bindings', 'Braces'))}</div>
 <div class="spread cap"><h2>Registered projects</h2>${btn('hub:sync', 'Check for changes', 'RefreshCw')}</div>` +
      sheet(
        ['Project', 'Location', 'Agents', ''],
        projectList().map((id) => {
          const list = workspace.agents.filter((a) => (a.project || '') === id);
          return row('hub:project:' + index(list[0]), [
            item('FolderOpen', 'blue', label(id)),
            esc(reg(id)?.path || 'Local catalog'),
            list.length,
            id === group()
              ? flag('Current', 'green')
              : link('hub:project:' + index(list[0]), 'Switch', 'ArrowRight'),
          ]);
        }),
      )
    );
  }
  async function reload(family = agentNow().id, variation = chosen().name) {
    const data = await request('workspace');
    install(data, family, variation);
    persist();
    await load();
  }
  async function focus(a, page, aggregate = false, v = null) {
    if (busy) throw Error('Wait for the current turn to finish.');
    if (chosen()?.dirty && !confirm('Discard unsaved changes and switch?')) return false;
    if (chosen()?.dirty) await reload(a.id, v?.name);
    const i = workspace.agents.findIndex((t) => t.id === a.id);
    workspace.focus = i;
    workspace.selected = v ? agentNow().variants.findIndex((t) => t.pin === v.pin) : agentNow().active;
    workspace.tab = 0;
    state.service = a.service || 'draft';
    all = aggregate && !!a.project;
    sessionStorage.setItem('ow-scope', all ? 'all' : a.id || '');
    persist();
    await oldAct('hubReset');
    await go(page, { review: null, queue: 'Open' });
    return true;
  }
  function changesPanel(list) {
    return list
      .map(
        (c) =>
          `<div class="pad"><b>${esc(c.kind === 'agent' ? c.variation : c.id)}</b> ${flag(c.changed ? 'Changed' : 'Unchanged', c.changed ? 'amber' : 'muted')}<div class="sub">${esc(c.family || c.app)} · ${esc(c.pin)} · ${esc((c.fields || c.tools || []).join(', '))}</div>${c.diff ? `<details><summary>Review settings</summary>${rawBlock(c.diff)}</details>` : ''}</div>`,
      )
      .join('');
  }
  async function reviewProject(path) {
    const r = await request('projects', {}, { action: 'plan', path });
    form(
      'Review project',
      hint(esc(r.name) + ' · ' + esc(r.path)) +
        (r.relink
          ? `<label class="checkline"><input type="checkbox" name="relink" required>Relink the history of ${esc(r.old)} to this checkout</label>`
          : '') +
        `<div class="panel hub-details">${changesPanel(r.changes)}</div><small>Apply local definitions and data. Schedules stay off unless you enable them. Existing schedules keep their pins.</small>`,
      r.relink ? 'Relink and apply' : 'Apply changes',
      async (x) => {
        await request('projects', {}, { action: 'apply', path, plan: r.plan, relink: !!x.relink });
        return async () => {
          await reload();
          const a = workspace.agents.find((t) => t.project === r.project);
          await focus(a, 'overview', true);
          notify('Project synchronized');
        };
      },
    );
  }
  function openProject() {
    form(
      'Open project',
      field('path', 'Directory containing project.json', info.allowed[0] || '') +
        `<small>Choose a registered location or start the server with --allow-dir DIR. Use --workspace FILE to register multiple projects.</small>`,
      'Review project',
      async (x) => {
        await reviewProject(x.path);
      },
    );
  }
  function sync() {
    const p = reg();
    modal(
      'Review changes',
      (p?.changed
        ? record('hub:plan', p.name, 'Source files changed', flag('Review', 'blue'), 'FolderOpen')
        : '') +
        changes()
          .map(({ a, v }) =>
            record(
              'hub:resolve:' + identity(a, v),
              v.name,
              v.conflict
                ? 'Modified here and in the project'
                : 'Same settings as ' + findPin(v.duplicate)?.name,
              flag(esc(a.name), 'muted'),
              'Fingerprint',
            ),
          )
          .join('') +
        (!p?.changed && !changes().length ? hint(esc(p?.error || 'No pending changes.')) : '') +
        actions(btn('close', 'Done')),
    );
  }
  function variations(list) {
    return list
      .map(
        (a) =>
          `<div class="spread cap"><h2>${esc(a.name)}</h2><div class="hub-actions">${a.variants.length > 1 ? link('hub:goto:' + index(a) + ':comparisons', 'Compare', 'GitCompareArrows') : ''}${btn('hub:create:' + index(a), 'Create variation', 'Plus')}</div></div>` +
          sheet(
            ['Variation', 'Source', 'Model', 'Last evaluation', ''],
            a.variants.map((v) => {
              const k = identity(a, v),
                r = statsFor(a).latest?.[v.pin];
              return row('hub:edit:' + k, [
                item(
                  'GitBranch',
                  'blue',
                  v.name,
                  v.baseName ? 'Based on ' + v.baseName : limit(v.description, 70),
                ),
                flag(
                  v.managed ? 'Project' : v.modified ? 'Modified' : 'Draft',
                  v.managed ? 'muted' : 'blue',
                ) +
                  (v.duplicate || v.conflict
                    ? `<span class="sub amber">${v.conflict ? 'Conflict' : 'Matching settings'}</span>`
                    : ''),
                esc(v.model),
                r ? `${r.passed} / ${r.total} passed<span class="sub">${esc(r.name)}</span>` : '—',
                v.managed
                  ? btn('hub:modify:' + k, 'Edit locally', 'Pencil')
                  : v.duplicate || v.conflict
                    ? btn('hub:resolve:' + k, 'Review', 'Fingerprint')
                    : btn('hub:export:' + k, 'Export', 'ArrowUpRight'),
              ]);
            }),
          ),
      )
      .join('');
  }
  function create(a, v, modify) {
    const data = config(v);
    const choices = (k) =>
      `<div><b>${{ rules: 'Guardrails', skills: 'Skills', tools: 'Tools' }[k]}</b><div class="tickset">${names[k].map((n, i) => `<label class="checkline"><input type="checkbox" name="${k}${i}" ${data[k].includes(n) ? 'checked' : ''}>${esc(n)}</label>`).join('')}</div></div>`;
    const f = form(
      'Create variation',
      hint('Private to Observe until you review and export the change.') +
        select(
          'base',
          'Start from',
          a.variants.flatMap((t, i) => (modify && !t.managed ? [] : [[i, t.name]])),
          a.variants.indexOf(v),
        ) +
        `<div class="halves">${field('variation', 'Variation name', modify ? v.name + ' (edit)' : '')}${select('model', 'Model', workspace.models, v.model)}</div>` +
        field('description', 'What are you testing?', v.description) +
        area('prompt', 'System instructions', v.prompt, '', 6) +
        choices('tools') +
        choices('rules') +
        choices('skills'),
      'Save draft',
      async (x) => {
        const cfg = {
          variation: x.variation.trim(),
          prompt: x.prompt,
          model: x.model,
          title: a.name,
          description: x.description,
        };
        for (const k in names) cfg[k] = names[k].filter((_, i) => x[k + i]);
        await post('variations', { action: 'create', pin: v.pin, config: cfg, modify });
        return async () => {
          await reload(a.id, cfg.variation);
          selectOne();
          workspace.tab = 1;
          await go('edit');
          notify('Draft saved locally');
        };
      },
    );
    f.elements.base.onchange = () => create(a, a.variants[+f.elements.base.value], modify);
  }
  function diff(a, b) {
    return (
      Object.keys(b)
        .filter((k) => JSON.stringify(a?.[k]) !== JSON.stringify(b[k]))
        .map(
          (k) =>
            `<div class="hub-change"><b>${esc(k)}</b><div class="minus">− ${esc(JSON.stringify(a?.[k] ?? ''))}</div><div class="plus">+ ${esc(JSON.stringify(b[k]))}</div></div>`,
        )
        .join('') || hint('Effective settings match.', '', 'Fingerprint')
    );
  }
  function resolveDraft(a, v) {
    const other = findPin(v.conflict || v.duplicate);
    modal(
      v.conflict ? 'Resolve conflicting edits' : 'Matching configuration',
      `<div class="wide stack">${line('Project', esc(other.name))}${line('Local draft', esc(v.name))}${diff(config(other), config(v))}<small>${v.conflict ? 'Keep separate saves these edits as a draft. Use project archives the local edits.' : 'Consolidating archives the separate draft.'} Earlier runs and pinned revisions stay in history.</small>${actions(btn('close', 'Cancel') + btn('hub:keep:' + identity(a, v), v.conflict ? 'Keep separate' : 'Keep both') + cta('hub:merge:' + identity(a, v), v.conflict ? 'Use project' : 'Consolidate', 'Check'))}</div>`,
    );
  }
  function exportForm(a, v) {
    if (v.conflict) return resolveDraft(a, v);
    const parent = a.variants.find((x) => x.pin === v.basePin);
    const base = v.modified && parent?.resource && parent.resource !== 'original' ? parent : null;
    form(
      'Export variation',
      field('id', 'New variation ID', slug(v).slice(0, 40)) +
        (base
          ? `<label class="checkline"><input name="replace" type="checkbox">Update ${esc(base.name)} instead of creating a file</label>`
          : '') +
        `<label class="checkline"><input type="checkbox" checked name="cleanup">Archive the draft after verification</label><small>Writes only after a separate review. An unchecked draft is kept as a local copy.</small>`,
      'Review changes',
      async (x) => {
        const spec = {
          action: 'preview',
          id: x.replace ? base.resource : x.id,
          pin: v.pin,
          cleanup: !!x.cleanup,
        };
        const result = await post('variations', spec);
        return () => {
          exportSpec = result;
          const f = form(
            'Review export',
            hint(esc(reg()?.path || group()) + ' · ' + esc(result.path)) +
              `<div class="hub-details">${diff(parent ? config(parent) : null, config(v))}<details><summary>Review file contents</summary>${result.before ? rawBlock(JSON.parse(result.before), 'Previous variation') : ''}${rawBlock(JSON.parse(result.after))}${result.manifest ? rawBlock(JSON.parse(result.manifest), 'project.json') : ''}</details></div>` +
              `<small>${result.manifest ? 'Add a file and update project.json.' : 'Replace the selected variation.'} No Git operations. ${spec.cleanup ? 'Archive the draft after verification.' : 'Keep a local copy.'}</small>` +
              btn('hub:download', 'Download JSON', 'ArrowDownToLine'),
            'Confirm export',
            async () => {
              await post('variations', { ...spec, action: 'export', plan: result.plan });
              return async () => {
                await reload(a.id, JSON.parse(result.after).name);
                await go('variations');
                notify('Export verified');
              };
            },
          );
          return f;
        };
      },
    );
  }

  const kinds = [
    ['openworker', 'OpenWorker recording'],
    ['jsonl', 'Session JSONL'],
    ['dataset', 'Test set JSONL'],
    ['otlp', 'OTLP service'],
  ];
  const kindName = (k) => kinds.find((t) => t[0] === k)?.[1] || k;
  function sourcePage() {
    return (
      head(
        'Data sources',
        cta('hub:add', 'Add source'),
        'Session recordings and datasets linked to ' + esc(scoped() ? label(group()) : agentNow().name) + '.',
      ) +
      settingsTabs() +
      (temporary
        ? hint('An inspection is open in memory.', link('hub:inspect', 'View temporary data'))
        : '') +
      `<div class="cap spread"><h2>Connected and configured sources</h2>${link('hub:bindings', 'View bindings', 'FileCode')}</div>` +
      sheet(
        ['Source', 'Agent', 'Status', 'Records', 'Last sync', ''],
        sources().map((s, i) =>
          row('hub:source:' + i, [
            item('Cable', 'blue', sourceName(s), kindName(s.kind)),
            esc(sourceAgent(s)?.name || 'Choose agent'),
            sourceState(s),
            s.count ?? '—',
            s.at ? date(s.at) : '—',
            icon('ChevronRight', 'muted'),
          ]),
        ),
        'No external sources configured.',
      ) +
      `<div class="twos">${block('Storage', `<div class="pad">${line('Observe state', `<code>${esc(info.state)}</code>`)}${line('Read access', 'Source files stay unchanged.')}</div>`)}${block('Import a recording', `<div class="pad">Preview an OpenWorker recording or JSONL file. Use a folder registered in your workspace or granted with <code>--allow-dir</code>.<br>${link('hub:add', 'Preview an import', 'ArrowRight')}</div>`)}</div>`
    );
  }
  function sourceDialog(i) {
    const s = sources()[i];
    modal(
      sourceName(s),
      line('Agent', esc(sourceAgent(s)?.name || 'Choose an agent')) +
        line('Source', esc(kindName(s.kind))) +
        line('Status', sourceState(s)) +
        line('Read from', `<code>${esc(s.path)}</code>`) +
        (s.issue ? hint(esc(s.issue)) : '') +
        (s.pending
          ? 'Review the configuration before importing any records.'
          : line('Available', quantity(s.count, s.kind === 'dataset' ? 'case' : 'session'))) +
        actions(
          btn('hub:configure:' + i, s.pending ? 'Review source' : 'Sync or relink', 'RefreshCw') +
            (s.pending
              ? ''
              : cta(
                  'hub:records:' + i,
                  s.kind === 'dataset' ? 'View test set' : 'View sessions',
                  'ArrowRight',
                )),
        ),
    );
  }
  const steps = (n) =>
    `<div class="source-steps"><span class="blue">1 Configure</span>${icon('ChevronRight')}<span class="${n > 1 ? 'blue' : ''}">2 Preview</span>${icon('ChevronRight')}<span>3 Finish</span></div>`;
  function configure(x = {}) {
    const a = sourceAgent(x) || agents()[0],
      k = x.kind || 'openworker',
      live = k === 'otlp',
      mode = live ? 'persist' : x.mode || 'persist';
    const radio = (key, name, desc) =>
      `<label class="opt"><input name="mode" type="radio" value="${key}" ${mode === key ? 'checked' : ''}><span>${name}<small>${esc(desc)}</small></span></label>`;
    const f = form(
      'Add data source',
      steps(1) +
        `<div class="halves">${select('kind', 'Importer', x.id ? [[k, kindName(k)]] : kinds, k)}${select(
          'family',
          'Associate with agent',
          (x.id ? [a] : agents()).filter((t) => !t.draft).map((t) => [t.id, t.name]),
          a.id,
        )}</div>` +
        field(
          'path',
          live ? 'OTLP service name' : 'File or directory',
          x.path || '',
          live ? 'service.name' : info.allowed[0] || 'Path from workspace.json',
        ) +
        (live
          ? '<small>Link traces received on /v1/traces. Configure the exporter separately. The server’s ingestion and capture settings apply.</small>'
          : `<small>${k === 'openworker' ? 'Use a .sqlite recording or directory of SDK recordings.' : 'Use a .jsonl file or directory.'} ${esc(info.allowed.length ? 'Allowed roots · ' + info.allowed.join(', ') : 'Only configured paths are authorized. Grant another folder at startup with --allow-dir DIR.')}</small>
 <div><b>Destination</b><div class="choices">${radio('persist', 'Import into Observe', info.state + ' · retained after restart')}${radio('memory', 'Temporary inspection', 'Cleared on refresh or when you end the inspection')}${radio('download', 'Convert and export', 'Download normalized JSONL without saving in Observe')}</div></div>
 ${mode === 'persist' ? `<label class="checkline"><input name="watch" type="checkbox" ${x.watch ? 'checked' : ''}>Watch for new records every 30 seconds</label>` : ''}
 ${mode === 'download' ? field('filename', 'Download filename', x.filename || 'observe-export.jsonl') : ''}
 <label class="checkline"><input name="redact" type="checkbox" ${x.redact !== false ? 'checked' : ''}>Mask common card numbers, SSNs, emails and secrets</label>`),
      'Preview import',
      async (data) => {
        const spec = { ...data, id: x.id, redact: live || !!data.redact, watch: !!data.watch, mode };
        if (spec.filename && !/^[a-z0-9_.-]+\.jsonl$/i.test(spec.filename))
          throw Error('Use a plain .jsonl filename.');
        const p = await post('sources', { ...spec, action: 'preview' });
        return () => preview(spec, p);
      },
    );
    f.onchange = (ev) => {
      const d = Object.fromEntries(new FormData(f));
      if (ev.target.name === 'kind') configure({ kind: d.kind, family: d.family });
      if (ev.target.name === 'mode') configure({ ...x, ...d, watch: !!d.watch, redact: !!d.redact });
    };
  }
  function preview(x, p) {
    importSpec = x;
    const live = x.kind === 'otlp',
      memory = x.mode === 'memory',
      exporting = x.mode === 'download';
    const label = live
      ? 'Connect source'
      : memory
        ? 'Inspect temporarily'
        : exporting
          ? 'Download JSONL'
          : `Import ${p.new + p.changed} ${x.kind === 'dataset' ? 'cases' : 'sessions'}`;
    const s = p.sample,
      ts = s?.steps || [],
      t = ts.find((step) => step.input);
    const f = form(
      'Preview import',
      steps(2) +
        line('Source', esc(x.path)) +
        line('Destination', esc(memory ? 'Memory only' : exporting ? x.filename : info.state)) +
        (live
          ? hint('This link is read-only. It does not register a runnable agent.')
          : `<div class="numbers">${[
              ['Found', p.found],
              ['New', p.new],
              ['Updated', p.changed],
              ['Duplicates', p.duplicates],
              ['Skipped', p.invalid],
            ]
              .map(([l, n]) => `<div><small>${l}</small><strong>${n}</strong></div>`)
              .join('')}</div>
 ${
   s
     ? `<div class="pad panel"><b>Sample ${s.steps ? 'session' : 'case'}</b><p>${esc(limit(String(t?.input || s.input || s.id), 210))}</p>
 ${s.steps ? `<div class="row">${flag(ts.some((v) => v.input || v.output) ? 'Transcript' : 'Metadata only', 'muted')}${flag(ts.some((v) => v.tool) ? 'Tool calls' : 'No tool evidence', 'muted')}${flag(ts.some((v) => v.usage?.input != null) ? 'Token usage' : 'Usage unavailable', 'muted')}</div>` : ''}
 <details><summary>Preview normalized JSON</summary>${rawBlock(s)}</details></div>`
     : none('No valid records.')
 }
 <small>${x.redact ? 'Pattern masking enabled. Check the sample before sharing.' : 'No redaction. Check for sensitive data.'} ${x.kind === 'dataset' ? 'Fix invalid cases before saving the dataset.' : 'Only captured evidence can be graded. Missing evidence is unknown.'}</small>`) +
        btn('hub:configureBack', 'Back', 'ArrowLeft'),
      label,
      async () => {
        const r = await post('sources', {
          ...x,
          stamp: p.stamp,
          action: memory ? 'inspect' : exporting ? 'convert' : 'commit',
        });
        return async () => {
          if (exporting) {
            download(x.filename, r.items.map((t) => JSON.stringify(t)).join('\n') + '\n');
            return notify('Download prepared');
          }
          if (memory) {
            temporary = { ...x, items: r.items };
            return go('inspectSource');
          }
          await load();
          await go('sources');
          const idx = sources().findIndex((t) => t.id === r.id);
          modal(
            live ? 'Source connected' : 'Import complete',
            hint('Saved in ' + esc(info.state), '', 'CircleCheck') +
              actions(
                btn('close', 'Done') +
                  cta(
                    'hub:records:' + idx,
                    x.kind === 'dataset' ? 'View test set' : 'View sessions',
                    'ArrowRight',
                  ),
              ),
          );
        };
      },
    );
    if (!live && (!s || (!memory && !exporting && x.kind === 'dataset' && p.invalid)))
      f.querySelector('[type=submit]').disabled = true;
  }
  function tempPage() {
    if (!temporary) return none('Temporary inspection ended.', btn('view:sources', 'Back to sources'));
    return (
      back('view:sources', 'Data sources') +
      head(
        'Temporary inspection',
        btn('hub:forget', 'End inspection', 'X'),
        'Only in this tab. Reload to discard.',
      ) +
      sheet(
        ['Record', 'Evidence', ''],
        temporary.items.map((t, i) =>
          row('hub:temporary:' + i, [
            esc(limit(String(t.steps?.find((step) => step.input)?.input || t.input || t.id), 90)),
            t.steps ? quantity(t.steps.length, 'span') : 'Dataset case',
            icon('ChevronRight'),
          ]),
        ),
      )
    );
  }
  async function inspectTemp(i) {
    const t = temporary.items[i];
    if (!t.steps) return modal('Temporary case', rawBlock(t));
    await readSession(t.id, {
      steps: structuredClone(t.steps),
      scores: [],
      online: [],
      evidence: [],
      temporary: true,
    });
    Object.assign(state, {
      origin: { view: 'inspectSource' },
      view: 'detail',
      sid: t.id,
      turn: 0,
      pick: 0,
      inspect: 'io',
      tab: 'tree',
      open: new Set([0]),
      waterfall: false,
    });
    shell();
  }

  function projectEvals() {
    return (
      head(
        'Evaluations',
        btn('hub:choose:runs', 'Choose agent', 'Bot'),
        'Select an evaluation for its full history, cases and criteria.',
      ) +
      sheet(
        ['Evaluation', 'Agent', 'Variation', 'Pass rate', 'Target', ''],
        evaluations().map((e) =>
          row('hub:ev:' + index(e.a) + ':' + e.id, [
            `<b>${esc(e.name)}</b><span class="sub">${esc(e.purpose)}</span>`,
            esc(e.a.name),
            esc(e.variation),
            status(e),
            e.target + '%',
            icon('ChevronRight'),
          ]),
        ),
        'Choose an agent to set up an evaluation.',
      )
    );
  }
  async function loadSessions() {
    const refs = agents().flatMap((agent) => [
      { agent, app: agent.service, name: 'OpenWorker' },
      ...connected()
        .filter((s) => s.family === agent.id && s.kind !== 'dataset')
        .map((s) => ({ agent, app: s.app, name: sourceName(s) })),
    ]);
    const rows = [];
    for (let n = 0; n < refs.length; n += 6) {
      const batch = await Promise.all(
        refs.slice(n, n + 6).map(async (ref) => {
          const result = await request('sessions', { app: ref.app, q: state.search });
          return result.sessions.slice(0, 100).map((s) => ({ ...s, ...ref }));
        }),
      );
      rows.push(...batch.flat());
    }
    sessionRows = rows.sort((a, b) => b.end - a.end);
  }
  function projectSessions() {
    return (
      head(
        'Sessions',
        btn('view:sources', 'Data sources', 'Cable') + btn('hub:choose:list', 'Choose agent', 'Bot'),
        'Latest 100 sessions per source. Select an agent to browse its full history.',
      ) +
      (state.search ? btn('clear', 'Clear search', 'X') : '') +
      sheet(
        ['Session', 'Agent', 'Source', 'Latest activity', 'Turns', 'Tokens', ''],
        sessionRows.map((r, i) =>
          row('hub:trace:' + i, [
            item('MessagesSquare', 'blue', short(r.id), r.model || ''),
            esc(r.agent.name),
            esc(r.name),
            date(r.end),
            r.turns,
            r.tokens == null ? '—' : fmt(r.tokens),
            icon('ChevronRight'),
          ]),
        ),
        'No matching sessions.',
      )
    );
  }
  function chooseAgent(page) {
    modal(
      'Choose an agent',
      agents()
        .map((a) => record('hub:goto:' + index(a) + ':' + page, a.name, a.id, '', 'Bot'))
        .join(''),
    );
  }
  Object.assign(pages, {
    settings,
    sources: sourcePage,
    inspectSource: tempPage,
    sourceList: projectSessions,
    variations: () =>
      head(
        'Variations',
        btn('hub:sync', 'Review changes', 'RefreshCw') + cta('hub:create', 'Create variation'),
        'Project configurations and local drafts.',
      ) + variations(agents().filter((a) => !a.draft)),
  });
  titles.sourceList = 'Sessions';
  const original = pages.overview;
  pages.overview = () => (group() ? overview() : original());
  render = () => {
    const page =
      scoped() && !externalService() ? { runs: projectEvals, list: projectSessions }[state.view] : null;
    if (page) {
      document.title = titles[state.view] + ' · ' + label(group());
      $('#main').innerHTML = page();
      return;
    }
    oldRender();
    if (state.view === 'detail' && state.detail && !state.detail.temporary) {
      const src = connected().find((s) => s.app === state.service && s.kind !== 'dataset');
      if (src)
        $('.detmeta')?.insertAdjacentHTML(
          'beforebegin',
          `<div class="hub-info">${link('hub:source:' + sources().findIndex((s) => s.id === src.id), esc(sourceName(src)), 'Cable')} · ${esc(kindName(src.kind))} · ${esc(agentNow().name)}</div>`,
        );
    }
    if (state.view === 'list' && connected().some((s) => s.kind !== 'dataset'))
      $('#main').insertAdjacentHTML('afterbegin', back('hub:sessionSources', 'Agent and imported sessions'));
    if (state.view === 'edit' && group() && !agentNow().draft) {
      const a = agentNow(),
        v = chosen();
      const text = v.managed ? 'Project' : v.modified ? 'Modified' : 'Draft';
      const controls = v.managed
        ? link('hub:modify:' + identity(a, v), 'Edit locally', 'Pencil')
        : v.conflict || v.duplicate
          ? link('hub:resolve:' + identity(a, v), 'Review changes', 'Fingerprint')
          : link('hub:export:' + identity(a, v), 'Export to project', 'ArrowUpRight');
      $('.pagehead')?.insertAdjacentHTML(
        'afterend',
        `<div class="hub-info">${hint(flag(text, v.managed ? 'muted' : 'blue') + ' ' + (v.managed ? 'Managed in project files' : 'Private to Observe') + ' · ' + esc(v.pin), controls, 'GitBranch')}</div>`,
      );
    }
  };
  refresh = async () => {
    const mine = ++loading;
    if (
      ['overview', 'sources', 'settings', 'runs', 'variations', 'list', 'sourceList'].includes(state.view) &&
      !state.run
    )
      await load();
    if (state.view === 'sourceList' || (state.view === 'list' && scoped() && !externalService()))
      await loadSessions();
    if (mine === loading) return oldRefresh();
  };

  async function run(k, i, j, el) {
    const a = workspace.agents[+i] || agentNow(),
      v = a.variants[+j] || a.variants[a.active];
    switch (k) {
      case 'projects':
      case 'agents':
        return menu(k === 'projects', el);
      case 'newLocal':
        if (
          await focus(
            workspace.agents.find((a) => !a.project),
            'agents',
          )
        )
          return oldAct('dev:new');
        return;
      case 'all':
      case 'project':
      case 'one': {
        const here = ['runs', 'list', 'overview', 'agents', 'variations', 'sources'].includes(state.view)
          ? state.view
          : 'overview';
        temporary = null;
        return focus(a, here, k !== 'one');
      }
      case 'goto':
        if (j === 'create') {
          dialog.close();
          return create(a, v, false);
        }
        return focus(a, j);
      case 'choose':
        return chooseAgent(i);
      case 'trace': {
        const r = sessionRows[+i];
        if (!r) throw Error('Session list changed. Reload first.');
        const was = scoped();
        if (!(await focus(r.agent, 'list'))) return;
        if (r.app !== state.service) {
          state.service = r.app;
          await go('list');
        }
        return openSession(r.id, { view: was ? 'list' : 'sourceList', grouped: true, was });
      }
      case 'local':
        return focus(a, 'list');
      case 'list':
        return focus(
          a,
          connected().some((s) => s.family === a.id && s.kind !== 'dataset') ? 'sourceList' : 'list',
        );
      case 'sessionSources':
        state.service = agentNow().service;
        return go('sourceList');
      case 'runs':
      case 'variations':
        return focus(a, k);
      case 'ev':
        if (await focus(a, 'runs')) await oldAct('evOpen:' + j);
        return;
      case 'edit':
        return focus(a, 'edit', false, v);
      case 'create':
        if (i === undefined && scoped()) return chooseAgent('create');
        return create(a, a.variants[a.active], false);
      case 'modify':
        return create(a, v, true);
      case 'resolve':
        return resolveDraft(a, v);
      case 'merge':
      case 'keep': {
        const p = await post('variations', {
          action: k === 'keep' ? 'keep' : v.conflict ? 'accept' : 'merge',
          pin: v.pin,
          target: v.conflict || v.duplicate,
        });
        dialog.close();
        await reload(a.id, p.name || v.name);
        return go('variations');
      }
      case 'export':
        if (v.dirty) throw Error('Save your changes first.');
        return exportForm(a, v);
      case 'download':
        return download(exportSpec.path.split('/').at(-1), exportSpec.after);
      case 'sync': {
        if (workspace.agents.some((t) => t.variants.some((v) => v.dirty)))
          throw Error('Save your changes before checking for updates.');
        await reload();
        shell();
        return sync();
      }
      case 'plan':
        return reviewProject(reg().path);
      case 'link':
        return reviewProject(info.unlinked[i]);
      case 'open':
        return openProject();
      case 'manifest':
        return modal('Project manifest', rawBlock(reg().manifest));
      case 'bindings':
        return modal('Configured sources', rawBlock(info.bindings.filter((v) => v.project === group())));
      case 'add':
        return configure();
      case 'source':
        return sourceDialog(i);
      case 'configure':
        return configure(sources()[i]);
      case 'configureBack':
        return configure(importSpec);
      case 'inspect':
        return go('inspectSource');
      case 'temporary':
        return inspectTemp(+i);
      case 'forget':
        temporary = null;
        state.detail = null;
        state.sid = null;
        return go('sources');
      case 'records': {
        const s = sources()[i],
          agent = sourceAgent(s);
        if (!agent) throw Error('Choose an agent for this source.');
        if (s.kind === 'dataset') {
          if (await focus(agent, 'test_sets')) {
            const d = latestDocs('test_set').find((t) => t.id === 'repo-import-' + s.id);
            if (d) return openDoc('test_set', d);
          }
          return;
        }
        if (await focus(agent, 'list')) {
          state.service = s.app;
          await go('list');
        }
        return;
      }
    }
  }
  act = async (action, el) => {
    const [kind, i, j, k] = action.split(':');
    if (!['hub:projects', 'hub:agents'].includes(action)) shut();
    if (kind === 'hub') {
      document.body.classList.remove('showmenu');
      if (busy) throw Error('Wait for the current turn to finish.');
      return run(i, j, k, el);
    }
    if (action === 'back' && state.origin?.grouped) {
      const { was, view } = state.origin;
      all = was;
      state.service = agentNow().service;
      return go(view);
    }
    if (action === 'dev:open') {
      temporary = null;
      selectOne();
    }
    if (action === 'dev:duplicate' && group()) return create(agentNow(), chosen(), false);
    if (action === 'dev:new' && group()) {
      return modal(
        'Create an agent',
        hint(
          'Add an agent file to the project manifest and review the change here. You can also create a private agent in Local workspace.',
        ) +
          actions(
            btn('hub:sync', 'Review changes', 'RefreshCw') + cta('hub:newLocal', 'Create private agent'),
          ),
      );
    }
    if (action === 'search' && scoped()) return oldAct(action, el);
    if (kind === 'view') {
      if (['overview', 'agents', 'variations', 'settings', 'sources'].includes(i))
        state.service = agentNow().service || 'draft';
      if (
        scoped() &&
        !['overview', 'agents', 'variations', 'settings', 'sources', 'list', 'runs'].includes(i)
      )
        return chooseAgent(i);
    }
    return oldAct(action, el);
  };
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.fly,.crumb-btn')) shut();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') shut();
  });
  return { load, init, header, visible, first, selectOne, variations, registered: () => !!reg() };
})();
boot().catch(problem);
