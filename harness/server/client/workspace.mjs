// Application-owned adapters. The server never receives a host path,
// command line or MCP credential. The application explicitly binds a
// private workspace to each session after admission.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const text = { type: 'string' };
const maxBytes = 48 * 1024;
function schema(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}
function check(ok) {
  if (!ok) throw Error('Workspace resource unavailable or stale');
}

export function workspaceTools({ resolveSession, checks = new Map(), mcp = [] }) {
  async function scope(context) {
    context.signal.throwIfAborted();
    const owner = await resolveSession(context.sessionId);
    check(owner && !context.signal.aborted);
    return owner;
  }
  // Only exact, top-level file names in a trusted application-owned directory.
  // The host must ensure exclusive writes and stable directory ownership.
  async function file(args, ctx, writing) {
    const owner = await scope(ctx);
    check(typeof args.name === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(args.name));
    check(owner.files?.get(args.name) === 'edit' || (!writing && owner.files?.get(args.name) === 'read'));
    check(constants.O_NOFOLLOW && (await realpath(owner.root)) === owner.root);
    const fd = await open(
      join(owner.root, args.name),
      constants.O_NOFOLLOW | constants.O_NONBLOCK | (writing ? constants.O_RDWR : constants.O_RDONLY),
    );
    try {
      const info = await fd.stat();
      check(info.isFile() && info.nlink === 1 && info.size <= maxBytes);
      const buf = Buffer.alloc(info.size + 1);
      const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
      check(bytesRead === info.size);
      const bytes = buf.subarray(0, bytesRead);
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      check(!content.includes('\0'));
      const revision = hash(bytes);
      if (!writing) return { revision, content };
      check(
        args.revision === revision &&
          typeof args.before === 'string' &&
          args.before.length > 0 &&
          content.indexOf(args.before) >= 0 &&
          content.indexOf(args.before) === content.lastIndexOf(args.before),
      );
      check(typeof args.after === 'string' && !args.after.includes('\0'));
      const updated = Buffer.from(content.replace(args.before, () => args.after));
      check(updated.length <= maxBytes && (await scope(ctx)) === owner);
      ctx.signal.throwIfAborted();
      await fd.writeFile(updated);
      await fd.truncate(updated.length);
      return { revision: hash(updated) };
    } finally {
      await fd.close();
    }
  }
  const editing = new Set();
  const tools = {
    read_file: {
      description: 'Read a permitted text file with its revision',
      inputSchema: schema({ name: text }),
      execute: (args, ctx) => file(args, ctx, false),
    },
    edit_file: {
      description: 'Replace one exact passage at the supplied revision',
      inputSchema: schema({ name: text, revision: text, before: text, after: text }),
      async execute(args, ctx) {
        const key = (await scope(ctx)).root;
        check(!editing.has(key));
        editing.add(key);
        try {
          return await file(args, ctx, true);
        } finally {
          editing.delete(key);
        }
      },
    },
    read_attachment: {
      description: 'Read a text attachment supplied to this session',
      inputSchema: schema({ id: text }),
      async execute({ id }, ctx) {
        const value = (await scope(ctx)).attachments?.get(id);
        check(typeof value === 'string' && Buffer.byteLength(value) <= maxBytes);
        return { text: value };
      },
    },
  };
  if (checks.size)
    tools.run_check = {
      description: 'Run an application-defined check by name',
      inputSchema: schema({ name: { type: 'string', enum: [...checks.keys()] } }),
      async execute({ name }, ctx) {
        const owner = await scope(ctx);
        check(owner.checks?.has(name) && checks.has(name));
        ctx.signal.throwIfAborted();
        return checks.get(name)(owner, ctx);
      },
    };
  for (const { name, description, inputSchema } of mcp) {
    const key = 'mcp_' + name;
    check(/^[a-zA-Z0-9_]+$/.test(name) && !Object.hasOwn(tools, key));
    tools[key] = {
      description,
      inputSchema,
      async execute(args, ctx) {
        const owner = await scope(ctx);
        check(owner.mcpTools?.has(name));
        return owner.mcp.callTool({ name, arguments: args }, undefined, { signal: ctx.signal });
      },
    };
  }
  for (const descriptor of Object.values(tools)) descriptor.requireDecision = true;
  return tools;
}
