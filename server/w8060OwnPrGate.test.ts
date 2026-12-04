// w8060: a request blocked on its own worker's pull request merging never cleared, since nothing merges it but that worker.
// w7682's worker 8476ec6e blocked at 16:43Z on 2026-12-02 on "w7742 finishing and PR Final-Factory/ffu#1519 merging",
// #1519 being its own (`Request: w7682`); w7742 cleared at 00:04Z on 12-04, and w7682 sat Blocked on that merge for 35 h
// with its worker stopped. blocked_on now refuses such a wait (wait on its CI instead), and a gate set before that clears,
// so the worker is resumed once its other gates have.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch, type PrState } from './blockerWatch.ts';
import { agentsRoom, legWorker, putRequests, setupOnMachine, startedFor } from './orchestratorsTestKit.ts';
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

// ---------------------------------------------------------------- w8065: w8062's review of #1921

/** Leg A of w1, another worker on it with its part not done, mid-turn (`running`) or idle. */
function legA(store: Awaited<ReturnType<typeof blockedWorker>>['store'], status: 'running' | 'idle') {
  legWorker(store, 'legA');
  store.sessions.get('legA')!.status = status;
  const w = store.work.get('w1')!;
  store.putWork({ ...w, sessionIds: [...w.sessionIds, 'legA'], links: { ...w.links, legA: { at: new Date().toISOString(), how: 'sent' } } });
}

test("w8065: leg B of a fan-out may wait on leg A's pull request merging, and that wait holds while leg A is on it", async (t) => {
  const { store, o, a } = await blockedWorker(t);
  legA(store, 'running');
  const said = await refusal(a.h.blocked_on!({ request: 'w1', prs: [PR], what: "leg A's PR #1519 merging" }));
  assert.doesNotMatch(said, /THROWN|own pull request/, said);
  assert.equal(store.work.get('w1')!.status, 'blocked');
  // The blocker watch leaves it: leg A merges it, never "merge it yourself" to leg B.
  const now = Date.now();
  const pr = async (ref: string): Promise<PrState> => ({ state: 'open', text: `PR ${ref} is open` });
  const watch = new BlockerWatch({ store, orchestrators: o, prHealth: health, pr, now: () => now });
  const did = await watch.tick();
  assert.equal(store.work.get('w1')!.status, 'blocked', did.get('w1') ?? '');
  assert.doesNotMatch(did.get('w1') ?? '', /own pull request/);
  // Leg A stopped with its part done: a wait on the request's own PR, nobody else's leg, clears as w8060 made it.
  store.putWork({ ...store.work.get('w1')!, done: { legA: { at: new Date().toISOString(), text: 'LEG DONE: w1 leg A' } } as never });
  const later = await watch.tick();
  assert.match(later.get('w1') ?? '', /w1's own pull request, which nothing merges but its worker/);
});

test("w8065: leg B may wait on the PR whose CI an idle leg A waits on; with no other leg it is refused", async (t) => {
  const { store, a } = await blockedWorker(t);
  legA(store, 'idle');
  const alone = await refusal(a.h.blocked_on!({ request: 'w1', prs: [PR], what: 'PR #1519 merging' }));
  assert.match(alone, /is w1's own pull request/, 'an idle leg with no wait on it does not have it');
  const at = new Date().toISOString();
  store.putWork({ ...store.work.get('w1')!, status: 'blocked', blocked: { kind: 'ci', ref: PR, what: `CI on ${PR}`, by: 'worker legA', at } });
  const said = await refusal(a.h.blocked_on!({ request: 'w1', prs: [PR], what: "leg A's PR #1519 merging" }));
  assert.doesNotMatch(said, /THROWN|own pull request/, said);
});

test("w8065: decide_work block reads the PR: a parent may be blocked on its child's PR (Request: child, Part of: parent)", async (t) => {
  const env = await setupOnMachine(t);
  const { store, call, dispatcher } = env;
  putRequests(store, [{ id: 'w1', prs: [{ repo: 'Final-Factory/ffu', number: 1519, state: 'open', partOf: true }] }, { id: 'w5' }]);
  const block = () => call(dispatcher().info, 'decide_work', { id: 'w1', action: 'block', note: "waits on its step's merge", blocker: { kind: 'pr', ref: PR, what: 'ffu#1519 merging' } });
  // Unread (no GitHub), the ledger's Part of link counts as the parent's own, as before.
  const unread = await block();
  assert.equal(unread.isError, true, unread.text);
  env.agents.prHealth = async () => ({ state: 'open', head: 'abc1234def5678', headRef: 'w5-step', headRepo: 'Final-Factory/ffu', requests: ['w5'], partOf: ['w1'] });
  const read = await block();
  assert.equal(read.isError, false, read.text);
  assert.equal(store.work.get('w1')!.status, 'blocked');
});

test("w8065: a reviewer whose sandbox sits on the PR's branch may wait on it merging when it has no Request line", async (t) => {
  const { store, o, agents, a } = await blockedWorker(t);
  const GAME = 'Final-Factory/FinalFactory';
  (o as unknown as { d: { cfg: { repo: { url: string } } } }).d.cfg.repo.url = `https://github.com/${GAME}.git`;
  const sb = store.machines.get('pc')!.sandboxes!.find((x) => x.id === a.info.machineSandbox)!;
  sb.branch = 'feature-x';
  if (sb.git) sb.git.branch = 'feature-x';
  agents.prHealth = async () => ({ state: 'open', head: 'abc1234def5678', headRef: 'feature-x', headRepo: GAME });
  const said = await refusal(a.h.blocked_on!({ request: 'w1', prs: [`${GAME}#77`], what: 'the PR under review merging' }));
  assert.doesNotMatch(said, /THROWN|own pull request/, said);
});

// ---------------------------------------------------------------- w8084: w8073's review of #1922

const GAME = 'Final-Factory/FinalFactory';
const GPR = `${GAME}#88`;

/** The game repo is GAME, and GitHub reads GPR as w1's (its Request line) on branch `head`. */
function gameRepo(env: Awaited<ReturnType<typeof blockedWorker>>, head: string) {
  (env.o as unknown as { d: { cfg: { repo: { url: string } } } }).d.cfg.repo.url = `https://github.com/${GAME}.git`;
  env.agents.prHealth = async () => ({ state: 'open', head: 'abc1234def5678', headRef: head, headRepo: GAME, requests: ['w1'] });
}

/** Another worker `id` on w1, linked `ago` ms before now (older than the started worker when ago is large). */
function onW1(store: Awaited<ReturnType<typeof blockedWorker>>['store'], id: string, ago: number, extra: Record<string, unknown>) {
  legWorker(store, id);
  Object.assign(store.sessions.get(id)!, extra);
  const w = store.work.get('w1')!;
  store.putWork({ ...w, sessionIds: [id, ...w.sessionIds], links: { ...w.links, [id]: { at: new Date(Date.now() - ago).toISOString(), how: 'sent' } } });
}

test('w8084: an earlier session superseded on the request is no other leg: its released branch, or a newer session in its sandbox', async (t) => {
  const env = await blockedWorker(t);
  const { store, a } = env;
  gameRepo(env, 'old-branch');
  // A session before this one, its sandbox released on the PR's branch, stopped with no wait: the PR is still the request's own.
  onW1(store, 'old1', 3_600_000, { status: 'stopped', placeReleased: { at: new Date().toISOString(), sandbox: 'pc/beta', branch: 'old-branch' } });
  const released = await refusal(a.h.blocked_on!({ request: 'w1', prs: [GPR], what: 'PR #88 merging' }));
  assert.match(released, /is w1's own pull request/, released);
  // One in this worker's own sandbox, even mid-turn, was replaced by it (a new session in the same sandbox).
  onW1(store, 'old2', 3_600_000, { status: 'running', machineId: a.info.machineId, machineSandbox: a.info.machineSandbox });
  const same = await refusal(a.h.blocked_on!({ request: 'w1', prs: [GPR], what: 'PR #88 merging' }));
  assert.match(same, /is w1's own pull request/, same);
  // A leg that still holds a wait of its own on w1 is a leg: its released branch is the PR's head.
  const at = new Date().toISOString();
  store.putWork({ ...store.work.get('w1')!, status: 'blocked', blocked: { kind: 'request', ref: 'w9', what: 'w9 finishing', by: 'worker old1', at } });
  const leg = await refusal(a.h.blocked_on!({ request: 'w1', prs: [GPR], what: "the other leg's PR #88 merging" }));
  assert.doesNotMatch(leg, /THROWN|own pull request/, leg);
});

test('w8084: a mid-turn worker counts as a leg only while w1 is its current request', async (t) => {
  const { store, a } = await blockedWorker(t);
  onW1(store, 'legA', 3_600_000, { status: 'running' });
  // Sent to w2 since: mid-turn there, not on w1.
  const w2 = store.work.get('w2')!;
  store.putWork({ ...w2, sessionIds: [...w2.sessionIds, 'legA'], links: { ...w2.links, legA: { at: new Date().toISOString(), how: 'sent' } } });
  const elsewhere = await refusal(a.h.blocked_on!({ request: 'w1', prs: [PR], what: 'PR #1519 merging' }));
  assert.match(elsewhere, /is w1's own pull request/, elsewhere);
  // w2 closed: w1 is its current request again, and its turn makes it a live leg.
  store.putWork({ ...store.work.get('w2')!, status: 'done', outcome: 'Done.' });
  const live = await refusal(a.h.blocked_on!({ request: 'w1', prs: [PR], what: "leg A's PR #1519 merging" }));
  assert.doesNotMatch(live, /THROWN|own pull request/, live);
});

test("w8084: decide_work block may block a fan-out's request on one leg's PR; with that leg alone on it, it is refused", async (t) => {
  const env = await blockedWorker(t);
  const { store, call, dispatcher } = env;
  gameRepo(env, 'leg-a-branch');
  const block = () => call(dispatcher().info, 'decide_work', { id: 'w1', action: 'block', note: "leg B waits on leg A's merge", blocker: { kind: 'pr', ref: GPR, what: "leg A's PR #88 merging" } });
  onW1(store, 'legA', 60_000, { status: 'running', placeReleased: { at: new Date().toISOString(), sandbox: 'pc/beta', branch: 'leg-a-branch' } });
  const two = await block();
  assert.equal(two.isError, false, two.text);
  assert.equal(store.work.get('w1')!.status, 'blocked');
  // Leg A alone (the other worker's part done): the request's own PR, which only its worker merges.
  store.putWork({ ...store.work.get('w1')!, status: 'queued', blocked: undefined, alsoBlocked: undefined, done: { [env.a.id]: { at: new Date().toISOString(), text: 'LEG DONE: w1 leg B' } } as never });
  const alone = await block();
  assert.equal(alone.isError, true, alone.text);
  assert.match(alone.text, /own pull request/);
});

// ---------------------------------------------------------------- w8098: the review of #1929

test("w8098: decide_work block counts no handover's stale session as a second leg: the request's own PR is still refused", async (t) => {
  const env = await blockedWorker(t);
  const { store, call, dispatcher, a } = env;
  gameRepo(env, 'my-branch');
  const sb = store.machines.get('pc')!.sandboxes!.find((x) => x.id === a.info.machineSandbox)!;
  sb.branch = 'my-branch';
  if (sb.git) sb.git.branch = 'my-branch';
  // An earlier session of w1, stopped in another sandbox that was never released, with no wait of its own.
  onW1(store, 'old1', 3_600_000, { status: 'stopped', machineSandbox: 'pc/elsewhere' });
  const r = await call(dispatcher().info, 'decide_work', { id: 'w1', action: 'block', note: 'waits on the merge', blocker: { kind: 'pr', ref: GPR, what: 'PR #88 merging' } });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /own pull request/);
  assert.notEqual(store.work.get('w1')!.status, 'blocked');
});

test("w8098: a released leg waiting on its PR's CI stays a leg when a newer one is placed into its freed sandbox", async (t) => {
  const env = await blockedWorker(t);
  const { store, a } = env;
  gameRepo(env, 'leg-a-branch');
  // Leg A: released from the sandbox leg B (this worker) now has, its branch the PR's head, waiting on that PR's CI.
  onW1(store, 'legA', 3_600_000, { status: 'stopped', machineId: a.info.machineId, machineSandbox: a.info.machineSandbox, placeReleased: { at: new Date().toISOString(), sandbox: 'pc/beta', branch: 'leg-a-branch' } });
  const at = new Date().toISOString();
  store.putWork({ ...store.work.get('w1')!, status: 'blocked', blocked: { kind: 'ci', ref: GPR, what: 'CI on #88', by: 'worker legA', at } });
  const said = await refusal(a.h.blocked_on!({ request: 'w1', prs: [GPR], what: "leg A's PR #88 merging" }));
  assert.doesNotMatch(said, /THROWN|own pull request/, said);
});

// ---------------------------------------------------------------- w8110: w8103's review of #1929

test("w8110: an older worker's gate survives a dispatcher start with override_gate, and a move takes it off; a block on the new worker's PR waits for that worker to be live", async (t) => {
  const env = await setupOnMachine(t);
  agentsRoom(env.agents, ['pc']);
  putRequests(env.store, [{ id: 'w1' }, { id: 'w9' }]);
  const { store, call, dispatcher, o } = env;
  // An earlier worker of w1, stopped in another sandbox, waiting on w9 (a gate of its own).
  legWorker(store, 'old1');
  Object.assign(store.sessions.get('old1')!, { status: 'stopped', machineId: 'pc', machineSandbox: 'elsewhere' });
  const at = new Date(Date.now() - 3_600_000).toISOString();
  store.putWork({ ...store.work.get('w1')!, sessionIds: ['old1'], links: { old1: { at, how: 'sent' } }, status: 'blocked', blocked: { kind: 'request', ref: 'w9', what: 'w9 finishing', by: 'worker old1', at } });
  // The dispatcher starts a second worker over that wait: the old worker's gate stays its own, and it stays on w1.
  const a = await startedFor(env, 'w1', { override_gate: 'a second leg while old1 waits on w9' });
  const w = store.work.get('w1')!;
  assert.equal(w.blocked?.by, 'worker old1', JSON.stringify(w.blocked));
  assert.ok(w.sessionIds.includes('old1') && w.sessionIds.includes(a.id));
  // The new worker has PR #88 on its sandbox's branch and is stopped with no wait of its own: nothing would merge it, so
  // the dispatcher's block on it is refused, naming the leg to resume (w8103's P2 a).
  gameRepo({ ...env, a } as Awaited<ReturnType<typeof blockedWorker>>, 'new-branch');
  const sb = store.machines.get('pc')!.sandboxes!.find((x) => x.id === a.info.machineSandbox)!;
  sb.branch = 'new-branch';
  if (sb.git) sb.git.branch = 'new-branch';
  Object.assign(store.sessions.get(a.id)!, { status: 'idle' });
  const block = () => call(dispatcher().info, 'decide_work', { id: 'w1', action: 'block', note: "waits on the new leg's merge", blocker: { kind: 'pr', ref: GPR, what: 'PR #88 merging' } });
  const stopped = await block();
  assert.equal(stopped.isError, true, stopped.text);
  assert.match(stopped.text, new RegExp(`its leg worker ${a.id}'s.*Resume worker ${a.id} to merge it on green CI \\(it waits on ci:.*a CI wait you set on w1 would resume its newest worker`));
  assert.doesNotMatch(stopped.text, /resume w1's worker/);
  // Mid-turn on w1, that leg merges it itself: the block is a real fan-out wait.
  Object.assign(store.sessions.get(a.id)!, { status: 'running' });
  const live = await block();
  assert.equal(live.isError, false, live.text);
  // A takeover or a move takes the old worker off w1 first (moveOff): then it is no leg, and the PR is the lone worker's.
  const w1 = store.work.get('w1')!;
  o.moveOff(w1, 'old1', 'a fresh session took it over');
  store.putWork({ ...w1, status: 'queued', blocked: undefined, alsoBlocked: undefined });
  const lone = await block();
  assert.equal(lone.isError, true, lone.text);
  assert.match(lone.text, /resume w1's worker to merge it on green CI/);
});

test("w8115: a stopped leg that has the PR and waits on a gate of its own is live: the dispatcher's block on its PR is a fan-out wait", async (t) => {
  const env = await setupOnMachine(t);
  agentsRoom(env.agents, ['pc']);
  putRequests(env.store, [{ id: 'w1' }, { id: 'w9' }]);
  const { store, call, dispatcher } = env;
  // The older leg old1 has PR #88 on its branch (its sandbox released, the branch kept) and is stopped, waiting on w9.
  legWorker(store, 'old1');
  const at = new Date(Date.now() - 3_600_000).toISOString();
  Object.assign(store.sessions.get('old1')!, { status: 'stopped', placeReleased: { at, sandbox: 'elsewhere', branch: 'old-branch' } });
  store.putWork({ ...store.work.get('w1')!, sessionIds: ['old1'], links: { old1: { at, how: 'sent' } }, status: 'blocked', blocked: { kind: 'request', ref: 'w9', what: 'w9 finishing', by: 'worker old1', at } });
  const a = await startedFor(env, 'w1', { override_gate: 'a second leg while old1 waits on w9' });
  gameRepo({ ...env, a } as Awaited<ReturnType<typeof blockedWorker>>, 'old-branch');
  Object.assign(store.sessions.get(a.id)!, { status: 'idle' });
  const block = () => call(dispatcher().info, 'decide_work', { id: 'w1', action: 'block', note: "waits on old1's merge", blocker: { kind: 'pr', ref: GPR, what: 'PR #88 merging' } });
  // old1's own gate resumes it when w9 finishes, and it merges its PR then: the block is accepted.
  const held = await block();
  assert.equal(held.isError, false, held.text);
  // Without a gate of its own, the stopped old1 is a stale leg: nothing would merge #88, so the block is refused.
  const w = store.work.get('w1')!;
  store.putWork({ ...w, status: 'queued', blocked: undefined, alsoBlocked: undefined });
  const lone = await block();
  assert.equal(lone.isError, true, lone.text);
  assert.match(lone.text, /own pull request/);
});
