// w10234: red-main fix priority, freshness-vs-queue non-interference, and test-failure trunk-red hold + auto frantic fix.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstParentRange, isFullFfuFile, MAX_FRESH_RECHECKS } from './freshBeforeMerge.ts';
import { queueOrder, queuePlan, type QueueCand } from './ciQueue.ts';
import { detectTestBreak, isFix, TRUNK_TEST_BRANCHES, trunkHoldClears, trunkWhy, type TestFailure } from './trunkHold.ts';
import { TrunkWatch } from './trunkWatch.ts';
import { REPO_CI } from './repoCi.ts';
import { extractRepoFileFromFailure } from './testHistory.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { setup, mergeOnGreenArm } from './orchestratorsTestKit.ts';
import type { CiHold, WorkItem } from '../shared/types.ts';

const ffu = REPO_CI.find((c) => c.repo === 'Final-Factory/ffu')!;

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
