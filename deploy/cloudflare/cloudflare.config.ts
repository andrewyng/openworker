import { defineConfig, bindings } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

export default defineConfig({
  accountId: "780d8c571671c145bb17ef1d97ea24e3",
  worker: {
    name: "wecoworker",
    compatibilityDate: "2026-12-08",
    entrypoint,
    domains: ["coworker.weaid.ai"],
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/download", "/download/*", "/landing", "/v1/*", "/ws/*", "/auth/*", "/oauth/*"],
    },
    env: {
      ASSETS: bindings.assets(),
      BACKEND_ORIGIN: bindings.text("https://api-coworker.weaid.ai"),
      ALLOWED_EMAIL: bindings.text("happytalkman@gmail.com"),
      COWORKER_API_TOKEN: bindings.secret(),
    },
    observability: {
      enabled: true,
      traces: {
        enabled: true,
      },
    },
  },
});
