// w10234: red-main fix priority, freshness-vs-queue non-interference, and test-failure trunk-red hold + auto frantic fix.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { firstParentRange, isFullFfuFile, MAX_FRESH_RECHECKS } from './freshBeforeMerge.ts';
import { queueOrder, queuePlan, type QueueCand } from './ciQueue.ts';
import { CiQueueWatch } from './ciQueueWatch.ts';
import { detectTestBreak, isFix, isRevertBranch, TRUNK_TEST_BRANCHES, trunkHoldClears, trunkWhy, type TestFailure } from './trunkHold.ts';
import { TrunkWatch } from './trunkWatch.ts';
import { REPO_CI } from './repoCi.ts';
import { extractRepoFileFromFailure, recentPrGateTestFailures, recentTestPasses, TestHistory } from './testHistory.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { BatchReverts } from './batchRevert.ts';
import { culpritDraft, noResultsDraft, unbisectedDraft, type BatchRun, type BatchVerdict } from './masterBatch.ts';
import { setup, mergeOnGreenArm } from './orchestratorsTestKit.ts';
import type { CiHold, WorkItem } from '../shared/types.ts';

const ffu = REPO_CI.find((c) => c.repo === 'Final-Factory/ffu')!;
const ff1 = REPO_CI.find((c) => c.repo === 'Final-Factory/FinalFactory')!;

test('w10234 freshBeforeMerge: test_suites.txt is not a FULL workspace file, and firstParentRange ignores feature-branch ancestors', () => {
  assert.equal(isFullFfuFile('tools/ci-runners/test_suites.txt'), false);
  assert.equal(isFullFfuFile('tools/ci-runners/test_timeouts.txt'), false);
  assert.equal(isFullFfuFile('tools/ci-runners/gate_select.py'), true);
  assert.equal(isFullFfuFile('Cargo.toml'), true);

  // GitHub /commits?sha=main&since=... returns newest main commits plus merged feature-branch commits whose
  // parents[0] can be hours/days old. firstParentRange must stop at main's first-parent outside the window.
  const commits = [
    { sha: 'main_tip', parents: [{ sha: 'main_prev' }, { sha: 'feat_head' }] },
    { sha: 'main_prev', parents: [{ sha: 'main_before_green' }] },
    { sha: 'feat_head', parents: [{ sha: 'ancient_main_2_days_ago' }] },
  ];
  const r = firstParentRange(commits);
  assert.deepEqual(r, { base: 'main_before_green', tip: 'main_tip', count: 2, merges: 1 });
});

test('w10234 ciQueue: trunkFix goes first (ahead of anti-starvation) and never cancels; recheck never cancels', () => {
  const t = Date.parse('2026-12-22T19:00:00Z');
  const cands: QueueCand[] = [
    { ref: 'Final-Factory/ffu#1', pr: 1, head: 'a1', run: 1, queued: true, request: 'w1', priority: 'normal', since: t - 3600_000 },
    { ref: 'Final-Factory/ffu#2', pr: 2, head: 'a2', run: 2, queued: true, request: 'w2', priority: 'frantic', since: t - 1000 },
    { ref: 'Final-Factory/ffu#3', pr: 3, head: 'a3', run: 3, queued: false, request: 'w3', priority: 'frantic', since: t, trunkFix: true },
    { ref: 'Final-Factory/ffu#4', pr: 4, head: 'a4', run: 4, queued: true, request: 'w4', priority: 'normal', since: t - 500, recheck: true },
    { ref: 'Final-Factory/ffu#5', pr: 5, head: 'a5', run: 5, queued: true, request: 'w5', priority: 'low', since: t - 100 },
  ];
  // Even on an anti-starvation turn (admittedSoFar = 3, where k=0 would pick oldest normal), trunkFix goes #1 and recheck #2.
  const order = queueOrder(cands, 3);
  assert.equal(order[0].pr, 3);
  assert.equal(order[1].pr, 4);

  const plan = queuePlan({ cands, idle: 0, otherQueued: 5, pending: 0, jobs: 1, admittedSoFar: 3, floor: 0 });
  // trunkFix (#3) is admitted even with room=0 and floor=0; neither #3 nor recheck #4 is cancelled.
  assert.deepEqual(plan.admit.map((c) => c.pr), [3]);
  assert.equal(plan.cancel.some((c) => c.pr === 3 || c.pr === 4), false);
});

test('w10234 detectTestBreak: requires 3 distinct branches within 2h, extracts file, and does not clear on build-only check', () => {
  const now = Date.parse('2026-12-22T17:50:00Z');
  const testName = 'ffu-ui/no_battle_zones::no_player_facing_crate_names_or_reads_a_battle_zone';
  const msg = '/opt/actions-runner/_work/ffu/ffu/crates/ffu-client/src/route.rs:624: .zones()';
  assert.equal(extractRepoFileFromFailure(msg), 'crates/ffu-client/src/route.rs');

  const mk = (run: number, branch: string, at: string, head: string): TestFailure => ({
    run,
    branch,
    at,
    test: testName,
    file: extractRepoFileFromFailure(msg),
    error: msg,
    base: 'ef39e3246f',
    head,
  });

  // 2 branches (plus a repeat on branch 1) is below threshold TRUNK_TEST_BRANCHES = 3.
  const two = [
    mk(1, 'branch-a', '2026-12-22T17:32:00Z', 'ha1'),
    mk(2, 'branch-a', '2026-12-22T17:40:00Z', 'ha2'),
    mk(3, 'branch-b', '2026-12-22T17:46:00Z', 'hb1'),
  ];
  assert.equal(TRUNK_TEST_BRANCHES, 3);
  assert.equal(detectTestBreak(two, { now }), undefined);

  // 3rd distinct branch triggers a test TrunkBreak.
  const three = [...two, mk(4, 'branch-c', '2026-12-22T17:47:53Z', 'hc1')];
  const brk = detectTestBreak(three, { now });
  assert.ok(brk);
  assert.equal(brk.kind, 'test');
  assert.equal(brk.test, testName);
  assert.equal(brk.file, 'crates/ffu-client/src/route.rs');
  assert.equal(brk.branches.length, 3);
  assert.match(trunkWhy(brk, 'main'), /broken test.*3 pull requests/);

  const hold: CiHold = { id: 'ffu-trunk-1', repo: ffu.repo, prs: [], by: 'FF Factory', why: trunkWhy(brk, 'main'), at: '2026-12-22T17:49:00Z', kind: 'trunk-red', trunk: brk };
  // Build-only check must NOT clear a test break.
  assert.equal(trunkHoldClears(hold, { now: now + 600_000, built: { id: 99, created_at: '2026-12-22T17:55:00Z', head_sha: 'abc', path: '.github/workflows/ci.yml' } }), undefined);
  // Fix PR merge DOES clear it immediately.
  const cleared = trunkHoldClears(hold, { now: now + 600_000, fixMerged: { pr: 3045, sha: 'def1234567' } });
  assert.ok(cleared && cleared.includes('#3045'));
  assert.equal(isFix({ file: '', fixRequest: 'w10226' }, { request: 'w10226' }), true);
});

test('w10234 end-to-end: TrunkWatch detects broken test, auto-files one frantic fix, holds others, skips freshBeforeMerge for fix, and clears on merge', async (t) => {
  const { store, o: orch } = setup(t);
  mergeOnGreenArm(orch, () => true);
  {
    let now = Date.parse('2026-12-22T17:49:00Z');
    const cancelled: number[] = [];
    let merged = false;
    const gh = async (_cmd: string, args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('/actions/workflows/ci.yml/runs')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [] }), stderr: '' };
      if (joined.includes('/actions/runs?status=')) {
        const runs = [
          { id: 901, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'queued', head_branch: 'other-pr', head_sha: 'o1', created_at: '2026-12-22T17:48:00Z', pull_requests: [{ number: 3099 }] },
          { id: 903, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'queued', head_branch: 'newest-pr', head_sha: 'n1', created_at: '2026-12-22T17:48:45Z', pull_requests: [{ number: 3098 }] },
          { id: 902, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'queued', head_branch: 'fix-nbz', head_sha: 'f1', created_at: '2026-12-22T17:48:30Z', pull_requests: [{ number: 3045 }] },
        ];
        return { code: 0, stdout: JSON.stringify({ workflow_runs: joined.includes('status=queued') ? runs : [] }), stderr: '' };
      }
      if (joined.includes('/cancel')) {
        const m = /runs\/(\d+)\/cancel/.exec(joined);
        if (m) cancelled.push(Number(m[1]));
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (/pr view 309[89]/.test(joined)) return { code: 0, stdout: JSON.stringify({ files: [{ path: 'crates/ffu-sim/src/lib.rs' }], labels: [], title: 'unrelated' }), stderr: '' };
      if (joined.includes('pr view 3045')) return { code: 0, stdout: JSON.stringify({ files: [{ path: 'crates/ffu-client/src/route.rs' }], labels: [], title: 'fix no_battle_zones [fixes-trunk]' }), stderr: '' };
      if (joined.includes('/commits/main')) return { code: 0, stdout: JSON.stringify({ sha: 'main_tip_1' }), stderr: '' };
      if (joined.includes('/compare/')) return { code: 0, stdout: JSON.stringify({ files: [] }), stderr: '' };
      if (joined.includes('/pulls/3045')) return { code: 0, stdout: JSON.stringify({ head: { sha: 'f1', ref: 'fix-nbz' }, state: merged ? 'closed' : 'open', merged, merged_at: merged ? '2026-12-22T17:50:30Z' : null, merge_commit_sha: 'c634b351ca' }), stderr: '' };
      return { code: 0, stdout: '{}', stderr: '' };
    };

    const fails: TestFailure[] = [
      { run: 101, branch: 'b1', pr: 3018, at: '2026-12-22T17:32:00Z', test: 'ffu-ui/no_battle_zones::no_player_facing_crate_names_or_reads_a_battle_zone', file: 'crates/ffu-client/src/route.rs', error: 'crates/ffu-client/src/route.rs:624: .zones()', base: 'ef39e3246f', head: 'h1' },
      { run: 102, branch: 'b2', pr: 3031, at: '2026-12-22T17:46:00Z', test: 'ffu-ui/no_battle_zones::no_player_facing_crate_names_or_reads_a_battle_zone', file: 'crates/ffu-client/src/route.rs', error: 'crates/ffu-client/src/route.rs:624: .zones()', base: 'ef39e3246f', head: 'h2' },
      { run: 103, branch: 'b3', pr: 3011, at: '2026-12-22T17:47:53Z', test: 'ffu-ui/no_battle_zones::no_player_facing_crate_names_or_reads_a_battle_zone', file: 'crates/ffu-client/src/route.rs', error: 'crates/ffu-client/src/route.rs:624: .zones()', base: 'ef39e3246f', head: 'h3' },
    ];

    const watch = new TrunkWatch({
      ledger: orch,
      gh: () => gh as any,
      now: () => now,
      repos: [ffu],
      log: () => {},
      testFailures: () => fails,
    });

    await watch.look(ffu);

    // 1. Trunk-red hold created, one frantic fix auto-filed, unrelated PR #3099 cancelled, fix PR #3045 spared, #3098 the probe (w10270).
    const holds = orch.allCiHolds().filter(({ h }) => h.kind === 'trunk-red' && !h.cleared);
    assert.equal(holds.length, 1);
    const fixId = holds[0].h.trunk?.fixRequest;
    assert.ok(fixId);
    const fixWork = store.work.get(fixId)!;
    assert.equal(fixWork.priority, 'frantic');
    assert.equal(orch.isTrunkFixWork(fixWork, ffu.repo, 3045), true);
    assert.deepEqual(cancelled, [901]);

    // 2. Link PR #3045 to the fix request and verify BlockerWatch merges it on its first green run (skipping freshBeforeMerge!).
    const f1 = 'f111111111111111111111111111111111111111';
    const f2 = 'f222222222222222222222222222222222222222';
    fixWork.status = 'blocked';
    fixWork.prs = [{ repo: ffu.repo, number: 3045, url: 'https://github.com/Final-Factory/ffu/pull/3045', state: 'open' } as any];
    fixWork.blocked = {
      kind: 'ci',
      ref: 'Final-Factory/ffu#3045',
      head: f1,
      at: new Date(now).toISOString(),
      by: 's1',
      what: 'CI',
      mergeOnGreen: { head: f1, headRef: 'fix-nbz', report: 'fixed', session: 's1' },
    };
    store.putWork(fixWork);

    let freshCalls = 0;
    const bw = new BlockerWatch({
      store,
      orchestrators: orch,
      now: () => now,
      freshCheck: async () => {
        freshCalls++;
        return { action: 'recheck', newHead: f2, crates: ['ffu-client'], why: 'stale' };
      },
      merge: async () => {
        merged = true;
      },
      ci: async () => ({ done: true, green: true, text: 'green', head: f1 }),
      prHealth: async () => ({ state: 'open', head: f1, headRef: 'fix-nbz', headRepo: 'Final-Factory/ffu' }),
    });
    await bw.tick();
    assert.equal(freshCalls, 0, 'red-main fix must skip freshBeforeMerge');
    assert.equal(merged, true, 'red-main fix must merge on its first green run');

    // 3. Next TrunkWatch look sees PR #3045 merged and clears the hold immediately!
    now += 180_000;
    await watch.look(ffu);
    assert.equal(orch.allCiHolds().filter(({ h }) => h.kind === 'trunk-red' && !h.cleared).length, 0);
  }
});

test('w10234 BlockerWatch: persisted rechecks cap survives portal restart and moveCiHead logs pre-merge freshness check', async (t) => {
  const { store, o: orch } = setup(t);
  mergeOnGreenArm(orch, () => true);
  {
    const h0 = 'a000000000000000000000000000000000000000';
    const h1 = 'a111111111111111111111111111111111111111';
    const w: WorkItem = {
      id: 'w500',
      title: 'normal feature PR',
      brief: 'feature',
      priority: 'normal',
      keys: [],
      requestedBy: { userId: 'lothsahn', displayName: 'lothsahn' },
      requesters: [{ userId: 'lothsahn', displayName: 'lothsahn' }],
      humanAsked: false,
      status: 'blocked',
      createdAt: '2026-12-22T18:00:00Z',
      updatedAt: '2026-12-22T18:00:00Z',
      sessionIds: [],
      overlaps: [],
      asks: 0,
      log: [],
      blocked: {
        kind: 'ci',
        ref: 'Final-Factory/ffu#3099',
        head: h0,
        at: '2026-12-22T18:00:00Z',
        by: 's1',
        what: 'CI',
        mergeOnGreen: { head: h0, headRef: 'feat-x', report: 'done', session: 's1', rechecks: MAX_FRESH_RECHECKS },
      },
    };
    store.putWork(w);

    // A fresh BlockerWatch (simulating a portal restart with empty in-memory freshRechecks map) must honor persisted rechecks cap.
    let freshCalls = 0;
    let merged = false;
    const bw = new BlockerWatch({
      store,
      orchestrators: orch,
      freshCheck: async () => {
        freshCalls++;
        return { action: 'recheck', newHead: h1, crates: ['ffu-client'], why: 'stale' };
      },
      merge: async () => {
        merged = true;
      },
      ci: async () => ({ done: true, green: true, text: 'green', head: h0 }),
      prHealth: async () => ({ state: 'open', head: h0, headRef: 'feat-x', headRepo: 'Final-Factory/ffu' }),
    });
    await bw.tick();
    assert.equal(freshCalls, 0);
    assert.equal(merged, true);

    // Verify moveCiHead logs the accurate actor and sets recheck=true when called by fresh-before-merge.
    const w2: WorkItem = { ...w, id: 'w501', status: 'blocked', log: [], blocked: { kind: 'ci', ref: 'Final-Factory/ffu#3100', head: 'aaa111', at: '2026-12-22T18:00:00Z', by: 's2', what: 'CI', mergeOnGreen: { head: 'aaa111', report: 'done', session: 's2' } } };
    store.putWork(w2);
    orch.moveCiHead('Final-Factory/ffu#3100', 'aaa111', 'bbb222', { by: 'fresh-before-merge', recheck: true });
    const updated = store.work.get('w501')!;
    assert.equal(updated.blocked!.mergeOnGreen!.rechecks, 1);
    assert.equal(updated.blocked!.mergeOnGreen!.recheck, true);
    assert.ok(updated.log.some((l) => l.includes('pre-merge freshness check')));
    const waits = orch.ciQueueWaits(ffu.repo);
    assert.equal(waits.find((x) => x.pr === 3100)?.recheck, true);
  }
});

test('w10234 FF1 (1): recentPrGateTestFailures reads Final-Factory/FinalFactory pr-gate failures under NUnit test names and auto-files a game-slot frantic fix', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10234-ff1-th-'));
  const th = new TestHistory({ dataDir: dir });
  // One hook, the database first: Windows refuses to delete a folder that holds an open file (await worker close, w11883).
  t.after(async () => {
    await th.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const testName = 'Tests.UI.AccessibilitySettingsUpgradeTest.AFreshFile_GetsTheDefaults';
  const msg = 'System.NullReferenceException in Assets/Scripts/UI/AccessibilitySettings.cs:42';
  th.addRun(
    { repo: ff1.repo, source: 'pr-gate', key: 'gh:51001', ciRun: 51001, pr: 4890, branch: 'sandbox/slot1-w9895', sha: 'aaa111', finished: '2026-12-22T18:10:00.000Z' },
    [{ name: testName, outcome: 'fail', ms: 120, message: msg }],
  );
  th.addRun(
    { repo: ff1.repo, source: 'pr-gate', key: 'gh:51002', ciRun: 51002, pr: 4891, branch: 'sandbox/slot2-w9896', sha: 'bbb222', finished: '2026-12-22T18:20:00.000Z' },
    [{ name: testName, outcome: 'fail', ms: 130, message: msg }],
  );
  th.addRun(
    { repo: ff1.repo, source: 'pr-gate', key: 'gh:51003', ciRun: 51003, pr: 4892, branch: 'sandbox/slot3-w9897', sha: 'ccc333', finished: '2026-12-22T18:25:00.000Z' },
    [{ name: testName, outcome: 'fail', ms: 115, message: msg }],
  );
  // An ffu failure must not mix into FF1's query.
  th.addRun(
    { repo: ffu.repo, source: 'pr-gate', key: 'gh:51004', ciRun: 51004, pr: 3050, branch: 'ffu-branch', sha: 'ddd444', finished: '2026-12-22T18:26:00.000Z' },
    [{ name: 'ffu-ui/other::test', outcome: 'fail', ms: 50, message: 'boom' }],
  );

  const got = await recentPrGateTestFailures(th, ff1.repo, '2026-12-22T17:00:00.000Z');
  assert.equal(got.length, 3);
  assert.deepEqual(got.map((x) => x.test), [testName, testName, testName]);
  assert.deepEqual(got.map((x) => x.branch), ['sandbox/slot1-w9895', 'sandbox/slot2-w9896', 'sandbox/slot3-w9897']);
  assert.equal(got[0].file, 'Assets/Scripts/UI/AccessibilitySettings.cs');

  const brk = detectTestBreak(got, { now: Date.parse('2026-12-22T18:30:00.000Z') });
  assert.ok(brk);
  assert.equal(brk.kind, 'test');
  assert.equal(brk.test, testName);
  assert.equal(brk.file, 'Assets/Scripts/UI/AccessibilitySettings.cs');

  // Auto-filed FF1 fix gets needs: 'game' and repo: 'Final-Factory/FinalFactory'; FFU fix gets needs: 'agent'.
  const { store, o: orch } = setup(t);
  const ff1Hold: CiHold = { id: 'finalfactory-trunk-1', repo: ff1.repo, prs: [], by: 'FF Factory', why: trunkWhy(brk, 'master'), at: '2026-12-22T18:30:00.000Z', kind: 'trunk-red', trunk: brk };
  const ff1Fix = orch.ensureTrunkFix(ff1Hold, ff1);
  assert.equal(ff1Fix?.action, 'filed');
  const ff1Work = store.work.get(ff1Fix!.id)!;
  assert.equal(ff1Work.priority, 'frantic');
  assert.equal(ff1Work.repo, ff1.repo);
  assert.equal(ff1Work.needs, 'game');

  const ffuHold: CiHold = {
    id: 'ffu-trunk-1',
    repo: ffu.repo,
    prs: [],
    by: 'FF Factory',
    why: 'main has a broken test',
    at: '2026-12-22T18:30:00.000Z',
    kind: 'trunk-red',
    trunk: { kind: 'test', test: 'ffu-ui/no_battle_zones::no_player_facing_crate_names_or_reads_a_battle_zone', key: 'test:nbz', file: '', since: '2026-12-22T18:00:00Z', error: 'fail', bases: [], runs: [1, 2, 3], branches: ['a', 'b', 'c'] },
  };
  const ffuFix = orch.ensureTrunkFix(ffuHold, ffu);
  assert.equal(ffuFix?.action, 'filed');
  const ffuWork = store.work.get(ffuFix!.id)!;
  assert.equal(ffuWork.repo, ffu.repo);
  assert.equal(ffuWork.needs, 'agent');
});

test('w10234 FF1 (2a): automatic revert PR (revert-<n>-<head>) counts as a trunk fix: first in CI queue, never held back, never restarted by freshness', async (t) => {
  assert.equal(isRevertBranch('revert-4890-sandbox-slot1-w9895'), true);
  assert.equal(isRevertBranch('revert-4890'), true);
  assert.equal(isRevertBranch('sandbox/slot1-w9895'), false);
  assert.equal(isFix({ file: 'Assets/Other.cs' }, { branch: 'revert-4890-sandbox-slot1-w9895', files: ['Assets/Unrelated.cs'], title: 'Revert "Bad PR"' }), true);

  const { store, o: orch } = setup(t);
  mergeOnGreenArm(orch, () => true);

  // Two normal FF1 PRs queued in GitHub ahead of an automatic revert PR (no blocked worker wait for the revert PR).
  const now = Date.parse('2026-12-22T19:00:00Z');
  for (const [id, pr, head, at] of [
    ['w601', 4901, 'aaaa111100000000000000000000000000000001', '2026-12-22T18:40:00Z'],
    ['w602', 4902, 'aaaa222200000000000000000000000000000002', '2026-12-22T18:45:00Z'],
  ] as const) {
    store.putWork({
      id,
      title: `feature ${pr}`,
      brief: 'feat',
      priority: 'normal',
      keys: [],
      requestedBy: { userId: 'lothsahn', displayName: 'lothsahn' },
      requesters: [{ userId: 'lothsahn', displayName: 'lothsahn' }],
      humanAsked: false,
      status: 'blocked',
      createdAt: at,
      updatedAt: at,
      sessionIds: [],
      overlaps: [],
      asks: 0,
      log: [],
      blocked: { kind: 'ci', ref: `${ff1.repo}#${pr}`, head, at, by: 's1', what: 'CI' },
    });
  }

  const cancelled: number[] = [];
  const gh = async (_cmd: string, args: string[]) => {
    const joined = args.join(' ');
    if (joined.includes('/actions/runs?status=queued')) {
      return {
        code: 0,
        stdout: JSON.stringify({
          workflow_runs: [
            { id: 7001, path: '.github/workflows/main.yml', event: 'pull_request', status: 'queued', head_branch: 'feat-4901', head_sha: 'aaaa111100000000000000000000000000000001', created_at: '2026-12-22T18:40:00Z', pull_requests: [{ number: 4901 }] },
            { id: 7002, path: '.github/workflows/main.yml', event: 'pull_request', status: 'queued', head_branch: 'feat-4902', head_sha: 'aaaa222200000000000000000000000000000002', created_at: '2026-12-22T18:45:00Z', pull_requests: [{ number: 4902 }] },
            { id: 7003, path: '.github/workflows/main.yml', event: 'pull_request', status: 'queued', head_branch: 'revert-4890-sandbox-slot1-w9895', head_sha: 'bbbb333300000000000000000000000000000003', created_at: '2026-12-22T18:59:00Z', pull_requests: [{ number: 4903 }] },
          ],
        }),
        stderr: '',
      };
    }
    if (joined.includes('/actions/runs?status=')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [] }), stderr: '' };
    if (joined.includes('/cancel')) {
      const m = /runs\/(\d+)\/cancel/.exec(joined);
      if (m) cancelled.push(Number(m[1]));
      return { code: 0, stdout: '{}', stderr: '' };
    }
    return { code: 0, stdout: '{}', stderr: '' };
  };

  const q = new CiQueueWatch({
    ledger: orch,
    gh: () => gh,
    now: () => now,
    repos: [ff1],
    log: () => {},
    runners: async () => [{ name: 'r1', status: 'online', busy: true, labels: ['ffgithubrunners'] }],
  });
  await q.look(ff1);
  // Revert PR (7003) is never cancelled; normal queued PRs (7001, 7002) ahead of it are held back so the revert runs first.
  assert.equal(cancelled.includes(7003), false);
  assert.deepEqual(cancelled.sort((a, b) => a - b), [7001, 7002]);

  // A worker waiting with mergeOnGreen on a revert-<n>-<head> PR must never be restarted by freshBeforeMerge.
  const revHead = 'cccc444400000000000000000000000000000004';
  store.putWork({
    id: 'w603',
    title: 'Revert #4890',
    brief: 'revert',
    priority: 'urgent',
    keys: [],
    requestedBy: { userId: 'lothsahn', displayName: 'lothsahn' },
    requesters: [{ userId: 'lothsahn', displayName: 'lothsahn' }],
    humanAsked: false,
    status: 'blocked',
    createdAt: '2026-12-22T18:55:00Z',
    updatedAt: '2026-12-22T18:55:00Z',
    sessionIds: [],
    overlaps: [],
    asks: 0,
    log: [],
    blocked: {
      kind: 'ci',
      ref: `${ff1.repo}#4903`,
      head: revHead,
      at: '2026-12-22T18:55:00Z',
      by: 's1',
      what: 'CI',
      mergeOnGreen: { head: revHead, headRef: 'revert-4890-sandbox-slot1-w9895', report: 'done', session: 's1' },
    },
  });
  let freshCalls = 0;
  let merged = false;
  const bw = new BlockerWatch({
    store,
    orchestrators: orch,
    freshCheck: async () => {
      freshCalls++;
      return { action: 'recheck', newHead: 'dddd', crates: [], why: 'stale' };
    },
    merge: async () => {
      merged = true;
    },
    ci: async () => ({ done: true, green: true, text: 'green', head: revHead }),
    prHealth: async () => ({ state: 'open', head: revHead, headRef: 'revert-4890-sandbox-slot1-w9895', headRepo: ff1.repo }),
  });
  await bw.tick();
  assert.equal(freshCalls, 0);
  assert.equal(merged, true);
});

test('w10234 FF1 (2b & 3): red master batch with no culprit or conflicting revert files/raises a frantic game-slot fix', async (t) => {
  const run: BatchRun = { id: 9001, attempt: 1, sha: 'a'.repeat(40), status: 'completed', conclusion: 'failure', createdAt: '2026-12-22T18:00:00Z', updatedAt: '2026-12-22T18:20:00Z', url: 'https://github.com/Final-Factory/FinalFactory/actions/runs/9001' };
  const baseV: BatchVerdict = { tip: 'a'.repeat(40), ref: 'master', run: '9001', verdict: 'red', failed: 2, culprits: [], flaky: [], unresolved: ['Tests.A', 'Tests.B'], runs: [] };

  // No-culprit master batches file frantic fixes.
  assert.equal(noResultsDraft({ repo: ff1.repo, run, v: { ...baseV, verdict: 'no-results', failed: 0, unresolved: [] } }).priority, 'frantic');
  assert.equal(unbisectedDraft({ repo: ff1.repo, run, v: baseV }).priority, 'frantic');
  assert.equal(unbisectedDraft({ repo: ff1.repo, run, v: { ...baseV, verdict: 'unresolved' } }).priority, 'frantic');
  // Failed-to-open automatic revert on master files frantic.
  const c = { sha: 'b'.repeat(40), pr: 4890, subject: 'Merge #4890', title: 'Bad change', tests: ['Tests.A'] };
  assert.equal(culpritDraft({ repo: ff1.repo, run, v: baseV, c, linked: [], revert: { ok: false, why: 'conflict' } }).priority, 'frantic');
  assert.equal(culpritDraft({ repo: ff1.repo, run, v: baseV, c, linked: [], revert: { ok: true, number: 4903, url: 'https://github.com/Final-Factory/FinalFactory/pull/4903', repeat: false } }).priority, undefined);

  // Open automatic revert PR that conflicts raises attached urgent request to frantic, OR files a new frantic game-slot fix if none takes it.
  const { store, o: orch } = setup(t);
  store.putWork({
    id: 'w700',
    title: 'Master batch red: re-land #4890',
    brief: 're-land',
    priority: 'urgent',
    keys: [],
    requestedBy: { userId: 'ben', displayName: 'ben' },
    requesters: [{ userId: 'ben', displayName: 'ben' }],
    humanAsked: false,
    status: 'blocked',
    createdAt: '2026-12-22T18:20:00Z',
    updatedAt: '2026-12-22T18:20:00Z',
    sessionIds: [],
    overlaps: [],
    asks: 0,
    log: [],
    blocked: { kind: 'pr', ref: `${ff1.repo}#4903`, at: '2026-12-22T18:21:00Z', by: 's1', what: 'revert' },
  });
  const res = orch.revertFailed('w700', { mark: 'batch revert PR #4903 of PR #4890 not merged', line: 'conflict', text: 'revert conflicted' });
  assert.equal(res, 'unblocked');
  assert.equal(store.work.get('w700')!.priority, 'frantic');

  // When no open culprit request takes a conflicting revert, BatchReverts files a frantic game-slot fix via fileFranticFix.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10234-ff1-rev-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ops: string[] = [];
  const revs = new BatchReverts({
    dataDir: dir,
    person: () => 'ben',
    toOps: (txt) => ops.push(txt),
    toRequest: () => false,
    fileFranticFix: (p, what) => orch.fileRevertConflictFix(p, what),
    gh: {
      open: async () => ({ number: 4904, url: 'https://github.com/Final-Factory/FinalFactory/pull/4904' }),
      view: async () => ({ state: 'OPEN', head: 'e'.repeat(40), mergeable: 'CONFLICTING' }),
      contains: async () => false,
      checks: async () => ({ done: false, text: 'pending' }),
      merge: async () => {},
    },
  });
  await revs.open({ repo: ff1.repo, pr: 4895, body: 'Reverts #4895', by: 'master batch run 9001' });
  await revs.tick();
  const filed = [...store.work.values()].find((w) => w.keys.includes(`batch-revert-failed:${ff1.repo.toLowerCase()}#4895`));
  assert.ok(filed, 'expected a frantic fix request to be filed when conflicting revert has no open culprit request');
  assert.equal(filed.priority, 'frantic');
  assert.equal(filed.repo, ff1.repo);
  assert.equal(filed.needs, 'game');
  assert.ok(ops.some((m) => m.includes(`Filed frantic fix ${filed.id}`)));
});

test('w10234 replay 2026-12-22 21:28Z: zero false holds on pre-deploy, pre-fix, or already-passing tests (plus SQLite recentTestPasses)', async (t) => {
  const testName = 'ffu-ui/no_battle_zones::no_player_facing_crate_names_or_reads_a_battle_zone';
  const msg = '/opt/actions-runner/_work/ffu/ffu/crates/ffu-client/src/route.rs:624: .zones()';
  const now = Date.parse('2026-12-22T21:28:31Z');
  // Recorded 2026-12-22 failures (all created BEFORE ffu#3045 merged at 20:30:16Z, though finished up to 21:00:31Z).
  const runCreated: Record<number, string> = {
    51158207386: '2026-12-22T20:10:47Z', // #3043
    51158686879: '2026-12-22T20:13:01Z', // #3032
    51159827646: '2026-12-22T20:18:22Z', // #3054
    51163734198: '2026-12-22T20:36:53Z', // #3051 (pass)
    51163897937: '2026-12-22T20:37:41Z', // #3057 (pass)
    51166604484: '2026-12-22T20:50:46Z', // #3050 (pass)
  };

  // Verify SQLite TestHistory.recentTestPasses returns the 3 passing PR gates after 20:30Z.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10234-replay-'));
  const th = new TestHistory({ dataDir: dir });
  // One hook, the database first: Windows refuses to delete a folder that holds an open file (await worker close, w11883).
  t.after(async () => {
    await th.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const [ciRun, pr, branch, sha, started, finished, outcome] of [
    [51158207386, 3043, 'w10224-ship-park-queue-races', '5f918f9f', '2026-12-22T20:34:22Z', '2026-12-22T20:37:23Z', 'fail'],
    [51159827646, 3054, 'w10210-broken-pipe', '638e3f19', '2026-12-22T20:44:11Z', '2026-12-22T20:49:06Z', 'fail'],
    [51158686879, 3032, 'feat/w10174-community-credits-links', '0f7fb830', '2026-12-22T20:57:08Z', '2026-12-22T21:00:31Z', 'fail'],
    [51163734198, 3051, 'w10211-guardian-beam-building', '7098f2b4', '2026-12-22T21:00:34Z', '2026-12-22T21:04:52Z', 'pass'],
    [51163897937, 3057, 'w10236-ru-research-requires-overflow', '4b658a20', '2026-12-22T21:06:57Z', '2026-12-22T21:10:13Z', 'pass'],
    [51166604484, 3050, 'fix/w10227-win-hot-reload', 'b62df58a', '2026-12-22T21:11:34Z', '2026-12-22T21:12:26Z', 'pass'],
  ] as const) {
    th.addRun(
      { source: 'pr-gate', key: `gh:${ciRun}:a`, repo: ffu.repo, ciRun, pr, branch, sha, started, finished },
      [{ name: testName, outcome, ms: 500, ...(outcome === 'fail' ? { message: msg } : {}) }],
    );
  }
  const dbPasses = await recentTestPasses(th, ffu.repo, testName, '2026-12-22T19:28:00Z');
  assert.equal(dbPasses.length, 3);

  const mkGh = (includeFileCommit: boolean) => async (_cmd: string, args: string[]) => {
    const joined = args.join(' ');
    if (joined.includes('/actions/workflows/ci.yml/runs')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [] }), stderr: '' };
    if (joined.includes('/actions/runs?status=')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [] }), stderr: '' };
    const runMatch = /\/actions\/runs\/(\d+)/.exec(joined);
    if (runMatch) return { code: 0, stdout: JSON.stringify({ created_at: runCreated[Number(runMatch[1])] }), stderr: '' };
    if (joined.includes('/commits/main')) return { code: 0, stdout: JSON.stringify({ sha: 'c634b351cae4d17a5444f31e98cdbb123c9e67f5' }), stderr: '' };
    if (joined.includes('/commits?')) {
      return {
        code: 0,
        stdout: JSON.stringify(includeFileCommit ? { sha: 'c634b351cae4d17a5444f31e98cdbb123c9e67f5', date: '2026-12-22T20:30:16Z' } : null),
        stderr: '',
      };
    }
    return { code: 0, stdout: '{}', stderr: '' };
  };

  // Case (a): deploy floor (21:27:56Z) ignores all pre-deploy failures -> 0 false holds.
  {
    const { o: orch } = setup(t);
    const watch = new TrunkWatch({
      ledger: orch,
      gh: () => mkGh(false) as any,
      now: () => now,
      repos: [ffu],
      log: () => {},
      testFailures: (repo, since) => recentPrGateTestFailures(th, repo, since),
      testPasses: (repo, test, since) => recentTestPasses(th, repo, test, since),
      testBreakSince: '2026-12-22T21:27:56Z',
    });
    await watch.look(ffu);
    assert.equal(orch.allCiHolds().filter(({ h }) => !h.cleared).length, 0, 'deploy floor must prevent false hold');
  }

  // Case (b): even with deploy floor before the incident (19:00Z), latestFileCommit (20:30:16Z) drops all 3 pre-fix runs -> 0 false holds.
  {
    const { o: orch } = setup(t);
    const watch = new TrunkWatch({
      ledger: orch,
      gh: () => mkGh(true) as any,
      now: () => now,
      repos: [ffu],
      log: () => {},
      testFailures: (repo, since) => recentPrGateTestFailures(th, repo, since),
      testPasses: () => [],
      testBreakSince: '2026-12-22T19:00:00Z',
    });
    await watch.look(ffu);
    assert.equal(orch.allCiHolds().filter(({ h }) => !h.cleared).length, 0, 'pre-fix runs must be ignored once main changed the broken file');
  }

  // Case (c): even when no file commit is known, 3 passing PR gates after the newest failing run suppress the false hold -> 0 false holds.
  {
    const { o: orch } = setup(t);
    const watch = new TrunkWatch({
      ledger: orch,
      gh: () => mkGh(false) as any,
      now: () => now,
      repos: [ffu],
      log: () => {},
      testFailures: (repo, since) => recentPrGateTestFailures(th, repo, since),
      testPasses: (repo, test, since) => recentTestPasses(th, repo, test, since),
      testBreakSince: '2026-12-22T19:00:00Z',
    });
    await watch.look(ffu);
    assert.equal(orch.allCiHolds().filter(({ h }) => !h.cleared).length, 0, 'passing PR gates on main must suppress false hold');
  }
});

test('w10234: open red-main tracker (w10141) exempts its waited-on fix requests & PRs (w10227/#3050, w10236/#3057) from cancel & hold on any test', async (t) => {
  const { store, o: orch } = setup(t);
  const now = Date.parse('2026-12-22T21:29:00Z');
  const mkWork = (id: string, partial: Partial<WorkItem>): WorkItem => ({
    id,
    title: id,
    brief: id,
    priority: 'normal',
    keys: [],
    requestedBy: { userId: 'lothsahn', displayName: 'lothsahn' },
    requesters: [{ userId: 'lothsahn', displayName: 'lothsahn' }],
    humanAsked: false,
    status: 'blocked',
    createdAt: '2026-12-22T20:00:00Z',
    updatedAt: '2026-12-22T21:00:00Z',
    sessionIds: [],
    overlaps: [],
    asks: 0,
    log: [],
    ...partial,
  });

  // w10141 tracks red main and waits on w10227 (ffu#3050) and w10236 (ffu#3057).
  const w10141 = mkWork('w10141', {
    title: 'FFU red main: get batch green',
    priority: 'frantic',
    repo: ffu.repo,
    blocked: { kind: 'request', ref: 'w10227', at: '2026-12-22T21:00:00Z', by: 'o1', what: 'fix 1' },
    alsoBlocked: [{ kind: 'request', ref: 'w10236', at: '2026-12-22T21:00:00Z', by: 'o1', what: 'fix 2' }],
  });
  const w10227 = mkWork('w10227', {
    title: 'fix Windows hot-reload test',
    priority: 'frantic',
    repo: ffu.repo,
    blocked: { kind: 'ci', ref: 'Final-Factory/ffu#3050', head: 'a'.repeat(40), at: '2026-12-22T21:10:00Z', by: 's1', what: 'CI' },
  });
  const w10236 = mkWork('w10236', {
    title: 'fix ru research requires overflow',
    priority: 'frantic',
    repo: ffu.repo,
    blocked: { kind: 'ci', ref: 'Final-Factory/ffu#3057', head: 'b'.repeat(40), at: '2026-12-22T21:10:00Z', by: 's2', what: 'CI' },
  });
  const w10999 = mkWork('w10999', {
    title: 'unrelated feature',
    priority: 'normal',
    repo: ffu.repo,
    blocked: { kind: 'ci', ref: 'Final-Factory/ffu#3099', head: 'c'.repeat(40), at: '2026-12-22T21:10:00Z', by: 's3', what: 'CI' },
  });
  for (const w of [w10141, w10227, w10236, w10999]) store.putWork(w);

  // Active hold is about a completely different test (no_battle_zones).
  const hold: CiHold = {
    id: 'ffu-trunk-9',
    repo: ffu.repo,
    prs: [],
    by: 'FF Factory',
    why: 'main has a broken test: no_battle_zones',
    at: '2026-12-22T21:28:00Z',
    kind: 'trunk-red',
    trunk: {
      kind: 'test',
      test: 'ffu-ui/no_battle_zones::x',
      key: 'test:ffu-ui/no_battle_zones::x',
      file: 'crates/ffu-client/src/route.rs',
      since: '2026-12-22T21:00:00Z',
      latestFailAt: '2026-12-22T21:25:00Z',
      error: 'fail',
      bases: ['1111111111'],
      runs: [1, 2, 3],
      branches: ['b1', 'b2', 'b3'],
      fixRequest: 'w10888',
    },
  };
  orch.putRepoCiHold(hold);

  assert.equal(orch.isTrunkFixWork(w10227, ffu.repo, 3050), true);
  assert.equal(orch.isTrunkFixWork(w10236, ffu.repo, 3057), true);
  assert.equal(orch.isTrunkFixWork(w10999, ffu.repo, 3099), false);
  assert.ok(orch.trunkFixPrs(hold).includes(3050));
  assert.ok(orch.trunkFixPrs(hold).includes(3057));
  // holdFixPrs only includes w10888's PRs, NOT #3050/#3057 (merging #3050 fixes a different failure, not this hold's test).
  assert.equal(orch.holdFixPrs(hold).includes(3050), false);

  // applyCiHold must hold w10999 and NEVER hold w10227 or w10236.
  const applied = orch.applyCiHold(hold);
  assert.deepEqual(applied.held, ['w10999']);
  assert.equal(store.work.get('w10227')?.ciHeld, undefined);
  assert.equal(store.work.get('w10236')?.ciHeld, undefined);

  // TrunkWatch.cancel must cancel #3099 and NEVER cancel #3050 or #3057.
  const cancelled: number[] = [];
  const gh = async (_cmd: string, args: string[]) => {
    const joined = args.join(' ');
    if (joined.includes('/actions/workflows/ci.yml/runs')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [] }), stderr: '' };
    if (joined.includes('/actions/runs?status=')) {
      const runs = [
        { id: 801, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'queued', head_branch: 'fix/w10227', head_sha: 'a'.repeat(40), created_at: '2026-12-22T21:20:00Z', pull_requests: [{ number: 3050 }] },
        { id: 802, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'queued', head_branch: 'w10236-fix', head_sha: 'b'.repeat(40), created_at: '2026-12-22T21:20:00Z', pull_requests: [{ number: 3057 }] },
        { id: 803, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'queued', head_branch: 'feat-other', head_sha: 'c'.repeat(40), created_at: '2026-12-22T21:20:00Z', pull_requests: [{ number: 3099 }] },
      ];
      return { code: 0, stdout: JSON.stringify({ workflow_runs: joined.includes('status=queued') ? runs : [] }), stderr: '' };
    }
    if (joined.includes('/cancel')) {
      const m = /runs\/(\d+)\/cancel/.exec(joined);
      if (m) cancelled.push(Number(m[1]));
      return { code: 0, stdout: '{}', stderr: '' };
    }
    if (joined.includes('/commits/main')) return { code: 0, stdout: JSON.stringify({ sha: '1111111111' }), stderr: '' };
    if (joined.includes('/commits?')) return { code: 0, stdout: 'null', stderr: '' };
    if (joined.includes('pr view 3099')) return { code: 0, stdout: JSON.stringify({ files: [{ path: 'crates/ffu-sim/src/x.rs' }], labels: [], title: 'unrelated' }), stderr: '' };
    return { code: 0, stdout: '{}', stderr: '' };
  };
  const watch = new TrunkWatch({ ledger: orch, gh: () => gh as any, now: () => now, repos: [ffu], log: () => {} });
  await watch.look(ffu);
  assert.deepEqual(cancelled, [803]);
});

test('w10234: active test-break hold clears when main passes the test or fix merged before the hold was set', async (t) => {
  const testName = 'ffu-ui/no_battle_zones::no_player_facing_crate_names_or_reads_a_battle_zone';
  const now = Date.parse('2026-12-22T21:30:00Z');

  // (a) Fix merged at 20:30:16Z (BEFORE hold set at 21:28Z, AFTER failing runs at 20:18:22Z) -> clears via fileFixedOnTrunk.
  {
    const { o: orch } = setup(t);
    orch.putRepoCiHold({
      id: 'ffu-trunk-3',
      repo: ffu.repo,
      prs: [],
      by: 'FF Factory',
      why: 'main has a broken test',
      at: '2026-12-22T21:28:31Z',
      kind: 'trunk-red',
      trunk: {
        kind: 'test',
        test: testName,
        key: `test:${testName}`,
        file: 'crates/ffu-client/src/route.rs',
        since: '2026-12-22T20:10:47Z',
        latestFailAt: '2026-12-22T20:18:22Z',
        error: 'fail',
        bases: [],
        runs: [51158207386, 51158686879, 51159827646],
        branches: ['b1', 'b2', 'b3'],
      },
    });
    const gh = async (_cmd: string, args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('/actions/workflows/ci.yml/runs')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [] }), stderr: '' };
      if (joined.includes('/commits/main')) return { code: 0, stdout: JSON.stringify({ sha: 'c634b351cae4d17a5444f31e98cdbb123c9e67f5' }), stderr: '' };
      if (joined.includes('/commits?')) return { code: 0, stdout: JSON.stringify({ sha: 'c634b351cae4d17a5444f31e98cdbb123c9e67f5', date: '2026-12-22T20:30:16Z' }), stderr: '' };
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const watch = new TrunkWatch({ ledger: orch, gh: () => gh as any, now: () => now, repos: [ffu], log: () => {} });
    await watch.look(ffu);
    assert.equal(orch.allCiHolds().filter(({ h }) => !h.cleared).length, 0);
  }

  // (b) Even with no file on the break, main's tip passing the test (master-batch run at tip) clears the hold immediately.
  {
    const { o: orch } = setup(t);
    orch.putRepoCiHold({
      id: 'ffu-trunk-4',
      repo: ffu.repo,
      prs: [],
      by: 'FF Factory',
      why: 'main has a broken test',
      at: '2026-12-22T21:28:31Z',
      kind: 'trunk-red',
      trunk: {
        kind: 'test',
        test: testName,
        key: `test:${testName}`,
        file: '',
        since: '2026-12-22T20:10:47Z',
        latestFailAt: '2026-12-22T20:18:22Z',
        error: 'fail',
        bases: [],
        runs: [51158207386, 51158686879, 51159827646],
        branches: ['b1', 'b2', 'b3'],
      },
    });
    const gh = async (_cmd: string, args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('/actions/workflows/ci.yml/runs')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [] }), stderr: '' };
      if (joined.includes('/commits/main')) return { code: 0, stdout: JSON.stringify({ sha: 'c634b351cae4d17a5444f31e98cdbb123c9e67f5' }), stderr: '' };
      return { code: 0, stdout: '{}', stderr: '' };
    };
    const watch = new TrunkWatch({
      ledger: orch,
      gh: () => gh as any,
      now: () => now,
      repos: [ffu],
      log: () => {},
      testPasses: () => [{ run: 99999, source: 'master-batch', branch: 'main', at: '2026-12-22T21:05:00Z', test: testName, head: 'c634b351cae4d17a5444f31e98cdbb123c9e67f5' }],
    });
    await watch.look(ffu);
    assert.equal(orch.allCiHolds().filter(({ h }) => !h.cleared).length, 0);
  }
});

test('w10234 replay 2026-12-22 21:11Z-21:14Z: red-main fixes ffu#3050 (w10227) and ffu#3057 (w10236) merge on first green even when w10141 is not blocked on them', async (t) => {
  const { store, o: orch } = setup(t);
  mergeOnGreenArm(orch, () => true);
  const now = Date.parse('2026-12-22T21:14:00Z');
  const h3050 = 'b62df58a7d88ecc6ff8034edc3b2a84be7603535';
  const h3057 = '4b658a207ebe58db6e12abdd6776a750621ca822';
  const h3070 = '7070707070707070707070707070707070707070';
  const hFeat = '9999999999999999999999999999999999999999';
  const mkWork = (id: string, partial: Partial<WorkItem>): WorkItem => ({
    id,
    title: id,
    brief: id,
    priority: 'normal',
    keys: [],
    requestedBy: { userId: 'lothsahn', displayName: 'lothsahn' },
    requesters: [{ userId: 'lothsahn', displayName: 'lothsahn' }],
    humanAsked: false,
    status: 'blocked',
    createdAt: '2026-12-22T19:30:00Z',
    updatedAt: '2026-12-22T21:10:00Z',
    sessionIds: [],
    overlaps: [],
    asks: 0,
    log: [],
    ...partial,
  });

  // w10141 is open and working on its own PR (#3070), NOT blocked on w10227 or w10236.
  const w10141 = mkWork('w10141', {
    title: 'FFU main red: fix/revert post-merge failure blamed on ffu#2953',
    priority: 'frantic',
    repo: ffu.repo,
    blocked: { kind: 'ci', ref: 'Final-Factory/ffu#3070', head: h3070, at: '2026-12-22T21:10:00Z', by: 's0', what: 'CI' },
  });
  // w10227 was raised from normal to frantic with a note citing w10141 (no [fixes-trunk] in title).
  const w10227 = mkWork('w10227', {
    title: 'ffu-client: fix Windows hot-reload DLL copy and skip hot-reload for --ui-script',
    priority: 'frantic',
    repo: ffu.repo,
    notes: [{ at: '2026-12-22T20:05:00Z', by: 'lothsahn', text: 'Raised to frantic: needed for w10141 to get main green' }],
    blocked: {
      kind: 'ci',
      ref: 'Final-Factory/ffu#3050',
      head: h3050,
      at: '2026-12-22T20:50:46Z',
      by: 's1',
      what: 'CI',
      mergeOnGreen: { head: h3050, headRef: 'fix/w10227-win-hot-reload', report: 'fixed', session: 's1' },
    },
  });
  // w10236 has UI gate in its title (no [fixes-trunk] and no active trunk-red hold yet).
  const w10236 = mkWork('w10236', {
    title: 'FFU UI gate: fix ru 1280x800 research requires overflow',
    priority: 'frantic',
    repo: ffu.repo,
    blocked: {
      kind: 'ci',
      ref: 'Final-Factory/ffu#3057',
      head: h3057,
      at: '2026-12-22T20:37:41Z',
      by: 's2',
      what: 'CI',
      mergeOnGreen: { head: h3057, headRef: 'w10236-ru-research-requires-overflow', report: 'fixed', session: 's2' },
    },
  });
  // Unrelated frantic feature work must NOT be misclassified as a trunk fix.
  const wFeat = mkWork('w10990', {
    title: 'Ship 1.0 launch trailer assets',
    priority: 'frantic',
    repo: ffu.repo,
    blocked: { kind: 'ci', ref: 'Final-Factory/ffu#3090', head: hFeat, at: '2026-12-22T21:00:00Z', by: 's3', what: 'CI' },
  });
  for (const w of [w10141, w10227, w10236, wFeat]) store.putWork(w);

  assert.equal(orch.isTrunkFixWork(w10141, ffu.repo, 3070), true);
  assert.equal(orch.isTrunkFixWork(w10227, ffu.repo, 3050), true);
  assert.equal(orch.isTrunkFixWork(w10236, ffu.repo, 3057), true);
  assert.equal(orch.isTrunkFixWork(wFeat, ffu.repo, 3090), false);

  // BlockerWatch must merge both #3050 and #3057 on their first green run with 0 freshness restarts.
  let freshCalls = 0;
  const merged: string[] = [];
  const bw = new BlockerWatch({
    store,
    orchestrators: orch,
    now: () => now,
    freshCheck: async () => {
      freshCalls++;
      return { action: 'recheck', newHead: '5'.repeat(40), crates: ['ffu-client'], why: 'main moved in workspace/CI files' };
    },
    merge: async (ref) => {
      merged.push(ref);
    },
    ci: async (ref, _person, head) => {
      if (ref === 'Final-Factory/ffu#3050' || ref === 'Final-Factory/ffu#3057') {
        return { done: true, green: true, text: 'green', head: head ?? '' };
      }
      return { done: false, text: 'pending', head: head ?? '' };
    },
    prHealth: async (ref) => ({
      state: 'open',
      head: ref.endsWith('#3050') ? h3050 : h3057,
      headRef: ref.endsWith('#3050') ? 'fix/w10227-win-hot-reload' : 'w10236-ru-research-requires-overflow',
      headRepo: 'Final-Factory/ffu',
    }),
  });
  await bw.tick();
  assert.equal(freshCalls, 0, 'red-main fixes #3050 and #3057 must never trigger freshBeforeMerge');
  assert.deepEqual(merged.sort(), ['Final-Factory/ffu#3050', 'Final-Factory/ffu#3057']);
});

test('w10234 replay 2026-12-22 ffu#3032 (w10174): ordinary PR survives ADMIT_DROP_MS while queued, portal restarts, and never loops 7 trunk merges', async (t) => {
  const { store, o: orch } = setup(t);
  mergeOnGreenArm(orch, () => true);
  const h0 = '39b8e13be6000000000000000000000000000000';
  const h1 = '86c5c93b57000000000000000000000000000000';
  const h2 = 'f0dfeb389a000000000000000000000000000000';
  let now = Date.parse('2026-12-22T18:05:00Z');

  const w3032: WorkItem = {
    id: 'w10174',
    title: 'FFU: add Community Credits screen and Main Menu external links',
    brief: 'feature',
    priority: 'high',
    repo: ffu.repo,
    keys: [],
    requestedBy: { userId: 'lothsahn', displayName: 'lothsahn' },
    requesters: [{ userId: 'lothsahn', displayName: 'lothsahn' }],
    humanAsked: false,
    status: 'blocked',
    createdAt: '2026-12-22T16:30:00Z',
    updatedAt: '2026-12-22T17:36:00Z',
    sessionIds: [],
    overlaps: [],
    asks: 0,
    log: [],
    blocked: {
      kind: 'ci',
      ref: 'Final-Factory/ffu#3032',
      head: h0,
      at: '2026-12-22T17:36:00Z',
      by: 's1',
      what: 'CI',
      mergeOnGreen: { head: h0, headRef: 'feat/w10174-community-credits-links', report: 'done', session: 's1' },
    },
  };
  store.putWork(w3032);

  // 1. Admitted entry sitting queued for 25 min (> ADMIT_DROP_MS = 20 min) must NOT be dropped and re-cancelled by CiQueueWatch.
  orch.putCiQueue(ffu.repo, {
    entries: [{ ref: 'Final-Factory/ffu#3032', head: h0, run: 51130000001, since: '2026-12-22T17:30:00Z', why: 'queue', admittedAt: '2026-12-22T17:36:00Z', how: 'merged', from: 'cedd3cc48c000000000000000000000000000000' }],
    counts: { deferred: 1, admitted: 1, merged: 1, conflicts: 0 },
  });
  const cancelled: number[] = [];
  let queuedHead = h0;
  let queuedRunId = 51130000002;
  const gh = async (_cmd: string, args: string[]) => {
    const joined = args.join(' ');
    if (joined.includes('/actions/runs?status=')) {
      const runs = joined.includes('status=queued')
        ? [{ id: queuedRunId, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'queued', head_branch: 'feat/w10174-community-credits-links', head_sha: queuedHead, created_at: new Date(now).toISOString(), pull_requests: [{ number: 3032 }] }]
        : [];
      return { code: 0, stdout: JSON.stringify({ workflow_runs: runs }), stderr: '' };
    }
    if (joined.includes('/cancel')) {
      const m = /runs\/(\d+)\/cancel/.exec(joined);
      if (m) cancelled.push(Number(m[1]));
      return { code: 0, stdout: '{}', stderr: '' };
    }
    return { code: 0, stdout: '{}', stderr: '' };
  };
  const qWatch = new CiQueueWatch({
    ledger: orch,
    gh: () => gh as any,
    now: () => now,
    repos: [ffu],
    log: () => {},
    floor: 0,
    runners: async () => [{ id: 1, name: 'r1', status: 'online', busy: true, labels: ['ffu-linux-gate'] }],
  });
  await qWatch.look(ffu);
  assert.deepEqual(cancelled, [], 'admitted run still queued past ADMIT_DROP_MS must never be cancelled/re-merged');

  // 2. Across two portal restarts, BlockerWatch caps freshBeforeMerge at MAX_FRESH_RECHECKS (2),
  //    CiQueueWatch never cancels the in-flight rechecks, and the 3rd green run merges immediately.
  let freshCalls = 0;
  const mergedHeads: string[] = [];
  const nextHeads = [h1, h2];
  const makeBw = () =>
    new BlockerWatch({
      store,
      orchestrators: orch,
      now: () => now,
      freshCheck: async () => {
        const next = nextHeads[freshCalls++] ?? 'e'.repeat(40);
        return { action: 'recheck', newHead: next, crates: ['ffu-ui'], why: 'main moved in workspace/CI files' };
      },
      merge: async (_ref, head) => {
        mergedHeads.push(head);
      },
      ci: async (_ref, _person, head) => ({ done: true, green: true, text: 'green', head: head ?? '' }),
      prHealth: async () => ({
        state: 'open',
        head: store.work.get('w10174')!.blocked!.head!,
        headRef: 'feat/w10174-community-credits-links',
        headRepo: 'Final-Factory/ffu',
      }),
    });

  // Recheck 1/2 -> recheck=true protects it from CiQueueWatch even with 0 idle runners.
  await makeBw().tick();
  assert.equal(freshCalls, 1);
  assert.equal(store.work.get('w10174')?.blocked?.head, h1);
  queuedHead = h1;
  queuedRunId = 51141559732;
  await qWatch.look(ffu);
  assert.deepEqual(cancelled, [], 'in-flight recheck 1/2 must not be cancelled by CiQueueWatch');

  // Portal restart (fresh BlockerWatch) -> Recheck 2/2 -> recheck=true still protects it.
  await makeBw().tick();
  assert.equal(freshCalls, 2);
  assert.equal(store.work.get('w10174')?.blocked?.head, h2);
  queuedHead = h2;
  queuedRunId = 51171616962;
  await qWatch.look(ffu);
  assert.deepEqual(cancelled, [], 'in-flight recheck 2/2 must not be cancelled by CiQueueWatch');

  // Portal restart again (fresh BlockerWatch) -> hits MAX_FRESH_RECHECKS (2) and merges immediately!
  await makeBw().tick();
  assert.equal(freshCalls, MAX_FRESH_RECHECKS);
  assert.deepEqual(mergedHeads, [h2]);
});
