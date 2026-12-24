import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import readline from 'node:readline';
import test, { type TestContext } from 'node:test';
import { startPiped, type PipedChild } from './pipedChild.ts';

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
