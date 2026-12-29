function shell() {
  const section = (name, items) =>
    `<div class="navgroup"><div class="navtitle">${name}</div>${items.map((i) => nav(...i)).join('')}</div>`;
  const dark = document.documentElement.dataset.theme === 'dark';
  app.innerHTML = `<header class="top"><div class="group">${ib('menu', 'PanelLeft', 'Open navigation').replace('iconbutton', 'iconbutton mobile')}${button('view:overview', logo + 'OpenWorker', 'brand')}<i class="divider"></i>${hub.header()}</div>
 ${button('search', icon('Search') + '<span>Search sessions</span><kbd>⌘ K</kbd>', 'search', 'Search sessions')}
 <div class="toptools">${button('dev:help', '<i class="dot green"></i> Standalone', 'mockbadge', 'Workspace guide')}<i class="divider"></i>${ib('theme', dark ? 'Sun' : 'Moon', 'Change theme')}</div></header>
 <aside>${nav('overview', 'LayoutDashboard')}
 ${section('Build', [
   ['agents', 'Bot'],['variations','GitBranch'],
   ['models', 'Box'],
   ['tools', 'Wrench'],
   ['skills', 'BookOpen'],
   ['policies', 'ShieldCheck'],
 ])}
 ${section('Observe', [
   ['home', 'ChartNoAxesCombined'],
   ['list', 'MessagesSquare'],['sources','Cable'],
   ['inline', 'FlaskConical'],
   ['guard', 'ShieldAlert'],
 ])}
 ${section('Evaluate', [
   ['test_sets', 'Database'],
   ['rubrics', 'ListChecks'],
   ['runs', 'FlaskConical'],
   ['comparisons', 'GitCompareArrows'],
 ])}
 ${section('Monitor', [
   ['online', 'Radio'],
   ['review', 'ClipboardCheck'],
 ])}
 <div class="navfoot">${nav('settings','Settings')}${btn('dev:connect', '<span>Connect app</span>', 'CodeXml', 'navlink')}<div class="spread"><small>Local server</small>${ib('collapse', 'PanelLeft', 'Collapse sidebar')}</div></div></aside>
 <main><div class="inner" id="main"></div></main>`;
  render();
}
