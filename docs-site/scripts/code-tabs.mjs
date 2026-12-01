// HTML comments are invisible on GitHub; the headings/fences remain normal Markdown.
const LABELS = new Map([
  ['TypeScript', 'typescript'], ['Rust', 'rust'],
  ['TypeScript / Electron', 'typescript'], ['Rust / Tauri', 'rust'],
]);
// Keys match the installer's --agent names and src/scripts/code-tabs.ts.
const INSTALL_LABELS = new Map([['Codex', 'codex'], ['Claude Code', 'claude'], ['OpenWorker', 'openworker']]);
export function renderCodeTabs(markdown, page) {
  let group = 0;
  const output = markdown.replace(/^<!-- sdk-(tabs|install-tabs) -->\s*\n([\s\S]*?)^<!-- \/sdk-\1 -->/gm, (_, kind, body) => {
    const install = kind === 'install-tabs';
    const labels = install ? INSTALL_LABELS : LABELS;
    const parts = [...body.matchAll(/^### (.+)\n([\s\S]*?)(?=^### |$(?![\s\S]))/gm)];
    // Language tabs are exactly TypeScript and Rust; install tabs are two or three coding agents.
    const counts = install ? [2, 3] : [2];
    if (!counts.includes(parts.length) || parts.some(p => !labels.has(p[1].trim())))
      throw Error(`Expected ${install ? 'two or three of Codex, Claude Code and OpenWorker' : 'TypeScript and Rust'} in SDK tabs: ${page}`);
    const keys = parts.map(p => labels.get(p[1].trim()));
    if (new Set(keys).size !== parts.length || !body.trimStart().startsWith('### '))
      throw Error(`Duplicate or malformed SDK tabs: ${page}`);
    const id = `${page}-code-${++group}`;
    const buttons = parts.map((p, i) => `<button type="button" role="tab" id="${id}-${keys[i]}-tab" aria-controls="${id}-${keys[i]}-panel" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}" data-language="${keys[i]}">${p[1].trim()}</button>`).join('\n');
    const panels = parts.map((p, i) => `<div role="tabpanel" id="${id}-${keys[i]}-panel" aria-labelledby="${id}-${keys[i]}-tab" data-language-panel="${keys[i]}" tabindex="0">\n\n<h4 class="sdk-tab-fallback">${p[1].trim()}</h4>\n\n${p[2].trim()}\n\n</div>`).join('\n\n');
    // Without JavaScript, every labelled example remains readable.
    return `<div class="sdk-code-tabs${install ? ' sdk-install-tabs' : ''}" data-sdk-tabs data-tab-kind="${install ? 'installer' : 'language'}">\n<div role="tablist" aria-label="${install ? 'Coding agent' : 'Example language'}" hidden>\n${buttons}\n</div>\n\n${panels}\n\n</div>`;
  });
  if (/^<!-- \/?sdk-(?:tabs|install-tabs) -->/m.test(output)) throw Error(`Unclosed SDK tabs: ${page}`);
  return output.replace(/^```rust,(?:ignore|no_run)\s*$/gm, '```rust');
}
