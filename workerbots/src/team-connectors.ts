import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns";
import { createServer, type Server } from "node:http";
import { BlockList, isIP } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider, type OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { ApplicationTools, Json } from "@openworkerai/harness-sdk";
import { Agent } from "undici";
import { ConnectorStore, connectorToolName, parseConnectorGrants, type ConnectorCredentials, type ConnectorCredentialStore, type ConnectorGrant, type ConnectorRecord, type ConnectorTool } from "./connector-store.js";
import { UsageError } from "./config.js";

const loopback = new Set(["127.0.0.1", "[::1]", "localhost"]);
const timeout = 15_000;
const signInTimeout = 5 * 60_000;
export const connectorListTool = "connectors.list_tools";
export const connectorCallTool = "connectors.call_tool";

const privateNetworks = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["168.63.129.16", 32], ["172.16.0.0", 12], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) privateNetworks.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16],
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) privateNetworks.addSubnet(network, prefix, "ipv6");

function isPrivateAddress(address: string): boolean {
  return privateNetworks.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

// Resolve at connect time so a cross-origin OAuth host cannot rebind to a private address.
const publicRequests = new Agent({ connect: {
  lookup(host, options, done) {
    lookup(host, { ...options, all: true }, (error, addresses) => {
      if (error) return done(error, "", 0);
      const allowed = addresses.filter(item => !isPrivateAddress(item.address));
      const first = allowed[0];
      if (!first) return done(new Error("MCP OAuth requires a public cross-origin endpoint."), "", 0);
      if (options.all) done(null, allowed, 0);
      else done(null, first.address, first.family);
    });
  },
} });

function endpoint(value: unknown): URL {
  const url = typeof value === "string" && value.length <= 2048 && URL.canParse(value.trim())
    ? new URL(value.trim()) : undefined;
  if (!url || url.username || url.password || url.hash || url.search ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback.has(url.hostname))))
    throw new UsageError("Enter an HTTPS or loopback HTTP MCP endpoint without credentials, a query, or a fragment.");
  return url;
}

function safeOAuthUrl(url: URL, origin: URL): boolean {
  if (url.username || url.password) return false;
  if (url.origin === origin.origin) return true;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return url.protocol === "https:" && !loopback.has(url.hostname) && !(isIP(host) && isPrivateAddress(host));
}

function safeFetch(origin: URL, signal?: AbortSignal): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (!safeOAuthUrl(url, origin))
      throw new UsageError("The MCP server requested an unsupported authorization endpoint.");
    const request: RequestInit & { dispatcher?: Agent } = {
      ...init, redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(timeout), ...[signal, init?.signal].filter((s): s is AbortSignal => !!s)]),
      ...(url.origin !== origin.origin ? { dispatcher: publicRequests } : {}),
    };
    return fetch(input, request);
  };
}

function signInNeeded(error: unknown): boolean {
  return error instanceof UnauthorizedError || (error instanceof StreamableHTTPError && error.code === 401);
}

class OAuthSession implements OAuthClientProvider {
  private verifier?: string;
  readonly nonce = randomBytes(32).toString("base64url");
  authorization?: URL;
  dirty = false;

  constructor(readonly data: ConnectorCredentials, readonly remote: URL, private readonly interactive = false) {}
  get redirectUrl() { return this.data.redirect; }
  get clientMetadata() {
    return {
      client_name: "OpenWorker Agent Teams",
      redirect_uris: this.redirectUrl ? [this.redirectUrl] : [],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  state() { return this.nonce; }
  clientInformation() { return this.data.client; }
  saveClientInformation(value: OAuthClientInformationMixed) { this.data.client = value; this.dirty = true; }
  tokens() { return this.data.tokens; }
  saveTokens(value: OAuthTokens) { this.data.tokens = value; this.dirty = true; }
  saveCodeVerifier(value: string) { this.verifier = value; }
  codeVerifier() {
    if (!this.verifier) throw new UsageError("MCP sign-in expired. Start the connection again.");
    return this.verifier;
  }
  discoveryState() { return this.data.discovery; }
  saveDiscoveryState(value: OAuthDiscoveryState) { this.data.discovery = value; this.dirty = true; }
  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (scope === "all" || scope === "client") delete this.data.client;
    if (scope === "all" || scope === "tokens") delete this.data.tokens;
    if (scope === "all" || scope === "discovery") delete this.data.discovery;
    if (scope === "all" || scope === "verifier") this.verifier = undefined;
    this.dirty = true;
  }
  redirectToAuthorization(url: URL) {
    if (!this.interactive) throw new UnauthorizedError("Reconnect this MCP server from the Board.");
    if (!safeOAuthUrl(url, this.remote) || url.searchParams.get("state") !== this.nonce)
      throw new UsageError("The MCP server returned an invalid sign-in address.");
    this.authorization = url;
  }
}

function transport(url: URL, oauth?: OAuthSession, signal?: AbortSignal) {
  return new StreamableHTTPClientTransport(url, { authProvider: oauth, fetch: safeFetch(url, signal) });
}

async function withClient<T>(
  remote: StreamableHTTPClientTransport,
  action: (client: Client) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const client = new Client({ name: "OpenWorker Agent Teams", version: "1.0.0" });
  try {
    await client.connect(remote, { timeout, signal });
    return await action(client);
  } finally {
    if (remote.sessionId) await remote.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  }
}

async function catalog(client: Client): Promise<ConnectorTool[]> {
  const tools = new Map<string, ConnectorTool>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await client.listTools(cursor ? { cursor } : undefined, { timeout });
    for (const { name, description, inputSchema } of result.tools) {
      if (!connectorToolName.test(name) || tools.has(name) || JSON.stringify(inputSchema).length > 16_384) continue;
      tools.set(name, { name, ...(description ? { description: description.slice(0, 1000) } : {}), inputSchema });
      if (tools.size >= 150) return [...tools.values()];
    }
    cursor = result.nextCursor;
    if (!cursor) return [...tools.values()];
  }
  return [...tools.values()];
}

type Pending = {
  state: "sign-in" | "connecting" | "connected" | "failed";
  server: Server;
  timer: ReturnType<typeof setTimeout>;
  url?: string;
  error?: string;
};

type RoleGrantCheck = () => ConnectorGrant[];

function publicResult(result: unknown, credentials?: ConnectorCredentials): Json {
  let encoded = JSON.stringify(result);
  const tokens = credentials?.tokens;
  for (const secret of [tokens?.access_token, tokens?.refresh_token, tokens?.id_token, credentials?.client?.client_secret]) {
    if (secret) encoded = encoded.replaceAll(JSON.stringify(secret).slice(1, -1), "[redacted]");
  }
  return encoded.length > 60_000 ? { error: "The MCP result exceeds the display limit. Request a smaller result." } : JSON.parse(encoded) as Json;
}

export class TeamConnectors {
  private readonly store: ConnectorStore;
  private readonly pending = new Map<string, Pending>();

  constructor(home: string, credentials?: ConnectorCredentialStore) {
    this.store = new ConnectorStore(home, credentials);
  }

  hasActive(grants:ConnectorGrant[] = []) {
    return grants.some(grant=>{
      const connection=this.store.get(grant.connection);
      return connection?.status==="connected" && connection.tools.some(t=>t.name===grant.tool);
    });
  }

  connections() {
    return this.store.list().map(({ tools, ...row }) => ({
      ...row, tools: tools.map(({ name, description }) => ({ name, ...(description ? { description } : {}) })),
    }));
  }

  grants(value: unknown, previous: ConnectorGrant[] = []): ConnectorGrant[] {
    const grants = parseConnectorGrants(value);
    for (const grant of grants) {
      if (previous.some(item => item.connection === grant.connection && item.tool === grant.tool)) continue;
      const connection = this.store.get(grant.connection);
      if (connection?.status !== "connected" || !connection.tools.some(tool => tool.name === grant.tool))
        throw new UsageError("Choose a tool from a connected MCP server.");
    }
    return grants;
  }

  private activeTool(connection: unknown, name: unknown, permitted: RoleGrantCheck) {
    const grant = permitted().find(item => item.connection === connection && item.tool === name);
    const row = grant && this.store.get(grant.connection);
    if (row?.status !== "connected" || !row.tools.some(tool => tool.name === name))
      throw new UsageError("This MCP tool is unavailable to the current assignment.");
    return row;
  }

  catalog(grants:ConnectorGrant[], start:Json|undefined) {
    const tools = grants.flatMap(grant => {
      const connection = this.store.get(grant.connection);
      const tool = connection?.status === "connected" && connection.tools.find(tool => tool.name === grant.tool);
      return tool ? [{ connection: grant.connection, label: connection!.label, ...tool }] : [];
    });
    const offset = typeof start === "number" && Number.isSafeInteger(start) && start >= 0 ? start : 0;
    const page = tools.slice(offset, offset + 3);
    return publicResult({ tools: page, ...(offset + page.length < tools.length ? { nextOffset: offset + page.length } : {}) });
  }

  applicationTools(scope: (session: string) => RoleGrantCheck): ApplicationTools {
    return { namespace: "connectors", tools: {
      list_tools: {
        description: "List the connected MCP tools available to this assignment, including names and input schemas.",
        inputSchema: { type: "object", additionalProperties: false, properties: { offset: { type: "integer", minimum: 0 } } },
        execute: (args, context) => {
          return this.catalog(scope(context.sessionId)(),args.offset);
        },
      },
      call_tool: {
        description: "Call a tool already granted to this role, using its connection ID, name and argument schema.",
        inputSchema: { type: "object", required: ["connection", "tool", "arguments"], additionalProperties: false,
          properties: { connection: { type: "string" }, tool: { type: "string" }, arguments: { type: "object" } } },
        execute: async (args, context) => {
          try {
            const permitted = scope(context.sessionId);
            const row = this.activeTool(args.connection, args.tool, permitted);
            if (typeof args.tool !== "string" || !args.arguments || typeof args.arguments !== "object" || Array.isArray(args.arguments))
              throw new UsageError("Supply the selected tool and its arguments.");
            const name = args.tool, input = args.arguments;
            const invoke = async () => {
              this.activeTool(row.id, name, permitted);
              context.signal.throwIfAborted();
              const url = endpoint(row.endpoint);
              const data = row.auth === "oauth" ? await this.store.credentials.read(row.id) : undefined;
              const oauth = data && new OAuthSession(data, url);
              try {
                if (data && !data.tokens) throw new UnauthorizedError();
                return await withClient(transport(url, oauth, context.signal), async client => {
                  this.activeTool(row.id, name, permitted);
                  context.signal.throwIfAborted();
                  return publicResult(await client.callTool({ name, arguments: input }, undefined, { timeout, signal: context.signal }), data);
                }, context.signal);
              } catch (error) {
                if (oauth && signInNeeded(error) && this.store.get(row.id)?.status === "connected")
                  this.store.save({ ...row, status: "needs-sign-in" });
                throw error;
              } finally {
                if (oauth?.dirty && this.store.get(row.id)?.status !== "disconnected")
                  await this.store.credentials.save(row.id, oauth.data);
              }
            };
            return await (row.auth === "oauth" ? this.store.withCredentialLock(row.id, invoke) : invoke());
          } catch (error) {
            return { error: error instanceof UsageError ? error.message : signInNeeded(error)
              ? "Reconnect this MCP server from Settings."
              : "The MCP tool could not complete. Check the connection before retrying." };
          }
        },
      },
    } };
  }

  async change(action: string, args: Record<string, Json>): Promise<Json> {
    if (action === "connector-list") return { connections: this.connections() };
    if (action === "connector-status") {
      const attempt = this.pending.get(String(args.attempt));
      return { status: attempt?.state ?? "failed", error: attempt?.error ?? (attempt ? null : "This sign-in expired.") };
    }
    if (action === "connector-cancel") {
      const id = String(args.attempt), attempt = this.pending.get(id);
      if (attempt?.state === "sign-in") {
        clearTimeout(attempt.timer);
        attempt.server.close();
        this.pending.delete(id);
      }
      return { status: attempt?.state === "connecting" ? "connecting" : "cancelled" };
    }
    if (action === "connector-connect") {
      const url = endpoint(args.endpoint);
      const label = typeof args.label === "string" ? args.label.trim() : "";
      if (!label || label.length > 80 || /[\x00-\x1f\x7f]/.test(label)) throw new UsageError("Enter a connection name of up to 80 characters.");
      return this.connect({ id: randomBytes(16).toString("hex"), endpoint: url.href, label, auth: "none", status: "connected", tools: [] });
    }
    const row = this.store.get(String(args.connection));
    if (!row) throw new UsageError("Choose a saved MCP connection.");
    if (action === "connector-reconnect") return this.connect(row, row);
    if (action === "connector-disconnect") {
      this.store.save({ ...row, status: "disconnected" });
      if (row.auth === "oauth") await this.store.withCredentialLock(row.id, () => this.store.credentials.remove(row.id));
      return { status: "disconnected" };
    }
    throw new UsageError("Choose an MCP connection action.");
  }

  private unchanged(id: string, previous?: ConnectorRecord) {
    if (JSON.stringify(this.store.get(id)) !== JSON.stringify(previous))
      throw new UsageError("The connection changed. Open it again.");
  }

  private async connect(row: ConnectorRecord, previous?: ConnectorRecord): Promise<Json> {
    const url = endpoint(row.endpoint);
    if (row.auth === "none") {
      try {
        const tools = await withClient(transport(url), catalog);
        this.unchanged(row.id, previous);
        this.store.save({ ...row, status: "connected", tools });
        return { status: "connected" };
      } catch (error) {
        if (!signInNeeded(error)) throw new UsageError("Could not read tools from this Streamable HTTP MCP endpoint.");
      }
    }
    if ([...this.pending.values()].filter(item => ["sign-in", "connecting"].includes(item.state)).length >= 5)
      throw new UsageError("Finish an existing MCP sign-in first.");
    const oauth = new OAuthSession({}, url, true);
    const attemptId = randomBytes(16).toString("hex");
    let remote: StreamableHTTPClientTransport;
    let expectedHost = "";
    const server = createServer({ headersTimeout: 4000 }, (request, response) => {
      const callback = URL.canParse(request.url ?? "/", "http://127.0.0.1")
        ? new URL(request.url ?? "/", "http://127.0.0.1") : new URL("http://127.0.0.1/");
      const match = callback.searchParams.get("state");
      const code = callback.searchParams.get("code");
      const issuer = oauth.data.discovery?.authorizationServerMetadata;
      const iss = callback.searchParams.get("iss");
      const expectedIssuer = issuer?.issuer ?? oauth.data.discovery?.authorizationServerUrl;
      const issuerRequired = issuer && "authorization_response_iss_parameter_supported" in issuer &&
        issuer.authorization_response_iss_parameter_supported === true;
      const validIssuer = iss === null ? !issuerRequired : iss === expectedIssuer;
      response.setHeader("Content-Type", "text/plain; charset=utf-8");
      response.setHeader("Cache-Control", "no-store");
      if (request.method !== "GET" || request.headers.host !== expectedHost || callback.pathname !== "/callback" ||
          pending.state !== "sign-in" || !oauth.authorization || !match || !/^[A-Za-z0-9_-]{43}$/.test(match) ||
          !timingSafeEqual(Buffer.from(match, "utf8"), Buffer.from(oauth.nonce, "utf8")) || !validIssuer ||
          ["code", "state", "iss", "error"].some(key => callback.searchParams.getAll(key).length > 1)) {
        response.writeHead(400).end("MCP sign-in could not be confirmed. Return to the Board to reconnect.");
        return;
      }
      if (callback.searchParams.has("error") || !code || code.length > 4096) {
        pending.state = "failed";
        pending.error = "MCP sign-in did not complete. Return to the Board to reconnect.";
        response.writeHead(400).end(pending.error);
        server.close();
        return;
      }
      pending.state = "connecting";
      response.end("Sign-in received. Return to the Board to finish connecting.");
      server.close();
      void this.finishSignIn(row, previous, pending, oauth, remote, code);
    });
    const timer = setTimeout(() => {
      server.close();
      this.pending.delete(attemptId);
    }, signInTimeout);
    timer.unref();
    const pending: Pending = { server, timer, state: "sign-in" };
    this.pending.set(attemptId, pending);
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error) => reject(error);
        server.once("error", failed);
        server.listen(0, "127.0.0.1", () => { server.off("error", failed); resolve(); });
      });
      server.unref();
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Callback unavailable.");
      expectedHost = "127.0.0.1:" + address.port;
      oauth.data.redirect = "http://" + expectedHost + "/callback";
      remote = transport(url, oauth);
      try {
        await withClient(remote, catalog);
        throw new Error("No sign-in request.");
      } catch (error) {
        if (!oauth.authorization) throw error;
      }
      pending.url = oauth.authorization.href;
      return { status: "sign-in", url: pending.url, attempt: attemptId };
    } catch {
      clearTimeout(timer);
      server.close();
      this.pending.delete(attemptId);
      throw new UsageError("Could not start MCP OAuth. Check that the endpoint supports browser sign-in and client registration.");
    }
  }

  private async finishSignIn(row: ConnectorRecord, previous: ConnectorRecord | undefined, pending: Pending,
    oauth: OAuthSession, remote: StreamableHTTPClientTransport, code: string) {
    try {
      await this.store.withCredentialLock(row.id, async () => {
        this.unchanged(row.id, previous);
        await remote.finishAuth(code);
        if (!oauth.data.tokens) throw new Error("No authorization tokens.");
        const url = endpoint(row.endpoint);
        const tools = await withClient(transport(url, new OAuthSession(oauth.data, url)), catalog);
        this.unchanged(row.id, previous);
        await this.store.credentials.save(row.id, oauth.data);
        try {
          this.unchanged(row.id, previous);
          this.store.save({ ...row, auth: "oauth", status: "connected", tools });
        } catch (error) {
          if (previous?.auth !== "oauth") await this.store.credentials.remove(row.id);
          throw error;
        }
      });
      pending.state = "connected";
    } catch (error) {
      pending.state = "failed";
      pending.error = error instanceof UsageError ? error.message : "Could not complete MCP sign-in or save its credentials in the system credential store.";
    } finally {
      delete pending.url;
    }
  }

  close() {
    for (const attempt of this.pending.values()) { clearTimeout(attempt.timer); attempt.server.close(); }
    this.pending.clear();
    this.store.close();
  }
}
