// w8060: a request blocked on its own worker's pull request merging never cleared, since nothing merges it but that worker.
// w7682's worker 8476ec6e blocked at 16:43Z on 2026-12-02 on "w7742 finishing and PR Final-Factory/ffu#1519 merging",
// #1519 being its own (`Request: w7682`); w7742 cleared at 00:04Z on 12-04, and w7682 sat Blocked on that merge for 35 h
// with its worker stopped. blocked_on now refuses such a wait (wait on its CI instead), and a gate set before that clears,
// so the worker is resumed once its other gates have.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch, type PrState } from './blockerWatch.ts';
import { agentsRoom, putRequests, setupOnMachine, startedFor } from './orchestratorsTestKit.ts';
import { ownPrMerge } from '../shared/blockers.ts';
import type { PrHealth } from '../shared/blockers.ts';
import type { WorkBlocker } from '../shared/types.ts';

const PR = 'Final-Factory/ffu#1519';
const OTHER = 'Final-Factory/ffu#1600';

/** GitHub's reading: #1519 is w1's (its Request line), #1600 is w9's, on branches named for each. */
const health = async (ref: string): Promise<PrHealth> =>
  ref === PR ? { state: 'open', head: 'abc1234def5678', headRef: 'm7-8-offline-window', headRepo: 'Final-Factory/ffu', requests: ['w1'] } : { state: 'open', head: 'fff1234def5678', headRef: 'w9-fix', headRepo: 'Final-Factory/ffu', requests: ['w9'] };

async function blockedWorker(t: Parameters<typeof setupOnMachine>[0]) {
  const env = await setupOnMachine(t);
  agentsRoom(env.agents, ['pc']);
  putRequests(env.store, [{ id: 'w1' }, { id: 'w2' }, { id: 'w9' }]);
  env.agents.prHealth = health;
  const a = await startedFor(env, 'w1');
  return { ...env, a };
}

const refusal = async (p: Promise<unknown>) => {
  try {
    const r = await p;
    return typeof r === 'string' ? r : JSON.stringify(r);
  } catch (e) {
    return `THROWN: ${(e as Error).message}`;
  }
};

test('w8060: ownPrMerge: linked, Request line, or a branch named for the request; another request\'s PR is not', () => {
  const w = { id: 'w1', prs: [] };
  assert.ok(ownPrMerge(w, PR, { requests: ['w1'], headRef: 'x' }), 'its Request line');
  assert.ok(ownPrMerge({ id: 'w1', prs: [{ repo: 'Final-Factory/ffu', number: 1519, state: 'open' as const }] }, PR, undefined), 'linked in the ledger');
  assert.ok(ownPrMerge(w, PR, { headRef: 'w1-offline' }), 'a branch named for it');
  assert.ok(!ownPrMerge(w, PR, { headRef: 'w1-offline', requests: ['w9'] }), 'a branch named for it, but its Request line names another');
  assert.ok(!ownPrMerge(w, PR, { requests: ['w9'], headRef: 'w9-fix' }), "another request's");
  assert.ok(!ownPrMerge(w, PR, undefined), 'unread and unlinked');
});

test("w8060: blocked_on refuses a wait on the worker's own pull request merging, alone or beside another gate, and records nothing", async (t) => {
  const { store, a } = await blockedWorker(t);
  for (const args of [
    { request: 'w1', prs: [PR], what: 'PR #1519 merging' },
    { request: 'w1', requests: ['w2'], prs: [PR], what: 'w2 finishing and PR #1519 merging' },
  ]) {
    const said = await refusal(a.h.blocked_on!(args));
    assert.match(said, /is w1's own pull request, so nothing merges it but you/, said);
    assert.match(said, new RegExp(`ci:${PR}`), 'it says to wait on its CI instead');
    assert.notEqual(store.work.get('w1')!.status, 'blocked', 'nothing was recorded');
  }
  // Its CI is the wait to set; another request's PR merging is a real wait.
  const ci = await refusal(a.h.blocked_on!({ request: 'w1', prs: [`ci:${PR}`], head: 'abc1234def5678', what: 'CI on #1519' }));
  assert.doesNotMatch(ci, /THROWN|own pull request/, ci);
  const other = await refusal(a.h.blocked_on!({ request: 'w1', prs: [OTHER], what: 'w9 PR #1600 merging' }));
  assert.doesNotMatch(other, /THROWN|own pull request/, other);
  assert.equal(store.work.get('w1')!.status, 'blocked');
});

test("w8060: a compound gate whose last part is the worker's own PR merging resumes the worker once the other part clears (the w7682 case)", async (t) => {
  const { store, o, agents, a } = await blockedWorker(t);
  let now = Date.now();
  const pr = async (ref: string): Promise<PrState> => ({ state: 'open', text: `PR ${ref} is open` });
  const watch = new BlockerWatch({ store, orchestrators: o, prHealth: health, pr, now: () => now });
  // As set before blocked_on refused it: w2 finishing and the worker's own #1519 merging, both the worker's gates.
  const by = `worker ${a.id}`;
  const at = new Date(now).toISOString();
  const gates: WorkBlocker[] = [
    { kind: 'request', ref: 'w2', what: 'w2 finishing and PR #1519 merging', by, at },
    { kind: 'pr', ref: PR, what: `PR ${PR} merged`, by, at },
  ];
  a.info.status = 'stopped';
  agents.waker.cancel(a.id);
  store.putWork({ ...store.work.get('w1')!, status: 'blocked', blocked: gates[0], alsoBlocked: [gates[1]] });
  await watch.tick();
  const mid = store.work.get('w1')!;
  assert.equal(mid.status, 'blocked', 'w2 is still open: it waits');
  assert.deepEqual([mid.blocked, ...(mid.alsoBlocked ?? [])].map((g) => g?.kind), ['request'], 'the own-PR merge gate is dropped, w2 is left');
  assert.equal(agents.waker.pending(a.id), undefined, 'not resumed while w2 is open');
  Object.assign(store.work.get('w2')!, { status: 'done', outcome: 'Done.' });
  now += 2 * 60_000;
  await watch.tick();
  const after = store.work.get('w1')!;
  assert.notEqual(after.status, 'blocked', `still Blocked once w2 closed: ${after.log.slice(-2).join(' | ')}`);
  assert.ok(agents.waker.pending(a.id) || after.log.some((l) => /resum/.test(l)), `its worker was resumed: ${after.log.slice(-2).join(' | ')}`);
});

test("w8060: an own-PR merge gate alone (set before the refusal) clears and resumes its worker; another request's PR merging still holds", async (t) => {
  const { store, o, agents, a } = await blockedWorker(t);
  const now = Date.now();
  const pr = async (ref: string): Promise<PrState> => ({ state: 'open', text: `PR ${ref} is open` });
  const watch = new BlockerWatch({ store, orchestrators: o, prHealth: health, pr, now: () => now });
  const by = `worker ${a.id}`;
  const at = new Date(now).toISOString();
  a.info.status = 'stopped';
  agents.waker.cancel(a.id);
  store.putWork({ ...store.work.get('w9')!, status: 'blocked', blocked: { kind: 'pr', ref: PR, what: `PR ${PR} merged`, by, at } });
  store.putWork({ ...store.work.get('w1')!, status: 'blocked', blocked: { kind: 'pr', ref: PR, what: `PR ${PR} merged`, by, at } });
  const did = await watch.tick();
  assert.notEqual(store.work.get('w1')!.status, 'blocked');
  assert.match(did.get('w1') ?? '', /w1's own pull request, which nothing merges but its worker \(w8060\)/);
  assert.equal(store.work.get('w9')!.status, 'blocked', "w9 waits on w1's PR: that holds until it merges");
});

test("w8060: decide_work block refuses a gate on a pull request linked to the request itself merging; another request's PR is fine", async (t) => {
  const { store, call, dispatcher } = await setupOnMachine(t);
  putRequests(store, [{ id: 'w1', prs: [{ repo: 'Final-Factory/ffu', number: 1519, state: 'open' }] }, { id: 'w9' }]);
  const block = (id: string) => call(dispatcher().info, 'decide_work', { id, action: 'block', note: 'waits on the merge', blocker: { kind: 'pr', ref: PR, what: 'ffu#1519 merging' } });
  const own = await block('w1');
  assert.equal(own.isError, true, own.text);
  assert.match(own.text, /is w1's own pull request, so a wait for it to merge never clears \(w8060\)/);
  assert.notEqual(store.work.get('w1')!.status, 'blocked');
  const other = await block('w9');
  assert.equal(other.isError, false, other.text);
  assert.equal(store.work.get('w9')!.status, 'blocked');
});
