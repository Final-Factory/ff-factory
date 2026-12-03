// w7945: a cancelled CI run is told "cancelled, not failed", and a repo-wide CI hold keeps the workers waiting on that repo's
// CI parked while an owner's queue-jump runs. On 2026-12-03 about 30 queued Final-Factory/ffu PR runs were cancelled so
// #1605, #1606 and #1607 would go first; each cancel read as "1 of 1 workflow runs failed (ci: cancelled)", woke its
// worker, and the workers re-ran their CI, undoing it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, type SessionHandle } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { checksState, runsState, type PrState } from './blockerWatch.ts';
import { blockerVerdict, CI_RERUN_WAIT_MS, ranLongNote, RAN_LONG_RE, gatesOf, type BlockerFacts } from '../shared/blockers.ts';
import { cancelledNote, heldNote, CI_HOLD_MAX_MS, CI_HOLD_STAGGER_MS, ciHoldClears, ciHoldProblem, heldBy, holderOf, prList } from './ciHold.ts';
import type { Config } from './config.ts';
import type { CiHold, Requester, SessionInfo, UserInfo, WorkBlocker, WorkItem } from '../shared/types.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-12-03T16:00:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const FFU = 'Final-Factory/ffu';
const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const SAM: Requester = { userId: 'sam', displayName: 'Sam' };
const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' }, { ...SAM, role: 'member' }, { ...BEN, role: 'owner' }];

test('w7945: a reading of only cancelled runs or checks says "cancelled, not failed"; a mixed one still fails', () => {
  const ref = `${FFU}#1500`;
  const runs = (...c: [string, string][]) => ({ workflow_runs: c.map(([name, conclusion]) => ({ name, status: 'completed', conclusion })) });
  // The reading of 2026-12-03: one ci run, cancelled. Still done, still `failed` (autoDeploy holds on it), but said plainly.
  const one = runsState(runs(['ci', 'cancelled']), ref);
  assert.deepEqual(one, { done: true, cancelled: true, failed: 'ci: cancelled', text: `CI on ${ref} finished: 1 of 1 workflow runs cancelled, not failed (ci)` });
  assert.equal(runsState(runs(['lint', 'success'], ['ci', 'cancelled'], ['bench', 'cancelled']), ref).text, `CI on ${ref} finished: 2 of 3 workflow runs cancelled, not failed (ci, bench)`);
  // Mixed: a failure among the cancels is a failure, read and told as before.
  const mixed = runsState(runs(['ci', 'cancelled'], ['clippy', 'failure']), ref);
  assert.equal(mixed.cancelled, undefined);
  assert.equal(mixed.text, `CI on ${ref} finished: 2 of 2 workflow runs failed (ci: cancelled, clippy: failure)`);
  assert.equal(runsState(runs(['ci', 'timed_out']), ref).cancelled, undefined, 'a timeout is a failure');
  // The checks rollup reads the same.
  const checks = (...c: [string, string][]) => ({ state: 'OPEN', statusCheckRollup: c.map(([name, conclusion]) => ({ name, status: 'COMPLETED', conclusion })) });
  // Review 11: the note names its PR, whatever the job names hold (a matrix job's parentheses).
  const paren = checksState(checks(['hashcheck (ffu-linux)', 'CANCELLED']), ref);
  assert.deepEqual([...paren.text.matchAll(RAN_LONG_RE)].map((m) => m[1]), [ref]);
  assert.deepEqual(checksState(checks(['ci', 'CANCELLED']), ref), { done: true, cancelled: true, ranLong: true, cancelId: 'checks:', text: `CI on ${ref} finished: 1 of 1 checks cancelled, not failed (ci)${ranLongNote(ref)}` }); // no times: it may have hit its time limit (review 7)
  const mc = checksState(checks(['ci', 'CANCELLED'], ['clippy', 'FAILURE']), ref);
  assert.equal(mc.cancelled, undefined);
  assert.match(mc.text, /2 of 2 checks failed/);
  // In ffu (away runner labels) a finished bad leg ends the wait while others run (w3272), a cancelled one included: a job
  // cancelled at its time limit reads cancelled, and a hang must keep waking its worker as a failure does.
  const running = { name: 'b', status: 'IN_PROGRESS', conclusion: undefined };
  const fast = checksState({ state: 'OPEN', statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'CANCELLED' }, running] }, ref);
  assert.equal(fast.done, true);
  assert.match(fast.text, /1 of 2 checks failed/, 'with a leg still running it is not "only cancelled": unchanged');
});

test('w7945: a gate a hold set stays open whatever its PR does; a CI wait given back waits 15 min for a re-run of cancelled runs', () => {
  const now = T0 + 30 * MIN;
  const f = (ci: { done: boolean; text: string; cancelled?: true } | undefined, pr?: PrState): BlockerFacts => ({ now, work: () => undefined, ci: () => ci, pr: () => pr });
  const stand: WorkBlocker = { kind: 'pr', ref: `${FFU}#1605`, what: 'held', at: at(0), by: 'worker s1', ciHold: 'w7942.h1' };
  assert.equal(blockerVerdict(stand, f(undefined, { state: 'open', text: 'open' })).state, 'open');
  assert.equal(blockerVerdict(stand, f(undefined, { state: 'merged', text: `PR ${FFU}#1605 merged` })).state, 'open', 'only the hold gives the CI wait back');
  const cancelled = { done: true, cancelled: true as const, text: `CI on ${FFU}#1500 finished: 1 of 1 workflow runs cancelled, not failed (ci)` };
  const back = (minAgo: number): WorkBlocker => ({ kind: 'ci', ref: `${FFU}#1500`, what: 'CI', at: at(30 * MIN - minAgo * MIN), by: 'worker s1', afterHold: { at: at(30 * MIN - minAgo * MIN), hold: 'w7942.h1', text: 'PR CI on Final-Factory/ffu was held for #1605 by lothsahn' } });
  const early = blockerVerdict(back(5), f(cancelled));
  assert.equal(early.state, 'open');
  assert.match(early.why, /waiting for .*cancelled runs to be re-run/);
  const late = blockerVerdict(back(CI_RERUN_WAIT_MS / MIN + 1), f(cancelled));
  assert.equal(late.state, 'clear');
  assert.match(late.why, /re-run its cancelled runs once/);
  // The owner's re-run finished, green or red: it clears at once, and says what held it.
  const red = blockerVerdict(back(5), f({ done: true, text: `CI on ${FFU}#1500 finished: 1 of 1 workflow runs failed (ci: failure)` }));
  assert.equal(red.state, 'clear');
  assert.match(red.why, /failed \(ci: failure\) \(PR CI on Final-Factory\/ffu was held/);
  assert.equal(blockerVerdict(back(5), f({ done: false, text: 'running' })).state, 'open');
  // Review 9: a cancel in the window after a job ran long (the re-run may have hung) wakes at once.
  const hung = blockerVerdict(back(5), f({ ...cancelled, ranLong: true } as typeof cancelled));
  assert.equal(hung.state, 'clear');
  assert.match(hung.why, /time limit, it hung/);
  // A plain CI wait (no hold) still clears on a cancel, as on a failure: the worker is woken and told it was cancelled.
  const plain: WorkBlocker = { kind: 'ci', ref: `${FFU}#1500`, what: 'CI', at: at(0), by: 'worker s1' };
  assert.equal(blockerVerdict(plain, f(cancelled)).state, 'clear');
  assert.match(cancelledNote(`${FFU}#1500`), /cancelled, not failed.*time limit.*re-run the cancelled runs once/s);
});

test('w7945: ciHold helpers: its input, which CI it holds, when it clears', () => {
  assert.equal(prList([1605, 1606, 1607]), '#1605, #1606 and #1607');
  assert.match(ciHoldProblem({ repo: 'ffu', prs: [1], why: 'x' })!, /^repo/);
  assert.match(ciHoldProblem({ repo: FFU, prs: [], why: 'x' })!, /^prs/);
  assert.match(ciHoldProblem({ repo: FFU, prs: [1605], why: ' ' })!, /^why/);
  assert.equal(ciHoldProblem({ repo: FFU, prs: [1605], why: 'go first' }), undefined);
  const h: CiHold = { id: 'w7942.h1', repo: FFU, prs: [1605, 1606], by: 'lothsahn', why: 'go first', at: at(0) };
  const ci = (ref: string): WorkBlocker => ({ kind: 'ci', ref, what: 'CI', at: at(0), by: 'worker s1' });
  assert.equal(heldBy(ci('final-factory/FFU#1500'), h), true, 'any case');
  assert.equal(heldBy(ci(`${FFU}#1605`), h), false, "the hold's own PRs run");
  assert.equal(heldBy(ci('Final-Factory/FinalFactory#1500'), h), false, 'another repo');
  assert.equal(heldBy({ ...ci(`${FFU}#1500`), kind: 'pr' }, h), false);
  const pr = (m: Record<number, PrState['state']>) => (ref: string) => {
    const s = m[Number(ref.split('#')[1])];
    return s ? { state: s, text: `PR ${ref} ${s}` } : undefined;
  };
  const f = (m: Record<number, PrState['state']>, o: { now?: number; holderOpen?: boolean } = {}) => ({ now: o.now ?? T0 + MIN, holderOpen: o.holderOpen ?? true, pr: pr(m) });
  assert.equal(ciHoldClears(h, f({ 1605: 'merged', 1606: 'open' })), undefined);
  assert.equal(ciHoldClears(h, f({ 1605: 'merged' })), undefined, 'one not read yet holds it');
  assert.equal(ciHoldClears(h, f({ 1605: 'merged', 1606: 'merged' })), '#1605 and #1606 merged');
  assert.match(ciHoldClears(h, f({ 1605: 'merged', 1606: 'closed' }))!, /#1606 closed unmerged/);
  assert.match(ciHoldClears(h, f({}, { holderOpen: false }))!, /request it was set on closed/);
  assert.match(ciHoldClears(h, f({}, { now: T0 + CI_HOLD_MAX_MS }))!, /lapsed after 24 h/);
  assert.equal(holderOf(h), 'w7942');
});

type Sent = { id: string; text: string };

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w7945-'));
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  t.after(async () => {
    agents.orchestrators.close();
    clearInterval(agents.placeAgainTick);
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const o = agents.orchestrators;
  // The dispatcher acts only in a turn its person started by writing to it (the real dispatcherHeardPerson reads this
  // handle): `asks(who)` starts such a turn; `asks(who, true)` one a relayed message (a notice, a report) joined.
  store.orchestratorId = 'disp';
  const disp = { info: { id: 'disp', kind: 'orchestrator', orchestratorRole: 'dispatcher', lastRequestedBy: LOTH }, turnFrom: 'human', lastFrom: 'human', turnRelayed: false, stop: () => {} };
  sessions.sessions.set('disp', disp as unknown as SessionHandle);
  const asks = (who: Requester, relayed = false) => {
    disp.info.lastRequestedBy = who;
    disp.turnRelayed = relayed;
  };
  let now = T0;
  (o as unknown as { now: () => Date }).now = () => new Date(now);
  const sent: Sent[] = [];
  sessions.send = ((id: string, text: string) => {
    sent.push({ id, text });
  }) as unknown as SessionManager['send'];
  const wakes = new Map<string, string>([['s2', 'check CI']]);
  const cancelled: string[] = [];
  const d = (o as unknown as { d: Record<string, unknown> }).d;
  d.pendingWake = (sid: string) => (wakes.has(sid) ? { at: at(20 * MIN), note: wakes.get(sid) } : undefined);
  d.cancelWake = (sid: string) => {
    const was = wakes.get(sid);
    wakes.delete(sid);
    if (was) cancelled.push(sid);
    return was;
  };
  const session = (id: string, status: SessionInfo['status']): SessionInfo => ({ id, kind: 'worker', title: `worker ${id}`, status, permissionMode: 'default', createdAt: at(-60 * MIN), lastActivityAt: at(-5 * MIN), turns: 3, costUsd: 0, pendingPermissions: [], machineId: 'lothdesktop' });
  const item = (id: string, o2: Partial<WorkItem> = {}): WorkItem => ({ id, title: `Request ${id}`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'active', createdAt: at(-120 * MIN), updatedAt: at(-5 * MIN), sessionIds: [], overlaps: [], asks: 0, log: [], ...o2 }) as WorkItem;
  const onCi = (id: string, sid: string, ref: string, setAt = at(-10 * MIN)) => {
    store.putSession(session(sid, 'stopped'));
    store.putWork(item(id, { status: 'blocked', sessionIds: [sid], blocked: { kind: 'ci', ref, what: `CI on ${ref}`, at: setAt, by: `worker ${sid}`, head: 'abc1234' } }));
  };
  const chat = (info: Partial<SessionInfo>, turnFrom = 'human') => ({ info: { id: 'orch', kind: 'orchestrator', ...info }, turnFrom, lastFrom: turnFrom, turnRelayed: false }) as unknown as SessionHandle;
  return { store, o, sent, cancelled, onCi, item, session, chat, asks, setNow: (ms: number) => (now = T0 + ms) };
}

test('w7945: a hold parks every CI wait in its repo, tells a worker mid-turn once, and gives the waits back one a minute once its PRs merge', async (t) => {
  const { store, o, sent, cancelled, onCi, item, session, chat, asks, setNow } = await setup(t);
  onCi('w7942', 's0', `${FFU}#1503`); // the request the hold serves runs its own CI
  onCi('w100', 's1', `${FFU}#1500`, at(-30 * MIN));
  onCi('w101', 's2', `${FFU}#1501`, at(-20 * MIN));
  onCi('w102', 's3', `${FFU}#1605`); // CI on the hold's own PR keeps running
  onCi('w103', 's4', 'Final-Factory/FinalFactory#9'); // another repo
  store.putSession(session('s1', 'running')); // mid-turn: told now; s2 stopped with a check-in: not woken, its check-in held
  const person = chat({ orchestratorRole: 'personal', requestedBy: LOTH });
  const dispatcher = chat({ orchestratorRole: 'dispatcher' });

  assert.throws(() => o.ciHold(dispatcher, { repo: FFU, prs: [1605], request: 'w7942', why: 'go first' }), /^Error: for:/, 'the dispatcher names the person');
  asks(SAM);
  assert.throws(() => o.ciHold(dispatcher, { repo: FFU, prs: [1605], request: 'w7942', why: 'go first', for: 'Sam' }), /only an owner can set one, and Sam is not one/);
  assert.throws(() => o.ciHold(dispatcher, { repo: FFU, prs: [1605], request: 'w7942', why: 'go first', for: 'lothsahn' }), /this turn is not "lothsahn"'s/, "Sam's turn cannot set one in lothsahn's name");
  asks(BEN, true);
  assert.throws(() => o.ciHold(dispatcher, { repo: FFU, prs: [1605], request: 'w7942', why: 'go first', for: 'Ben' }), /with no relayed message joined/, 'a relayed text in an owner’s turn is not their word');
  asks(LOTH);
  assert.throws(() => o.ciHold(dispatcher, { repo: FFU, prs: [1605], request: 'w7942', why: 'go first', for: 'nobody' }), /this turn is not "nobody"'s/);
  assert.throws(() => o.ciHold(chat({ orchestratorRole: 'personal', requestedBy: SAM }), { repo: FFU, prs: [1605], request: 'w7942', why: 'go first' }), /only an owner can set one/);
  assert.throws(() => o.ciHold(chat({ orchestratorRole: 'personal', requestedBy: LOTH }, 'system'), { repo: FFU, prs: [1605], request: 'w7942', why: 'go first' }), /^Error: words: .*this turn is the harness/, 'an owner’s orchestrator in a check-in turn cannot set one on its own');
  assert.throws(() => o.ciHold(person, { repo: FFU, prs: [1605], request: 'w9999', why: 'go first' }), /not in the ledger/);
  const said = o.ciHold(person, { repo: FFU, prs: [1605, 1606, 1607], request: 'w7942', why: 'cancel the queue so these go first, then re-run them' });
  assert.match(said, /^Set w7942\.h1: PR CI on Final-Factory\/ffu waits for #1605, #1606 and #1607 merging\. Held now: w100, w101; told now \(in a turn\): s1\./);
  assert.throws(() => o.ciHold(person, { repo: 'final-factory/FFU', prs: [1], request: 'w7942', why: 'x' }), /already holds PR CI on Final-Factory\/ffu/);
  const h = store.work.get('w7942')!.ciHolds![0];
  assert.equal(h.by, 'lothsahn');
  assert.equal(h.why, 'cancel the queue so these go first, then re-run them');

  const w100 = store.work.get('w100')!;
  assert.equal(w100.status, 'blocked');
  assert.deepEqual(gatesOf(w100).map((g) => [g.kind, g.ref, g.ciHold, g.by]), [['pr', `${FFU}#1605`, 'w7942.h1', 'worker s1']], 'one stand-in for its worker, in its name');
  assert.deepEqual(w100.ciHeld!.gates.map((g) => g.ref), [`${FFU}#1500`]);
  assert.equal(gatesOf(store.work.get('w102')!)[0].kind, 'ci', "the hold's own PR still waits on its CI");
  assert.equal(gatesOf(store.work.get('w103')!)[0].kind, 'ci', 'another repo is not held');
  assert.equal(gatesOf(store.work.get('w7942')!)[0].kind, 'ci', 'nor the request the hold serves');
  assert.deepEqual(cancelled, ['s2'], "s2's pending check-in is cancelled (and kept for its unblock)");
  assert.equal(store.work.get('w101')!.heldCheckIns?.[0]?.session, 's2');
  assert.deepEqual(sent.map((s) => s.id), ['s1'], 'only the worker mid-turn is told; a stopped one is not woken');
  assert.match(sent[0].text, /^\[CI hold\] lothsahn holds PR CI on Final-Factory\/ffu until #1605, #1606 and #1607 merge .*Do not re-run, re-push or dispatch its CI/s);

  // A CI wait set later in the repo runs: green or red it wakes its worker as ever; only cancelled runs are held.
  const open = (ref: string): PrState => ({ state: 'open', text: `PR ${ref} is open` });
  setNow(2 * MIN);
  onCi('w104', 's5', `${FFU}#1502`);
  assert.deepEqual(o.ciHoldsPass(open), []);
  const reading: Record<string, { done: boolean; cancelled?: true }> = { [`${FFU}#1502`]: { done: false } };
  assert.deepEqual(o.ciHoldCatch((ref) => reading[ref]), [], 'still running');
  reading[`${FFU}#1502`] = { done: true };
  assert.deepEqual(o.ciHoldCatch((ref) => reading[ref]), [], 'failed or green: its worker wakes as ever');
  reading[`${FFU}#1502`] = { done: true, cancelled: true };
  reading[`${FFU}#1503`] = { done: true, cancelled: true };
  assert.deepEqual(o.ciHoldCatch((ref) => reading[ref]).map(([id]) => id), ['w104'], 'cancelled: held, and not the hold\'s own request');
  assert.equal(sent.length, 1, 'nothing told twice; s5 is stopped');
  assert.equal(store.work.get('w104')!.ciHeld?.hold, 'w7942.h1');
  assert.match(o.ciHold(person, {}), /w7942\.h1: PR CI on Final-Factory\/ffu waits for .*holding \(on w7942; 3 held\)/);

  // The request it serves stalls: the hold stays (only a close lifts it).
  const holder = store.work.get('w7942')!;
  holder.status = 'stalled';
  store.putWork(holder);
  o.ciHoldsPass(open);
  assert.equal(h.cleared, undefined, 'a stalled request still holds');
  // #1606 merged, the rest open: still held.
  const states: Record<string, PrState['state']> = { 1605: 'merged', 1606: 'merged', 1607: 'open' };
  const pr = (ref: string): PrState => ({ state: states[ref.split('#')[1]], text: `PR ${ref} ${states[ref.split('#')[1]]}` });
  setNow(10 * MIN);
  o.ciHoldsPass(pr);
  assert.equal(h.cleared, undefined);
  // All three merged: it clears; the oldest held (w100) gets its CI wait back at once, the next a minute later, however often the watch looks.
  states[1607] = 'merged';
  setNow(20 * MIN);
  assert.deepEqual(o.ciHoldsPass(pr).map(([id]) => id), ['w100']);
  assert.match(store.work.get('w7942')!.ciHolds![0].cleared!.why, /#1605, #1606 and #1607 merged/);
  const back = gatesOf(store.work.get('w100')!);
  assert.deepEqual(back.map((g) => [g.kind, g.ref, g.head]), [['ci', `${FFU}#1500`, 'abc1234']]);
  assert.equal(back[0].afterHold?.hold, 'w7942.h1');
  assert.match(back[0].afterHold!.text, /held for #1605, #1606 and #1607 by lothsahn .*and the hold cleared: #1605, #1606 and #1607 merged/);
  assert.equal(store.work.get('w100')!.ciHeld, undefined);
  assert.equal(store.work.get('w100')!.status, 'blocked', 'still Blocked on CI: its worker wakes once, when the CI reads finished');
  assert.deepEqual(o.ciHoldsPass(pr).map(([id]) => id), [], 'a second look in the same minute releases none');
  setNow(20 * MIN + CI_HOLD_STAGGER_MS);
  assert.deepEqual(o.ciHoldsPass(pr).map(([id]) => id), ['w101']);
  setNow(20 * MIN + 10 * CI_HOLD_STAGGER_MS);
  assert.deepEqual(o.ciHoldsPass(pr).map(([id]) => id), ['w104'], 'after a long gap (a restart) still one a look');
  assert.equal(sent.length, 1, 'no worker was woken by the clearing itself');
  assert.equal(gatesOf(store.work.get('w101')!)[0].kind, 'ci');
});

test('w7945: lifting a hold gives the waits back; a request whose worker moved on just drops what was held', async (t) => {
  const { store, o, onCi, item, chat, setNow } = await setup(t);
  store.putWork(item('w7942'));
  onCi('w100', 's1', `${FFU}#1500`);
  onCi('w101', 's2', `${FFU}#1501`, at(-9 * MIN));
  const dispatcher = chat({ orchestratorRole: 'dispatcher' });
  assert.match(o.ciHold(dispatcher, { repo: FFU, prs: [1605], request: 'w7942', why: 'queue-jump', for: 'lothsahn' }), /Held now: w100, w101/);
  assert.equal(store.work.get('w7942')!.ciHolds![0].by, 'the dispatcher, for lothsahn');
  // w101's worker re-blocked on something else meanwhile.
  const w101 = store.work.get('w101')!;
  w101.blocked = { kind: 'request', ref: 'w7000', what: 'w7000', at: at(MIN), by: 'worker s2' };
  w101.alsoBlocked = undefined;
  store.putWork(w101);
  setNow(5 * MIN);
  assert.throws(() => o.ciHold(dispatcher, { lift: 'w7942.h1' }), /^Error: for:/);
  assert.match(o.ciHold(dispatcher, { lift: 'w7942.h1', for: 'lothsahn', why: 'done waiting' }), /^Lifted w7942\.h1\./);
  assert.match(store.work.get('w7942')!.ciHolds![0].cleared!.why, /the dispatcher, for lothsahn lifted it \("done waiting"\)/);
  const did = o.ciHoldsPass(() => undefined);
  assert.deepEqual(did.map(([id]) => id), ['w100']);
  assert.equal(gatesOf(store.work.get('w100')!)[0].afterHold?.hold, 'w7942.h1');
  assert.equal(store.work.get('w101')!.ciHeld, undefined);
  assert.equal(store.work.get('w101')!.blocked?.ref, 'w7000', 'its own new wait is untouched');
});

test("w7945 review: a failure beside a cancel keeps the request out of the hold; a second hold catches the first one's given-back waits; a pair run's legs keep their own", async (t) => {
  const { store, o, chat, item, session, setNow } = await setup(t);
  const person = chat({ orchestratorRole: 'personal', requestedBy: LOTH });
  store.putWork(item('w7942'));
  store.putSession(session('s1', 'stopped'));
  store.putSession(session('s2', 'stopped'));
  const gate = (ref: string, by: string): WorkBlocker => ({ kind: 'ci', ref, what: `CI on ${ref}`, at: at(MIN), by, head: 'abc1234' });
  o.ciHold(person, { repo: FFU, prs: [1605], request: 'w7942', why: 'queue-jump' });
  // Same look: #1500 cancelled, #1501 failed: nothing is held, so the failure wakes the worker (with both reasons).
  store.putWork(item('w200', { status: 'blocked', sessionIds: ['s1'], blocked: gate(`${FFU}#1500`, 'worker s1'), alsoBlocked: [gate(`${FFU}#1501`, 'worker s1')] }));
  const reading: Record<string, { done: boolean; cancelled?: true; green?: true }> = { [`${FFU}#1500`]: { done: true, cancelled: true }, [`${FFU}#1501`]: { done: true } };
  assert.deepEqual(o.ciHoldCatch((ref) => reading[ref]), []);
  // #1501 failed a look earlier (it cleared, its worker still waiting on #1500): #1500's cancel is not held either.
  o.gatesCleared('w200', [gate(`${FFU}#1501`, 'worker s1')], `CI on ${FFU}#1501 finished: 1 of 1 workflow runs failed (ci: failure)`);
  assert.match(gatesOf(store.work.get('w200')!)[0].failedBeside ?? '', /runs failed/);
  assert.deepEqual(o.ciHoldCatch((ref) => reading[ref]), []);
  // Only a request whose whole wait is CI in the repo is held: a cancel beside a run still going, or beside another wait,
  // is not (its worker is woken as ever, and told of the hold: heldNote).
  store.putWork(item('w201', { status: 'blocked', sessionIds: ['s1'], blocked: gate(`${FFU}#1502`, 'worker s1'), alsoBlocked: [gate(`${FFU}#1503`, 'worker s1')] }));
  reading[`${FFU}#1502`] = { done: true, cancelled: true };
  reading[`${FFU}#1503`] = { done: false };
  assert.deepEqual(o.ciHoldCatch((ref) => reading[ref]), []);
  store.putWork(item('w205', { status: 'blocked', sessionIds: ['s1'], blocked: gate(`${FFU}#1502`, 'worker s1'), alsoBlocked: [{ kind: 'request', ref: 'w7000', what: 'w7000', at: at(MIN), by: 'worker s1' }] }));
  assert.deepEqual(o.ciHoldCatch((ref) => reading[ref]), []);
  store.work.delete('w205');
  // Every gate cancelled: held, under one stand-in.
  reading[`${FFU}#1503`] = { done: true, cancelled: true };
  assert.deepEqual(o.ciHoldCatch((ref) => reading[ref]).map(([id]) => id), ['w201']);
  assert.equal(gatesOf(store.work.get('w201')!).length, 1);

  // A pair run: each leg's wait is set aside under its own stand-in.
  store.putWork(item('w203', { status: 'blocked', sessionIds: ['s1'], blocked: gate(`${FFU}#1506`, 'worker s1') }));
  reading[`${FFU}#1506`] = { done: true, cancelled: true };
  store.putWork(item('w202', { status: 'blocked', sessionIds: ['s1', 's2'], blocked: gate(`${FFU}#1504`, 'worker s1'), alsoBlocked: [gate(`${FFU}#1505`, 'worker s2')] }));
  reading[`${FFU}#1504`] = { done: true, cancelled: true };
  reading[`${FFU}#1505`] = { done: true, cancelled: true };
  o.ciHoldCatch((ref) => reading[ref]);
  assert.deepEqual(gatesOf(store.work.get('w202')!).map((g) => [g.ciHold, g.by]), [['w7942.h1', 'worker s1'], ['w7942.h1', 'worker s2']]);
  // Leg s1 moves on (its blocked_on replaces its own gates); s2's wait comes back when the hold is lifted.
  const w202 = store.work.get('w202')!;
  w202.blocked = { kind: 'request', ref: 'w7000', what: 'w7000', at: at(2 * MIN), by: 'worker s1' };
  w202.alsoBlocked = [gatesOf(w202)[1]];
  store.putWork(w202);
  setNow(3 * MIN);
  o.ciHold(person, { lift: 'w7942.h1' });
  const pass = () => o.ciHoldsPass(() => undefined).map(([id]) => id);
  setNow(4 * MIN);
  assert.deepEqual(pass(), ['w201'], 'the oldest held first');
  assert.equal(gatesOf(store.work.get('w201')!).find((g) => g.ref === `${FFU}#1502`)?.afterHold?.hold, 'w7942.h1');
  // A second hold, set while the first still gives its waits back: w201 (given back) is held at once, and w202, given back
  // after it with the first hold's afterHold, is held as soon as its runs read cancelled.
  assert.match(o.ciHold(person, { repo: FFU, prs: [1606], request: 'w7942', why: 'another queue-jump' }), /Held now: w201\./);
  setNow(6 * MIN);
  assert.deepEqual(pass(), ['w202']);
  assert.deepEqual(gatesOf(store.work.get('w202')!).map((g) => [g.kind, g.ref, g.by, g.afterHold?.hold]), [['request', 'w7000', 'worker s1', undefined], ['ci', `${FFU}#1505`, 'worker s2', 'w7942.h1']], "leg s2's wait is back; leg s1 moved on");
  // Leg s1 waits on a request, leg s2 only on CI: s2's cancelled CI is held under its own stand-in, s1's wait untouched.
  assert.deepEqual(o.ciHoldCatch((ref) => reading[ref]).map(([id]) => id), ['w202'], "leg s2's whole wait is CI: held");
  assert.deepEqual(gatesOf(store.work.get('w202')!).map((g) => [g.kind, g.ref, g.by, g.ciHold]), [['request', 'w7000', 'worker s1', undefined], ['pr', `${FFU}#1606`, 'worker s2', 'w7942.h2']]);
  setNow(8 * MIN);
  assert.deepEqual(pass(), ['w203']);
  assert.equal(gatesOf(store.work.get('w203')!)[0].afterHold?.hold, 'w7942.h1');
  assert.deepEqual(o.ciHoldCatch((ref) => reading[ref]).map(([id]) => id), ['w203'], 'a wait the first hold gave back is held by the second');
  assert.equal(store.work.get('w203')!.ciHeld?.hold, 'w7942.h2');
  assert.match(heldNote(store.work.get('w7942')!.ciHolds![1]), /on purpose .*: lothsahn holds PR CI on Final-Factory\/ffu until #1606 merge .*Do not re-run/);
  assert.equal(o.activeCiHold('final-factory/FFU')?.id, 'w7942.h2');
});

test('w7945 review: a held request that goes to a question and back keeps its hold; a stand-in with nothing kept behind it goes', async (t) => {
  const { store, o, chat, item, onCi, setNow } = await setup(t);
  const person = chat({ orchestratorRole: 'personal', requestedBy: LOTH });
  store.putWork(item('w7942'));
  onCi('w100', 's1', `${FFU}#1500`);
  onCi('w101', 's2', `${FFU}#1501`);
  o.ciHold(person, { repo: FFU, prs: [1605], request: 'w7942', why: 'queue-jump' });
  const w100 = store.work.get('w100')!;
  w100.status = 'question';
  store.putWork(w100);
  o.ciHoldsPass(() => undefined);
  assert.equal(store.work.get('w100')!.ciHeld?.hold, 'w7942.h1', 'a question keeps its gates, and what they stand for');
  // w101 is reopened without what was held (its record lost): its stand-in goes, and it resumes.
  const w101 = store.work.get('w101')!;
  w101.ciHeld = undefined;
  store.putWork(w101);
  setNow(MIN);
  const did = o.ciHoldsPass(() => undefined);
  assert.deepEqual(did.map(([id]) => id), ['w101']);
  assert.notEqual(store.work.get('w101')!.status, 'blocked');
  // The hold clears while w100 is a question: its wait comes back once it is Blocked again.
  setNow(2 * MIN);
  o.ciHold(person, { lift: 'w7942.h1' });
  assert.deepEqual(o.ciHoldsPass(() => undefined), []);
  const q = store.work.get('w100')!;
  q.status = 'blocked';
  store.putWork(q);
  assert.deepEqual(o.ciHoldsPass(() => undefined).map(([id]) => id), ['w100']);
  assert.equal(gatesOf(store.work.get('w100')!)[0].afterHold?.hold, 'w7942.h1');
});

test('w7945 review 3: an earlier failure is not told "cancelled"; a closed request keeps its hold; a worker is told once', async (t) => {
  const { store, o, chat, item, onCi, session, sent, setNow } = await setup(t);
  const person = chat({ orchestratorRole: 'personal', requestedBy: LOTH });
  store.putWork(item('w7942'));
  // An earlier real failure, then a cancel: the wake is a failure's, naming it, with no "do not re-run".
  store.putSession(session('s9', 'stopped'));
  const g = (ref: string): WorkBlocker => ({ kind: 'ci', ref, what: `CI on ${ref}`, at: at(MIN), by: 'worker s9', head: 'abc1234' });
  store.putWork(item('w300', { status: 'blocked', sessionIds: ['s9'], blocked: g(`${FFU}#1510`), alsoBlocked: [g(`${FFU}#1511`)] }));
  let note = '';
  (o as unknown as { wakeNow: (sid: string, n: string) => boolean }).wakeNow = (_sid, n) => ((note = n), true);
  o.gatesCleared('w300', [g(`${FFU}#1511`)], `CI on ${FFU}#1511 finished: 1 of 1 workflow runs failed (ci: failure)`);
  o.unblock('w300', `CI on ${FFU}#1510 finished: cancelled, not failed (1 of 1 workflow runs cancelled)`);
  assert.match(note, /Before that, another of its CI waits failed: .*#1511.*runs failed/);
  assert.doesNotMatch(note, /Its runs were cancelled, not failed/);
  // A held request closed keeps what was held while the hold holds, and gives it back on a reopen.
  onCi('w100', 's1', `${FFU}#1500`);
  store.putSession(session('s1', 'running'));
  o.ciHold(person, { repo: FFU, prs: [1605], request: 'w7942', why: 'queue-jump' });
  assert.equal(sent.filter((x) => x.id === 's1').length, 1);
  const w = store.work.get('w100')!;
  w.gatesAtClose = gatesOf(w);
  w.blocked = undefined;
  w.alsoBlocked = undefined;
  w.status = 'done';
  store.putWork(w);
  setNow(MIN);
  o.ciHoldsPass(() => undefined);
  assert.equal(store.work.get('w100')!.ciHeld?.hold, 'w7942.h1', 'kept through the close');
  const back = store.work.get('w100')!;
  back.status = 'blocked';
  back.blocked = back.gatesAtClose![0];
  back.gatesAtClose = undefined;
  store.putWork(back);
  // Re-caught after its worker blocks on it again: s1 is not told a second time.
  o.applyCiHold(store.work.get('w7942')!.ciHolds![0]);
  assert.equal(sent.filter((x) => x.id === 's1').length, 1, 'told once per hold');
  setNow(2 * MIN);
  o.ciHold(person, { lift: 'w7942.h1' });
  assert.deepEqual(o.ciHoldsPass(() => undefined).map(([id]) => id), ['w100']);
  assert.equal(gatesOf(store.work.get('w100')!)[0].ref, `${FFU}#1500`);
});

test('w7945 review 4: a held wait that fails or passes is given back at once; the hold’s own PRs and request are told to re-run', async (t) => {
  const { store, o, chat, item, onCi } = await setup(t);
  const person = chat({ orchestratorRole: 'personal', requestedBy: LOTH });
  store.putWork(item('w7942'));
  onCi('w100', 's1', `${FFU}#1500`); // still running when the hold is set
  onCi('w101', 's2', `${FFU}#1501`);
  onCi('w102', 's3', `${FFU}#1605`); // the hold's own PR
  o.ciHold(person, { repo: FFU, prs: [1605], request: 'w7942', why: 'queue-jump' });
  assert.equal(store.work.get('w100')!.ciHeld?.hold, 'w7942.h1');
  // BlockerWatch passes whether a gate's own verdict (no afterHold) would wake its worker; a plain cancel never does.
  const did = o.ciHoldRelease((_w, g) => g.ref === `${FFU}#1500`);
  assert.deepEqual(did.map(([id]) => id), ['w100'], 'the failed one only; a cancelled one stays held');
  const w100 = store.work.get('w100')!;
  assert.equal(w100.ciHeld, undefined);
  assert.deepEqual(gatesOf(w100).map((g) => [g.kind, g.ref, g.afterHold]), [['ci', `${FFU}#1500`, undefined]], 'back as without a hold: this look wakes its worker');
  assert.equal(store.work.get('w101')!.ciHeld?.hold, 'w7942.h1');
  // A conflict needs a push: given back too.
  assert.deepEqual(o.ciHoldRelease((_w, g) => !!g.ref?.endsWith('#1501')).map(([id]) => id), ['w101']);
  // The hold's own PR, cancelled: told to re-run now, never "do not re-run".
  let note = '';
  (o as unknown as { wakeNow: (sid: string, n: string) => boolean }).wakeNow = (_sid, n) => ((note = n), true);
  o.unblock('w102', `CI on ${FFU}#1605 finished: 1 of 1 workflow runs cancelled, not failed (ci: cancelled)`);
  assert.match(note, /this pull request is one of them: re-run its cancelled runs now/);
  assert.doesNotMatch(note, /Do not re-run/);
});

test('w7945: a run GitHub reports cancelled after one of its jobs failed is a failure, worded and woken as one (review 9)', async () => {
  const { ranLongOf, runsState } = await import('./blockerWatch.ts');
  // Measured 2026-12-03 on Final-Factory/ffu run 47147132279: lint failed at 17:01:47Z, the queued gate-gpu was cancelled at 17:07:52Z.
  const run = { id: 47147132279, name: 'ci', status: 'completed', conclusion: 'cancelled', head_sha: 'abc1234' };
  const jobs = [
    { name: 'lint', status: 'completed', conclusion: 'failure', runner_name: 'ffghr-loth2400-ffu3', started_at: '2026-12-03T17:00:20Z', completed_at: '2026-12-03T17:01:47Z' },
    { name: 'gate-gpu', status: 'completed', conclusion: 'cancelled', runner_name: '', started_at: '2026-12-03T16:25:03Z', completed_at: '2026-12-03T17:07:52Z' },
  ];
  const s = await ranLongOf(runsState({ workflow_runs: [run] }, `${FFU}#1500`, 'abc1234'), FFU, [run], async () => ({ code: 0, stdout: JSON.stringify({ jobs }), stderr: '' }));
  assert.equal(s.cancelled, undefined);
  assert.equal(s.done, true);
  assert.equal(s.text, `CI on ${FFU}#1500 finished: 1 of 1 workflow runs failed (ci: lint failure, then cancelled)`);
  assert.equal(blockerVerdict({ kind: 'ci', ref: `${FFU}#1500`, what: 'CI', at: at(0), by: 'worker s1' }, { now: T0, work: () => undefined, ci: () => s, pr: () => undefined } as BlockerFacts).state, 'clear');
});

test('w7945: a cancelled job that ran on a runner for 5 min or more reads ranLong; queued ones cancelled do not (review 7)', async () => {
  const { ranLongOf, checksState } = await import('./blockerWatch.ts');
  const s = { done: true, cancelled: true as const, text: 'CI on o/r#1 finished: 1 of 1 workflow runs cancelled, not failed (ci)' };
  const jobs = (j: object[]) => async () => ({ code: 0, stdout: JSON.stringify({ jobs: j }), stderr: '' });
  // Each case its own run: ranLongOf reads a finished attempt's jobs once (review 8).
  const run = (id: number) => [{ id, name: 'ci', conclusion: 'cancelled' }];
  // Measured 2026-12-03 on Final-Factory/ffu: a queued job cancelled has no runner, and started_at is its created_at.
  const queued = { conclusion: 'cancelled', runner_name: null, started_at: '2026-12-03T14:34:01Z', completed_at: '2026-12-03T15:54:04Z' };
  assert.equal((await ranLongOf(s, 'o/r', run(1), jobs([queued]) as never)).ranLong, undefined);
  const ran = { conclusion: 'cancelled', runner_name: 'ffu-beast-2', started_at: '2026-12-03T14:00:00Z', completed_at: '2026-12-03T15:30:00Z' };
  assert.equal((await ranLongOf(s, 'o/r', run(2), jobs([queued, ran]) as never)).ranLong, true);
  const short = { ...ran, completed_at: '2026-12-03T14:02:00Z' };
  assert.equal((await ranLongOf(s, 'o/r', run(3), jobs([short]) as never)).ranLong, undefined);
  assert.equal((await ranLongOf(s, 'o/r', run(4), (async () => ({ code: 1, stdout: '', stderr: 'HTTP 403' })) as never)).ranLong, true, 'unreadable jobs: woken, never held');
  assert.equal((await ranLongOf({ done: true, text: 'x' }, 'o/r', run(5), jobs([ran]) as never)).ranLong, undefined, 'only a cancelled reading');
  let reads = 0;
  const counted = async () => (reads++, { code: 0, stdout: JSON.stringify({ jobs: [ran] }), stderr: '' });
  assert.equal((await ranLongOf(s, 'o/r', run(6), counted as never)).ranLong, true);
  assert.equal((await ranLongOf(s, 'o/r', run(6), counted as never)).ranLong, true);
  assert.equal(reads, 1, 'a finished attempt read once');
  const c = (startedAt: string, completedAt: string) => checksState({ state: 'OPEN', statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'CANCELLED', startedAt, completedAt }] }, 'o/r#1');
  assert.equal(c('2026-12-03T14:00:00Z', '2026-12-03T14:01:00Z').ranLong, undefined);
  assert.equal(c('2026-12-03T14:00:00Z', '2026-12-03T15:30:00Z').ranLong, true);
});
