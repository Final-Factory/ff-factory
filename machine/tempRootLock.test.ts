import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Exec } from './lowIntegrity.ts';
import { LOCKED_SDDL, PROBE_NAME } from './sandboxRootLock.ts';
import { expectedInRoot } from './tempAudit.ts';
import { applyTempRootLock, remakeOwnTemp, sharedTempDirs, tempRootLockMode } from './tempRootLock.ts';

const label = (io: string) => `Mandatory Label\\Low Mandatory Level:(OI)(CI)${io}(NW)`;

function setup(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11505-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = { locked: false };
  const exec: Exec = async (cmd, args) => {
    if (cmd === 'icacls') return { code: 0, stdout: `${args[0]} ${label(state.locked ? '(IO)' : '')}`, stderr: '' };
    const m = /\[FfLabel\]::Set\('([^']+)', '([^']+)'\)/.exec(args.at(-1)!);
    assert.equal(m?.[1], root, 'only the temp root itself is labelled');
    state.locked = m![2] === LOCKED_SDDL;
    return { code: 0, stdout: 'ok 0', stderr: '' };
  };
  const logs: string[] = [];
  return { root, state, exec, logs, log: (l: string) => void logs.push(l) };
}

test('w11505: unset is off, and a daemon that makes the folders at Low itself only warns', () => {
  assert.deepEqual([undefined, 'warn', 'on', 'yes'].map((v) => tempRootLockMode(v, { fencesAll: false }).mode), ['off', 'warn', 'on', 'off']);
  const r = tempRootLockMode('on', { fencesAll: true });
  assert.equal(r.mode, 'warn');
  assert.match(r.why!, /at Low/);
  assert.equal(tempRootLockMode('warn', { fencesAll: true }).why, undefined);
});

test('w11505: on makes the shared folders and closes the temp root alone; warn and off open it again', async (t) => {
  const { root, state, exec, logs, log } = setup(t);
  fs.mkdirSync(path.join(root, 'ffa-1'));
  const seen: { closed: string[]; open: string[] }[] = [];
  const set = (mode: 'off' | 'warn' | 'on', ok = true) => applyTempRootLock({ mode, tempRoot: root, exec, log, reach: async (w) => (seen.push(w), { ok, why: ok ? undefined : 'written' }) });
  assert.equal(await set('warn'), false);
  assert.equal(seen.length, 0);
  assert.equal(await set('on'), true);
  assert.equal(state.locked, true);
  assert.deepEqual(fs.readdirSync(root).sort(), ['bench-status', 'bench.queue', 'ffa-1', 'unity']);
  assert.deepEqual(seen[0]!.closed, [root]);
  assert.match(logs.at(-1)!, /^own temp: on: only the daemon makes/);
  assert.equal(await set('warn'), false);
  assert.equal(state.locked, false);
  assert.equal(await set('on', false), false, 'a check that fails leaves the root open');
  assert.equal(state.locked, false);
  assert.match(logs.at(-1)!, /^own temp: WARNING: NOT on: written/);
  await set('on');
  await set('off');
  assert.equal(state.locked, false);
});

test("w11505: a running worker's own folder that is gone is made again, never the root with it", async (t) => {
  const { root, logs, log } = setup(t);
  const [a, b] = ['ffa-a', 'ffa-b'].map((n) => path.join(root, n)) as [string, string];
  fs.mkdirSync(a);
  const made: string[] = [];
  await remakeOwnTemp([a, b], log, async (d) => void made.push(d));
  assert.ok(fs.existsSync(b));
  assert.deepEqual(made, [b]);
  assert.deepEqual(logs.length, 1);
  await remakeOwnTemp([a, b], log);
  assert.equal(logs.length, 1);
  await remakeOwnTemp([path.join(root, 'gone', 'ffa-c')], log);
  assert.equal(fs.existsSync(path.join(root, 'gone')), false);
  assert.match(logs.at(-1)!, /could not be made again/);
  const failed = new Set<string>();
  const before = logs.length;
  for (let i = 0; i < 3; i++) await remakeOwnTemp([path.join(root, 'gone', 'ffa-c')], log, undefined, failed);
  assert.equal(logs.length, before + 1, 'a lasting failure is one line');
  await remakeOwnTemp(sharedTempDirs(root), log);
  assert.ok(sharedTempDirs(root).every((d) => fs.existsSync(d)), 'the shared folders the clean-up took are back');
});

test("w11505: the temp audit does not count a daemon's start check", () => {
  assert.equal(expectedInRoot(`${PROBE_NAME}12`), true);
});
