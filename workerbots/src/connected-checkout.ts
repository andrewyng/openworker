import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ApplicationTools, Json } from '@openworkerai/harness-sdk';

// Only the assigned local worktree is in scope. Never accept a shell
// command, pathspec or a model-selected Git directory from Serve.
export function checkoutTools(readOnly: boolean): ApplicationTools {
  const group: ApplicationTools = { namespace: 'checkout', tools: {} };
  const text = { type: 'string' };
  for (const edit of readOnly ? [false] : [false, true]) {
    const properties: Record<string, Json> = { file: text };
    if (edit) Object.assign(properties, { before: text, after: text, head: text });
    group.tools[edit ? 'replace_and_commit' : 'read'] = {
      description: edit
        ? 'Replace one unique text passage and commit only that file in the assigned checkout. Copy head from checkout_read.'
        : 'Read a top-level tracked text file in this assignment and return the full head commit.',
      inputSchema: {
        type: 'object',
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
      async execute({ file, before, after, head }, { workspace, signal }): Promise<Json> {
        if (
          typeof file !== 'string' ||
          !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(file) ||
          !constants.O_NOFOLLOW
        )
          return { error: 'Choose a top-level tracked file.' };
        const cwd = await realpath(workspace);
        const git = async (...args: string[]) =>
          (
            await promisify(execFile)('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
              cwd,
              signal,
              timeout: 15000,
              maxBuffer: 128000,
              env: { HOME: process.env.HOME, PATH: process.env.PATH, LANG: 'C', GIT_TERMINAL_PROMPT: '0' },
            })
          ).stdout.trim();
        if (
          (await git('rev-parse', '--show-toplevel')) !== cwd ||
          !/^100(644|755) /.test(await git('ls-files', '--stage', '--', file))
        )
          return { error: 'Only regular tracked files in the assignment root are supported.' };
        const commit = await git('rev-parse', 'HEAD');
        const fd = await open(
          join(cwd, file),
          constants.O_NOFOLLOW | constants.O_NONBLOCK | (edit ? constants.O_RDWR : constants.O_RDONLY),
        );
        try {
          const info = await fd.stat();
          if (!info.isFile() || info.nlink !== 1 || info.size > 32768)
            return { error: 'Expected a private text file up to 32 KiB.' };
          const bytes = Buffer.alloc(info.size + 1);
          if ((await fd.read(bytes, 0, bytes.length, 0)).bytesRead !== info.size)
            return { error: 'File changed.' };
          const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            bytes.subarray(0, info.size),
          );
          if (content.includes('\0')) return { error: 'Binary file.' };
          if (!edit) {
            if (
              (await git('status', '--porcelain', '--untracked-files=no')) ||
              (await git('rev-parse', 'HEAD')) !== commit
            )
              return { error: 'The checkout must match its committed revision.' };
            const changedFiles = await git(
              'diff-tree',
              '--root',
              '--no-commit-id',
              '--name-only',
              '-r',
              commit,
            );
            return { head: commit, content, changedFiles };
          }
          if (
            commit !== head ||
            typeof before !== 'string' ||
            !before ||
            typeof after !== 'string' ||
            before === after ||
            after.includes('\0') ||
            content.indexOf(before) < 0 ||
            content.indexOf(before) !== content.lastIndexOf(before) ||
            (await git('status', '--porcelain', '--untracked-files=no')) ||
            (await git('rev-parse', 'HEAD')) !== commit
          )
            return { error: 'Read the latest clean revision and choose one unique passage.' };
          const updated = Buffer.from(content.replace(before, () => after));
          if (updated.length > 32768) return { error: 'Result too large.' };
          signal.throwIfAborted();
          await fd.writeFile(updated);
          await fd.truncate(updated.length);
        } finally {
          await fd.close();
        }
        await git('commit', '--only', '-m', 'Update ' + file, '--', file);
        return { commit: await git('rev-parse', 'HEAD') };
      },
    };
  }
  return group;
}
