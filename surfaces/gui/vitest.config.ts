import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { openuiAliases } from "./openui-aliases";

// Standalone test config (kept separate from vite.config.ts so the production `vite build` is
// untouched). Reused by later frontend phases — add new `*.test.tsx` files under src/.
export default defineConfig({
  plugins: [react()],
  resolve: {
    dedupe: ["react", "react-dom", "zod", "zustand"],
    alias: openuiAliases(__dirname),
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test-setup.ts"],
    server: {
      deps: {
        inline: [/@openuidev/, /vendor[\\/]weopenui/],
      },
    },
  },
});
