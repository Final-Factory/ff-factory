import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import test, { type TestContext } from 'node:test';
import { startPiped, startProgram, type PipedChild } from './pipedChild.ts';
import { useSpawnThread } from './spawnThread.ts';

const ECHO = `process.stdout.write('ready\\n'); process.stdin.on('data', (d) => process.stdout.write('got ' + process.env.WHO + ' ' + d)).on('end', () => { process.stdout.write('last\\n'); process.exitCode = 7; });`;
const ended = (c: PipedChild) => new Promise<number | null>((resolve) => c.on('close', resolve));

/** The programs the event loop itself starts: node tells of them on this channel, for its own thread only. */
function startsOnLoop(t: TestContext): unknown[] {
  const seen: unknown[] = [];
  const hear = (m: unknown) => void seen.push(m);
  subscribe('child_process', hear);
  t.after(() => unsubscribe('child_process', hear));
  return seen;
}

test('w11127: a long-lived helper starts off the event loop, and its pipes, exit code and end are the program\'s', async (t) => {
  const onLoop = startsOnLoop(t);
  const c = startPiped(process.execPath, ['-e', ECHO], { ...process.env, WHO: 'me' });
  const lines: string[] = [];
  const events: string[] = [];
  c.on('exit', (code) => events.push(`exit ${code}`));
  const rl = readline.createInterface({ input: c.stdout! });
  rl.on('line', (l) => {
    lines.push(l);
    if (l === 'ready') c.stdin!.write('one\n');
    if (l === 'got me one') c.stdin!.end();
  });
  assert.equal(await ended(c), 7);
  assert.deepEqual(lines, ['ready', 'got me one', 'last']);
  assert.deepEqual(events, ['exit 7']);
  assert.deepEqual(onLoop, []);
});

test('w11127: a helper is ended by kill, and one that cannot start says why', async () => {
  const c = startPiped(process.execPath, ['-e', ECHO], process.env);
  c.stdout!.once('data', () => c.kill());
  assert.equal(await ended(c), null);

  const none = startPiped('/no/such/helper', [], process.env);
  none.stdout!.resume();
  const why = new Promise<NodeJS.ErrnoException>((resolve) => none.on('error', resolve));
  const closed = ended(none);
  assert.equal((await why).code, 'ENOENT');
  await closed;
});

/** What a program that says one line, reads one and exits 4 shows its starter. */
async function told(cwd: string) {
  const c = startProgram(process.execPath, ['-e', "process.stderr.write(process.cwd()); process.stdin.on('data', (d) => process.stdout.write('got ' + d)).on('end', () => (process.exitCode = 4))"], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  let err = '';
  const seen: string[] = [];
  c.once('spawn', () => seen.push(`spawn ${Number(c.pid) > 0}`));
  c.on('exit', (code, signal) => seen.push(`exit ${code} ${signal} ${c.exitCode}`));
  c.stdout!.on('data', (d) => (out += d));
  c.stderr!.on('data', (d) => (err += d));
  c.stdin!.write('one');
  c.stdin!.end();
  await new Promise((r) => c.once('close', r));
  return { out, err, seen };
}

test('w11127: startProgram answers the same from a thread as from spawn', async (t) => {
  t.after(() => useSpawnThread(false));
  const cwd = fs.realpathSync.native(os.tmpdir());
  useSpawnThread(false);
  const direct = await told(cwd);
  useSpawnThread(true, () => {});
  assert.deepEqual(await told(cwd), direct);
  assert.deepEqual(direct, { out: 'got one', err: cwd, seen: ['spawn true', 'exit 4 null 4'] });
});

test('w11127: a program on a thread is ended by an abort, and closes though nobody reads its output', async (t) => {
  t.after(() => useSpawnThread(false));
  useSpawnThread(true, () => {});
  const ac = new AbortController();
  const c = startProgram(process.execPath, ['-e', "console.log('x'); console.error('y'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal: ac.signal });
  const errors: string[] = [];
  c.on('error', (e: Error) => errors.push(e.name));
  c.once('spawn', () => ac.abort());
  await new Promise((r) => c.once('close', r));
  assert.deepEqual(errors, ['AbortError']);
  assert.equal(c.signalCode, 'SIGTERM');
  assert.equal(c.stdin, null);
});
