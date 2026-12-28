/**
 * w11342: agentHost.start()'s synchronous folder removal, creation and initial file writes run on the spawn thread with
 * the host launch, off the daemon's main event loop. Commands sent straight after start() wait in order and land once,
 * and a failed file write fails the start cleanly.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { HostedSession, credsOf, hostFiles, lockEnvOf, offsetText, type HostDeps } from './agentHost.ts';
import { useSpawnThread } from '../server/spawnThread.ts';
import { removeTmp } from '../server/testTmp.ts';
import type { FromDaemon } from '../server/machineProtocol.ts';
import type { SessionInfo } from '../shared/types.ts';
import { testChildEnv } from '../server/testChildEnv.ts';

const SYNC_FS_CALLS = [
  'rmSync',
  'rmdirSync',
  'unlinkSync',
  'mkdirSync',
  'writeFileSync',
  'appendFileSync',
  'openSync',
  'closeSync',
  'readFileSync',
  'statSync',
  'lstatSync',
  'existsSync',
  'readdirSync',
  'realpathSync',
] as const;

/**
 * The hosts folder of an app folder of its own (a host keeps its meters and its job helper beside `hosts`). The app folder is
 * removed by withFakeHostAndSpawnThread, once the host has ended: Windows removes no running process's folder.
 */
function tmp(name: string): string {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), `w11342-${name}-`)), 'hosts');
  fs.mkdirSync(root);
  return root;
}

async function until(what: string, cond: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const info = (id: string): SessionInfo => ({
  id,
  kind: 'worker',
  title: `w11342 ${id}`,
  status: 'idle',
  permissionMode: 'default',
  createdAt: new Date().toISOString(),
  lastActivityAt: new Date().toISOString(),
  turns: 0,
  costUsd: 0,
  pendingPermissions: [],
});

/** Records every synchronous fs call on this thread while `fn` runs (the spawn thread has its own fs). */
async function syncFsCallsOnLoop<T>(t: TestContext, fn: () => Promise<T> | T): Promise<{ value: T; calls: string[] }> {
  const spies = SYNC_FS_CALLS.map((name) => ({ name, spy: t.mock.method(fs, name) }));
  try {
    const value = await fn();
    const calls = spies.flatMap(({ name, spy }) => spy.mock.calls.map((c) => `${name} ${String(c.arguments[0] ?? '')}`));
    return { value, calls };
  } finally {
    for (const { spy } of spies) spy.mock.restore();
  }
}

/** The hooks of a test run in the order they were added, so `end` (the host's own end) goes first: with the spawn thread
 * already gone nobody reaps the ended host, and endNow() waited its whole 30 s for a pid that was a zombie (w11543). */
function withFakeHostAndSpawnThread(t: TestContext, root: string, end: () => Promise<void> | void) {
  const prevFake = process.env.FF_AGENT_HOST_FAKE;
  process.env.FF_AGENT_HOST_FAKE = '1';
  useSpawnThread(true, () => {});
  t.after(async () => {
    await end();
    useSpawnThread(false);
    if (prevFake === undefined) delete process.env.FF_AGENT_HOST_FAKE;
    else process.env.FF_AGENT_HOST_FAKE = prevFake;
    removeTmp(path.dirname(root));
  });
}

function makeSession(root: string, id: string, extra: Partial<HostDeps> = {}) {
  const out: FromDaemon[] = [];
  const logs: string[] = [];
  let changed = 0;
  const env = testChildEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-token-w11342' }) as Record<string, string>;
  const lock = { FF_PLAYER_BROKER: '1' };
  const deps: HostDeps = {
    root,
    out: (m) => out.push(m),
    events: new EventEmitter(),
    handlers: () => ({}),
    spec: () => ({ cwd: root, env, settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: root, protectedPaths: [], gameRepos: [] } }),
    lockEnv: () => lock,
    editorUp: () => undefined,
    changed: () => void changed++,
    log: (l) => logs.push(l),
    ...extra,
  };
  const s = new HostedSession(info(id), 0, deps);
  return { s, out, logs, changed: () => changed, f: hostFiles(path.join(root, id)), env, lock };
}

test('w11342: agentHost.start() makes no synchronous file calls on the event loop when the spawn thread is on', { timeout: 60_000 }, async (t) => {
  const root = tmp('no-sync-fs');
  // Pre-create an old host folder so rmSync has real work to do off-loop.
  const oldDir = path.join(root, 's1');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'stale.txt'), 'old');

  const h = makeSession(root, 's1');
  withFakeHostAndSpawnThread(t, root, async () => {
    await h.s.endNow('test cleanup');
    await h.s.settled();
  });

  const { calls } = await syncFsCallsOnLoop(t, async () => {
    h.s.send('hello off loop', 'orchestrator');
    await h.s.flushed();
  });

  assert.deepEqual(calls, [], `expected no synchronous fs calls on the event loop during start(), saw:\n${calls.join('\n')}`);
  assert.equal(fs.existsSync(path.join(oldDir, 'stale.txt')), false, 'old host folder was removed on the spawn thread');
  assert.equal(fs.readFileSync(h.f.creds, 'utf8'), credsOf(h.env));
  assert.equal(fs.readFileSync(h.f.lockEnv, 'utf8'), lockEnvOf(h.lock));
  assert.equal(fs.readFileSync(h.f.offset, 'utf8'), offsetText(0));
  assert.ok(fs.readFileSync(h.f.key, 'utf8').trim().length > 0);
  assert.equal((JSON.parse(fs.readFileSync(h.f.place, 'utf8')) as { cwd: string }).cwd, root);
  const lines = fs.readFileSync(h.f.in, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { n: number; op: string; text?: string });
  assert.deepEqual(lines.map((c) => [c.n, c.op, c.text]), [[1, 'send', 'hello off loop']]);
  assert.ok(h.s.hostPid && h.s.hostPid > 0, 'the host started and reported its pid');
});

test('w11342: commands sent straight after start() wait for the off-loop setup and arrive once, in order', { timeout: 60_000 }, async (t) => {
  const root = tmp('order');
  const h = makeSession(root, 's2');
  withFakeHostAndSpawnThread(t, root, async () => {
    await h.s.endNow('test cleanup');
    await h.s.settled();
  });

  // Fire start() and immediately queue multiple commands synchronously while the spawn thread is still setting up the folder.
  h.s.send('first', 'orchestrator');
  h.s.send('second', 'orchestrator');
  assert.equal(h.s.decide('req-1', true, 'ok'), true);
  await h.s.setMode('plan');
  await h.s.interrupt();
  h.s.send('third', 'orchestrator');
  h.s.stop();

  await h.s.flushed();
  const cmds = fs.readFileSync(h.f.in, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { n: number; op: string; text?: string });
  assert.deepEqual(
    cmds.map((c) => c.n),
    [1, 2, 3, 4, 5, 6, 7],
    'every command arrived once with consecutive sequence numbers',
  );
  assert.deepEqual(
    cmds.map((c) => (c.op === 'send' ? `send:${c.text}` : c.op)),
    ['send:first', 'send:second', 'decide', 'mode', 'interrupt', 'send:third', 'stop'],
    'every command arrived in exact order',
  );
});

test('w11342: a failed file write during off-loop start fails the start cleanly and does not leave it live or mid-turn', { timeout: 60_000 }, async (t) => {
  const root = tmp('fail');
  // Put a regular file where `hostsRoot` is so mkdirSync(<root>/s3) fails on the spawn thread.
  const blocker = path.join(root, 'not-a-dir');
  fs.writeFileSync(blocker, 'blocker');

  const h = makeSession(blocker, 's3');
  withFakeHostAndSpawnThread(t, root, () => h.s.detach());

  h.s.send('first', 'orchestrator');
  h.s.send('second', 'orchestrator');
  h.s.stop();

  await until('the failed start is reported', () => h.out.some((m) => m.type === 'failed'));
  await h.s.flushed();

  const failed = h.out.filter((m) => m.type === 'failed') as Extract<FromDaemon, { type: 'failed' }>[];
  assert.equal(failed.length, 1);
  assert.match(failed[0].error, /^could not start its agent host:/);
  assert.equal((failed[0] as { reason?: string }).reason, 'host_start');
  assert.equal(h.s.live, false);
  assert.equal(h.s.hostRunning, false);
  assert.equal(h.s.info.status, 'error');
  assert.equal(h.s.info.turnOpenSince, undefined);
  assert.ok(h.changed() > 0);
});

test('w11342: detach() while an off-loop start is in flight still flushes queued commands in order', { timeout: 60_000 }, async (t) => {
  const root = tmp('detach');
  const h = makeSession(root, 's4');
  withFakeHostAndSpawnThread(t, root, async () => {
    await h.s.endNow('test cleanup');
    await h.s.settled();
  });

  h.s.send('one', 'orchestrator');
  h.s.decide('r1', true);
  h.s.stop();
  h.s.detach();

  await h.s.flushed();
  const cmds = fs.readFileSync(h.f.in, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { n: number; op: string; text?: string });
  assert.deepEqual(
    cmds.map((c) => [c.n, c.op]),
    [[1, 'send'], [2, 'decide'], [3, 'stop']],
  );
});
