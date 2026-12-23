import { world, deps } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LockBusy, OriginUnread, readSlotState, repoDir, slotGitEnv, takeSlot, talksToOrigin, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { FfuRepoUpkeep, UPKEEP_EVERY_MS } from '../machine/ffuRepoUpkeep.ts';

/** w10397: what one take's git may do while it holds the slots' lock (LothDesktop, 2026-12-23: held 12 min, 18 takes behind it). */

const entries = (e: NodeJS.ProcessEnv) => Object.fromEntries(Array.from({ length: Number(e.GIT_CONFIG_COUNT) }, (_, i) => [e[`GIT_CONFIG_KEY_${i}`], e[`GIT_CONFIG_VALUE_${i}`]]));

/** Count the fetches from origin, and fail them while `down()`. */
function origin(d: FfuSlotDeps, down: () => boolean) {
  let n = 0;
  const g = d.git;
  d.now = () => Date.now();
  d.git = (args, cwd, env) => {
    if (!(args[0] === 'fetch' && args.at(-1) === 'origin')) return g(args, cwd, env);
    n++;
    return down() ? { code: 128, out: '', err: 'fatal: could not read Username: terminal prompts disabled' } : g(args, cwd, env);
  };
  return () => n;
}

test("w10397: the slots' git never asks for a login, gives up on a stalled transfer, and starts no maintenance", () => {
  assert.ok(talksToOrigin(['fetch', '--prune', '--quiet', 'origin']));
  assert.ok(talksToOrigin(['ls-remote', '--heads', 'origin', 'x']));
  assert.ok(!talksToOrigin(['fetch', '--quiet', '--no-tags', 'V:/ffw/ffu-sandboxes/repo', 'x']), 'a fetch between folders of this machine');
  const f = slotGitEnv(['fetch', '--prune', '--quiet', 'origin'], {});
  assert.equal(f.GIT_TERMINAL_PROMPT, '0');
  assert.equal(f.GCM_INTERACTIVE, 'never');
  assert.equal(entries(f)['credential.interactive'], 'never');
  assert.equal(entries(f)['http.lowSpeedTime'], '30');
  assert.equal(entries(f)['maintenance.auto'], 'false');
  const local = slotGitEnv(['-C', 'x', 'checkout', 'feat'], {});
  assert.equal(local.GIT_TERMINAL_PROMPT, undefined);
  assert.equal(entries(local)['maintenance.auto'], 'false');
});

test('w10397: GitHub not answering: one fetch for the looks behind it, no slot handed over on old commits, and a later take gets it', (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111', { max: 1 });
  origin(a, () => false);
  takeSlot(a, { remote });
  const old = (Date.now() - 5 * 60_000) / 1000;
  fs.utimesSync(path.join(repoDir(root), 'FETCH_HEAD'), old, old);

  let down = true;
  const b = deps(root, 'bbbb2222', { max: 2, live: ['aaaa1111', 'bbbb2222'] });
  const nb = origin(b, () => down);
  assert.throws(() => takeSlot(b, { remote }), (e) => e instanceof OriginUnread && e instanceof LockBusy);
  assert.equal(nb(), 1, 'the take that would get a slot does not try GitHub a second time under the same lock');
  assert.ok(!readSlotState(root).slots.some((s) => s.holder === 'bbbb2222'), 'no slot taken');
  assert.ok(!fs.existsSync(path.join(root, 'ffu-sandboxes', '.lock')), 'the lock is free');

  const c = deps(root, 'cccc3333', { max: 1, live: ['aaaa1111', 'cccc3333'] });
  const nc = origin(c, () => down);
  assert.throws(() => takeSlot(c, { remote }), /all 1 ffu slots are held/);
  assert.equal(nc(), 0, 'the next look does not wait for the same failure');

  down = false;
  fs.utimesSync(path.join(repoDir(root), 'ff-fetch-failed'), old, old);
  assert.equal(takeSlot(b, { remote }), 'slot2');
  assert.ok(!fs.existsSync(path.join(repoDir(root), 'ff-fetch-failed')));
});

test("w10397: the daemon runs the shared clone's maintenance once a day, one at a time, and a failure waits for the next day", async (t) => {
  const { root, remote } = world(t);
  const runs: string[] = [];
  const logs: string[] = [];
  let now = Date.now();
  let fail = false;
  const u = new FfuRepoUpkeep({ root: () => root, now: () => now, log: (s) => void logs.push(s), run: async (r) => (runs.push(r), fail ? Promise.reject(new Error('no')) : undefined) });
  assert.equal(await u.look(), false, 'no clone yet');
  const d = deps(root, 'aaaa1111');
  takeSlot(d, { remote });
  assert.deepEqual(await Promise.all([u.look(), u.look()]), [true, false]);
  assert.equal(await u.look(), false);
  now += UPKEEP_EVERY_MS + 60_000;
  fail = true;
  assert.equal(await u.look(), false);
  assert.match(logs.at(-1)!, /failed, tried again in a day: no/);
  assert.deepEqual(runs, [repoDir(root), repoDir(root)]);
});
