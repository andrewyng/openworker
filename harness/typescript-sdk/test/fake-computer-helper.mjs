// Stands in for the computer-use helper program: the same lines in and out,
// with no screen. One session holds access at a time, as in the real one.
// FAKE_STOP_AFTER_MS: access ends by itself that long after it was given, as
// when the person presses the stop keys. FAKE_PROTOCOL: say another protocol.
import { createInterface } from 'node:readline';

const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('pixels')]).toString('base64');
let lease; // { session, control, scope, until }
let ended = [];
let lastEnd; // [session, reason]
const end = (reason, recorded = false) => {
  if (!lease) return;
  if (!recorded) ended.push({ session: lease.session, change: { action: 'ended', reason } });
  lastEnd = [lease.session, reason];
  lease = undefined;
};
const active = (session) => lease?.session === session;
const status = (session) =>
  active(session)
    ? { enabled: true, control: lease.control, consent: lease.scope, remaining_seconds: Math.ceil((lease.until - Date.now()) / 1000), paused: false }
    : { enabled: false, reason: lastEnd?.[0] === session ? lastEnd[1] : 'not_enabled' };
const out = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const refuse = (id, code, message) => out({ id, error: { code, message } });

function control(session, request) {
  if (request.action === 'enable') {
    if (lease && lease.session !== session) return { error: ['computer_busy', 'Another conversation holds screen access'] };
    lease = { session, control: request.allow_input, scope: request.scope, until: Date.now() + request.duration_seconds * 1000 };
    if (process.env.FAKE_STOP_AFTER_MS) setTimeout(() => end('emergency_stop'), Number(process.env.FAKE_STOP_AFTER_MS));
    return {
      record: { action: 'enable', input: request.allow_input, duration_seconds: request.duration_seconds, scope: request.scope, enabled: true },
      keeps_images: false,
      response: status(session),
    };
  }
  if (request.action === 'disable') {
    if (active(session)) end('stopped', true);
    return { record: { action: 'disable' }, keeps_images: false, response: status(session) };
  }
  if (request.action === 'status') return { record: null, keeps_images: true, response: status(session) };
  if (request.action === 'hold' || request.action === 'release')
    return { record: null, keeps_images: true, response: { paused: request.action === 'hold' } };
  return { error: ['invalid_control', 'Unknown control request'] };
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  const { id, method, session } = request;
  if (method === 'hello')
    return out({
      id,
      result: {
        protocol: Number(process.env.FAKE_PROTOCOL ?? 1),
        tool: { qualified_name: 'computer.use', description: 'Use the computer.', input_schema: { type: 'object' }, version: '1' },
        platform: 'windows',
      },
    });
  if (method === 'control') {
    const done = control(session, request.request);
    return done.error ? refuse(id, ...done.error) : out({ id, result: done });
  }
  if (method === 'state') {
    const result = { status: status(session), images_allowed: active(session), consent_covers_calls: active(session), ended };
    ended = [];
    return out({ id, result });
  }
  if (method === 'turn_finished') {
    if (active(session) && lease.scope === 'turn') end(request.completed ? 'task_finished' : 'task_failed');
    return out({ id, result: {} });
  }
  if (method === 'revoke') {
    if (active(session)) end('stopped');
    return out({ id, result: {} });
  }
  if (method === 'cancel') return out({ id, result: {} });
  if (method === 'call') {
    if (!active(session)) return refuse(id, 'computer_access_disabled', 'Computer access is not enabled');
    out({ id, progress: { message: 'Looking', data: {} } });
    if (request.arguments.action === 'crash') process.exit(3);
    return out({ id, result: { output: { action: request.arguments.action }, images: [{ mime_type: 'image/png', base64: png }] } });
  }
  refuse(id, 'unknown_method', 'Unknown method');
});
