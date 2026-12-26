import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Harness, McpServer } from "@openworkerai/harness-sdk";
import { UsageError, writeJsonAtomic, type ProjectPaths } from "./config.js";

export interface ProjectMcp {
  server: McpServer;
  tools: string[];
}

export function loadMcp(paths: ProjectPaths): ProjectMcp[] {
  const path = join(paths.dir, "mcp.json");
  if (!existsSync(path)) return [];
  try {
    const data: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(data)) throw new Error("Expected a list");
    return data as ProjectMcp[];
  } catch (error) {
    throw new UsageError(`Could not read ${path}. ${(error as Error).message}`);
  }
}

export function mcpFingerprint(servers: ProjectMcp[]): string | undefined {
  return servers.length ? createHash("sha256").update(JSON.stringify(servers)).digest("hex") : undefined;
}

export async function registerMcp(harness: Harness, servers: ProjectMcp[]): Promise<void> {
  for (const { server } of servers) {
    if (server.transport === "stdio") await harness.startMcpServer(server);
    else await harness.connectMcpServer(server);
  }
}

export function mcpCommand(paths: ProjectPaths, words: string[], tools: string[], out: NodeJS.WriteStream): void {
  const [action = "list", name, transport, target, ...args] = words;
  const servers = loadMcp(paths);
  if (action === "list" && words.length <= 1 && !tools.length) {
    if (!servers.length) out.write("No MCP servers configured for this project.\n");
    for (const entry of servers)
      out.write(`${entry.server.name}  ${entry.server.transport}  ${entry.tools.join(", ")}\n`);
    return;
  }
  if (!name || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(name) || name === "coding")
    throw new UsageError("Use a distinct MCP server name with letters, digits, underscores or hyphens.");
  const prior = servers.findIndex(({ server }) => server.name === name);
  if (action === "remove" && words.length === 2 && !tools.length) {
    if (prior === -1) throw new UsageError(`No MCP server named ${name}.`);
    servers.splice(prior, 1);
  } else if (action === "add" && target && (transport === "http" || transport === "stdio")) {
    if (prior !== -1) throw new UsageError("That MCP name is already in use. Pick a new name for a different server.");
    const distinctTools = [...new Set(tools)].sort();
    if (!distinctTools.length || distinctTools.some((tool) => !/^[A-Za-z0-9_-]{1,64}$/.test(tool)))
      throw new UsageError("List the enabled remote tool names using repeatable --tool flags.");
    let server: McpServer;
    if (transport === "stdio") {
      const program = resolve(target);
      if (!existsSync(program) || !statSync(program).isFile())
        throw new UsageError(`MCP executable not found at ${program}.`);
      server = { name, transport: "stdio", program: realpathSync(program), args };
    } else {
      let url: URL;
      try { url = new URL(target); }
      catch { throw new UsageError("Give a loopback HTTP MCP endpoint."); }
      if (args.length || url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.port === "0" || url.username || url.password || url.hash || url.search)
        throw new UsageError("Give one http://127.0.0.1 or http://[::1] MCP endpoint without credentials, a query or a fragment.");
      server = { name, transport: "streamable-http", url: url.href };
    }
    servers.push({ server, tools: distinctTools });
    servers.sort((a, b) => a.server.name.localeCompare(b.server.name));
  } else {
    throw new UsageError("Use mcp list, mcp remove NAME, or mcp add NAME http|stdio TARGET --tool TOOL.");
  }
  writeJsonAtomic(join(paths.dir, "mcp.json"), servers);
  out.write(`MCP server ${name} ${action === "add" ? "added" : "removed"}. Fork an existing session to use the updated tools.\n`);
}
