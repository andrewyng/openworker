// Produce a portable, offline design review. The source Observe assets remain untouched.
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const [seed, out] = process.argv.slice(2);
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const ui = (p) => read('../../observe/ui/' + p);
let app = ui('app.js'),
  quality = ui('quality.js'),
  html = ui('index.html');
function between(source, a, b, text) {
  const i = source.indexOf(a),
    j = source.indexOf(b, i + 1);
  assert(i >= 0 && j > i, a);
  return source.slice(0, i) + text + source.slice(j);
}
app = between(app, 'const token =', 'const state =', '');
app = between(app, 'async function request(', 'const post =', '');
app = between(app, 'function shell()', 'async function refresh()', read('shell.js') + '\n');
app = app.replace(
  'const active = id === state.view',
  "const active = (id==='agents' && state.view==='edit') || id===state.view",
);
app = app
  .replace("view: 'home',", "view: 'overview',")
  .replace(
    "document.title = titles[state.view] + ' · OpenWorker Observe';",
    "document.title = titles[state.view] + ' · OpenWorker preview';",
  );
app = app.replace('switch (name) {', "if(name==='dev')return developerAction(a,b);\n switch (name) {");
quality = quality.replaceAll("lib.schedules?btn", "false?btn").replace(/\nif\s*\(!document\.currentScript[^\n]*refresh\(\)\.catch\(problem\);/, '\n')
 .replaceAll("typeof comparisonHead==='function'","false")
 .replaceAll("typeof comparedAction==='function'","false");
quality = between(
  quality,
  '    const local = false && paired',
  '    return (\n      content +',
  `    const local = false; const content = paired ? comparisonHead() : head('Evaluations',cta('newrun','Run evaluation','Play'),'Grade saved answers or test one variation on a dataset.');\n`,
);
quality = quality
  .replace("(paired ? '<h2 class=\"below section-title\">Version comparisons</h2>' : '') +", '')
  .replaceAll('Compare versions', 'New comparison')
  .replaceAll('version comparisons', 'comparisons')
  .replaceAll('version comparisons', 'comparisons')
  .replaceAll('Reference version', 'Reference variation')
  .replaceAll('Test version', 'Test variation')
  .replaceAll('Run one agent version', 'Test one variation')
  .replaceAll('Versions', 'Variations')
  .replaceAll('agent versions', 'variations')
  .replace(
    'Run requests on the configured executor. Tools may have side effects.',
    'Simulate the selected variations with example replies. No model calls.',
  )
  .replace(
    "cta('newpolicy', 'New online eval')",
    "btn('dev:groups','Compare groups','GitCompareArrows')+cta('newpolicy','New online eval')",
  )
  .replace(
    "const title = comparing ? 'New comparison' : 'Run evaluation';",
    "const title = comparing ? 'New comparison' : 'Run evaluation';",
  )
  .replace(
    "const heading =\n    back('view:' + state.view, title) +",
    "const heading =\n    back('view:' + state.view, title) +",
  )
  .replace(
    "btn('runinfo', 'Run details', 'ListChecks') +",
    "(comparedAction(cfg)) + btn('runinfo', 'Run details', 'ListChecks') +",
  )
  .replace("if (el.id === 'sheetSearch')", "if (el.id === 'sheetSearch')");
const css =
  ui('ui.css').replace(
    /url\(\/assets\/(inter-\d+.woff2)\)/g,
    (_, font) =>
      'url(data:font/woff2;base64,' +
      readFileSync(new URL('../../../surfaces/gui/src/fonts/' + font, import.meta.url)).toString('base64') +
      ')',
  ) +
  '\n' +
  read('workspace.css');
const js = [
  app,
  quality,
  'const seedData=' + JSON.stringify(JSON.parse(readFileSync(seed))) + ';',
  read('mock-data.js'),
  read('workspace.js'),
  'refresh().catch(problem);',
].join('\n');
new Function(js);
html = html
  .replace(
    '<link rel="stylesheet" href="/assets/ui.css">',
    () =>
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; img-src data:; base-uri 'none'; form-action 'none'\"><style>" +
      css +
      '</style>',
  )
  .replace(
    '<script src="/assets/app.js"></script>',
    () => '<script>' + js.replaceAll('</script', '<\\/script') + '</script>',
  )
  .replace('<script src="/assets/quality.js"></script>', '');
writeFileSync(out, html);
