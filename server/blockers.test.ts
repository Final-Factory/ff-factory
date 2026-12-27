// w643: what a Blocked request waits on, and when each kind of blocker clears, stays open, gets stuck or needs a person.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearedByHand, ranLongNote, BLOCKER_STUCK_MS, CI_NO_RUN_MS, CI_UNREADABLE_MS, conflictText, ownsPr, cycleBreak, reviewsPr, waitCycles, blockerName, blockerProblem, blockerVerdict, gatesName, gatesOf, isWith, latestWorker, newestFirst, prRefOf, sameGate, type BlockerFacts, type PrHealth } from '../shared/blockers.ts';
import type { WorkBlocker, WorkItem } from '../shared/types.ts';
import { requestWaitOf } from '../shared/workState.ts';
import { checksState, ghChecks, ghPr, ghPrHealth, prHealthOf, queuedRunsState, runsState } from './blockerWatch.ts';
import type { RunResult } from './proc.ts';

const NOW = Date.parse('2026-10-07T12:00:00Z');
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const LOTH = { userId: 'lothsahn', displayName: 'Lothsahn' };

const item = (id: string, o: Partial<WorkItem> = {}): WorkItem => ({
  id,
  title: `Request ${id}`,
  brief: '',
  priority: 'normal',
  keys: [],
  requestedBy: LOTH,
  requesters: [LOTH],
  humanAsked: true,
  status: 'active',
  createdAt: ago(48),
  updatedAt: ago(1),
  sessionIds: [],
  overlaps: [],
  asks: 0,
  log: [],
  ...o,
});
const block = (b: Partial<WorkBlocker> & Pick<WorkBlocker, 'kind'>): WorkBlocker => ({ what: 'it', at: ago(1), by: 'dispatcher', ...b });
const facts = (work: WorkItem[], o: Partial<BlockerFacts> = {}): BlockerFacts => ({ now: NOW, work: (id) => work.find((w) => w.id === id), ...o });

test('w643: a request blocker clears when that request closes as done, or reports when asked to; follows merges', () => {
  const b = block({ kind: 'request', ref: 'w633', what: "w633's timing table" });
  assert.deepEqual(blockerVerdict(b, facts([item('w633')])), { state: 'open', why: 'w633 is active' });
  assert.deepEqual(blockerVerdict(b, facts([item('w633', { status: 'done', outcome: 'Timing table in specs/633/timing.md' })])), { state: 'clear', why: 'w633 closed as done: Timing table in specs/633/timing.md' });
  // on report: a worker on it finished a turn after the block.
  const r = { ...b, on: 'report' as const };
  const reported = (w: WorkItem, since: number) => w.id === 'w633' && since === Date.parse(b.at);
  assert.equal(blockerVerdict(r, facts([item('w633')], { reportedSince: reported, deliveredSince: reported })).state, 'clear');
  assert.equal(blockerVerdict(b, facts([item('w633')], { reportedSince: reported, deliveredSince: reported })).state, 'open', 'on done (the default) a report is not enough');
  // w1869: a report that is progress only (reported, not delivered) leaves it open, and says so; the waiter is passed on.
  let asked: string | undefined;
  const progress = blockerVerdict(r, facts([item('w633')], { reportedSince: reported, deliveredSince: (_w, _s, waiter) => ((asked = waiter), false) }), 'w634');
  assert.deepEqual(progress, { state: 'open', why: "w633's worker reported progress only, not yet w633's timing table" });
  assert.equal(asked, 'w634');
  // Merged into another: that one decides.
  assert.match(blockerVerdict(b, facts([item('w633', { status: 'merged', mergedInto: 'w640' }), item('w640', { status: 'done' })])).why, /^w633 \(merged into w640\) closed as done/);
  // Open however long: the request it follows is what the cleanup stalls.
  assert.equal(blockerVerdict({ ...b, at: ago(24 * 30) }, facts([item('w633')])).state, 'open');
});

test('w643: a request blocker that stalls makes the request stuck; one declined or cancelled asks a person (Waiting on input)', () => {
  const b = block({ kind: 'request', ref: 'w633', what: "w633's timing table" });
  const stalled = blockerVerdict(b, facts([item('w633', { status: 'stalled', stalled: { at: ago(1), kind: 'idle', reason: 'no activity for 26 hours' } })]));
  assert.deepEqual(stalled, { state: 'stuck', why: 'w633, which it waits on, stalled: no activity for 26 hours' });
  const cancelled = blockerVerdict(b, facts([item('w633', { status: 'cancelled', outcome: 'not needed after all' })]));
  assert.deepEqual(cancelled, { state: 'decide', why: "w633 was cancelled without delivering w633's timing table (not needed after all)" });
  assert.equal(blockerVerdict(b, facts([item('w633', { status: 'rejected' })])).state, 'decide');
  assert.equal(blockerVerdict(b, facts([])).state, 'stuck', 'gone from the ledger');
});

test('w643: a deploy blocker clears when a different commit runs (the portal, or a machine daemon); a week without one is stuck', () => {
  const portal = block({ kind: 'deploy', sha: 'aaa1111', what: 'the next portal deploy' });
  assert.equal(blockerVerdict(portal, facts([], { portalSha: 'aaa1111' })).state, 'open');
  assert.deepEqual(blockerVerdict(portal, facts([], { portalSha: 'bbb2222' })), { state: 'clear', why: 'the portal runs bbb2222 now (aaa1111 when it was blocked)' });
  assert.equal(blockerVerdict({ ...portal, at: ago(24 * 7) }, facts([], { portalSha: 'aaa1111' })).state, 'stuck');
  const daemon = block({ kind: 'deploy', ref: 'lothdesktop', sha: 'ccc3333', what: 'the worker update' });
  assert.equal(blockerVerdict(daemon, facts([], { portalSha: 'zzz', daemonSha: () => 'ccc3333' })).state, 'open', "the portal's deploy is not the machine's update");
  assert.match(blockerVerdict(daemon, facts([], { daemonSha: (id) => (id === 'lothdesktop' ? 'ddd4444' : undefined) })).why, /^lothdesktop's daemon runs ddd4444 now/);
});

test("w4672: a machine's deploy gate set while it was offline (no commit recorded) clears once its daemon runs the portal's commit", () => {
  // LothLaptop on 2026-11-18: offline when w4672 blocked on its update, so the gate had no sha; it updated twice over its
  // link to the portal's 549682bb3 and the gate stayed Blocked.
  const gate = block({ kind: 'deploy', ref: 'lothlaptop', what: "lothlaptop's daemon update" });
  const portalSha = '549682bb3941ec3fbc38d59ef29c8b8d32a199df';
  assert.equal(blockerVerdict(gate, facts([], { portalSha, daemonSha: () => undefined })).state, 'open', 'still offline');
  assert.equal(blockerVerdict(gate, facts([], { portalSha, daemonSha: () => 'e3ca993078' })).state, 'open', 'online, still the old daemon');
  assert.deepEqual(blockerVerdict(gate, facts([], { portalSha, daemonSha: () => '549682bb39' })), { state: 'clear', why: "lothlaptop's daemon runs 549682bb39 now, the portal's own commit" });
  // The portal's own gate (no ref) with no sha is not this case.
  assert.equal(blockerVerdict(block({ kind: 'deploy', what: 'a portal deploy' }), facts([], { portalSha })).state, 'open');
});

test('w643: machine, usage, lock, time and CI blockers: clear, open, and stuck past their time', () => {
  const m = block({ kind: 'machine', ref: 'm5', what: 'the M5 asleep' });
  assert.equal(blockerVerdict(m, facts([], { online: () => false })).state, 'open');
  assert.equal(blockerVerdict(m, facts([], { online: () => true })).state, 'clear');
  assert.equal(blockerVerdict({ ...m, at: ago(24 * 3) }, facts([], { online: () => false })).state, 'stuck');
  assert.equal(blockerVerdict(m, facts([], { online: () => undefined })).state, 'stuck', 'no such machine');

  const u = block({ kind: 'usage', ref: 'ben@example.com', what: "Ben's weekly limit" });
  assert.equal(blockerVerdict(u, facts([], { usageClear: () => false })).state, 'open');
  assert.equal(blockerVerdict(u, facts([], { usageClear: () => undefined })).state, 'open', 'unknown: still waiting');
  assert.equal(blockerVerdict(u, facts([], { usageClear: (a) => a === 'ben@example.com' })).state, 'clear');
  assert.equal(blockerVerdict({ ...u, at: ago(24 * 8) }, facts([])).state, 'stuck');

  const lock = block({ kind: 'lock', ref: 'lab.lock', holder: 'w633', what: 'the nightly lab' });
  assert.equal(blockerVerdict(lock, facts([item('w633')])).state, 'open');
  assert.match(blockerVerdict(lock, facts([item('w633', { status: 'cancelled' })])).why, /w633, which held lab.lock, is cancelled/, 'any end of the holder frees the lock');
  assert.equal(blockerVerdict(lock, facts([item('w633')], { reportedSince: () => true })).state, 'clear');
  const bare = block({ kind: 'lock', ref: 'lab.lock', what: 'the nightly lab' });
  assert.equal(blockerVerdict(bare, facts([], { nightlyAt: NOW - 2 * 3_600_000 })).state, 'open', 'a nightly report from before the block');
  assert.match(blockerVerdict(bare, facts([], { nightlyAt: NOW - 60_000 })).why, /^the nightly lab reported since/);
  assert.equal(blockerVerdict({ ...bare, until: ago(0.1) }, facts([])).state, 'clear', 'time to look again');
  assert.equal(blockerVerdict({ ...bare, at: ago(24) }, facts([])).state, 'stuck');

  const t = block({ kind: 'time', until: new Date(NOW + 60_000).toISOString(), what: 'after the nightly run' });
  assert.equal(blockerVerdict(t, facts([])).state, 'open');
  assert.equal(blockerVerdict({ ...t, until: ago(0.01) }, facts([])).state, 'clear');
  assert.equal(blockerVerdict({ ...t, at: ago(24 * 365) }, facts([])).state, 'open', 'a time never gets stuck before it comes');
  assert.equal(BLOCKER_STUCK_MS.time, undefined);

  const ci = block({ kind: 'ci', ref: 'Final-Factory/ff-factory#205', what: "#205's checks" });
  assert.equal(blockerVerdict(ci, facts([], { ci: () => ({ done: false, text: '2 of 13 checks still running' }) })).state, 'open');
  assert.deepEqual(blockerVerdict(ci, facts([], { ci: () => ({ done: true, text: 'all passed' }) })), { state: 'clear', why: 'all passed' });
  // w1094: a hung run wakes its worker to look, never a silent stall.
  assert.deepEqual(blockerVerdict({ ...ci, at: ago(6) }, facts([], { ci: () => ({ done: false, text: 'running' }) })), { state: 'clear', why: 'running for 6 h: CI has not finished in 6 h, so its worker looks at it itself' });
});

test("w643: CI is done when no check is still running, or the PR merged or closed; failures are named", () => {
  const ref = 'Final-Factory/ff-factory#205';
  assert.deepEqual(checksState({ state: 'OPEN', statusCheckRollup: [{ name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'e2e', status: 'IN_PROGRESS' }] }, ref), { done: false, text: `1 of 2 checks on ${ref} still running` });
  assert.deepEqual(checksState({ state: 'OPEN', statusCheckRollup: [{ name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }, { name: 'vm', status: 'COMPLETED', conclusion: 'SKIPPED' }] }, ref), { done: true, green: true, text: `CI on ${ref} finished: all 2 checks passed or skipped` });
  assert.match(checksState({ state: 'OPEN', statusCheckRollup: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }] }, ref).text, /1 of 1 checks failed \(unit\)/);
  assert.equal(checksState({ state: 'MERGED' }, ref).done, true);
  assert.equal(checksState({ state: 'OPEN', statusCheckRollup: [] }, ref).done, false, 'no checks yet: they have not started');
});

test('w643: a blocker is checked when set: itself, a closed request, an online machine, a time passed, a malformed PR', () => {
  const work = [item('w634'), item('w633'), item('w600', { status: 'done' }), item('w635', { status: 'blocked', blocked: block({ kind: 'request', ref: 'w634' }) })];
  const f = { now: NOW, work: (id: string) => work.find((w) => w.id === id), online: (id: string) => (id === 'm5' ? false : id === 'lothdesktop' ? true : undefined) };
  const p = (b: Partial<WorkBlocker> & Pick<WorkBlocker, 'kind'>) => blockerProblem({ what: 'x', ...b }, 'w634', f);
  assert.equal(p({ kind: 'request', ref: 'w633' }), undefined);
  assert.match(p({ kind: 'request', ref: 'w634' })!, /itself/);
  assert.match(p({ kind: 'request', ref: 'w600' })!, /done already/);
  assert.match(p({ kind: 'request', ref: 'w999' })!, /no request/);
  assert.match(p({ kind: 'request', ref: 'w635' })!, /wait on each other/);
  assert.equal(p({ kind: 'machine', ref: 'm5' }), undefined);
  assert.match(p({ kind: 'machine', ref: 'lothdesktop' })!, /is online: start it there/);
  assert.match(p({ kind: 'machine', ref: 'nope' })!, /no machine/);
  assert.equal(p({ kind: 'deploy' }), undefined);
  assert.match(p({ kind: 'time', until: ago(1) })!, /has passed/);
  assert.match(p({ kind: 'time', until: 'soon' })!, /not a time/);
  assert.equal(p({ kind: 'ci', ref: 'Final-Factory/ff-factory#205' }), undefined);
  assert.match(p({ kind: 'ci', ref: '#205' })!, /owner\/repo#123/);
  assert.match(blockerProblem({ kind: 'deploy', what: ' ' }, 'w634', f)!, /say what it waits for/);
});

test('w643: blocker names, as "Blocked on …" says them', () => {
  assert.equal(blockerName({ kind: 'request', ref: 'w633' }), 'w633 finishing');
  assert.equal(blockerName({ kind: 'deploy' }), 'a portal deploy');
  assert.equal(blockerName({ kind: 'time', until: '2026-10-08T06:00:00.000Z' }, NOW), '10-08 06:00 UTC');
});

test('w754: a pr blocker clears when the pull request merges, asks when it closed unmerged, and is stuck after a week; prRefOf takes a link', () => {
  const pr = block({ kind: 'pr', ref: 'Final-Factory/FinalFactory#1291', what: 'the Deck screens PR' });
  const state = (s: 'open' | 'merged' | 'closed') => facts([], { pr: () => ({ state: s, text: `Final-Factory/FinalFactory#1291 ${s}` }) });
  assert.equal(blockerVerdict(pr, state('open')).state, 'open');
  assert.deepEqual(blockerVerdict(pr, state('merged')), { state: 'clear', why: 'Final-Factory/FinalFactory#1291 merged' });
  assert.match(blockerVerdict(pr, state('closed')).why, /closed without delivering the Deck screens PR/);
  assert.equal(blockerVerdict(pr, state('closed')).state, 'decide');
  assert.equal(blockerVerdict(pr, facts([])).state, 'open', 'unknown: still waiting');
  assert.equal(blockerVerdict({ ...pr, at: ago(24 * 7) }, state('open')).state, 'stuck');
  assert.equal(blockerName(pr), 'PR Final-Factory/FinalFactory#1291 merging');
  assert.equal(prRefOf('https://github.com/Final-Factory/FinalFactory/pull/1291'), 'Final-Factory/FinalFactory#1291');
  assert.equal(prRefOf('Final-Factory/FinalFactory#1291'), 'Final-Factory/FinalFactory#1291');
  assert.equal(prRefOf('#1291'), undefined, 'no repo: not a reference');
  assert.match(blockerProblem({ kind: 'pr', what: 'x', ref: '#1291' }, 'w750', facts([]))!, /owner\/repo#123/);
});

test('w754: a request with several gates is named by all of them; gates are the same wait by kind and reference', () => {
  const a = block({ kind: 'request', ref: 'w752' });
  const b = block({ kind: 'pr', ref: 'Final-Factory/FinalFactory#1291' });
  assert.deepEqual(gatesOf({}), []);
  assert.deepEqual(gatesOf({ blocked: a, alsoBlocked: [b] }), [a, b]);
  assert.equal(gatesName([a, b]), 'w752 finishing and PR Final-Factory/FinalFactory#1291 merging');
  assert.equal(gatesName([a, b, block({ kind: 'deploy' })]), 'w752 finishing, PR Final-Factory/FinalFactory#1291 merging and a portal deploy');
  assert.equal(sameGate(a, { kind: 'request', ref: 'W752' }), true);
  assert.equal(sameGate(a, b), false);
  // Two requests waiting on each other through a second gate are caught too.
  const work = [item('w750', { status: 'blocked', blocked: block({ kind: 'request', ref: 'w1' }), alsoBlocked: [block({ kind: 'request', ref: 'w752' })] }), item('w752')];
  assert.match(blockerProblem({ kind: 'request', ref: 'w750', what: 'x' }, 'w752', facts(work))!, /wait on each other/);
});

// ---------------------------------------------------------------- w829: CI blocks that never cleared

/** The rollup of #1338 (w814) as gh read it on 2026-10-10 (measured, BEAST's gh); #1335's (w818) had the same nine checks. */
const ROLLUP_1338 = ['docs/Lessons-Index.md freshness:SUCCESS', 'Mode-2 nightly freshness:SUCCESS', 'Nightly e2e ledger:SUCCESS', 'Is this push a version bump:SKIPPED', 'Test in editmode:SUCCESS', 'Release:SKIPPED', 'Branch tip for the cache refresh:SKIPPED', 'Refresh the branch entry after the release:SKIPPED', 'editmode Test Results:SUCCESS'].map((c) => {
  const [name, conclusion] = c.split(':');
  return { name, status: 'COMPLETED', conclusion };
});

test('w829: the checks of #1338 (w814) and #1335 (w818) as they finished read as done, so their blocks held only because the read failed', () => {
  // Both PRs' rollups had every check COMPLETED (Test in editmode at 00:26Z and 00:06Z): checksState clears them at once.
  for (const ref of ['Final-Factory/FinalFactory#1338', 'Final-Factory/FinalFactory#1335']) {
    assert.deepEqual(checksState({ state: 'OPEN', statusCheckRollup: ROLLUP_1338 }, ref), { done: true, green: true, text: `CI on ${ref} finished: all 9 checks passed or skipped` });
  }
  // #1328 (w808): its editmode job hung and was cancelled after 90 minutes: done, and named as cancelled, not failed (w7945). No times here: ranLong, so a CI hold never holds it.
  const cancelled = checksState({ state: 'OPEN', statusCheckRollup: [{ name: 'Test in editmode', status: 'COMPLETED', conclusion: 'CANCELLED' }, { name: 'Release', status: 'COMPLETED', conclusion: 'SKIPPED' }] }, 'Final-Factory/FinalFactory#1328');
  assert.deepEqual(cancelled, { done: true, cancelled: true, ranLong: true, cancelId: 'checks:', text: 'CI on Final-Factory/FinalFactory#1328 finished: 1 of 2 checks cancelled, not failed (Test in editmode)' + ranLongNote('Final-Factory/FinalFactory#1328') });
});

test('w829: Actions runs, the reading without Checks permission: running, green, red, cancelled (#1328), none yet', () => {
  const ref = 'Final-Factory/FinalFactory#1328';
  assert.deepEqual(runsState({ workflow_runs: [] }, ref), { done: false, text: `${ref} has no workflow runs yet`, none: true });
  assert.deepEqual(runsState({ workflow_runs: [{ name: 'Lessons index freshness', status: 'completed', conclusion: 'success' }, { name: 'Test Runner', status: 'in_progress', conclusion: null }] }, ref), { done: false, text: `1 of 2 workflow runs on ${ref} still running (Test Runner)` });
  assert.equal(runsState({ workflow_runs: [{ name: 'Test Runner', status: 'queued' }] }, ref).done, false);
  assert.equal(runsState({ workflow_runs: [{ name: 'Test Runner', status: 'waiting' }] }, ref).done, false, 'waiting for an approval is not finished');
  // Green: every run completed with success or skipped.
  assert.deepEqual(runsState({ workflow_runs: [{ name: 'Lessons index freshness', status: 'completed', conclusion: 'success' }, { name: 'Test Runner', status: 'completed', conclusion: 'success' }, { name: 'Release', status: 'completed', conclusion: 'skipped' }] }, ref), { done: true, green: true, text: `CI on ${ref} finished: all 3 workflow runs passed or skipped` });
  // Red: a failure, and #1328's first attempt, cancelled at its 90-minute limit (run 37997522857, 23:38Z): both done, both named.
  assert.deepEqual(runsState({ workflow_runs: [{ name: 'Test Runner', status: 'completed', conclusion: 'failure' }] }, ref), { done: true, failed: 'Test Runner: failure', text: `CI on ${ref} finished: 1 of 1 workflow runs failed (Test Runner: failure)` });
  assert.deepEqual(runsState({ workflow_runs: [{ name: 'Lessons index freshness', status: 'completed', conclusion: 'success' }, { name: 'Test Runner', status: 'completed', conclusion: 'cancelled' }] }, ref), { done: true, cancelled: true, failed: 'Test Runner: cancelled', text: `CI on ${ref} finished: 1 of 2 workflow runs cancelled, not failed (Test Runner)` });
  for (const conclusion of ['timed_out', 'startup_failure', 'action_required']) assert.match(runsState({ workflow_runs: [{ name: 'T', status: 'completed', conclusion }] }, ref).text, /1 of 1 workflow runs failed/, conclusion);
});

/** A fake gh: answers by the command's words; anything else is a failure. */
function fakeGh(answers: { match: RegExp; out?: unknown; err?: string }[]) {
  const calls: string[] = [];
  const run = async (cmd: string, args: string[]): Promise<RunResult> => {
    // ghGet's `-i` (w3758): the answer has no headers here, so ghGet takes it as gh's plain output.
    const line = [cmd, ...args.filter((a) => a !== '-i')].join(' ');
    calls.push(line);
    const a = answers.find((x) => x.match.test(line));
    if (!a) return { code: 1, stdout: '', stderr: `unexpected: ${line}` };
    return a.err !== undefined ? { code: 1, stdout: '', stderr: a.err } : { code: 0, stdout: JSON.stringify(a.out), stderr: '' };
  };
  return { run, calls };
}

test('w3527: a workflow run queued for a runner with zero check runs is CI that exists and is pending, never "no CI run"', async () => {
  // Measured 2026-11-08 on Final-Factory/ffu#433 (head 4b0cafd): an empty rollup while run 42435334681 sat "pending" with no jobs.
  const ref = 'Final-Factory/ffu#433';
  const head = '4b0cafd40ce96249dd45d76437c874b34bfa27f2';
  const queued = (status: string) =>
    fakeGh([
      { match: /actions\/runners/, err: 'gh: Resource not accessible by personal access token (HTTP 403)' },
      { match: /--json state,statusCheckRollup,headRefOid$/, out: { state: 'OPEN', statusCheckRollup: [], headRefOid: head } },
      { match: new RegExp(`^gh api repos/Final-Factory/ffu/actions/runs\\?head_sha=${head}&per_page=100$`), out: { workflow_runs: [{ id: 42435334681, name: 'ci', status, conclusion: null }] } },
    ]);
  for (const status of ['pending', 'queued', 'waiting']) {
    const s = await ghChecks(ref, queued(status).run);
    assert.equal(s.none, undefined, `${status}: not "no CI run"`);
    assert.equal(s.done, false);
    assert.equal(s.text, `1 of 1 workflow runs on ${ref} waiting to start, no jobs picked up yet: ci (run 42435334681) ${status}`);
    // The gate it feeds stays open however long after the push (the 10-minute "no CI run" clear does not fire).
    const ci = block({ kind: 'ci', ref, what: 'CI on #433', at: new Date(NOW - 20 * 60_000).toISOString() });
    const facts20 = facts([], { ci: () => s, prHealth: () => ({ state: 'open', head, headSeenAt: NOW - 20 * 60_000 }) });
    assert.equal(blockerVerdict(ci, facts20).state, 'open');
  }
  // No run at all for the head, or runs that cannot be read: the rollup's "no checks yet" stands.
  const empty = fakeGh([
    { match: /actions\/runners/, err: 'refused' },
    { match: /--json state,statusCheckRollup,headRefOid$/, out: { state: 'OPEN', statusCheckRollup: [], headRefOid: head } },
    { match: /actions\/runs\?head_sha/, out: { workflow_runs: [] } },
  ]);
  assert.equal((await ghChecks(ref, empty.run)).none, true);
  const unread = fakeGh([
    { match: /actions\/runners/, err: 'refused' },
    { match: /--json state,statusCheckRollup,headRefOid$/, out: { state: 'OPEN', statusCheckRollup: [], headRefOid: head } },
  ]);
  assert.equal((await ghChecks(ref, unread.run)).none, true);
  assert.equal(queuedRunsState([{ name: 'ci', status: 'completed', conclusion: 'success' }], ref), undefined);
});

test('w7760: a hand-started (workflow_dispatch) run at the head counts as the pull request CI though its checks list nothing', async () => {
  // Measured 2026-12-02: ff-factory#1859's run 46934279952 (workflow_dispatch, head 33ac05d, green) was absent from the
  // head_sha filter and from the pull request's checks; the unfiltered list had it. It woke its worker every 10 minutes.
  const ref = 'Final-Factory/ff-factory#1859';
  const head = '33ac05d147ee5db8bd482af0b76bb6be13c64aa0';
  const other = '9a7a67785e884f770c49252bc0807f1e4ab1d263';
  const gh = (status: string, conclusion: string | null) =>
    fakeGh([
      { match: /--json state,statusCheckRollup,headRefOid$/, out: { state: 'OPEN', statusCheckRollup: [], headRefOid: head } },
      { match: /actions\/runs\?head_sha=/, out: { total_count: 0, workflow_runs: [] } },
      { match: /actions\/runs\?per_page=100$/, out: { workflow_runs: [
        { id: 46934279952, name: 'CI', event: 'workflow_dispatch', status, conclusion, head_sha: head },
        { id: 46934122636, name: 'CI', event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', head_sha: other },
      ] } },
    ]);
  const green = await ghChecks(ref, gh('completed', 'success').run);
  assert.equal(green.none, undefined, 'not "no CI run"');
  assert.equal(green.done, true);
  assert.equal(green.failed, undefined, 'only the run at this head counts (the other head failed)');
  assert.equal(green.green, undefined, 'finished, but not green: merge on green does not merge on a hand-started run');
  assert.equal(green.head, head);
  const red = await ghChecks(ref, gh('completed', 'failure').run);
  assert.equal(red.done, true);
  assert.equal(red.green, undefined);
  assert.match(red.failed ?? '', /CI: failure/);
  const running = await ghChecks(ref, gh('in_progress', null).run);
  assert.equal(running.done, false);
  assert.equal(running.none, undefined);
  // The gate it feeds: green ends the wait as CI's finish, never the 10-minute "no CI run" clear; running holds it.
  const ci = block({ kind: 'ci', ref, what: 'CI on #1859', at: new Date(NOW - 20 * 60_000).toISOString() });
  const at20 = (s: typeof green) => facts([], { ci: () => s, prHealth: () => ({ state: 'open', head, headSeenAt: NOW - 20 * 60_000 }) });
  assert.doesNotMatch(blockerVerdict(ci, at20(green)).why, /no CI run exists/);
  assert.equal(blockerVerdict(ci, at20(running)).state, 'open');
  // No run at this head in any list: "no checks yet" stands, as before.
  const none = fakeGh([
    { match: /--json state,statusCheckRollup,headRefOid$/, out: { state: 'OPEN', statusCheckRollup: [], headRefOid: head } },
    { match: /actions\/runs\?head_sha=/, out: { workflow_runs: [] } },
    { match: /actions\/runs\?per_page=100$/, out: { workflow_runs: [{ id: 1, name: 'CI', status: 'completed', conclusion: 'success', head_sha: other }] } },
    { match: /check-suites/, out: { check_suites: [] } },
  ]);
  assert.equal((await ghChecks(ref, none.run)).none, true);
});

/** What gh says when a fine-grained token reads a check run (representative; GitHub gives those tokens no Checks permission). */
const REFUSED = 'GraphQL: Resource not accessible by personal access token (repository.pullRequest.commits.nodes.0.commit.statusCheckRollup.contexts.nodes.0)';

test("w829: ghChecks reads the rollup; where GitHub refuses it, the PR state and its head commit's Actions runs; it throws with gh's words when neither reads", async () => {
  const ref = 'Final-Factory/FinalFactory#1328';
  // A token with Checks permission: the rollup, one call.
  const ok = fakeGh([{ match: /statusCheckRollup/, out: { state: 'OPEN', statusCheckRollup: ROLLUP_1338 } }]);
  assert.equal((await ghChecks(ref, ok.run)).done, true);
  assert.deepEqual(ok.calls, ['gh pr view 1328 -R Final-Factory/FinalFactory --json state,statusCheckRollup,headRefOid']);

  // The portal's fine-grained token: the rollup is refused, the runs are read instead.
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void warned.push(a.join(' '));
  try {
    const fg = (runs: unknown, state = 'OPEN') =>
      fakeGh([
        { match: /statusCheckRollup/, err: REFUSED },
        { match: /--json state,headRefOid$/, out: { state, headRefOid: 'b29072e5bb888423364803d52718e93542b53001' } },
        { match: /^gh api repos\/Final-Factory\/FinalFactory\/actions\/runs\?head_sha=b29072e5bb888423364803d52718e93542b53001&per_page=100$/, out: { workflow_runs: runs } },
      ]);
    const running = fg([{ name: 'Test Runner', status: 'in_progress', conclusion: null }]);
    assert.deepEqual(await ghChecks(ref, running.run), { done: false, text: `1 of 1 workflow runs on ${ref} still running (Test Runner)`, head: 'b29072e5bb888423364803d52718e93542b53001' });
    assert.equal(running.calls.length, 3);
    assert.equal(warned.length, 1);
    assert.match(warned[0], /^blocker watch: gh cannot read pull requests' checks \(GraphQL: Resource not accessible by personal access token .*\); CI blocks read their GitHub Actions runs instead$/);
    assert.equal((await ghChecks(ref, fg([{ name: 'Test Runner', status: 'completed', conclusion: 'cancelled' }]).run)).text, `CI on ${ref} finished: 1 of 1 workflow runs cancelled, not failed (Test Runner)${ranLongNote(ref)}`);
    assert.equal((await ghChecks(ref, fg([{ name: 'Test Runner', status: 'completed', conclusion: 'success' }]).run)).done, true);
    assert.equal(warned.length, 1, 'said once per server, not per read');
    // Merged (w818: #1335 merged while its block held): done from the PR state alone, no runs read.
    const merged = fg([], 'MERGED');
    // With its head: a merge FF Factory was stopped in is told from somebody else's by it (w11565).
    assert.deepEqual(await ghChecks(ref, merged.run), { done: true, merged: true, text: `${ref} is merged`, head: 'b29072e5bb888423364803d52718e93542b53001' });
    assert.equal(merged.calls.length, 2);
  } finally {
    console.warn = warn;
  }

  // Nothing reads (gh logged out, the network down): it throws, saying what gh said, never a silent undefined.
  const down = fakeGh([{ match: /./, err: 'HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login' }]);
  await assert.rejects(ghChecks(ref, down.run), { message: 'gh pr view Final-Factory/FinalFactory#1328: HTTP 401: Bad credentials (https://api.github.com/graphql) Try authenticating with: gh auth login' });
  const noRuns = fakeGh([
    { match: /statusCheckRollup/, err: REFUSED },
    { match: /--json state,headRefOid$/, out: { state: 'OPEN', headRefOid: 'abc' } },
    { match: /actions\/runs/, err: 'HTTP 403: Resource not accessible by personal access token' },
  ]);
  await assert.rejects(ghChecks(ref, noRuns.run), /its checks: GraphQL: Resource not accessible.*; its Actions runs: HTTP 403: Resource not accessible by personal access token/);
  await assert.rejects(ghChecks('#1328', ok.run), /"#1328" is not a pull request/);
  // The pr blocker's read throws the same way.
  await assert.rejects(ghPr(ref, down.run), /gh pr view Final-Factory\/FinalFactory#1328: HTTP 401: Bad credentials/);
  assert.deepEqual(await ghPr(ref, fakeGh([{ match: /--json state,mergeCommit$/, out: { state: 'MERGED' } }]).run), { state: 'merged', text: `${ref} merged` });
});

test('w829: CI that cannot be read clears its block after CI_UNREADABLE_MS so its worker looks itself; the clock restarts with a new block', () => {
  assert.equal(CI_UNREADABLE_MS, 15 * 60_000);
  const ref = 'Final-Factory/FinalFactory#1338';
  const ci = block({ kind: 'ci', ref, what: "#1338's checks", at: ago(2) });
  const unreadable = (minutes: number) => ({ ci: () => undefined, ciUnreadable: () => ({ since: NOW - minutes * 60_000, why: REFUSED }) });
  assert.deepEqual(blockerVerdict(ci, facts([], unreadable(10))), { state: 'open', why: `CI on ${ref} is running` });
  assert.deepEqual(blockerVerdict(ci, facts([], unreadable(15))), { state: 'clear', why: `FF Factory could not read CI on ${ref} for 15 min (${REFUSED}), so its worker checks CI itself` });
  // A request blocked again on the same CI 5 minutes ago waits its own 15 minutes, not a clear every minute.
  const again = { ...ci, at: new Date(NOW - 5 * 60_000).toISOString() };
  assert.equal(blockerVerdict(again, facts([], unreadable(60))).state, 'open');
  assert.match(blockerVerdict({ ...again, at: new Date(NOW - 16 * 60_000).toISOString() }, facts([], unreadable(60))).why, /could not read CI on .* for 16 min/);
  // A read that works wins: running stays open, done clears with its words.
  assert.equal(blockerVerdict(ci, facts([], { ci: () => ({ done: false, text: 'running' }), ciUnreadable: () => undefined })).state, 'open');
  assert.deepEqual(blockerVerdict(ci, facts([], { ci: () => ({ done: true, text: 'all passed' }) })), { state: 'clear', why: 'all passed' });
});

test('w907: a ci gate on a pull request that conflicts with its base, or whose head never got a run, clears at once and says what to do', () => {
  const ref = 'Final-Factory/ff-factory#283';
  const ci = block({ kind: 'ci', ref, what: 'CI on #283', by: 'worker abc12345' });
  const health = (h: Partial<PrHealth>): Partial<BlockerFacts> => ({ prHealth: () => ({ state: 'open', head: '312570ce0fd4', ...h }) });
  const none = { done: false, text: `${ref} has no checks yet`, none: true };
  const running = { done: false, text: `3 of 8 checks on ${ref} still running` };
  const WHY = "PR #283 conflicts with main (CI can't run): merge main in, resolve, push, and wait again";
  assert.equal(conflictText(ref, 'main'), WHY);
  // w890 as it happened: conflicting with main, no checks (GitHub starts none), or unreadable checks: wake the worker now.
  assert.deepEqual(blockerVerdict(ci, facts([], { ci: () => none, ...health({ conflict: { base: 'main' } }) })), { state: 'clear', why: WHY });
  assert.deepEqual(blockerVerdict(ci, facts([], { ci: () => undefined, ...health({ conflict: { base: 'main' } }) })), { state: 'clear', why: WHY });
  // Checks already running (it conflicted only later): they run on, so it keeps waiting.
  assert.equal(blockerVerdict(ci, facts([], { ci: () => running, ...health({ conflict: { base: 'main' } }) })).state, 'open');
  // Finished checks win over everything: the gate clears on them as before.
  assert.equal(blockerVerdict(ci, facts([], { ci: () => ({ done: true, text: 'CI finished' }), ...health({ conflict: { base: 'main' } }) })).why, 'CI finished');
  // Merged or closed pull requests have no conflict to report; an unread pull request assumes none.
  assert.equal(blockerVerdict(ci, facts([], { ci: () => none, ...health({ state: 'merged', conflict: { base: 'main' } }) })).state, 'open');
  assert.equal(blockerVerdict(ci, facts([], { ci: () => none })).state, 'open');
  // No run for the head: after CI_NO_RUN_MS (ten minutes) from when the portal first saw it, not before.
  assert.equal(CI_NO_RUN_MS, 10 * 60_000);
  const seen = (min: number) => health({ headSeenAt: NOW - min * 60_000 });
  assert.equal(blockerVerdict(ci, facts([], { ci: () => none, ...seen(9) })).state, 'open');
  const late = blockerVerdict(ci, facts([], { ci: () => none, ...seen(10) }));
  assert.equal(late.state, 'clear');
  assert.match(late.why, /^no CI run exists for PR #283's head 312570c 10 min after it was pushed \(Final-Factory\/ff-factory#283 has no checks yet\): check that your push reached it \(gh pr view 283 --json headRefOid\), push, and wait again$/);
  assert.equal(blockerVerdict(ci, facts([], { ci: () => running, ...seen(60) })).state, 'open', 'a run exists: CI is running, not missing');
  assert.equal(blockerVerdict(ci, facts([], { ci: () => undefined, ...seen(60) })).state, 'open', 'checks unreadable: cannot tell no run from unread (w829 clock decides)');
  // A pr gate (waiting for a merge): only the one its worker set itself, on a PR its request owns (w3572), wakes on a conflict.
  const pr = block({ kind: 'pr', ref, what: '#283 merged', by: 'worker abc12345' });
  const open = { prs: () => ({ state: 'open' as const, text: `${ref} is still open` }) };
  const mine = [item('w1', { prs: [{ repo: 'Final-Factory/ff-factory', number: 283, state: 'open' }] })];
  assert.deepEqual(blockerVerdict(pr, facts(mine, { pr: open.prs, ...health({ conflict: { base: 'develop' } }) }), 'w1'), { state: 'clear', why: "PR #283 conflicts with develop (CI can't run): merge develop in, resolve, push, and wait again" });
  assert.equal(blockerVerdict({ ...pr, by: 'dispatcher' }, facts(mine, { pr: open.prs, ...health({ conflict: { base: 'develop' } }) }), 'w1').state, 'open');
  // w8060: without a conflict, a merge wait on its own PR waits on nothing but its worker: it clears (it was 'open' before).
  assert.match(blockerVerdict(pr, facts(mine, { pr: open.prs, ...health({}) }), 'w1').why, /is w1's own pull request, which nothing merges but its worker \(w8060\)/);
  assert.equal(blockerVerdict(pr, facts([item('w1')], { pr: open.prs, ...health({}) }), 'w1').state, 'open', "another request's PR merging holds");
});

test("w3572: a pr gate on another request's PR stays open while that PR conflicts; only the PR's owner is woken", () => {
  const ref = 'Final-Factory/ffu#397';
  const pr = block({ kind: 'pr', ref, what: 'PR Final-Factory/ffu#397 merging', by: 'worker 61ce0971' });
  const conflicting = (h: Partial<PrHealth> = {}): Partial<BlockerFacts> => ({
    pr: () => ({ state: 'open', text: `${ref} is still open` }),
    prHealth: () => ({ state: 'open', head: 'abc1234', headRef: 'w3445-failover', requests: ['w3445'], conflict: { base: 'main' }, ...h }),
  });
  const all = [item('w3423'), item('w3445'), item('w9', { source: { kind: 'ffbox-branch', branch: 'w3445-failover', untrusted: true } as WorkItem['source'] }), item('w8', { prs: [{ repo: 'final-factory/FFU', number: 397, state: 'open' }] })];
  // w3423 waits for w3445's PR to merge: it stays Blocked through the conflict (it was woken three times in an hour).
  assert.deepEqual(blockerVerdict(pr, facts(all, conflicting()), 'w3423'), { state: 'open', why: `${ref} is still open` });
  // The owner, by its Request: line, its own branch, or the ledger's link, is woken to merge main in.
  for (const id of ['w3445', 'w9', 'w8']) assert.equal(blockerVerdict(pr, facts(all, conflicting()), id).state, 'clear', id);
  assert.equal(ownsPr(all[0], ref, { requests: ['w3445'] }), false);
  assert.equal(ownsPr(all[1], 'Final-Factory/ffu#398', { requests: [] }), false);
  // No waiter known, or a PR nobody claims: nobody is woken.
  assert.equal(blockerVerdict(pr, facts(all, conflicting({ requests: undefined, headRef: 'x' }))).state, 'open');
  // Its merge clears the waiter as before.
  assert.equal(blockerVerdict(pr, facts(all, { ...conflicting(), pr: () => ({ state: 'merged', text: `${ref} merged` }) }), 'w3423').state, 'clear');
});

test('w907: gh pr view is read for the head, the base and GitHub\'s mergeability; UNKNOWN is no conflict', async () => {
  const ref = 'Final-Factory/ff-factory#283';
  const view = (out: unknown) => fakeGh([{ match: /--json state,mergeable,baseRefName,headRefOid,headRefName,body,isDraft,headRepository,headRepositoryOwner,isCrossRepository$/, out }]);
  assert.deepEqual(await ghPrHealth(ref, view({ state: 'OPEN', mergeable: 'CONFLICTING', baseRefName: 'main', headRefOid: 'abc', headRefName: 'w890' }).run), { state: 'open', conflict: { base: 'main' }, head: 'abc', headRef: 'w890' });
  assert.deepEqual(await ghPrHealth(ref, view({ state: 'OPEN', mergeable: 'UNKNOWN', baseRefName: 'main', headRefOid: 'abc' }).run), { state: 'open', head: 'abc' });
  assert.deepEqual(await ghPrHealth(ref, view({ state: 'OPEN', mergeable: 'MERGEABLE', baseRefName: 'main', headRefOid: 'abc' }).run), { state: 'open', head: 'abc' });
  // w4498: a draft says so (merge on green is refused on one); a ready PR carries no draft field.
  assert.deepEqual(await ghPrHealth(ref, view({ state: 'OPEN', mergeable: 'MERGEABLE', baseRefName: 'main', headRefOid: 'abc', isDraft: true }).run), { state: 'open', head: 'abc', draft: true });
  assert.equal(prHealthOf({ state: 'OPEN', isDraft: false }).draft, undefined);
  assert.equal(prHealthOf({ state: 'MERGED' }).state, 'merged');
  assert.equal(prHealthOf({ state: 'CLOSED' }).state, 'closed');
  await assert.rejects(ghPrHealth(ref, fakeGh([{ match: /./, err: 'HTTP 401: Bad credentials' }]).run), /gh pr view Final-Factory\/ff-factory#283: HTTP 401: Bad credentials/);
  await assert.rejects(ghPrHealth('#283'), /is not a pull request/);
  // The checks themselves now say when there are none (the no-run rule reads that).
  assert.equal(checksState({ state: 'OPEN', statusCheckRollup: [] }, ref).none, true);
  assert.equal(runsState({ workflow_runs: [] }, ref).none, true);
  assert.equal(runsState({ workflow_runs: [{ name: 'CI', status: 'in_progress' }] }, ref).none, undefined);
});

test('w1696: a request is with the worker it was last sent or linked to, not the last in sessionIds; a re-send to a worker already on it makes it the newest again', () => {
  // w665 as it happened: d558ba14 was its worker; dc19eb45 (w663's worker) was sent it for a side job on 2026-10-07; the
  // dispatcher sent it to d558ba14 again on 2026-10-21, which kept d558ba14 first in sessionIds and only renewed its link.
  const w = {
    sessionIds: ['d558ba14', 'dc19eb45'],
    status: 'active' as const,
    links: { d558ba14: { at: '2026-10-21T15:36:00Z', how: 'sent' as const }, dc19eb45: { at: '2026-10-07T22:05:00Z', how: 'sent' as const } },
  };
  assert.equal(latestWorker(w), 'd558ba14', 'the bug: dc19eb45, the last in the list');
  assert.equal(isWith(w, 'd558ba14'), true);
  assert.equal(isWith(w, 'dc19eb45'), false);
  // Before the re-send, the side job was the newest give, and the request was with dc19eb45.
  assert.equal(latestWorker({ ...w, links: { ...w.links, d558ba14: { at: '2026-10-07T21:30:00Z', how: 'sent' } } }), 'dc19eb45');
  // No link records (before w418): the last in the list, as before; one without a record is older than one with.
  assert.equal(latestWorker({ sessionIds: ['a', 'b'] }), 'b');
  assert.equal(latestWorker({ sessionIds: ['a', 'b'], links: { a: { at: '2026-10-01T00:00:00Z', how: 'sent' } } }), 'a');
  assert.equal(latestWorker({ sessionIds: [] }), undefined);
  // Every "its newest worker" reader (a gate's resume, the report, the fleet's holder) takes this order.
  assert.deepEqual(newestFirst(w), ['d558ba14', 'dc19eb45']);
  assert.deepEqual(newestFirst({ sessionIds: ['a', 'b', 'c'], links: { a: { at: '2026-10-02T00:00:00Z', how: 'sent' }, b: { at: '2026-10-01T00:00:00Z', how: 'sent' } } }), ['a', 'b', 'c']);
});

// w2357: w2335 waited on its timed leg w2338's report while w2338's worker waited on w2335's commit; nothing woke either.
test('w2357: wait cycles: gates and a worker saying it waits back; each cycle once, from its smallest id; none without a loop', () => {
  const gate = (ref: string, at = ago(2)) => ({ status: 'blocked' as const, blocked: block({ kind: 'request', ref, at }) });
  const work = [item('w2335', gate('w2338')), item('w2338'), item('w5', gate('w6')), item('w6', gate('w7')), item('w7', gate('w5')), item('w8', gate('w5')), item('w9', gate('w2335'))];
  const says = (w: WorkItem) => (w.id === 'w2338' ? 'w2335' : undefined);
  assert.deepEqual(waitCycles(work, says), [['w2335', 'w2338'], ['w5', 'w6', 'w7']]);
  assert.deepEqual(waitCycles(work), [['w5', 'w6', 'w7']], 'without the derived wait, w2335 -> w2338 is no cycle');
  // A request that is not open (done, queued) ends a chain; only an active one's worker words count.
  assert.deepEqual(waitCycles([item('w1', gate('w2')), item('w2', { status: 'queued' })], () => 'w1'), []);
});

test('w2405: a gate that says the request it waits on "needs nothing from" it rules out a wait back from words; a real gate back still loops', () => {
  const parent = item('w2396', { status: 'blocked', blocked: block({ kind: 'request', ref: 'w2401', on: 'report', at: ago(1), what: "w2401's PERF-w1805 timing report (2b2b2cd7af vs master 465ac177, uncapped); it needs nothing from w2396" }) });
  const leg = item('w2401', { timedLeg: { for: 'w2396', forSession: 'x', from: 'lothdesktop', small: ['lothlaptop'] } });
  assert.deepEqual(waitCycles([parent, leg], (w) => (w.id === 'w2401' ? 'w2396' : undefined)), [], 'the leg\'s words are outweighed by the gate');
  const legGate = { ...leg, status: 'blocked' as const, blocked: block({ kind: 'request', ref: 'w2396', at: ago(2) }) };
  assert.deepEqual(waitCycles([parent, legGate]), [['w2396', 'w2401']], 'a real block back is a cycle whatever the words say');
  const plain = { ...parent, blocked: block({ kind: 'request', ref: 'w2401', on: 'report', at: ago(1), what: "w2401's report" }) };
  assert.deepEqual(waitCycles([plain, leg], (w) => (w.id === 'w2401' ? 'w2396' : undefined)), [['w2396', 'w2401']]);
});

test('w2357: the side of a cycle that resumes: the one whose next reported since its block, then a timed leg\'s parent, then the one blocked longest', () => {
  const g = (ref: string, h: number) => block({ kind: 'request', ref, at: ago(h) });
  const leg = item('w2338', { timedLeg: { for: 'w2335', forSession: 'x', from: 'beast', small: ['m3'] } });
  const parent = item('w2335', { status: 'blocked', blocked: g('w2338', 2) });
  // The leg is not Blocked (only its worker's words): the parent is the only side with a gate, and the leg reported.
  const reported = (w: WorkItem) => w.id === 'w2338';
  assert.match(cycleBreak(['w2335', 'w2338'], facts([parent, leg], { reportedSince: reported }))!.why, /^a wait cycle \(w2335 -> w2338 -> w2335\): w2338's worker reported since w2335 was blocked on it/);
  // No news: the timed leg's parent, though the leg was blocked longer.
  const legBlocked = { ...leg, status: 'blocked' as const, blocked: g('w2335', 5) };
  const r = cycleBreak(['w2335', 'w2338'], facts([parent, legBlocked], { reportedSince: () => false }))!;
  assert.equal(r.id, 'w2335');
  assert.match(r.why, /w2335 filed the timed leg in it, and holds what the leg waits for/);
  // No timed leg: the one blocked longest.
  const a = item('w1', { status: 'blocked', blocked: g('w2', 1) });
  const b = item('w2', { status: 'blocked', blocked: g('w1', 3) });
  assert.equal(cycleBreak(['w1', 'w2'], facts([a, b]))!.id, 'w2');
  assert.equal(cycleBreak(['w1', 'w2'], facts([item('w1'), item('w2')])), undefined, 'no side Blocked: nothing to clear');
});

// w6446: the blocker watch set w6102 (the review of ff-factory #1368) to wait for #1368 to merge (w5845) while #1368's
// author w6085 waited on w6102's report, and w6090 (the re-review of #1366) likewise while #1366's author w6077 waited on
// w6105, which was merged into w6090. Neither pair moved for a day.
test('w6446: a w5845 merge wait is a wait on the request it was handed to: the #1368 deadlock is a cycle, and its merge wait is what goes', () => {
  // Set before the holder was kept: the holder is read from its words.
  const handed = (holder?: string) => block({ kind: 'pr', ref: 'Final-Factory/ff-factory#1368', what: 'Final-Factory/ff-factory#1368 merging (w6085 works on it, w5845)', by: 'blocker watch', at: ago(24), ...(holder ? { holder } : {}) });
  const review = item('w6102', { status: 'blocked', blocked: handed() });
  const author = item('w6085', { status: 'blocked', blocked: block({ kind: 'request', ref: 'w6102', on: 'report', at: ago(23), what: "w6102's report" }) });
  assert.deepEqual(waitCycles([review, author]), [['w6085', 'w6102']]);
  assert.deepEqual(waitCycles([{ ...review, blocked: handed('w6085') }, author]), [['w6085', 'w6102']], 'with its holder kept');
  const r = cycleBreak(['w6085', 'w6102'], facts([review, author], { reportedSince: () => false }))!;
  assert.equal(r.id, 'w6102');
  assert.equal(r.gate.kind, 'pr');
  assert.match(r.why, /^a wait cycle \(w6085 -> w6102 -> w6085\): w6102 was set to wait for Final-Factory\/ff-factory#1368 to merge because w6085 works on it \(w5845\), but that request waits on w6102 in turn, so the merge wait is dropped and w6102 goes on \(w6446\)$/);
  // A worker's own wait for a PR to merge names nobody: no cycle through it (the PR is not another request).
  const own = item('w6102', { status: 'blocked', blocked: block({ kind: 'pr', ref: 'Final-Factory/ff-factory#1368', what: '#1368 merging', by: 'worker abc', at: ago(24) }) });
  assert.deepEqual(waitCycles([own, author]), []);
  // A merge wait handed to a request that does not wait back is no cycle: it waits for the merge as before.
  assert.deepEqual(waitCycles([review, item('w6085', { status: 'active' })]), []);
});

test('w6446: through a merged request: w6077 waits on w6105, merged into w6090, which waits for #1366 to merge because w6077 works on it', () => {
  const author = item('w6077', { status: 'blocked', blocked: block({ kind: 'request', ref: 'w6105', on: 'report', at: ago(20), what: "w6105's report" }) });
  const merged = item('w6105', { status: 'merged', mergedInto: 'w6090' });
  const review = item('w6090', { status: 'blocked', blocked: block({ kind: 'pr', ref: 'Final-Factory/ff-factory#1366', what: 'Final-Factory/ff-factory#1366 merging (w6077 works on it, w5845)', holder: 'w6077', by: 'blocker watch', at: ago(24) }) });
  assert.deepEqual(waitCycles([author, merged, review]), [['w6077', 'w6090']]);
  const r = cycleBreak(['w6077', 'w6090'], facts([author, merged, review], { reportedSince: () => false }))!;
  assert.deepEqual([r.id, r.gate.kind, r.gate.ref], ['w6090', 'pr', 'Final-Factory/ff-factory#1366']);
});

test('w6446: reviewsPr: a review, re-review or independent check of that PR, or a review related to its author; not its author, a fix of a review, or another PR', () => {
  const ref = 'Final-Factory/ff-factory#1368';
  const author = item('w6085');
  assert.ok(reviewsPr(item('w6102', { title: 'w6085: independent review of ff-factory PR #1368 (Low copies, the w5838 review leftovers, warn only)' }), ref, author));
  assert.ok(reviewsPr(item('w6090', { title: "w6077 re-review: check the fixes to ff-factory PR #1366 (daemon spawn thread) before it merges" }), 'Final-Factory/ff-factory#1366'));
  assert.ok(reviewsPr(item('w1', { title: 'a second look', brief: 'Review ff-factory PR #1368 (https://github.com/Final-Factory/ff-factory/pull/1368) for w6085.' }), ref));
  assert.ok(reviewsPr(item('w3', { title: 'Independent check of the Low copies', relatedIds: ['w6085'] }), ref, author), 'related to the author as its reviewer');
  assert.equal(reviewsPr(item('w3', { title: 'Independent check of the Low copies', relatedIds: ['w6085'] }), ref), false, 'no owner known: the PR is not named');
  assert.equal(reviewsPr(item('w4', { title: 'Address the review findings on ff-factory PR #1368' }), ref, author), false, 'fixes a review: an author');
  assert.equal(reviewsPr(item('w5', { title: 'FFU planner', brief: 'Build the turrets; PR #1368 is one step.' }), ref, author), false, 'no review');
  assert.equal(reviewsPr(item('w6', { title: 'Independent review of ff-factory PR #1366' }), ref, author), false, 'another PR');
  assert.equal(reviewsPr(item('w6', { title: 'Independent review of ff-factory PR #13680' }), ref, author), false, 'another number');
});

test("w2464: a pair leg's lobby name is no wait back, and its progress line is no news for the cycle break", () => {
  const line = 'w2463: still open: waiting for leg 1 (BEAST) to host "w2450-same-beast", then step B, ff-leftovers and DONE';
  const parent = item('w2450', { status: 'blocked', blocked: block({ kind: 'request', ref: 'w2463', on: 'report', at: ago(1) }) });
  const pair = item('w2463', { pair: { legs: 2, for: 'w2450' } });
  assert.deepEqual(waitCycles([parent, pair], (w) => (w.id === 'w2463' ? requestWaitOf(line, w.id) : undefined)), [], 'no wait on w2450, no cycle');
  // Were it a cycle, a pair leg's turn end (reportedSince) is not its result; only its delivered "For w2450:" is.
  const pairGate = { ...pair, status: 'blocked' as const, blocked: block({ kind: 'request', ref: 'w2450', at: ago(3) }) };
  const r = cycleBreak(['w2450', 'w2463'], facts([parent, pairGate], { reportedSince: (w) => w.id === 'w2463', deliveredSince: () => false }))!;
  assert.doesNotMatch(r.why, /w2463's worker reported since/);
  const d = cycleBreak(['w2450', 'w2463'], facts([parent, pairGate], { reportedSince: () => false, deliveredSince: (w, _s, waiter) => w.id === 'w2463' && waiter === 'w2450' }))!;
  assert.match(d.why, /w2463's worker reported since w2450 was blocked on it/);
});

test('w2377/w2610: a timed leg\'s turn with no result leaves its parent Blocked; so does the leg Blocked on anything but the parent itself', () => {
  const b = block({ kind: 'request', ref: 'w2338', on: 'report', what: 'timed leg w2338' });
  const leg = item('w2338', { timedLeg: { for: 'w2335', forSession: 'x', from: 'beast', small: ['m3'] } });
  const rs = { reportedSince: () => true, deliveredSince: () => false };
  assert.equal(blockerVerdict(b, facts([leg], rs), 'w2335').state, 'open', 'a status-only turn (before w2377: clear)');
  const later = new Date(Date.parse(b.at) + 60_000).toISOString();
  const legBlocked = (g: WorkBlocker, extra: WorkItem[] = []) => blockerVerdict(b, facts([item('w2338', { status: 'blocked', blocked: g, timedLeg: leg.timedLeg }), item('w2335', { status: 'blocked' }), ...extra], rs), 'w2335');
  // w2610: w2597 was woken three times by w2607 Blocked on its own copies; each of these leaves the parent Blocked.
  assert.equal(legBlocked(block({ kind: 'ci', ref: 'Final-Factory/FinalFactory#1', what: 'lothsahn to pick the save', at: later })).state, 'open', 'Blocked on CI or a person');
  assert.equal(legBlocked(block({ kind: 'request', ref: 'w2339', what: 'its own copy', at: later }), [item('w2339', { status: 'merged', mergedInto: 'w2338' })]).state, 'open', 'Blocked on a copy of itself');
  assert.equal(legBlocked(block({ kind: 'time', until: new Date(NOW + 3_600_000).toISOString(), what: 'a quiet hour', at: later })).state, 'open', 'Blocked on a time');
  const v = legBlocked(block({ kind: 'request', ref: 'w2335', what: 'w2335\'s fix commit', at: later }));
  assert.equal(v.state, 'clear', 'Blocked on the parent itself: they would wait on each other');
  assert.match(v.why, /its timed leg, is itself Blocked on w2335 \(w2335's fix commit\)/);
  assert.notEqual(legBlocked(block({ kind: 'request', ref: 'w2335', what: 'x', at: new Date(Date.parse(b.at) - 60_000).toISOString() })).state, 'clear', 'blocked before the parent\'s gate: already seen');
});

test('w2610: a gate on a request merged into the blocked request itself clears, and blocking on one is refused', () => {
  const work = [item('w2607', { status: 'blocked' }), item('w2608', { status: 'merged', mergedInto: 'w2607' })];
  const v = blockerVerdict(block({ kind: 'request', ref: 'w2608', on: 'report', what: 'timed leg w2608' }), facts(work), 'w2607');
  assert.equal(v.state, 'clear');
  assert.match(v.why, /w2608 was merged into w2607 itself/);
  assert.match(blockerProblem({ kind: 'request', ref: 'w2608', what: 'x' }, 'w2607', facts(work))!, /w2608 is merged into w2607: a wait on it is a wait on w2607 itself/);
  assert.match(blockerProblem({ kind: 'request', ref: 'w2607', what: 'x' }, 'w2607', facts(work))!, /cannot be blocked on itself/);
});

test('w2446: a lock blocker stays while its holder ended a turn with a check-in pending (its timed run still holds the lock)', () => {
  const lock = block({ kind: 'lock', ref: 'lothdesktop bench lock', holder: 'w633', what: 'a timed run' });
  const seen: unknown[] = [];
  const reportedSince = (_w: WorkItem, _since: number, o?: { notCheckIn?: boolean }) => (seen.push(o), !o?.notCheckIn);
  assert.equal(blockerVerdict(lock, facts([item('w633')], { reportedSince })).state, 'open', 'a check-in report: still held');
  assert.deepEqual(seen, [{ notCheckIn: true }]);
  assert.equal(blockerVerdict(lock, facts([item('w633')], { reportedSince: () => true })).state, 'clear', 'a turn with no check-in pending: let go');
});

// ---------------------------------------------------------------- w3786: a ci wait with a head counts only that commit's CI

// Measured 2026-11-09 03:05Z on Final-Factory/ffu#500 (w3681, worker 8744b9a6): the wait was set at fa33b83 and cleared at
// 03:05:50Z, 03:05:55Z and 03:07:15Z with "3 of 4 workflow runs failed (repeat: cancelled, ci ...: failure, repeat:
// failure)", the runs of the old head 3514881, while every run at fa33b83 was still queued.
const OLD_500 = '3514881f6c0a3e2b9d7a15c4e8f2b6d0a9c3e7f1';
const NEW_500 = 'fa33b83a44337026dc1e4d8dd6c683f1fade1020';
const RUNS_AT_OLD_500 = [
  { id: 42553421063, name: 'repeat', status: 'completed', conclusion: 'cancelled', head_sha: OLD_500 },
  { id: 42553393542, name: 'ci', status: 'completed', conclusion: 'failure', head_sha: OLD_500 },
  { id: 42553393484, name: 'repeat', status: 'completed', conclusion: 'failure', head_sha: OLD_500 },
  { id: 42553393500, name: 'lint', status: 'completed', conclusion: 'success', head_sha: OLD_500 },
];
const RUNS_AT_NEW_500 = [
  { id: 42554441789, name: 'ci', status: 'queued', conclusion: null, head_sha: NEW_500 },
  { id: 42554441757, name: 'repeat', status: 'queued', conclusion: null, head_sha: NEW_500 },
  { id: 42554452778, name: 'repeat', status: 'queued', conclusion: null, head_sha: NEW_500 },
  { id: 42554455440, name: 'repeat', status: 'queued', conclusion: null, head_sha: NEW_500 },
];

test('w3786: a ci wait at a new head is never cleared by the old head\'s runs while its own runs are queued (ffu#500)', async () => {
  const ref = 'Final-Factory/ffu#500';
  const runsFor = (sha: string, runs: unknown[]) => ({ match: new RegExp(`^gh api repos/Final-Factory/ffu/actions/runs\\?head_sha=${sha}&per_page=100$`), out: { workflow_runs: runs } });
  // The portal's fine-grained token is refused the rollup; the health read the watch hands over is cached from before the push.
  const gh = fakeGh([
    { match: /actions\/runners/, err: 'gh: Resource not accessible by personal access token (HTTP 403)' },
    { match: /statusCheckRollup/, err: 'GraphQL: Resource not accessible by personal access token (statusCheckRollup)' },
    runsFor(OLD_500, RUNS_AT_OLD_500),
    runsFor(NEW_500, RUNS_AT_NEW_500),
  ]);
  const reads = { refused: new Map<string, number>(), known: { state: 'OPEN', head: OLD_500 } };
  const atNew = await ghChecks(ref, gh.run, undefined, { ...reads, head: NEW_500 });
  assert.equal(atNew.done, false, atNew.text);
  assert.equal(atNew.head, NEW_500);
  assert.match(atNew.text, /^4 of 4 workflow runs on Final-Factory\/ffu#500 still running \(ci, repeat, repeat\)$/);
  assert.ok(gh.calls.some((c) => c.includes(`head_sha=${NEW_500}`)) && !gh.calls.some((c) => c.includes(`head_sha=${OLD_500}`)), 'only the waited head is asked for');
  // Without a head (an older wait), the read is still of the PR's head as the health read gave it.
  const atOld = await ghChecks(ref, gh.run, undefined, reads);
  assert.equal(atOld.done, true);
  assert.equal(atOld.head, OLD_500);

  // A runs answer that holds both heads' runs counts only the waited head's.
  assert.equal(runsState({ workflow_runs: [...RUNS_AT_OLD_500, ...RUNS_AT_NEW_500] }, ref, NEW_500).done, false);
  assert.equal(runsState({ workflow_runs: RUNS_AT_OLD_500 }, ref, NEW_500).none, true, 'no run at the head yet: none, never the old verdict');

  // A readable rollup GitHub still gives for the old head (it has not caught up with the push): that head's own runs decide.
  const lagging = fakeGh([
    { match: /actions\/runners/, err: 'refused' },
    { match: /statusCheckRollup/, out: { state: 'OPEN', headRefOid: OLD_500, statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }] } },
    runsFor(NEW_500, RUNS_AT_NEW_500),
  ]);
  const s = await ghChecks(ref, lagging.run, undefined, { refused: new Map(), head: NEW_500 });
  assert.equal(s.done, false, s.text);
  const none = await ghChecks(ref, fakeGh([
    { match: /actions\/runners/, err: 'refused' },
    { match: /statusCheckRollup/, out: { state: 'OPEN', headRefOid: OLD_500, statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }] } },
    runsFor(NEW_500, []),
  ]).run, undefined, { refused: new Map(), head: NEW_500 });
  assert.equal(none.done, false, none.text);

  // The gate: a reading of another commit than its head holds it, however finished; a reading of its head clears it.
  const gate = block({ kind: 'ci', ref, head: NEW_500, what: 'CI on #500', at: new Date(NOW - 60_000).toISOString() });
  const stale = { done: true, failed: 'repeat: cancelled', text: 'CI on Final-Factory/ffu#500 finished: 3 of 4 workflow runs failed (repeat: cancelled, ci: failure, repeat: failure)', head: OLD_500 };
  const asked: (string | undefined)[] = [];
  const v = blockerVerdict(gate, facts([], { ci: (_r, h) => (asked.push(h), stale) }));
  assert.equal(v.state, 'open', v.why);
  assert.equal(v.why, `CI on ${ref} at fa33b83 is not read yet (the last reading is of 3514881)`);
  assert.deepEqual(asked, [NEW_500], 'the gate asks for its own head');
  const done = { done: true, text: 'CI on Final-Factory/ffu#500 finished: all 4 workflow runs passed or skipped', head: NEW_500 };
  assert.equal(blockerVerdict(gate, facts([], { ci: () => done })).state, 'clear');
  // A gate with no head keeps the old behaviour.
  assert.equal(blockerVerdict({ ...gate, head: undefined }, facts([], { ci: () => stale })).state, 'clear');

  // Zero runs at the head straight after the push, the health read still at the old head (seen hours ago): no "no CI run"
  // clear until CI_NO_RUN_MS after the wait was set.
  const empty = { done: false, none: true, text: `${ref} has no workflow runs yet at fa33b83`, head: NEW_500 };
  const oldHealth = () => ({ state: 'open' as const, head: OLD_500, headSeenAt: NOW - 3 * 3_600_000 });
  assert.equal(blockerVerdict(gate, facts([], { ci: () => empty, prHealth: oldHealth })).state, 'open');
  const later = block({ ...gate, at: new Date(NOW - CI_NO_RUN_MS - 60_000).toISOString() });
  assert.equal(blockerVerdict(later, facts([], { ci: () => empty, prHealth: oldHealth })).state, 'clear');
});

test('w5845: a pr gate the planner (named by Part of:) set on a row PR that names its own Request: stays open through a conflict; a Part of:-only step PR still wakes its request', () => {
  const ref = 'Final-Factory/ffu#1140';
  const pr = block({ kind: 'pr', ref, what: `${ref} merging`, by: 'worker 00d724a6' });
  const conflicting = (h: Partial<PrHealth>): Partial<BlockerFacts> => ({
    pr: () => ({ state: 'open', text: `${ref} is still open` }),
    prHealth: () => ({ state: 'open', head: 'ac084ff', headRef: 'w5476-blueprints', conflict: { base: 'main' }, ...h }),
  });
  const all = [item('w2895'), item('w5476')];
  assert.equal(blockerVerdict(pr, facts(all, conflicting({ requests: ['w5476'], partOf: ['w2895'] })), 'w2895').state, 'open');
  assert.equal(blockerVerdict(pr, facts(all, conflicting({ requests: ['w5476'], partOf: ['w2895'] })), 'w5476').state, 'clear');
  assert.equal(blockerVerdict(pr, facts(all, conflicting({ partOf: ['w2895'] })), 'w2895').state, 'clear');
  // A ledger link made from a Part of: line yields to a Request: line too.
  const linked = [item('w2895', { prs: [{ repo: 'Final-Factory/ffu', number: 1140, state: 'open', via: 'line', partOf: true }] })];
  assert.equal(ownsPr(linked[0], ref, { requests: ['w5476'], partOf: ['w2895'] }), false);
  assert.equal(ownsPr(linked[0], ref, { partOf: ['w2895'] }), true);
});

test('w6158: a queued pull_request run the head_sha filter misses is found in the unfiltered list or the check suites, and its wait stays blocked', async () => {
  // Measured 2026-11-26 on Final-Factory/ffu#1203: run 45871131161 (pull_request, w6079-disc-glow, head b3d2850, created
  // 17:50:46Z, "queued" while its jobs ran) was in `actions/runs?per_page=100` and the commit's check suites, never in
  // `actions/runs?head_sha=...` (nor branch=, status=, event=, created=, check_suite_id=).
  const ref = 'Final-Factory/ffu#1203';
  const head = 'b3d285047a13b9c337bcb2ee540768a804548df9';
  const run = { id: 45871131161, name: 'ci', event: 'pull_request', head_branch: 'w6079-disc-glow', head_sha: head, status: 'queued', conclusion: null, created_at: '2026-11-26T17:50:46Z' };
  const other = { id: 45870313400, name: 'ci', head_sha: 'a246ddfd23f0e0fbb6d16b1b6a1bc65e40729e20', status: 'queued', conclusion: null };
  const filtered = { match: new RegExp(`^gh api repos/Final-Factory/ffu/actions/runs\\?head_sha=${head}&per_page=100$`), out: { total_count: 0, workflow_runs: [] } };
  const unfiltered = (runs: unknown[]) => ({ match: /^gh api repos\/Final-Factory\/ffu\/actions\/runs\?per_page=100$/, out: { workflow_runs: runs } });
  const suites = { match: new RegExp(`^gh api repos/Final-Factory/ffu/commits/${head}/check-suites\\?per_page=100$`), out: { check_suites: [
    { id: 124105450513, app: { slug: 'ffgithubrunners' }, status: 'queued', conclusion: null, head_sha: head, latest_check_runs_count: 0 },
    { id: 124105471667, app: { slug: 'github-actions' }, status: 'queued', conclusion: null, head_sha: head, latest_check_runs_count: 10 },
  ] } };
  const pushedAt = NOW - 25 * 60_000;
  const stillBlocked = (s: Awaited<ReturnType<typeof ghChecks>>) => {
    assert.equal(s.none, undefined, s.text);
    assert.equal(s.done, false);
    const ci = block({ kind: 'ci', ref, what: 'CI on #1203', at: new Date(pushedAt).toISOString() });
    assert.equal(blockerVerdict(ci, facts([], { ci: () => s, prHealth: () => ({ state: 'open', head, headSeenAt: pushedAt }) })).state, 'open', 'queued 25 min: still blocked');
  };
  // The rollup refused (the portal's fine-grained token): the PR's head, then its runs. The filtered list is empty; the unfiltered one has it.
  const refused = (more: { match: RegExp; out?: unknown; err?: string }[]) =>
    fakeGh([
      { match: /actions\/runners/, err: 'refused' },
      { match: /statusCheckRollup/, err: REFUSED },
      { match: /--json state,headRefOid$/, out: { state: 'OPEN', headRefOid: head } },
      filtered,
      ...more,
    ]);
  const viaList = await ghChecks(ref, refused([unfiltered([other, run])]).run);
  assert.equal(viaList.text, `1 of 1 workflow runs on ${ref} still running (ci)`);
  stillBlocked(viaList);
  // Past the newest 100 (or the list unreadable): the commit's GitHub Actions check suite says it runs.
  const viaSuites = await ghChecks(ref, refused([unfiltered([other]), suites]).run);
  assert.equal(viaSuites.text, `1 of 1 workflow runs on ${ref} still running (GitHub Actions check suite 124105471667)`);
  stillBlocked(viaSuites);
  // An empty rollup (no check runs yet) with the same filtered miss.
  const empty = fakeGh([
    { match: /actions\/runners/, err: 'refused' },
    { match: /--json state,statusCheckRollup,headRefOid$/, out: { state: 'OPEN', statusCheckRollup: [], headRefOid: head } },
    filtered,
    unfiltered([run]),
  ]);
  stillBlocked(await ghChecks(ref, empty.run));
  // Truly no run anywhere (no list entry, no Actions suite with check runs): still "no workflow runs yet", so the grace clear can fire.
  const none = await ghChecks(ref, refused([unfiltered([other]), { ...suites, out: { check_suites: [suites.out.check_suites[0]] } }]).run);
  assert.equal(none.none, true);
  assert.match(none.text, /has no workflow runs yet/);
});

test('w11654: a nightly report clears only a wait on the nightly, never a hold somebody named', () => {
  const nightly = { nightlyAt: NOW - 60_000 };
  const holds = ['lothsahn-ffu-steam-setup-go', 'lothsahn-sends-bug-reports-over', 'w11529-biscuit-ready', 'all-projects-safety-checks', 'ffu-slot-not-biscuit'];
  for (const ref of [...holds, 'not-before-nightly-fix', 'lothdesktop bench lock', 'lab']) {
    const hold = block({ kind: 'lock', ref, what: 'its go' });
    assert.equal(blockerVerdict(hold, facts([], nightly)).state, 'open', ref);
    assert.equal(blockerVerdict({ ...hold, at: ago(24 * 30) }, facts([], nightly)).state, 'open', `${ref}: not stalled either, a month on`);
    assert.equal(clearedByHand(hold), true, ref);
  }
  for (const ref of ['lab.lock', 'Lab.lock', 'nightly', 'the nightly lab', "the nightly lab's lab.lock", 'nightly-report']) {
    const wait = block({ kind: 'lock', ref, what: 'the nightly lab' });
    assert.equal(blockerVerdict(wait, facts([], nightly)).state, 'clear', ref);
    assert.equal(blockerVerdict(wait, facts([])).state, 'open', ref);
    assert.equal(clearedByHand(wait), false, ref);
  }
});

test('w11654: a timed wait clears at its time only, whatever the nightly reports', () => {
  const nightly = { nightlyAt: NOW - 60_000 };
  const ahead = new Date(NOW + 60_000).toISOString();
  for (const b of [block({ kind: 'time', what: 'tomorrow' }), block({ kind: 'lock', ref: 'biscuit-ready', what: 'biscuit' })]) {
    assert.equal(blockerVerdict({ ...b, until: ahead, at: ago(24 * 5) }, facts([], nightly)).state, 'open', `${b.kind}: before its time`);
    assert.equal(blockerVerdict({ ...b, until: ago(0.01) }, facts([], nightly)).state, 'clear', `${b.kind}: at its time`);
  }
  const unread = block({ kind: 'time', until: 'soon', what: 'later' });
  assert.equal(blockerVerdict(unread, facts([], nightly)).state, 'open', 'no time that can be read never passed');
  assert.equal(clearedByHand(unread), true);
  const held = block({ kind: 'lock', ref: 'bench', holder: 'w633', what: 'a run' });
  assert.equal(blockerVerdict(held, facts([item('w633')], nightly)).state, 'open', "another request's lock");
});
