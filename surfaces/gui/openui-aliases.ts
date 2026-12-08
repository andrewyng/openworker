import path from "node:path";

export function openuiAliases(rootDir: string) {
  const weopenui = path.resolve(rootDir, "../../vendor/weopenui/packages");
  const nm = path.resolve(rootDir, "node_modules");
  const p = (...parts: string[]) => path.join(weopenui, ...parts).replace(/\\/g, "/");
  const m = (...parts: string[]) => path.join(nm, ...parts).replace(/\\/g, "/");
  return [
    // Force a single React 18 instance across surfaces/gui and vendor/weopenui
    // (vendor/weopenui's pnpm store contains React 19 whose Symbol(react.transitional.element)
    // is rejected by React 18's reconciler).
    { find: "react/jsx-dev-runtime", replacement: m("react", "jsx-dev-runtime.js") },
    { find: "react/jsx-runtime", replacement: m("react", "jsx-runtime.js") },
    { find: "react-dom/client", replacement: m("react-dom", "client.js") },
    { find: "react-dom/server", replacement: m("react-dom", "server.js") },
    { find: "react-dom", replacement: m("react-dom", "index.js") },
    { find: /^react$/, replacement: m("react", "index.js") },
    { find: /^react-markdown$/, replacement: m("react-markdown", "index.js") },
    {
      find: "@openuidev/react-ui/layered/styles/index.css",
      replacement: p("react-ui", "dist", "layered", "styles", "index.css"),
    },
    {
      find: "@openuidev/react-ui/index.css",
      replacement: p("react-ui", "dist", "styles", "index.css"),
    },
    {
      find: "@openuidev/react-ui/genui-lib/prompt-options",
      replacement: p("react-ui", "dist", "genui-lib", "prompt-options", "index.mjs"),
    },
    {
      find: "@openuidev/react-ui/genui-lib",
      replacement: p("react-ui", "dist", "genui-lib", "index.mjs"),
    },
    {
      find: "@openuidev/react-ui",
      replacement: p("react-ui", "dist", "index.mjs"),
    },
    {
      find: "@openuidev/react-lang",
      replacement: p("react-lang", "dist", "index.mjs"),
    },
    {
      find: "@openuidev/lang-core",
      replacement: p("lang-core", "dist", "index.mjs"),
    },
    {
      find: "@openuidev/react-headless",
      replacement: p("react-headless", "dist", "index.mjs"),
    },
    {
      find: "@openuidev/react-components/theme",
      replacement: p("react-components", "dist", "theme.mjs"),
    },
    {
      find: "@openuidev/react-components",
      replacement: p("react-components", "dist", "index.mjs"),
    },
    {
      find: "@openuidev/devtools",
      replacement: p("devtools", "dist", "index.mjs"),
    },
    {
      find: "@openuidev/observability",
      replacement: p("observability", "dist", "index.mjs"),
    },
  ];
}
