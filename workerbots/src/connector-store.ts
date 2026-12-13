import Database from "better-sqlite3";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import { readJson, UsageError, writeJsonAtomic } from "./config.js";

export type ConnectorTool = Pick<Tool, "name" | "description" | "inputSchema">;
export type ConnectorGrant = { connection: string; tool: string };
export type ConnectorRecord = {
  id: string;
  label: string;
  endpoint: string;
  auth: "none" | "oauth";
  status: "connected" | "disconnected" | "needs-sign-in";
  tools: ConnectorTool[];
};
export type ConnectorCredentials = {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  discovery?: OAuthDiscoveryState;
  redirect?: string;
};
export interface ConnectorCredentialStore {
  read(id: string): Promise<ConnectorCredentials>;
  save(id: string, value: ConnectorCredentials): Promise<void>;
  remove(id: string): Promise<void>;
}

const connectorId = /^[a-f0-9]{32}$/;
export const connectorToolName = /^[a-zA-Z0-9_.-]{1,128}$/;

export function parseConnectorGrants(value: unknown): ConnectorGrant[] {
  if (!Array.isArray(value) || value.length > 100) throw new UsageError("Choose up to 100 MCP tools for a role.");
  const grants = new Map<string, ConnectorGrant>();
  for (const item of value) {
    if (!item || typeof item.connection !== "string" || !connectorId.test(item.connection) ||
        typeof item.tool !== "string" || !connectorToolName.test(item.tool))
      throw new UsageError("Choose tools from the available MCP connections.");
    grants.set(item.connection + "/" + item.tool, { connection: item.connection, tool: item.tool });
  }
  return [...grants.values()].sort((a, b) => a.connection.localeCompare(b.connection) || a.tool.localeCompare(b.tool));
}

function keyring(home: string): ConnectorCredentialStore {
  const prefix = createHash("sha256").update(home).digest("hex").slice(0, 24);
  const dir = join(home, "mcp-credentials");
  const path = (id: string) => join(dir, id + ".json");
  async function entry(id: string) {
    const { AsyncEntry } = await import("@napi-rs/keyring");
    return new AsyncEntry("OpenWorker Agent Teams MCP", prefix + "/" + id);
  }
  return {
    async read(id) {
      const stored = readJson<{ nonce: string; tag: string; payload: string } | null>(path(id), null);
      if (!stored) return {};
      const password = await (await entry(id)).getPassword();
      if (!password) return {};
      const decipher = createDecipheriv("aes-256-gcm", Buffer.from(password, "base64url"), Buffer.from(stored.nonce, "base64url"));
      decipher.setAAD(Buffer.from(id));
      decipher.setAuthTag(Buffer.from(stored.tag, "base64url"));
      const data = Buffer.concat([decipher.update(Buffer.from(stored.payload, "base64url")), decipher.final()]);
      return JSON.parse(data.toString("utf8")) as ConnectorCredentials;
    },
    async save(id, value) {
      // OAuth responses can exceed system credential item limits. Keep only the encryption key there.
      const item = await entry(id);
      let password = await item.getPassword();
      if (!password) {
        password = randomBytes(32).toString("base64url");
        await item.setPassword(password);
      }
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", Buffer.from(password, "base64url"), nonce);
      cipher.setAAD(Buffer.from(id));
      const payload = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeJsonAtomic(path(id), { nonce: nonce.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), payload: payload.toString("base64url") });
    },
    async remove(id) {
      await (await entry(id)).deletePassword();
      rmSync(path(id), { force: true });
    },
  };
}

/** Share connection metadata across Boards in one CLI home. OAuth data stays in the OS keyring. */
export class ConnectorStore {
  private database?: Database.Database;
  readonly credentials: ConnectorCredentialStore;

  constructor(private readonly home: string, credentials?: ConnectorCredentialStore) {
    this.credentials = credentials ?? keyring(home);
  }

  private db() {
    if (!this.database) {
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
      const path = join(this.home, "mcp-connections.sqlite");
      closeSync(openSync(path, "a", 0o600));
      if (process.platform !== "win32") chmodSync(path, 0o600);
      this.database = new Database(path, { timeout: 5000 });
      this.database.exec("CREATE TABLE IF NOT EXISTS connections (id TEXT PRIMARY KEY, record TEXT NOT NULL)");
    }
    return this.database;
  }

  list(): ConnectorRecord[] {
    return (this.db().prepare("SELECT record FROM connections").all() as { record: string }[])
      .map(row => JSON.parse(row.record) as ConnectorRecord)
      .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  }

  get(id: string): ConnectorRecord | undefined {
    const row = this.db().prepare("SELECT record FROM connections WHERE id = ?").get(id) as { record: string } | undefined;
    return row && JSON.parse(row.record) as ConnectorRecord;
  }

  save(row: ConnectorRecord): void {
    this.db().prepare("INSERT INTO connections (id, record) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET record = excluded.record")
      .run(row.id, JSON.stringify(row));
  }

  /** Serialize OAuth exchanges and refreshes across projects sharing a connector. */
  async withCredentialLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (!connectorId.test(id)) throw new UsageError("Choose a saved MCP connection.");
    const dir = join(this.home, "mcp-locks");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, id);
    closeSync(openSync(path, "a", 0o600));
    let unlock: () => Promise<void>;
    try {
      unlock = await lockfile.lock(path, { retries: { retries: 12, factor: 1.4, minTimeout: 100, maxTimeout: 1500 } });
    } catch {
      throw new UsageError("This MCP connection is busy. Try again shortly.");
    }
    try {
      return await work();
    } finally {
      await unlock();
    }
  }

  close(): void {
    this.database?.close();
    this.database = undefined;
  }
}
