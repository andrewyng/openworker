import { HarnessError, record } from "./types.js";

export interface ApplicationServiceConfig {
  kind: "pii" | "web_search";
  endpoint: string;
  /** Name of a host environment variable. Never pass a credential here. */
  credentialEnv?: string;
  timeoutMs?: number;
}
export interface PiiContext { sandboxId: string; sessionId: string }
export interface PiiSpan {
  entityType: string;
  /** Half-open Unicode code point offsets. */
  start: number;
  end: number;
  score: number | null;
}
export interface PiiTransform {
  text: string;
  changed: boolean;
  entityCounts: Record<string, number>;
  replacementCount: number;
}
export interface PiiCapabilities {
  implementation: string;
  version: string;
  languages: string[];
  entitiesByLanguage: Record<string, string[]>;
  pseudonymFormats: string[];
  entityPolicies: Record<string, { restore: boolean; operator: string; params: Record<string, boolean | string> }>;
}
export interface PiiClient {
  live(): Promise<void>;
  ready(): Promise<void>;
  capabilities(): Promise<PiiCapabilities>;
  detect(text: string, language: string): Promise<{ spans: PiiSpan[] }>;
  mask(text: string, language: string, context: PiiContext): Promise<PiiTransform>;
  unmask(text: string, context: PiiContext): Promise<PiiTransform>;
}
export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  source: string;
  rank?: number;
  publishedAt?: string;
}
export interface WebSearchClient {
  search(query: string): Promise<{ provider: string; results: SearchResult[] }>;
}
export interface ApplicationServices {
  pii(name: string): Promise<PiiClient>;
  webSearch(name: string): Promise<WebSearchClient>;
}
export interface OwnedApplicationServices extends ApplicationServices {
  configure(name: string, config: ApplicationServiceConfig): Promise<void>;
}

type Request = (method: string, input: Record<string, unknown>) => Promise<unknown>;

function checkName(name: string) {
  if (typeof name !== "string" || !/^[a-z0-9-]{1,80}$/.test(name))
    throw new HarnessError("InvalidInput", "Invalid application service name");
}
function check(valid: unknown): asserts valid {
  if (!valid) throw new HarnessError("Protocol", "Invalid application service response");
}
function string(value: unknown): string {
  check(typeof value === "string");
  return value;
}
function count(value: unknown): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}
function strings(value: unknown): string[] {
  check(Array.isArray(value));
  return value.map(string);
}
function mapValues<T>(value: unknown, parse: (v: unknown) => T): Record<string, T> {
  return Object.fromEntries(Object.entries(record(value)).map(([k, v]) => [k, parse(v)]));
}
function scope(context: PiiContext) {
  return { sandbox_id: context.sandboxId, session_id: context.sessionId };
}
function transform(value: unknown): PiiTransform {
  const data = record(value);
  check(typeof data.changed === "boolean");
  return { text: string(data.text), changed: data.changed,
    entityCounts: mapValues(data.entity_counts, count), replacementCount: count(data.replacement_count) };
}
function pii(call: Request): PiiClient {
  return {
    async live() { record(await call("live", {})); },
    async ready() { record(await call("ready", {})); },
    async capabilities() {
      const c = record(await call("capabilities", {}));
      return {
        implementation: string(c.implementation), version: string(c.version),
        languages: strings(c.languages), entitiesByLanguage: mapValues(c.entities_by_language, strings),
        pseudonymFormats: strings(c.pseudonym_formats),
        entityPolicies: mapValues(c.entity_policies, value => {
          const policy = record(value);
          check(typeof policy.restore === "boolean");
          return { restore: policy.restore, operator: string(policy.operator),
            params: mapValues(policy.params, v => typeof v === "boolean" ? v : string(v)) };
        }),
      };
    },
    async detect(text, language) {
      const { spans } = record(await call("detect", { text, language }));
      check(Array.isArray(spans));
      const length = Array.from(text).length;
      return { spans: spans.map(value => {
        const span = record(value);
        const start = count(span.start), end = count(span.end), score = span.score ?? null;
        check(start < end && end <= length);
        check(score === null || (typeof score === "number" && score >= 0 && score <= 1));
        return { entityType: string(span.entity_type), start, end, score };
      }) };
    },
    async mask(text, language, context) {
      return transform(await call("mask", { text, language, context: scope(context) }));
    },
    async unmask(text, context) {
      return transform(await call("unmask", { text, context: scope(context) }));
    },
  };
}
function webSearch(call: Request): WebSearchClient {
  return {
    async search(query) {
      const { provider, results } = record(await call("search", { query }));
      check(Array.isArray(results) && results.length <= 20);
      return { provider: string(provider), results: results.map(value => {
        const hit = record(value);
        const url = string(hit.url);
        check(URL.canParse(url));
        const parsed = new URL(url);
        check(["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password);
        return {
          title: string(hit.title), url, snippet: string(hit.snippet), source: string(hit.source),
          ...(hit.rank === undefined ? {} : { rank: count(hit.rank) }),
          ...(hit.published_at === undefined ? {} : { publishedAt: string(hit.published_at) }),
        };
      }) };
    },
  };
}

export function applicationServices(info: (name: string) => Promise<unknown>,
  invoke: (name: string, method: string, input: Record<string, unknown>) => Promise<unknown>): ApplicationServices {
  async function lookup(name: string, kind: ApplicationServiceConfig["kind"]): Promise<Request> {
    checkName(name);
    const result = record(await info(name));
    check(result.name === name);
    if (result.kind !== kind) throw new HarnessError("Setup", "Application service kind mismatch");
    return (method, input) => invoke(name, method, input);
  }
  return {
    async pii(name) { return pii(await lookup(name, "pii")); },
    async webSearch(name) { return webSearch(await lookup(name, "web_search")); },
  };
}

export function ownedApplicationServices(request: Request): OwnedApplicationServices {
  return {
    ...applicationServices(name => request("service/info", { name }),
      (name, method, input) => request("service/call", { name, method, input })),
    async configure(name, config) {
      checkName(name);
      const result = record(await request("service/configure", { name, config }));
      check(result.configured === true);
    },
  };
}
