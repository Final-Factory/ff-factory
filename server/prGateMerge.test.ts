import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch, type PrState } from './blockerWatch.ts';
import { agentsRoom, mergeOnGreenArm, ownPrs, putRequests, setupOnMachine, startedFor } from './orchestratorsTestKit.ts';
import type { WorkBlocker } from '../shared/types.ts';

/**
 * w7730: a request's "PR merging" gate must clear when the pull request merges. w7631 waited on ffu#1474 (a gate the
 * dispatcher set at 07:18Z on 2026-12-02); the merge-on-green pilot merged #1474 for w7603 at 15:53Z inside a blocker-watch
 * look whose reads (taken first) still said "open", so w7631 was judged on that and held until a later look, and the
 * dispatcher, refused a start ("has not cleared"), swapped the gate by hand at 15:58Z.
 */

const PR = 'Final-Factory/ffu#1474';
const HEAD = 'abc1234def5678';

/** A pr gate as the dispatcher sets one (decide_work block). */
function prGate(at: number, ref = PR): WorkBlocker {
  return { kind: 'pr', ref, what: `ffu PR #1474 merging`, by: 'dispatcher', at: new Date(at).toISOString() } as WorkBlocker;
}

test('w7730: a PR the merge-on-green pilot merges clears, in the same look, the gates of other requests waiting for it to merge', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, o } = env;
  agentsRoom(agents, ['pc']);
  // w2 (the follower, like w7631) comes first in the store, so it is judged before w1 merges, as well as after.
  putRequests(store, [{ id: 'w2' }, { id: 'w1' }]);
  mergeOnGreenArm(o, (id) => id === 'w1');
  const merges: string[] = [];
  const reads: string[] = [];
  const pr = async (ref: string): Promise<PrState> => {
    reads.push(merges.includes(ref) ? `${ref} after merge` : ref);
    return merges.includes(ref) ? { state: 'merged', text: `${ref} merged` } : { state: 'open', text: `PR ${ref} is open` };
  };
  const own = ownPrs(HEAD);
  env.agents.prHealth = own;
  const watch = new BlockerWatch({ store, orchestrators: o, prHealth: own, pr, ci: async () => ({ done: true, green: true, text: `CI on ${PR} finished: all 1 checks passed or skipped` }), merge: async (ref) => void merges.push(ref) });
  const a = await startedFor(env, 'w1');
  const w2 = store.work.get('w2')!;
  store.putWork({ ...w2, status: 'blocked', blocked: prGate(Date.now()) });
  const report = 'TL;DR: merged.\n\nDONE: w1\nLearned: nothing new';
  await a.h.blocked_on!({ request: 'w1', prs: [`ci:${PR}`], head: HEAD, what: 'CI on #1474' });
  await a.h.blocked_on!({ request: 'w1', prs: [`ci:${PR}`], head: HEAD, what: 'CI on #1474', merge_on_green: report });
  assert.equal(store.work.get('w2')!.status, 'blocked');
  const did = await watch.tick();
  assert.deepEqual(merges, [PR], 'the pilot merged it');
  assert.ok(reads.includes(PR), 'the look read the PR (open) before the merge');
  assert.ok(reads.includes(`${PR} after merge`), 'and read it back after the merge');
  const after = store.work.get('w2')!;
  assert.notEqual(after.status, 'blocked', `w2 is still Blocked on ${PR} after the look that merged it: ${after.log.slice(-2).join(' | ')}`);
  assert.match(did.get('w2') ?? '', /merged/);
});

test('w7730: a PR merged on GitHub while its gate is watched clears the gate at the next read', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, o } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w2' }]);
  let now = Date.now();
  let merged = false;
  const pr = async (ref: string): Promise<PrState> => (merged ? { state: 'merged', text: `${ref} merged` } : { state: 'open', text: `PR ${ref} is open` });
  const watch = new BlockerWatch({ store, orchestrators: o, pr, now: () => now });
  store.putWork({ ...store.work.get('w2')!, status: 'blocked', blocked: prGate(now) });
  await watch.tick();
  assert.equal(store.work.get('w2')!.status, 'blocked', 'open: it holds');
  merged = true;
  now += 2 * 60_000;
  await watch.tick();
  assert.notEqual(store.work.get('w2')!.status, 'blocked', 'merged on GitHub: the gate cleared');
});

test('w7730: a gate set on a PR that had already merged clears at the next look, though an earlier read of it is still cached as open', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, o } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w2' }, { id: 'w3' }]);
  let now = Date.now();
  let merged = false;
  const pr = async (ref: string): Promise<PrState> => (merged ? { state: 'merged', text: `${ref} merged` } : { state: 'open', text: `PR ${ref} is open` });
  const watch = new BlockerWatch({ store, orchestrators: o, pr, now: () => now });
  // w2 waits on it while it is open: the read is cached as open.
  store.putWork({ ...store.work.get('w2')!, status: 'blocked', blocked: prGate(now) });
  await watch.tick();
  assert.equal(store.work.get('w2')!.status, 'blocked');
  // It merges; 30 s later (inside the two-minute cache) w3 is gated on it, already merged.
  merged = true;
  now += 30_000;
  store.putWork({ ...store.work.get('w3')!, status: 'blocked', blocked: prGate(now) });
  now += 10_000;
  await watch.tick();
  assert.notEqual(store.work.get('w3')!.status, 'blocked', 'w3, gated after the merge, cleared at once');
  assert.notEqual(store.work.get('w2')!.status, 'blocked', 'and w2 with it');
  // A gate on a PR merged before any read of it clears at the first look.
  putRequests(store, [{ id: 'w4' }]);
  store.putWork({ ...store.work.get('w4')!, status: 'blocked', blocked: prGate(now, 'Final-Factory/ffu#1475') });
  await watch.tick();
  assert.notEqual(store.work.get('w4')!.status, 'blocked');
});

/** w1 in the merge-on-green arm, Blocked on green CI on PR with its report left; `merged` says what GitHub reads after the merge. */
async function pilotMerging(t: Parameters<typeof setupOnMachine>[0], ids: string[], mergedAfter: () => boolean) {
  const env = await setupOnMachine(t);
  const { store, agents, o } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [...ids.map((id) => ({ id })), { id: 'w1' }]);
  mergeOnGreenArm(o, (id) => id === 'w1');
  const merges: string[] = [];
  const pr = async (ref: string): Promise<PrState> => (mergedAfter() && merges.includes(ref) ? { state: 'merged', text: `${ref} merged` } : { state: 'open', text: `PR ${ref} is open` });
  const own = ownPrs(HEAD);
  env.agents.prHealth = own;
  const watch = new BlockerWatch({ store, orchestrators: o, prHealth: own, pr, ci: async () => ({ done: true, green: true, text: `CI on ${PR} finished: all 1 checks passed or skipped` }), merge: async (ref) => void merges.push(ref) });
  const a = await startedFor(env, 'w1');
  await a.h.blocked_on!({ request: 'w1', prs: [`ci:${PR}`], head: HEAD, what: 'CI on #1474' });
  await a.h.blocked_on!({ request: 'w1', prs: [`ci:${PR}`], head: HEAD, what: 'CI on #1474', merge_on_green: 'TL;DR: merged.\n\nDONE: w1\nLearned: nothing new' });
  return { ...env, watch, merges };
}

test('w7730: a request whose other gate cleared earlier in the look (clearSome) still clears its pr gate on the merge in that look', async (t) => {
  const { store, watch, merges } = await pilotMerging(t, ['w2'], () => true);
  const past = Date.now() - 60_000;
  const time = { kind: 'time', until: new Date(past).toISOString(), what: 'a minute ago', by: 'dispatcher', at: new Date(past - 60_000).toISOString() } as WorkBlocker;
  store.putWork({ ...store.work.get('w2')!, status: 'blocked', blocked: time, alsoBlocked: [prGate(Date.now())] });
  await watch.tick();
  assert.deepEqual(merges, [PR]);
  const w2 = store.work.get('w2')!;
  assert.notEqual(w2.status, 'blocked', `both gates cleared in the one look: ${w2.log.slice(-2).join(' | ')}`);
});

test('w7730: a merge GitHub does not yet read as merged (a merge queue) clears no other gate, and the next look reads it fresh', async (t) => {
  let landed = false;
  const { store, watch, merges } = await pilotMerging(t, ['w2'], () => landed);
  store.putWork({ ...store.work.get('w2')!, status: 'blocked', blocked: prGate(Date.now()) });
  await watch.tick();
  assert.deepEqual(merges, [PR]);
  assert.equal(store.work.get('w2')!.status, 'blocked', 'still open on GitHub: it holds');
  // The queue lands it before the next look, inside the read cache's two minutes: that look reads it fresh and clears w2.
  landed = true;
  await watch.tick();
  assert.notEqual(store.work.get('w2')!.status, 'blocked', 'the read back that said open was not kept in the cache');
});
