import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { offLoop, stopFsChecksForTests } from './fsChecks.ts';
import { readRegistration, readRegistrationOffLoop, twinRuns } from '../machine/runnerPlace.ts';
import { readRunnerEnv } from '../machine/hookRestart.ts';

/** w10397: the daemon's folder and file checks that held LothDesktop's event loop for up to 61.5 s run on a thread of their own. */

function tmp(t: { after: (fn: () => void) => void }) {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10397-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/** Counts this thread's synchronous realpaths and opens while `fn` runs (the file-check thread has an fs of its own). */
async function onLoop<T>(t: { mock: { method: typeof test.mock.method } }, fn: () => Promise<T>): Promise<{ value: T; calls: number }> {
  const spies = [t.mock.method(fs.realpathSync, 'native'), t.mock.method(fs, 'realpathSync'), t.mock.method(fs, 'openSync')];
  try {
    const value = await fn();
    return { value, calls: spies.reduce((n, s) => n + s.mock.callCount(), 0) };
  } finally {
    for (const s of spies) s.mock.restore();
  }
}

test('w10397: the thread gives the same answers as the checks themselves, and the event loop makes no realpath or open', async (t) => {
  const d = tmp(t);
  fs.mkdirSync(path.join(d, 'real'));
  fs.symlinkSync(path.join(d, 'real'), path.join(d, 'link'), 'junction');
  fs.writeFileSync(path.join(d, '.runner'), JSON.stringify({ agentName: 'biscuit-ffu-1', gitHubUrl: 'https://github.com/Final-Factory/ffu', workFolder: '_work' }));
  fs.writeFileSync(path.join(d, '.env'), 'A=1\n');
  await offLoop('areLinks', []); // the thread's own start is not what is counted
  const { value, calls } = await onLoop(t, async () => ({
    links: await offLoop('areLinks', [path.join(d, 'real'), path.join(d, 'link')]),
    reg: await readRegistrationOffLoop(d),
    gone: await readRegistrationOffLoop(path.join(d, 'nowhere')),
    env: await offLoop('readRunnerEnv', path.join(d, '.env')),
    wrote: await offLoop('writeInPlace', path.join(d, 'facts.json'), '{"a":1}'),
  }));
  assert.equal(calls, 0);
  assert.deepEqual(value.links, [false, true]);
  assert.ok(value.reg);
  assert.deepEqual(value.reg, readRegistration(d));
  assert.equal(value.gone, undefined);
  assert.deepEqual(value.env, readRunnerEnv(path.join(d, '.env')));
  assert.equal(fs.readFileSync(path.join(d, 'facts.json'), 'utf8'), '{"a":1}');
});

test("w10397: a check's own error comes back with its message, and asks are answered in order", async (t) => {
  const d = tmp(t);
  fs.mkdirSync(path.join(d, 'real'));
  fs.symlinkSync(path.join(d, 'real'), path.join(d, 'link'), 'junction');
  await assert.rejects(offLoop('ownFolder', d, path.join(d, 'link')), /link|junction/);
  const f = path.join(d, 'x');
  const first = offLoop('writeInPlace', f, 'one');
  const second = offLoop('writeInPlace', f, 'two');
  await first;
  await second;
  assert.equal(fs.readFileSync(f, 'utf8'), 'two');
});

test('w10397: a lost thread rejects what was asked, never answers it, and the next ask starts a new one', async (t) => {
  const d = tmp(t);
  await offLoop('areLinks', [d]);
  // Stopped first, asked at once after it: a quick thread could answer an ask made before the stop (CI, #2433).
  const stopped = stopFsChecksForTests();
  const lost = assert.rejects(offLoop('areLinks', [d]), /the file-check thread stopped/);
  await stopped;
  await lost;
  assert.deepEqual(await offLoop('areLinks', [d]), [false]);
});

test('w10397: a twin is found with names that are read off the loop, and only outside the root itself', async () => {
  const ls = [{ root: '/a' }, { root: '/b' }];
  const name = async (r: string) => (r === '/b' ? 'n1' : 'n2');
  assert.equal(await twinRuns(ls, (l) => l.root !== '/a', 'n1', name), true);
  assert.equal(await twinRuns(ls, (l) => l.root !== '/b', 'n1', name), false);
  assert.equal(await twinRuns(ls, () => true, 'n1'), false);
});
