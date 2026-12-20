const $ = (selector) => document.querySelector(selector);
const app = $('#app');
const dialog = $('#dialog');
const icon = (name, cls = '') =>
  '<svg class="icon ' + cls + '" aria-hidden="true"><use href="#i' + name + '"/></svg>';
const esc = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
const fmt = (n) => n.toLocaleString('en-US');
const button = (action, content, cls = '', title = '') =>
  '<button type="button" class="' +
  cls +
  '" data-do="' +
  action +
  '" ' +
  (title ? 'title="' + title + '" aria-label="' + title + '"' : '') +
  '>' +
  content +
  '</button>';
const ib = (action, name, title) => button(action, icon(name), 'iconbutton', title);
const flag = (text, cls, name) =>
  '<span class="pill ' + cls + '">' + (name ? icon(name) : '') + text + '</span>';
const logo =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" transform="rotate(90 12 12)" d="M12 .1 13.7 9.15 22.3 6 15.4 12 22.3 18 13.7 14.85 12 23.9 10.3 14.85 1.7 18 8.6 12 1.7 6 10.3 9.15Z"/></svg>';
const tile = (symbol, tone) => '<span class="type-icon ' + tone + '">' + icon(symbol) + '</span>';
const tabs = (values, chosen, name, style = 'tabbar') =>
  '<div class="' +
  style +
  '">' +
  values
    .map(([key, label, symbol]) =>
      button(name + ':' + key, (symbol ? icon(symbol) : '') + label, key === chosen ? 'active' : ''),
    )
    .join('') +
  '</div>';
function showDialog(title, html) {
  dialog.innerHTML =
    '<div class="panelhead"><h2>' +
    title +
    '</h2>' +
    ib('close', 'X', 'Close') +
    '</div><div class="modalbody">' +
    html +
    '</div>';
  dialog.showModal();
}
let clearNotice;
function notify(msg) {
  clearTimeout(clearNotice);
  $('#notice').textContent = msg;
  $('#notice').hidden = false;
  clearNotice = setTimeout(() => ($('#notice').hidden = true), 2000);
}
const btn = (name, txt, ic = '', style = 'linebtn') => button(name, (ic ? icon(ic) : '') + txt, style);
const cta = (name, txt, ic = 'Plus') => btn(name, txt, ic, 'primary');
const link = (name, txt, ic = '') => btn(name, txt, ic, 'link');
const score = (ok, word) =>
  `<span class="result ${ok ? 'green' : 'red'}">${icon(ok ? 'CircleCheck' : 'CircleX')}${word || (ok ? 'Passed' : 'Failed')}</span>`;
const head = (title, controls = '', subtitle = '') =>
  `<div class="spread pagehead"><div><h1>${esc(title)}</h1>${subtitle ? `<p>${subtitle}</p>` : ''}</div><div class="sideactions">${controls}</div></div>`;
const back = (target, title) => `<div class="row crumbs">${link(target, esc(title), 'ArrowLeft')}</div>`;
const cardHead = (title, control = '') => `<div class="panelhead"><h2>${title}</h2>${control}</div>`;
const none = (txt, actions = '') => `<div class="empty">${esc(txt)}${actions ? '<br>' + actions : ''}</div>`;
const options = (arr, selected) =>
  arr
    .map((opt) => {
      const [value, label] = Array.isArray(opt) ? opt : [opt, opt];
      return `<option value="${esc(value)}" ${String(selected) === String(value) ? 'selected' : ''}>${esc(label)}</option>`;
    })
    .join('');
const select = (name, label, arr, value) =>
  `<label>${label}<select name="${name}">${options(arr, value)}</select></label>`;
const field = (name, label, value = '', hint = '') =>
  `<label>${label}<input name="${name}" required maxlength="120" value="${esc(value)}" placeholder="${esc(hint)}"></label>`;
const area = (name, label, value = '', hint = '', rows = 3, optional = false) =>
  `<label>${label}<textarea rows="${rows}" ${optional ? '' : 'required'} name="${name}" maxlength="5000" placeholder="${esc(hint)}">${esc(value)}</textarea></label>`;
const saveBar = (text, cancel = 'close') =>
  `<div class="red validation" role="alert"></div><footer class="footer">${btn(cancel, 'Cancel')}<button class="primary" type="submit">${text}</button></footer>`;
const item = (sym, tone, name, caption = '') =>
  `<span class="item row">${tile(sym, tone)}<span>${esc(name)}${caption ? `<span class="sub">${esc(caption)}</span>` : ''}</span></span>`;
const row = (id, cells) =>
  `<tr ${id ? `tabindex="0" data-do="${id}"` : ''}>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`;
const sheet = (labels, rows, empty = 'No matching items.') =>
  `<div class="sheet panel"><table><thead><tr>${labels.map((s) => s?.sortDirection ? `<th aria-sort="${s.sortDirection}">${s.label}</th>` : `<th>${s}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>${rows.length ? '' : none(empty)}<div class="empty" hidden>No matching items.</div></div>`;
const filterbar = (name, extra = '') =>
  `<div class="listbar spread"><label class="field">${icon('Search')}<input type="search" id="sheetSearch" placeholder="Search ${name}" aria-label="Search ${name}"></label>${extra}</div>`;
const stats = (items) =>
  `<div class="summarygrid">${items.map(([label, value, change = '']) => `<div><div class="small">${label}</div><div class="summary-value">${value}${change}</div></div>`).join('')}</div>`;

const tokenKey = document.currentScript?.hasAttribute('data-serve') ? 'serve-view' : 'observe';
const token = location.hash.slice(1) || sessionStorage.getItem(tokenKey);
if (token) {
  sessionStorage.setItem(tokenKey, token);
  history.replaceState(null, '', location.pathname + location.search);
}
const state = {
  view: 'home',
  service: '',
  offset: 0,
  oldestFirst: false,
  search: '',
  days: 7,
  metric: 0,
  pick: 0,
  turn: 0,
  tab: 'tree',
  inspect: 'io',
  open: new Set(),
  detail: null,
  queue: 'Open',
  review: null,
  reviewPage: 0,
  runPage: 0,
  diff: 'All cases',
  choice: 0,
};
const titles = {
  home: 'Production',
  list: 'Sessions',
  inline: 'Inline Evals',
  guard: 'Guardrails',
  test_sets: 'Test sets',
  rubrics: 'Evaluators',
  runs: 'Evaluations',
  comparisons: 'Comparisons',
  online: 'Online Evals',
  review: 'Review queue',
  detail: 'Session',
};
let feed,
  lib,
  series = [],
  job,
  version,
  tabTimer,
  epoch = 0;
const date = (ts) =>
  new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
const ms = (n) => (n >= 1000 ? (n / 1000).toFixed(2) + 's' : Math.round(n) + ' ms');
const pct = (n, d) => (d ? +((n * 100) / d).toFixed(1) + '%' : '—');
const sum = (arr, key) => arr.reduce((t, v) => t + (Number(v[key]) || 0), 0);
const badge = (status) =>
  flag(
    esc(status),
    ['pass', 'Passed', 'Improved', 'completed', 'Confirmed', 'Active'].includes(status)
      ? 'green'
      : ['fail', 'Failed', 'Regressed', 'error', 'blocked', 'denied'].includes(status)
        ? 'red'
        : 'muted',
  );
const jsonValue = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

function decoded(value) {
  if (typeof value !== 'string' || !['{', '['].includes(value.trimStart()[0])) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
function rawBlock(value, label = 'JSON') {
  if (value == null) return '<small>Not captured</small>';
  return `<div class="raw-block">${ib('copyRaw', 'Copy', 'Copy ' + label)}<pre>${esc(jsonValue(value))}</pre></div>`;
}
function show(value) {
  const data = decoded(value);
  if (data == null) return '<small>Not captured</small>';
  return typeof data === 'string' ? `<pre class="wraptext">${esc(data)}</pre>` : rawBlock(data);
}

const short = (s) => String(s ?? '').slice(0, 18);
const dt = (d) =>
  new Date(d * 86400000).toLocaleString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
async function request(path, params = {}, body) {
  const res = await fetch('/api/' + path + '?' + new URLSearchParams(params), {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    if (res.status===401 && typeof handoff!=='undefined') {
      handoff.authorize();
      throw Object.assign(Error('Authorization required'),{status:401});
    }
    const v = await res.json().catch(() => ({}));
    throw Error(
      res.status === 401
        ? 'Open the private URL printed by Observe.'
        : v.error || `Request failed (${res.status})`,
    );
  }
  return res.json();
}
const post = (path, data) => request(path, {}, { ...data, app: state.service });
function problem(e) {
  const slot = dialog.open ? $('#dialog .validation') : $('#main .validation');
  if (slot) slot.textContent = e.message;
  else if ($('#main')) notify(e.message);
  else app.innerHTML = none(e.message);
}
function nav(id, symbol) {
  const active = (id === 'agents' && state.view === 'edit') || id === state.view || (id === 'list' && state.view === 'detail') || (id==='runs' && state.view==='recorded');
  const count = id === 'review' ? reviewCount('Open') : 0;
  return button(
    'view:' + id,
    icon(symbol) + `<span>${titles[id]}</span>` + (count ? `<span class="queuecount">${count}</span>` : ''),
    'navlink ' + (active ? 'active' : ''),
    titles[id],
  );
}
function shell() {
  const dark = document.documentElement.dataset.theme === 'dark';
  const service = esc(state.service || 'No service selected');
  titles.home = feed.builtin ? 'Overview' : 'Production';
  app.innerHTML = `<header class="top"><div class="group">${ib('menu', 'PanelLeft', 'Open navigation').replace('iconbutton', 'iconbutton mobile')}${button('view:home', logo + 'OpenWorker <span>Observe</span>', 'brand')}</div>
 ${button('search', icon('Search') + '<span>Search sessions</span><kbd>⌘ K</kbd>', 'search', 'Search sessions')}
 <div class="toptools"><span class="row small"><i class="dot green"></i>${feed.builtin ? 'Built-in' : 'Standalone'}</span><i class="divider"></i>${ib('reload', 'RefreshCw', 'Refresh')}${ib('theme', dark ? 'Sun' : 'Moon', 'Change theme')}</div></header>
 <aside>${button('services', `${tile('Bot', 'blue')}<span class="words"><b>${service}</b><small>${feed.builtin ? 'Local recording' : 'OTLP · HTTP'}</small></span>${icon('ChevronDown')}`, 'project', 'Select service')}
 <div class="navgroup"><div class="navtitle">Workspace</div>${nav('home', 'LayoutDashboard')}${nav('list', 'MessagesSquare')}</div>
 ${feed.sdk ? `<div class="navgroup"><div class="navtitle">Quality</div>${nav('inline', 'FlaskConical')}${nav('guard', 'ShieldCheck')}</div>` : ''}
 ${
   feed.builtin
     ? ''
     : `<div class="navgroup"><div class="navtitle">Evaluate</div>${nav('test_sets', 'Database')}${nav('rubrics', 'ListChecks')}${nav('runs', 'FlaskConical')}${nav('comparisons', 'GitCompareArrows')}</div>
 <div class="navgroup"><div class="navtitle">Production</div>${nav('online', 'Radio')}${nav('review', 'ClipboardCheck')}</div>`
 }
 <div class="navfoot">${btn('help', '<span>About Observe</span>', 'CircleHelp', 'navlink')}<div class="spread"><small>${feed.builtin ? 'Built-in · Read only' : 'Standalone Observe'}</small>${ib('collapse', 'PanelLeft', 'Toggle sidebar')}</div></div></aside>
 <main><div class="inner" id="main"></div></main>`;
  render();
}
async function refresh() {
  const here = ++epoch;
  clearTimeout(tabTimer);
  const context = typeof perspectiveContext==='function' ? await perspectiveContext() : null;
  if (here !== epoch) return;
  const f = await request('sessions', { app: context?.app || state.service, offset: state.offset, q: state.search });
  if (here !== epoch) return;
  const service = f.service;
  const params = {
    app: service,
    compact: true,
    run_offset: state.runPage,
    run_kind: state.view === 'runs' ? (context?'':'evaluation') : state.view === 'comparisons' ? 'comparison' : '',
    queue: state.view === 'review' ? state.queue : '',
    offset: state.view === 'review' ? state.reviewPage : 0,
  };
  if (state.doc?.kind === 'test_set') Object.assign(params, { test_set: state.doc.id, rev: state.doc.rev });
  if (context && state.view==='review') {
    const page=perspectiveIssues(context).filter(r=>r.state===state.queue).slice(state.reviewPage,state.reviewPage+100);
    if(!page.some(r=>r.id===state.review)) state.review=page[0]?.id;
    params.single=true;
    params.offset=0;
  }
  if (state.review) params.review = state.review;
  const [library, values] = f.builtin
    ? [null, []]
    : await Promise.all([
        request('library', params),
        state.view === 'home' ? request('metrics', { app: service, days: state.days }) : [],
      ]);
  if (here !== epoch) return;
  if (
    state.view === 'review' &&
    library?.reviews.length &&
    !library.reviews.some((r) => r.id === state.review)
  ) {
    const full = await request('library', { ...params, review: library.reviews[0].id });
    if (here !== epoch) return;
    library.reviews = full.reviews;
  }
  state.service = service;
  if(context) installPerspective(context, f, library);
  feed = f;
  lib = library;
  series = values;
  if (state.view === 'detail') await readSession(state.sid);
  if (context && state.view==='reports') await refreshPapers();
  if (state.run) job = await request('run/' + state.run);
  if (here !== epoch) return;
  shell();
  if(context && state.view==='recorded' && recordedJob.state==='running') {
    tabTimer=setTimeout(()=>openRecorded(state.service,recordedJob.id,state.choice).catch(problem),1200);
  } else if (state.run && ['queued', 'running'].includes(job.state))
    tabTimer = setTimeout(() => refresh().catch(problem), 1300);
  else if(state.view==='runs'&&!state.run&&lib?.schedules?.length&&(!context||context.prod)){
    const delays=lib.schedules.flatMap(s=>['queued','running'].includes(s.lastState)?[2000]:s.status==='active'?[Math.max(2000,s.next-Date.now()+1100)]:[]);
    if(delays.length){
      const check=()=>{if(dialog.open||document.hidden||$('#sheetSearch')?.value)tabTimer=setTimeout(check,2500);else refresh().catch(problem)};
      tabTimer=setTimeout(check,Math.min(3600000,...delays));
    }
  }
}
async function go(view, values = {}) {
  if(typeof handoff!=='undefined' && view!==state.view&&!values.keepVariation&&view!=='detail'&&state.view!=='detail'){handoff.variation='';handoff.batch=''}
  if(view!=='recorded' && new URLSearchParams(location.search).has('recorded')) history.replaceState(null,'',location.pathname);
  Object.assign(
    state,
    {
      view,
      doc: null,
      runtimeList: false,
      run: null,
      diff: 'All cases',
      choice: 0,
      offset: 0,
      search: '',
      origin: null,
      reviewPage: 0,
      runPage: 0,
    },
    values,
  );
  if (dialog.open) dialog.close();
  await refresh();
  window.scrollTo(0, 0);
}
function sessionTable(rows) {
  return sheet(
    ['Session', 'Latest activity', 'Turns', 'Model', 'Duration', 'Tokens', 'Errors'],
    rows.map((s, i) =>
      row('session:' + i, [
        item('MessagesSquare', 'blue', short(s.id), [s.agent, s.release, s.tag].filter(Boolean).join(' · ')),
        date(s.end),
        s.turns,
        esc(s.model || '—'),
        ms(s.end - s.start),
        s.tokens == null ? '—' : fmt(s.tokens),
        s.errors ? flag(s.errors, 'red') : '—',
      ]),
    ),
    'No matching sessions.',
  );
}
function list() {
  return (
    head(
      'Sessions',
      btn('search', 'Search', 'Search'),
      state.search ? `Matching ${esc(state.search)} · ${link('clear', 'Clear')}` : esc(state.service),
    ) +
    sessionTable(feed.sessions.slice(0, 100)) +
    `<div class="footer">${state.offset ? btn('prev', 'Previous', 'ChevronLeft') : ''}${feed.sessions.length > 100 ? btn('next', 'Next', 'ChevronRight') : ''}</div>`
  );
}
function groupSteps(steps) {
  const groups = new Map();
  for (const s of steps) {
    const runtime = !s.turn_hash && s.operation === 'runtime.command';
    const key = runtime ? '__runtime__' : s.turn_hash || s.trace_id;
    if (!groups.has(key)) groups.set(key, { key, runtime, rows: [], start: s.started_ms, end: s.ended_ms });
    const g = groups.get(key);
    g.rows.push(s);
    g.end = Math.max(g.end, s.ended_ms);
  }
  return [...groups.values()].sort((a,b)=>Number(a.runtime)-Number(b.runtime));
}
function blocked(s) {
  return /block|denied|reject/.test(s.outcome) || s.enforcement === 'blocked';
}
function guard(s) {
  return blocked(s) || /guardrail|approval|policy/.test(s.operation) || s.enforcement;
}
async function readSession(sid, inspection) {
  const data = inspection || (typeof runtimeUI !== 'undefined' && space?.runtime && runtimeUI.hasSession(sid)
    ? await runtimeUI.read(sid) : await request('session', { app: state.service, sid }));
  const groups = groupSteps(data.steps);
  for (const g of groups) {
    g.record = data.evidence.findLast((e) => e.turn === g.key);
    const map = new Map(g.rows.map((r) => [r.trace_id + r.span_id, r]));
    const children = new Map(),
      ordered = [],
      seen = new Set();
    for (const r of g.rows) {
      const parent = map.get((r.parent_trace_id || r.trace_id) + r.parent_span_id);
      if (parent) {
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(r);
      }
    }
    function visit(r, depth) {
      if (seen.has(r)) return;
      seen.add(r);
      r.depth = depth;
      ordered.push(r);
      for (const child of children.get(r) || []) visit(child, depth + 1);
    }
    for (const r of g.rows) if (!map.has((r.parent_trace_id || r.trace_id) + r.parent_span_id)) visit(r, 0);
    for (const r of g.rows) visit(r, 0);
    g.rows = ordered;
  }
  state.detail = { ...data, groups };
}
async function openSession(sid, origin, tab = 'tree') {
  const epochHere = ++epoch;
  await readSession(sid);
  if (epochHere !== epoch) return;
  const idx = Math.max(
    0,
    state.detail.groups.findIndex((g) => g.rows.some(blocked)),
  );
  const step = Math.max(0, state.detail.groups[idx]?.rows.findIndex(blocked) ?? 0);
  Object.assign(state, {
    view: 'detail',
    origin,
    sid,
    tab,
    turn: idx,
    pick: step,
    inspect: 'io',
    open: new Set([idx]),
    waterfall: false,
  });
  if (feed.renderSession) feed.renderSession();
  else shell();
  scrollTo(0, 0);
}
function detail(heading = head) {
  const d = state.detail;
  const turns = d.groups.filter(g=>!g.runtime && g.rows.some(x=>x.turn_hash)).length;
  const traces = d.groups.filter(g=>!g.runtime && !g.rows.some(x=>x.turn_hash)).length;
  const headline = [[turns,'turn'],[traces,'trace'],[d.steps.length,'span'],[d.steps.filter(s=>s.tool).length,'tool call']]
    .filter(([n],i)=>n||i>1).map(([n,unit])=>n+' '+unit+(n===1?'':'s')).join(' · ');
  const content =
    state.tab === 'tree'
      ? tree()
      : state.tab === 'messages'
        ? transcript()
        : decisions() + scores();
  const tokens = d.steps.filter((s) => s.usage?.input != null && s.usage?.output != null).map((s) => s.usage);
  return (
    back('back', titles[state.origin?.view] || 'Sessions') +
    heading(
      'Session ' + short(state.sid),
      feed.builtin || d.temporary || d.runtimeOnly ? '' : (typeof perspectiveContext==='function'?btn('ow:grade:one','Evaluate session','FlaskConical'):'')+btn('capture', 'Save case', 'Plus'),
      d.meta && typeof runtimeUI !== 'undefined' ? runtimeUI.description(d.meta) : (d.temporary ? 'Temporary inspection · ' : '') + esc(state.sid),
    ) +
    `<div class="detmeta">${headline} · ${tokens.length ? fmt(sum(tokens, 'input') + sum(tokens, 'output')) + ' tokens' : 'Tokens unavailable'}</div>` +
    tabs(
      [
        ['tree', 'Trace', 'ListTree'],
        ['messages', 'Transcript', 'MessageSquareText'],
        ['checks', 'Checks', 'ShieldCheck'],
      ],
      ['guard','eval'].includes(state.tab) ? 'checks' : state.tab,
      'tab',
    ) +
    content
  );
}
function tree() {
  const d = state.detail,
    g = d.groups[state.turn],
    s = g?.rows[state.pick];
  const tree = d.groups
    .map((group, i) => {
      const open = state.open.has(i);
      const duration = group.end - group.start;
      const rows = group.rows
        .map((r, j) => {
          const label = r.tool || r.model || r.operation;
          const busy = blocked(r);
          const tone = busy ? 'amber' : r.tool ? 'lilac' : r.model ? 'blue' : 'aqua';
          const bar = `<span class="bar ${tone}"><i style="margin-left:${(100 * (r.started_ms - group.start)) / (duration || 1)}%;width:${(100 * (r.ended_ms - r.started_ms)) / (duration || 1)}%"></i></span>`;
          return button(
            'step:' + i + ':' + j,
            tile(busy ? 'ShieldAlert' : r.tool ? 'Wrench' : r.model ? 'BrainCircuit' : 'Activity', tone) +
              `<span class="caption" style="padding-left:${Math.min(r.depth, 6) * 8}px">${esc(label)}</span>` +
              (state.waterfall
                ? bar
                : busy
                  ? badge('blocked')
                  : r.outcome === 'error'
                    ? badge('error')
                    : icon('CircleDot', 'muted')) +
              `<span class="time">${ms((r.duration_us ?? 1000 * (r.ended_ms - r.started_ms)) / 1000)}</span>`,
            'step ' + (state.turn === i && state.pick === j ? 'active' : ''),
            esc(label),
          );
        })
        .join('');
      return `<div class="turn-group">${button('turn:' + i, icon(open ? 'ChevronDown' : 'ChevronRight') + `<b>${group.runtime ? 'Runtime' : (group.rows.some((x) => x.turn_hash) ? 'Turn ' : 'Trace ') + (i + 1)}</b><span class="title">${group.runtime?'Session commands':esc(short(group.key))}</span><span class="time">${ms(duration)}</span>`, 'turn')}${open ? `<div class="steps">${rows}</div>` : ''}</div>`;
    })
    .join('');
  const evidence = g?.record?.steps.find((x) => x.spanId === s?.span_id);
  const inspector = s
    ? `${cardHead(esc(s.tool || s.model || s.operation), badge(s.outcome))}
 ${tabs(
   [
     ['io', 'Input & output'],
     ['meta', 'Metadata'],
   ],
   state.inspect,
   'inspect',
 )}
 <div class="callmain">${state.inspect === 'meta' ? show(s) : `<div class="payload"><label>Input</label>${show(s.input ?? evidence?.arguments)}</div><div class="payload"><label>${blocked(s) ? 'Decision' : 'Output'}</label>${show(s.output ?? evidence?.result)}</div>${feed.sdk && guard(s) ? link('tab:checks', 'View checks', 'ShieldCheck') : ''}`}</div>`
    : none('No evidence available.');
  return `<div class="split"><section class="panel execution">${cardHead(
    'Execution',
    tabs(
      [
        ['tree', 'Tree', 'ListTree'],
        ['time', 'Waterfall', 'ChartNoAxesGantt'],
      ],
      state.waterfall ? 'time' : 'tree',
      'mode',
      'seg',
    ),
  )}<div class="tracebody ${state.waterfall ? 'waterfall' : ''}">${tree}</div></section><section class="panel call">${inspector}</section></div>`;
}
// Keep the raw payload in Trace. In transcript and lists, unwrap the common
// structured chat envelope only when it contains an actual user message.
function chatText(value, role = 'user') {
  if (typeof value !== 'string' || !value.trimStart().startsWith('{')) return value;
  try {
    const doc = JSON.parse(value);
    const text = role === 'user' && Array.isArray(doc.messages)
      ? doc.messages.findLast(m => m?.role === 'user')?.content
      : role === 'assistant' && Array.isArray(doc.products) ? doc.reply : null;
    if (typeof text === 'string' && text.trim()) return text;
  } catch { /* Truncated previews and ordinary text stay verbatim. */ }
  return value;
}
function transcript() {
  const line = (role, text, tone) => '<div class="talkLine '+tone+'"><strong>'+role+'</strong>'+show(text)+'</div>';
  const turns = state.detail.groups.map((g, i) => {
    const captured = state.detail.case?.messages?.filter(m => m.turn === g.key);
    const messages = g.record ? [g.record] : captured?.length ? captured :
      g.rows.filter(r => !r.tool && !guard(r) && (r.input != null || r.output != null));
    const tools = g.rows.map((r, j) => {
      if (!r.tool && !r.target) return '';
      const evidence = g.record?.steps?.find(x => x.spanId === r.span_id);
      const failed = blocked(r);
      return '<details class="talkLine toolLine"><summary>'+icon('ChevronRight','expandIcon')+
        '<code>'+esc(r.tool || r.target)+'</code>'+badge(failed ? 'blocked' : r.outcome || 'unknown')+
        '<small>'+ms(r.ended_ms-r.started_ms)+'</small></summary><div class="talkBody">Input'+
        rawBlock(r.input ?? evidence?.arguments, 'input')+(failed?'Decision':'Result')+
        rawBlock(r.output ?? evidence?.result, 'output')+link('step:'+i+':'+j,'Open trace','ArrowUpRight')+'</div></details>';
    }).join('');
    if (!messages.length && !tools) return '';
    return '<section class="panel conversationTurn">'+cardHead('Turn '+(i+1),link('step:'+i+':0','Open trace','ArrowUpRight'))+
      '<div class="talkThread">'+(messages.length ? messages.map((m,n) =>
        line('User',chatText(m.input),'customer')+(n===0?tools:'')+line('Agent',chatText(m.output,'assistant'),'assistant')).join('') : tools)+
      (g.record?.approvals?.length ? show(g.record.approvals) : '')+'</div></section>';
  }).join('');
  return turns || none('Message content was not recorded. Check the producer’s capture settings.');
}
function decisions() {
  const roster = new Map(), checked = new Set(), triggered = new Set();
  let events = '', hits = 0, known = true;
  for (const [i,g] of state.detail.groups.entries()) {
    const recorded = g.rows.some(s => s.guardrails && s.operation !== 'safety.check');
    if (!g.runtime && !recorded) known = false;
    for (const [j,s] of g.rows.entries()) {
      const entry = (name, tool, outcome, intervention) => {
        if (intervention) hits++;
        return button('step:'+i+':'+j,tile('ShieldCheck',intervention?'amber':'muted')+
          '<span class="grow">'+esc(name)+'<small class="sub">Turn '+(i+1)+' · '+esc(tool)+'</small></span>'+
          badge(outcome)+icon('ChevronRight'), 'event');
      };
      for (const pair of s.guardrails?.configured || []) roster.set(JSON.stringify(pair),pair);
      for (const d of s.guardrails?.decisions || []) {
        const k = JSON.stringify([d.check,d.version]);
        checked.add(k);
        const hit=['blocked','redacted','alerted','would_block'].includes(d.outcome);
        if(hit)triggered.add(k);
        events += entry(d.check, d.tool || d.phase, d.outcome,hit);
      }
      if (!s.guardrails && (!recorded || /approval/.test(s.operation)) &&
           (guard(s) || s.attributes?.['observe.guardrail.action'])) {
        const action = s.attributes?.['observe.guardrail.action'] || s.enforcement || s.outcome;
        if (action === 'session-metadata-only' || action === 'not-applicable') continue;
        events += entry(s.attributes?.['observe.guardrail.name'] || s.tool || s.operation,
          s.attributes?.['observe.guardrail.tool'] || s.target || s.operation, action,
          /^(block|blocked|deny|denied|rejected|flag|flagged|redact|redacted)$/.test(action));
      }
    }
  }
  for(const [k,[name]] of roster) if(!checked.has(k))
    events+='<div class="event">'+tile('ShieldCheck','muted')+'<span class="grow">'+esc(name)+'</span><small>No evaluation recorded</small></div>';
  const summary = known && roster.size && [...triggered].every(k=>roster.has(k))
    ? triggered.size+' of '+roster.size+' triggered · ' : '';
  return '<section class="panel">'+cardHead('Guardrails', '<small>'+summary+hits+' hit'+(hits===1?'':'s')+'</small>')+
    (events||none('No guardrail decisions captured.'))+'</section>';
}
function scores() {
  const d = state.detail;
  return (
    (d.scores.length
      ? `<section class="panel below">${cardHead('Inline checks')}${
          d.scores
            .map((s) => {
              const t = d.groups.findIndex(
                (g) => g.key === s.turn || g.rows.some((r) => r.span_id === s.span),
              );
              const i = d.groups[t]?.rows.findIndex((r) => r.span_id === s.span);
              return `<div class="casebody"><div class="spread"><strong>${esc(s.name)}</strong>${badge(s.status)}</div><p>${esc(s.reason || s.score?.value || '')}</p>${t >= 0 ? link('step:' + t + ':' + Math.max(0, i), 'Open evidence', 'ArrowUpRight') : ''}</div>`;
            })
            .join('') || none('No Inline Evals saved.')
        }</section>`
      : '') +
    (d.online.length
      ? `<section class="panel below">${cardHead('Post-run checks')}${d.online.map((r) => `<div class="casebody"><b>${esc(r.name)}</b>${closureInfo(r)}${gradeList(r.grade)}</div>`).join('')}</section>`
      : '<section class="panel below">'+cardHead('Post-run checks')+none('No completed post-run checks recorded.')+'</section>')
  );
}

function home() {
  const rows = feed.sessions.slice(0, 100);
  if (feed.builtin)
    return (
      head(
        'Overview',
        btn('reload', 'Refresh', 'RefreshCw'),
        `${esc(state.service)} · Read-only · Latest ${rows.length} sessions`,
      ) +
      stats([
        ['Sessions', rows.length],
        ['Recorded tokens', rows.some((r) => r.tokens != null) ? fmt(sum(rows, 'tokens')) : '—'],
        ['Inline Evals', sum(rows, 'scores')],
        ['Guardrails & approvals', sum(rows, 'guards')],
      ]) +
      `<div class="spread section-title"><h2>Recent sessions</h2>${link('view:list', 'View all', 'ArrowRight')}</div>` +
      sessionTable(rows.slice(0, 12))
    );
  const judged = sum(series, 'graded');
  const covered = sum(series, 'coverage');
  const metrics = [
    ['Eval pass rate', 'CircleCheck', pct(sum(series, 'passed'), judged)],
    ['Sessions', 'MessagesSquare', fmt(sum(series, 'sessions'))],
    ['Daily P95 peak', 'Clock3', rows.length ? ms(Math.max(...series.map((x) => x.p95 || 0))) : '—'],
    [
      'Reported cost',
      'DollarSign',
      covered ? '$' + sum(series, 'cost').toFixed(sum(series, 'cost') < 1 ? 4 : 2) : '—',
    ],
  ];
  const cards = metrics
    .map(([name, symbol, value], i) =>
      button(
        'metric:' + i,
        `<span class="metric-name">${icon(symbol)}${name}</span><span class="metric-data"><b>${value}</b></span>`,
        'metric ' + (i === state.metric ? 'active' : ''),
      ),
    )
    .join('');
  const observed = series.filter((v) => v.graded > 0);
  const prior = observed.at(-2),
    current = observed.at(-1);
  const shift =
    prior && current ? (current.passed / current.graded - prior.passed / prior.graded) * 100 : null;
  const drift =
    shift !== null && shift < 0
      ? `<div class="mini below">${icon('ChartLine', 'amber')} Pass rate fell by <strong>${Math.abs(shift).toFixed(1)} percentage points</strong> from ${dt(prior.day)} (${prior.graded} grades) to ${dt(current.day)} (${current.graded} grades). ${link('view:review', 'Review failures', 'ArrowRight')}</div>`
      : '';
  const values = series.map(
    (v) =>
      [v.graded ? (100 * v.passed) / v.graded : null, v.sessions, v.p95, v.coverage ? v.cost : null][
        state.metric
      ],
  );
  const max = state.metric === 0 ? 100 : Math.max(...values, 1);
  const points = values.map((v, i) => [25 + (945 * i) / (values.length - 1), 166 - ((v || 0) / max) * 146]);
  const line = values
    .map((v, i) => (v == null ? '' : `${values[i - 1] == null ? 'M' : 'L'}${points[i].join(' ')}`))
    .join(' ');
  const chart = values.every((n) => n == null)
    ? none('No measurements available for this period.')
    : `<svg viewBox="0 0 1000 195" width="100%" height="100%" preserveAspectRatio="none">${[20, 69, 118, 166].map((y) => `<path stroke="var(--line)" stroke-dasharray="4 4" d="M25 ${y}H970"/>`).join('')}<path d="${line}" stroke="var(--blue)" fill="none" stroke-width="2.5"/>${points.map(([x, y], i) => `${values[i] == null ? '' : `<circle cx="${x}" cy="${y}" r="4" fill="var(--blue)"><title>${dt(series[i].day)} · ${+values[i].toFixed(3)} ${state.metric === 2 ? 'ms' : metrics[state.metric][0]}</title></circle>`}${i % Math.ceil(points.length / 8) ? '' : `<text x="${x}" y="189" text-anchor="middle">${dt(series[i].day)}</text>`}`).join('')}</svg>`;
  const open = lib.reviews.filter((r) => r.state === 'Open');
  const alerts = lib.runs.filter((r) => r.summary?.regressed > 0).slice(0, 3);
  const rateRows = lib.online
    .map((v) => {
      const label = doc('policy', v.id, v.rev)?.name;
      return button(
        'policy:' + v.id,
        `<span class="grow"><strong>${esc(label)} · v${v.rev}</strong></span><small>${v.unknown} ungraded</small><b>${pct(v.passed, v.passed + v.failed)}</b>`,
        'prodline',
      );
    })
    .join('');
  const known = [...new Set(series.flatMap((v) => v.releases))];
  const markers = known
    .slice(-4)
    .map((release) => {
      const point = series.findIndex((v) => v.releases.includes(release));
      return `<span>${esc(release)} · ${dt(series[point].day)}</span>`;
    })
    .join(' ');
  return (
    head(
      titles.home,
      `<select id="days" aria-label="Time range" class="choice slim">${options(
        [1, 7, 30, 90].map((n) => [n, n === 1 ? 'Last 24 hours' : 'Last ' + n + ' days']),
        state.days,
      )}</select>`,
      esc(state.service),
    ) +
    `<section class="panel chartpanel prod"><div class="metrics">${cards}</div><div class="plotwrap"><div class="legend"><span><b></b>Daily · UTC</span><span>${judged} graded · ${sum(series, 'unknown')} ungraded</span><span>Costs available for ${covered} sessions</span><span class="release">${markers ? 'First seen ' + markers : ''}</span></div><div class="plot">${chart}</div></div></section>${drift}
 <div class="dashgrid"><section class="panel">${cardHead('Online Evals · last 24 hours', link('view:online', 'View all', 'ArrowUpRight'))}${rateRows || none('No online grades yet.', btn('newpolicy', 'Set up evaluation', 'Plus'))}</section>
 <section class="panel">${cardHead('Needs review', link('view:review', 'Open queue', 'ArrowUpRight'))}${
   open
     .slice(0, 4)
     .map((r) =>
       button(
         'review:' + r.id,
         `${tile('CircleAlert', 'amber')}<span class="grow"><strong>${esc(r.report.case.name)}</strong><small>${esc(short(r.report.case.input))}</small></span><small>${date(r.created)}</small>`,
         'prodline',
       ),
     )
     .join('') || none('No pending reviews.')
 }</section></div>
 ${alerts.length ? `<section class="panel below">${cardHead('Regression alerts')}${alerts.map((r) => button('run:' + r.id, `<strong>${esc(r.name)}</strong>${flag(r.summary.regressed + ' regressed', 'red')}`, 'prodline')).join('')}</section>` : ''}
 <div class="spread section-title"><h2>Recent sessions</h2>${link('view:list', 'View all', 'ArrowRight')}</div>${sessionTable(rows.slice(0, 6))}`
  );
}
function findings(key) {
  if(key==='guards' && typeof monitoring!=='undefined'&&monitoring.isMonitor())return monitoring.guards();
  const items = feed.sessions
    .slice(0, 100)
    .map((s, i) =>
      s[key]
        ? button(
            'session:' + i,
            `<strong>${esc(short(s.id))}</strong><small>${s[key]} recorded · ${date(s.end)}</small>`,
            'prodline',
          )
        : '',
    )
    .join('');
  return (
    head(
      titles[state.view],
      (state.offset ? btn('prev', 'Previous') : '') + (feed.sessions.length > 100 ? btn('next', 'Next') : ''),
      `Recorded events in sessions ${state.offset + 1}–${state.offset + Math.min(feed.sessions.length, 100)}`,
    ) + `<section class="panel">${items || none('No matching events on this page.')}</section>`
  );
}
function render() {
  if (feed?.renderSession) return feed.renderSession();
  document.title = titles[state.view] + (document.body.dataset.runtime ? ' · OpenWorker Serve' : ' · OpenWorker Observe');
  const view =
    { home, list, detail, inline: () => findings('scores'), guard: () => findings('guards') }[state.view] ||
    pages[state.view];
  $('#main').innerHTML = !state.service && typeof perspectiveContext!=='function'
    ? head('Connect an application') +
      none(
        feed.builtin
          ? 'No recordings yet. Run your agent and refresh.'
          : `Send OTLP/HTTP traces to ${esc(feed.telemetry)} with the ingest bearer printed on startup.`,
        btn('reload', 'Refresh') + (feed.builtin ? '' : btn('newapp', 'New application', 'Plus')),
      )
    : view();
  if(typeof handoff!=='undefined' && state.service && !state.detail?.temporary){handoff.saved();monitoring.remember();}
  if (state.view === 'comparisons' && typeof perspectiveContext!=='function') bindTraffic();
}
async function act(action, target) {
  const [name, a, b] = action.split(':');
  if(typeof perspectiveAction==='function' && await perspectiveAction(action,target)) return;
  if (name === 'menu') {
    document.body.classList.toggle('showmenu');
    return;
  }
  document.body.classList.remove('showmenu');
  switch (name) {
    case 'copyLink':
      return handoff.copy();
    case 'drill': {
      const left=$('#First').value,right=$('#Second').value;
      if(left===right)return notify('Choose two different variations.');
      location.assign(handoff.href({recorded:recordedJob.id,left,right}));
      return;
    }
    case 'copyRaw': {
      const block = target.closest('.raw-block').querySelector('pre');
      try {
        await navigator.clipboard.writeText(block.textContent);
        target.innerHTML = icon('Check');
        target.setAttribute('aria-label', 'Copied');
        setTimeout(() => {
          target.innerHTML = icon('Copy');
          target.setAttribute('aria-label', target.title);
        }, 1500);
      } catch {
        window.getSelection().selectAllChildren(block);
        notify('Text selected. Copy with Ctrl+C or ⌘C.');
      }
      return;
    }
    case 'close':
      dialog.close();
      return;
    case 'reload':
      return refresh();
    case 'theme': {
      const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = theme;
      target.innerHTML = icon(theme === 'light' ? 'Moon' : 'Sun');
      localStorage.setItem('observeTheme', theme);
      return;
    }
    case 'services':
      showDialog(
        'Applications',
        (feed.services.map((s, i) => btn('app:' + i, esc(s), 'Bot', 'prodline')).join('') ||
          none('Waiting for traces.')) + (feed.builtin ? '' : btn('newapp', 'New application', 'Plus')),
      );
      return;
    case 'newapp':
      return formDialog(
        'New application',
        field('service', 'Application name', '', 'support-bot') +
          '<small>Use the same name as the OpenTelemetry service. The first saved test set or evaluator keeps the application in this list.</small>',
        'Open application',
        async (v) => {
          if (!v.service.trim()) throw Error('Enter an application name.');
          return () => go('test_sets', { service: v.service.trim() });
        },
      );
    case 'app':
      return go('home', { service: feed.services[a] });
    case 'collapse':
      document.body.classList.toggle('compact');
      return;
    case 'help':
      showDialog(
        'OpenWorker Observe',
        `<p>${feed.builtin ? 'Read-only local recordings. Start standalone Observe and forward OTLP traces to create test sets and evaluate saved answers.' : `Loopback service · ${esc(feed.telemetry)}. Use the separate ingest bearer printed on startup. Content capture is ${feed.capture ? 'enabled' : 'disabled'}.`}</p><p><a href="/assets/Inter-OFL.txt" target="_blank" rel="noreferrer">Inter font license</a></p>${btn('close', 'Done')}`,
      );
      return;
    case 'view':
      return go(a, { queue: 'Open', review: null });
    case 'search':
      showDialog(
        'Search sessions',
        `<form id="searchForm" class="formbox">${field('q', 'ID, model, tag or variation', state.search)}<button type="submit" class="primary">Search</button></form>`,
      );
      $('#searchForm').onsubmit = (e) => {
        e.preventDefault();
        go('list', { search: e.target.elements.q.value }).catch(problem);
      };
      return;
    case 'clear':
      return go('list');
    case 'prev':
    case 'next':
      state.offset = Math.max(0, state.offset + (name === 'next' ? 100 : -100));
      await refresh();
      scrollTo(0, 0);
      return;
    case 'metric':
      state.metric = +a;
      break;
    case 'session':
      return openSession(
        feed.sessions[a].id,
        { view: state.view },
        state.view === 'inline' ? 'eval' : state.view === 'guard' ? 'guard' : 'tree',
      );
    case 'back': {
      const old = state.origin;
      if(old?.url) history.replaceState(null,'',old.url);
      state.view = old?.view || 'list';
      state.origin = null;
      return refresh();
    }
    case 'tab':
      state.tab = a;
      break;
    case 'mode':
      state.waterfall = a === 'time';
      break;
    case 'inspect':
      state.inspect = a;
      break;
    case 'turn':
      if (state.open.has(+a)) state.open.delete(+a);
      else {
        state.open.add(+a);
        state.turn = +a;
        state.pick = 0;
      }
      break;
    case 'step':
      state.open.add(+a);
      state.tab = 'tree';
      state.turn = +a;
      state.pick = +b;
      state.inspect = 'io';
      break;
    default:
      if (!feed.builtin) return qualityAction(name, a, b, target);
  }
  render();
}
document.addEventListener('click', (e) => {
  const target = e.target.closest('[data-do]');
  if (target) act(target.dataset.do, target).catch(problem);
  else if (!e.target.closest('aside')) document.body.classList.remove('showmenu');
});
document.addEventListener('keydown', (e) => {
  if (e.target.matches('tr[data-do]') && ['Enter', ' '].includes(e.key)) {
    e.preventDefault();
    e.target.click();
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && !dialog.open) {
    e.preventDefault();
    act('search').catch(problem);
  }
  if (e.key === 'Escape') document.body.classList.remove('showmenu');
});
document.addEventListener('change', (e) => {
  if (e.target.id === 'days') {
    state.days = +e.target.value;
    refresh().catch(problem);
  }
});
document.documentElement.dataset.theme = localStorage.getItem('observeTheme') || 'dark';
