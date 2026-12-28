import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openedInCall, branchCarriesRequest, mergeOwnerCheck, mergeOwnerProblem, mergeTimeProblem, priorWorkerCiPrsFromLog, type MergeOwner } from './mergeOwner.ts';
import { prHealthOf } from './blockerWatch.ts';

/** w5549 (w5451 item 17): merge on green merges only the calling worker's own pull request, by its head as GitHub reads it. */

const GAME = 'Final-Factory/FinalFactory';
const owner: MergeOwner = { request: 'w5549', sandboxBranches: ['sandbox/slot2-w5487', 'sandbox/slot2-w5487'], gameRepo: GAME };
const head = (headRef: string, headRepo = GAME, crossRepo = false) => ({ state: 'open' as const, head: 'a'.repeat(40), headRef, headRepo, ...(crossRepo ? { crossRepo: true as const } : {}) });

test('w5549: its own pull request is allowed: its sandbox branch in the game repo, a branch named for its request in any repo, the request\'s own branch', () => {
  assert.equal(mergeOwnerProblem(`${GAME}#4330`, head('sandbox/slot2-w5487'), owner), undefined);
  assert.equal(mergeOwnerProblem('Final-Factory/ff-factory#1161', head('w5549-merge-owner', 'Final-Factory/ff-factory'), owner), undefined);
  assert.equal(mergeOwnerProblem('Final-Factory/ffu#900', head('design/w5549-x', 'final-factory/FFU'), owner), undefined);
  assert.equal(mergeOwnerProblem(`${GAME}#4331`, head('ffbox/thread-123'), { ...owner, sourceBranch: 'ffbox/thread-123' }), undefined);
});

test("w5549: another worker's pull request is refused, saying why", () => {
  const other = mergeOwnerProblem(`${GAME}#4328`, head('sandbox/slot1-w5480'), owner);
  assert.match(other!, /^its head branch is sandbox\/slot1-w5480, which is not your sandbox's branch \(sandbox\/slot2-w5487\) or a branch named for w5549 \(w5549-<what>\): it is not your request's pull request$/);
  assert.match(mergeOwnerProblem('Final-Factory/ff-factory#1160', head('w5534-push-owner', 'Final-Factory/ff-factory'), owner)!, /not .*a branch named for w5549/);
  // A longer id is another request's (w55490 is not w5549), and a sandbox branch counts only in the game repo.
  assert.ok(mergeOwnerProblem('Final-Factory/ffu#1', head('w55490-x', 'Final-Factory/ffu'), owner));
  assert.ok(mergeOwnerProblem('Final-Factory/ff-factory#1', head('sandbox/slot2-w5487', 'Final-Factory/ff-factory'), owner));
  // A shared branch is nobody's, even when the sandbox sits on it.
  assert.match(mergeOwnerProblem(`${GAME}#2`, head('master'), { ...owner, sandboxBranches: ['master'] })!, /shared branch/);
});

test('w5549: a fork head is refused, though its branch carries the request id or the sandbox branch name; an unreadable head is refused', () => {
  assert.match(mergeOwnerProblem(`${GAME}#9`, head('w5549-fix', 'someone/FinalFactory', true), owner)!, /^its head is someone\/FinalFactory:w5549-fix, a branch of another repository \(a fork\), not of Final-Factory\/FinalFactory$/);
  assert.match(mergeOwnerProblem(`${GAME}#9`, head('sandbox/slot2-w5487', 'someone/FinalFactory', true), owner)!, /a fork/);
  // GitHub names no repository for a deleted fork's head.
  assert.match(mergeOwnerProblem(`${GAME}#9`, { state: 'open', headRef: 'w5549-fix', crossRepo: true }, owner)!, /a fork/);
  assert.match(mergeOwnerProblem(`${GAME}#9`, undefined, owner)!, /could not read .*head branch from GitHub/);
  assert.match(mergeOwnerProblem(`${GAME}#9`, { state: 'open', head: 'a'.repeat(40) }, owner)!, /could not read/);
});

test('w5549: at the merge, a head that is no longer the armed branch of the same repository, or a gate armed before the check, is not merged', () => {
  assert.equal(mergeTimeProblem(`${GAME}#1`, head('w5549-x'), 'w5549-x'), undefined);
  assert.match(mergeTimeProblem(`${GAME}#1`, head('w5549-renamed'), 'w5549-x')!, /head is Final-Factory\/FinalFactory:w5549-renamed, not Final-Factory\/FinalFactory:w5549-x/);
  assert.match(mergeTimeProblem(`${GAME}#1`, head('w5549-x', 'evil/FinalFactory', true), 'w5549-x')!, /evil\/FinalFactory:w5549-x/);
  assert.match(mergeTimeProblem(`${GAME}#1`, head('w5549-x'), undefined)!, /armed .* before FF Factory checked/);
  assert.match(mergeTimeProblem(`${GAME}#1`, undefined, 'w5549-x')!, /could not read/);
});

test("w5549: branchCarriesRequest takes the id as a whole word; prHealthOf reads the head's repository and fork flag from gh", () => {
  assert.ok(branchCarriesRequest('w5549', 'w5549'));
  assert.ok(branchCarriesRequest('review/W5549-a', 'w5549'));
  assert.ok(!branchCarriesRequest('xw5549', 'w5549'));
  assert.ok(!branchCarriesRequest('w55491', 'w5549'));
  assert.ok(!branchCarriesRequest('anything', 'not-an-id'));
  const own = prHealthOf({ state: 'OPEN', headRefName: 'w5549-x', headRepository: { name: 'ff-factory' }, headRepositoryOwner: { login: 'Final-Factory' }, isCrossRepository: false });
  assert.equal(own.headRepo, 'Final-Factory/ff-factory');
  assert.equal(own.crossRepo, undefined);
  const fork = prHealthOf({ state: 'OPEN', headRefName: 'w5549-x', headRepository: null, headRepositoryOwner: { login: 'evil' }, isCrossRepository: true });
  assert.equal(fork.headRepo, undefined);
  assert.equal(fork.crossRepo, true);
});

test('w11343: taken-over and grouped PRs are accepted via ledger-owned PRs, held request branches, or prior sandbox branches, while forks and shared branches stay refused', () => {
  const ffu = 'Final-Factory/ffu';
  const grouped: MergeOwner = {
    request: 'w10906',
    sandboxBranches: [],
    gameRepo: GAME,
    heldRequests: ['w10906', 'w10729', 'w10765', 'w10731', 'w10702'],
    ownedPrs: ['Final-Factory/ffu#3546'],
  };
  // Taken-over grouped PR whose branch carries grouping id w11297: accepted via ledger-owned PR.
  assert.deepEqual(mergeOwnerCheck(`${ffu}#3546`, head('w11297-power-links', ffu), grouped), { ok: true, via: 'ledger-owned PR' });
  // Branch carrying another request the worker currently holds: accepted.
  assert.deepEqual(mergeOwnerCheck(`${ffu}#3547`, head('w10729-power-links', ffu), grouped), { ok: true, via: 'branch carries held request w10729' });
  // Earlier worker's released sandbox branch in the game repo: accepted.
  assert.deepEqual(
    mergeOwnerCheck(`${GAME}#4400`, head('sandbox/slot1-w10906'), { ...grouped, priorSandboxBranches: ['sandbox/slot1-w10906'] }),
    { ok: true, via: 'prior worker sandbox branch' },
  );
  // Unrelated PR not in ownedPrs and whose branch carries no held request: refused.
  assert.match(mergeOwnerProblem(`${ffu}#9999`, head('w9999-unrelated', ffu), grouped)!, /not .*a branch named for w10906/);
  // Fork and shared branch stay refused even if listed in ownedPrs.
  assert.match(mergeOwnerProblem(`${ffu}#3546`, head('w11297-power-links', 'evil/ffu', true), grouped)!, /a fork/);
  assert.match(mergeOwnerProblem(`${ffu}#3546`, head('main', ffu), grouped)!, /shared branch/);
});

test('w11343: priorWorkerCiPrsFromLog reads only earlier workers CI waits before the parenthesized what-text', () => {
  const log = [
    '03:00 worker a4fb23aa: blocked on CI on Final-Factory/ffu#3546 (CI on ffu PR #3546 (power links)); it ends its turn',
    '04:33 worker 67d68639: blocked on CI on Final-Factory/ffu#9999 (worker a4fb23aa: blocked on CI on Final-Factory/ffu#8888); it ends its turn',
    '04:34 worker a4fb23aa: blocked on PR Final-Factory/ffu#7777 merging (waiting on CI on Final-Factory/ffu#6666); it ends its turn',
    '12-25 04:35 worker deadbeef: blocked on CI on Final-Factory/ff-factory#2688 and w10729 finishing (desc); it ends its turn',
  ];
  assert.deepEqual(priorWorkerCiPrsFromLog(log, '67d68639'), ['final-factory/ffu#3546', 'final-factory/ff-factory#2688']);
  // The worker that set #3546 itself cannot use its own log entry.
  assert.deepEqual(priorWorkerCiPrsFromLog(log, 'a4fb23aa'), ['final-factory/ffu#9999', 'final-factory/ff-factory#2688']);
});

test("w11750: priorWorkerCiPrsFromLog reads w10702's own lines of 2026-12-25", () => {
  const ref = 'Final-Factory/ffu#3546';
  const log = [
    '01:18 dispatcher: sent to worker a4fb23aa "w10731: Group 1: FFU power links and grid figures (5 fixes)" in m5/agent11, already on it',
    `03:00 worker a4fb23aa: w10702: still open: blocked on CI on ${ref}`,
    '04:28 taken off worker a4fb23aa: moved: it moves to beast',
    `04:29 dispatcher: blocked on CI on ${ref} (its CI); it starts by itself when that clears`,
    `11:48 unblocked: CI on ${ref} cleared (PR #3546 conflicts with main)`,
    '11:57 dispatcher: started worker 40112b53 "w10702: Finish Group 1 FFU PR #3546" in m5/agent17',
  ];
  assert.deepEqual(priorWorkerCiPrsFromLog(log, '40112b53', 'w10702'), [ref.toLowerCase()]);
  assert.deepEqual(priorWorkerCiPrsFromLog(log, 'a4fb23aa', 'w10702'), [], 'never its own report');
  assert.deepEqual(priorWorkerCiPrsFromLog(log, '40112b53', 'w9999'), [], "another request's line");
  assert.deepEqual(priorWorkerCiPrsFromLog(log, '40112b53', 'w10702', (sid) => sid === 'a4fb23aa'), [], 'its worker is still on it');
  assert.deepEqual(priorWorkerCiPrsFromLog(log.filter((l) => !l.startsWith('03:00')), '40112b53', 'w10702'), [], "a dispatcher's wait names no worker");
  assert.deepEqual(priorWorkerCiPrsFromLog(['03:00 worker a4fb23aa: w10702: still open: waits; o/r#9 is blocked on CI on o/r#9'], '40112b53', 'w10702'), []);
});

test('w11750: openedInCall needs the URL in the call’s own output and GitHub’s creation time inside the call', () => {
  const call = { from: '2026-12-25T11:06:20Z', at: '2026-12-25T11:07:10Z', text: 'ff-pr: https://github.com/Final-Factory/ffu/pull/3646 head abc', isError: false };
  const ref = 'Final-Factory/ffu#3646';
  assert.equal(openedInCall(ref, '2026-12-25T11:06:46Z', [call]), true);
  assert.equal(openedInCall(ref, '2026-12-25T09:00:00Z', [call]), false, 'it was there before the push');
  assert.equal(openedInCall(ref, undefined, [call]), false);
  assert.equal(openedInCall('Final-Factory/ffu#364', '2026-12-25T11:06:46Z', [call]), false);
  assert.equal(openedInCall(ref, '2026-12-25T11:06:46Z', [{ ...call, isError: true }]), false);
});
