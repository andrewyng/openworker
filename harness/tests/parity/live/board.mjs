import { spawn, execFileSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { serve } from './serve.mjs';

export async function withBoard(context, exercise) {
  const { root, token, model, endpoints } = context;
  const cwd = join(root, 'repo'),
    home = join(root, 'home');
  await mkdir(cwd);
  await mkdir(home);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('commit', '--allow-empty', '-qm', 'Initial');
  const cli = spawn(
    process.execPath,
    [
      resolve('../workerbots/dist/main.js'),
      'serve',
      '--connect',
      endpoints.Server,
      '--model',
      'serve/' + model,
      '--sandbox',
      'off',
      '--approval-mode',
      'ask',
    ],
    {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        HOME: home,
        PATH: process.env.PATH,
        NO_COLOR: '1',
        OW_APP_TOKEN: token,
        OPENWORKER_CLI_HOME: join(home, 'cli'),
        OPENWORKER_EXECUTABLE: resolve('target/release/openworker-harness'),
      },
    },
  );
  let output = '',
    errors = '';
  cli.stdout.on('data', (chunk) => (output += chunk));
  cli.stderr.on('data', (chunk) => (errors += chunk));
  const started = Date.now();
  const alive = () => {
    if (cli.exitCode !== null || cli.signalCode || Date.now() - started > 480000)
      throw Error(
        'Board unavailable: ' +
          errors
            .replaceAll(token, '[secret]')
            .replaceAll(/http\S+/g, '[url]')
            .slice(-850),
      );
  };
  try {
    let file;
    while (!(file = output.match(/^Private operator link saved in (.+)$/m)?.[1])) {
      alive();
      await pause(300);
    }
    const base = new URL(JSON.parse(await readFile(file, 'utf8')).operator);
    const key = new URLSearchParams(base.hash.slice(1)).get('write');
    base.hash = '';
    assert.ok(key);
    assert.equal(base.hostname, '127.0.0.1');
    console.log('Board ready on loopback');
    const snapshot = async () => {
      alive();
      return (await fetch(new URL('snapshot.json', base))).json();
    };
    const post = async (api, body) => {
      const res = await fetch(new URL('api/' + api, base), {
        method: 'POST',
        headers: { Origin: base.origin, 'X-OpenWorker-Write': key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw Error('Board ' + api + ' ' + res.status + ' ' + (await res.text()).slice(0, 200));
    };
    let last = '';
    const until = async (test) => {
      for (;;) {
        const view = await snapshot();
        const turn = view.sessionTrace.turns.at(-1);
        const progress = JSON.stringify([
          turn?.status,
          turn?.events?.at(-1)?.label,
          view.workBoard.items.map((i) => [i.id, i.status, i.revision]),
          view.approvals.map((a) => a.tool),
        ]);
        if (progress !== last) {
          console.log(progress);
          last = progress;
        }
        if (turn?.status === 'failed')
          throw Error('Connected turn failed: ' + JSON.stringify(turn).slice(-700));
        if (await test(view, turn)) return view;
        await pause(1000);
      }
    };
    return await exercise({ snapshot, post, until, git, cwd });
  } finally {
    if (cli.exitCode === null && !cli.signalCode) {
      const done = once(cli, 'exit');
      cli.kill('SIGTERM');
      const timer = setTimeout(() => cli.kill('SIGKILL'), 12000);
      await done;
      clearTimeout(timer);
    }
  }
}
