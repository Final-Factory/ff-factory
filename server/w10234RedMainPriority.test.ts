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
import { extractRepoFileFromFailure, recentPrGateTestFailures, TestHistory } from './testHistory.ts';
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
  assert.deepEqual(r, { base: 'main_before_green', tip: 'main_tip', count: 2 });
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
    let pr3045State = 'open';
    const gh = async (_cmd: string, args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('/actions/workflows/ci.yml/runs')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [] }), stderr: '' };
      if (joined.includes('/actions/runs?status=')) {
        const runs = [
          { id: 901, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'queued', head_branch: 'other-pr', head_sha: 'o1', created_at: '2026-12-22T17:48:00Z', pull_requests: [{ number: 3099 }] },
          { id: 902, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'queued', head_branch: 'fix-nbz', head_sha: 'f1', created_at: '2026-12-22T17:48:30Z', pull_requests: [{ number: 3045 }] },
        ];
        return { code: 0, stdout: JSON.stringify({ workflow_runs: joined.includes('status=queued') ? runs : [] }), stderr: '' };
      }
      if (joined.includes('/cancel')) {
        const m = /runs\/(\d+)\/cancel/.exec(joined);
        if (m) cancelled.push(Number(m[1]));
        return { code: 0, stdout: '{}', stderr: '' };
      }
      if (joined.includes('pr view 3099')) return { code: 0, stdout: JSON.stringify({ files: [{ path: 'crates/ffu-sim/src/lib.rs' }], labels: [], title: 'unrelated' }), stderr: '' };
      if (joined.includes('pr view 3045')) return { code: 0, stdout: JSON.stringify({ files: [{ path: 'crates/ffu-client/src/route.rs' }], labels: [], title: 'fix no_battle_zones [fixes-trunk]' }), stderr: '' };
      if (joined.includes('/commits/main')) return { code: 0, stdout: JSON.stringify({ sha: 'main_tip_1' }), stderr: '' };
      if (joined.includes('/compare/')) return { code: 0, stdout: JSON.stringify({ files: [] }), stderr: '' };
      if (joined.includes('/pulls/3045')) return { code: 0, stdout: JSON.stringify({ head: 'f1', state: pr3045State }), stderr: '' };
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

    // 1. Trunk-red hold created, one frantic fix auto-filed, unrelated PR #3099 cancelled, fix PR #3045 spared.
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
    let merged = false;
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
        pr3045State = 'merged';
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
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const th = new TestHistory({ dataDir: dir });
  t.after(() => th.close());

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
