import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Runner } from './githubTokens.ts';
import { checkPostBatchFreshness } from './freshBeforeMerge.ts';
import {
  ciGroupedRecheckMode,
  GROUP_RECHECK_NO_RUN_MS,
  GROUP_RECHECK_TIMEOUT_MS,
  GROUP_RECHECK_WAIT_MS,
  GroupedRecheck,
} from './groupedRecheck.ts';
import { repoCi, type ActionsRun } from './repoCi.ts';

const REPO = 'Final-Factory/ffu';
const FFU = repoCi(REPO)!;
const noopGh: Runner = async () => ({ code: 0, stdout: '{}', stderr: '' });

test('w10758: ciGroupedRecheckMode defaults to off and accepts on/off', () => {
  assert.equal(ciGroupedRecheckMode(undefined), 'off');
  assert.equal(ciGroupedRecheckMode('off'), 'off');
  assert.equal(ciGroupedRecheckMode('on'), 'on');
  assert.equal(ciGroupedRecheckMode('bogus'), 'off');
});

test('w10758: grouped recheck pairs K=2 stale green PRs, dispatches ci.yml, merges both on green excluding partner commit', async () => {
  let clock = 1_000_000;
  let mode: 'off' | 'on' = 'on';
  const created: string[] = [];
  const mergedInto: string[] = [];
  const dispatched: string[] = [];
  const deleted: string[] = [];
  let runs: ActionsRun[] = [];
  const checkedIgnores: string[][] = [];

  const gr = new GroupedRecheck({
    gh: () => noopGh,
    mode: () => mode,
    now: () => clock,
    log: () => {},
    hasIdleRunner: () => false,
    ops: {
      trunkTip: async () => 'main000',
      createBranch: async (_gh, _c, branch) => {
        created.push(branch);
      },
      mergeIntoBranch: async (_gh, _c, _branch, head) => {
        mergedInto.push(head);
        return { ok: true, sha: `merged-${head}` };
      },
      deleteBranch: async (_gh, _c, branch) => {
        deleted.push(branch);
        return true;
      },
      dispatch: async (_gh, _c, _wf, ref) => {
        dispatched.push(ref);
      },
      listRuns: async () => runs,
      postBatchFreshness: async (_gh, _c, _files, _baseMain, ignore) => {
        checkedIgnores.push([...ignore]);
        return { action: 'merge' };
      },
    },
  });

  // Enqueue two stale already-green PRs.
  assert.equal(gr.enqueue({ workId: 'w1', repo: REPO, ref: `${REPO}#101`, pr: 101, head: 'aaa111', files: ['crates/ffu-sim/src/a.rs'] }), true);
  assert.equal(gr.enqueue({ workId: 'w2', repo: REPO, ref: `${REPO}#102`, pr: 102, head: 'bbb222', files: ['crates/ffu-sim/src/b.rs'] }), true);
  assert.equal(gr.status(`${REPO}#101`, 'aaa111'), 'pending');
  assert.equal(gr.status(`${REPO}#102`, 'bbb222'), 'pending');

  await gr.tick();
  assert.equal(created.length, 1);
  assert.match(created[0], /^ff-recheck\/101-102-/);
  assert.deepEqual(mergedInto, ['aaa111', 'bbb222']);
  assert.deepEqual(dispatched, [created[0]]);
  assert.equal(gr.status(`${REPO}#101`, 'aaa111'), 'running');
  assert.equal(gr.status(`${REPO}#102`, 'bbb222'), 'running');

  // Run still in progress -> stays running.
  clock += 60_000;
  runs = [{ id: 5001, head_sha: 'merged-bbb222', status: 'in_progress', conclusion: null }];
  await gr.tick();
  assert.equal(gr.status(`${REPO}#101`, 'aaa111'), 'running');
  assert.equal(deleted.length, 0);

  // Run passes green -> temp branch deleted, both ready to merge!
  clock += 300_000;
  runs = [{ id: 5001, head_sha: 'merged-bbb222', status: 'completed', conclusion: 'success' }];
  await gr.tick();
  assert.deepEqual(deleted, [created[0]]);
  assert.equal(gr.status(`${REPO}#101`, 'aaa111'), 'ready');
  assert.equal(gr.status(`${REPO}#102`, 'bbb222'), 'ready');

  // PR #101 verifies freshness and merges with mergeSha 'mergeA'.
  const v1 = await gr.verifyReadyToMerge(`${REPO}#101`, 'aaa111');
  assert.equal(v1.action, 'merge');
  gr.noteMerged(`${REPO}#101`, 'aaa111', 'mergeA');

  // PR #102 verifies freshness -> partner's mergeSha 'mergeA' is passed in ignoreMergeShas!
  const v2 = await gr.verifyReadyToMerge(`${REPO}#102`, 'bbb222');
  assert.equal(v2.action, 'merge');
  assert.deepEqual(checkedIgnores[1], ['mergea']);
  gr.noteMerged(`${REPO}#102`, 'bbb222', 'mergeB');
  assert.equal(gr.activeBatches().length, 0);
});

test('w10758: failed grouped recheck deletes temp branch and falls BOTH PRs back to solo checks', async () => {
  let clock = 1_000_000;
  const deleted: string[] = [];
  let runs: ActionsRun[] = [];

  const gr = new GroupedRecheck({
    gh: () => noopGh,
    mode: () => 'on',
    now: () => clock,
    log: () => {},
    hasIdleRunner: () => false,
    ops: {
      trunkTip: async () => 'main000',
      createBranch: async () => {},
      mergeIntoBranch: async (_gh, _c, _b, head) => ({ ok: true, sha: `m-${head}` }),
      deleteBranch: async (_gh, _c, branch) => {
        deleted.push(branch);
        return true;
      },
      dispatch: async () => {},
      listRuns: async () => runs,
    },
  });

  gr.enqueue({ workId: 'w1', repo: REPO, ref: `${REPO}#201`, pr: 201, head: 'a201', files: ['crates/ffu-sim/src/a.rs'] });
  gr.enqueue({ workId: 'w2', repo: REPO, ref: `${REPO}#202`, pr: 202, head: 'b202', files: ['crates/ffu-sim/src/b.rs'] });
  await gr.tick();

  // Pair fails CI!
  clock += 120_000;
  runs = [{ id: 6001, head_sha: 'm-b202', status: 'completed', conclusion: 'failure' }];
  await gr.tick();

  assert.equal(deleted.length, 1);
  assert.equal(gr.activeBatches().length, 0);
  assert.equal(gr.status(`${REPO}#201`, 'a201'), 'solo');
  assert.equal(gr.status(`${REPO}#202`, 'b202'), 'solo');
  // Re-enqueueing at the same head refuses so they never re-pair into the same failing pair.
  assert.equal(gr.enqueue({ workId: 'w1', repo: REPO, ref: `${REPO}#201`, pr: 201, head: 'a201', files: [] }), false);
});

test('w10758: merge conflict on B falls both back to solo; conflict on A sends A to solo and keeps B pending', async () => {
  let clock = 1_000_000;
  const deleted: string[] = [];
  const gr = new GroupedRecheck({
    gh: () => noopGh,
    mode: () => 'on',
    now: () => clock,
    log: () => {},
    hasIdleRunner: () => false,
    ops: {
      trunkTip: async () => 'main000',
      createBranch: async () => {},
      mergeIntoBranch: async (_gh, _c, _b, head) => {
        if (head === 'conflictA' || head === 'conflictB') return { ok: false, conflict: true };
        return { ok: true, sha: `m-${head}` };
      },
      deleteBranch: async (_gh, _c, branch) => {
        deleted.push(branch);
        return true;
      },
      dispatch: async () => {},
      listRuns: async () => [],
    },
  });

  // Case 1: A conflicts with main -> A goes solo, B stays pending (and pairs with C!).
  gr.enqueue({ workId: 'w1', repo: REPO, ref: `${REPO}#301`, pr: 301, head: 'conflictA', files: [] });
  gr.enqueue({ workId: 'w2', repo: REPO, ref: `${REPO}#302`, pr: 302, head: 'cleanB', files: [] });
  gr.enqueue({ workId: 'w3', repo: REPO, ref: `${REPO}#303`, pr: 303, head: 'cleanC', files: [] });
  await gr.tick();
  assert.equal(gr.status(`${REPO}#301`, 'conflictA'), 'solo');
  assert.equal(gr.status(`${REPO}#302`, 'cleanB'), 'running');
  assert.equal(gr.status(`${REPO}#303`, 'cleanC'), 'running');
  assert.equal(deleted.length, 1);

  // Case 2: B conflicts with A -> both go solo.
  gr.enqueue({ workId: 'w4', repo: REPO, ref: `${REPO}#304`, pr: 304, head: 'cleanD', files: [] });
  gr.enqueue({ workId: 'w5', repo: REPO, ref: `${REPO}#305`, pr: 305, head: 'conflictB', files: [] });
  await gr.tick();
  assert.equal(gr.status(`${REPO}#304`, 'cleanD'), 'solo');
  assert.equal(gr.status(`${REPO}#305`, 'conflictB'), 'solo');
  assert.equal(deleted.length, 2);
});

test('w10758: lone pending PR flushes to solo on idle runner or after GROUP_RECHECK_WAIT_MS', async () => {
  let clock = 1_000_000;
  let idle = false;
  const gr = new GroupedRecheck({
    gh: () => noopGh,
    mode: () => 'on',
    now: () => clock,
    log: () => {},
    hasIdleRunner: () => idle,
  });

  gr.enqueue({ workId: 'w1', repo: REPO, ref: `${REPO}#401`, pr: 401, head: 'h401', files: [] });
  await gr.tick();
  assert.equal(gr.status(`${REPO}#401`, 'h401'), 'pending');

  // After GROUP_RECHECK_WAIT_MS -> flushes to solo.
  clock += GROUP_RECHECK_WAIT_MS;
  await gr.tick();
  assert.equal(gr.status(`${REPO}#401`, 'h401'), 'solo');

  // With idle runner -> flushes immediately on first tick.
  idle = true;
  gr.enqueue({ workId: 'w2', repo: REPO, ref: `${REPO}#402`, pr: 402, head: 'h402', files: [] });
  await gr.tick();
  assert.equal(gr.status(`${REPO}#402`, 'h402'), 'solo');
});

test('w10758: turning ciGroupedRecheck off cancels in-flight batch, deletes branch, and falls back to solo at once', async () => {
  let clock = 1_000_000;
  let mode: 'off' | 'on' = 'on';
  const cancelled: number[] = [];
  const deleted: string[] = [];

  const gr = new GroupedRecheck({
    gh: () => noopGh,
    mode: () => mode,
    now: () => clock,
    log: () => {},
    hasIdleRunner: () => false,
    ops: {
      trunkTip: async () => 'main000',
      createBranch: async () => {},
      mergeIntoBranch: async (_gh, _c, _b, head) => ({ ok: true, sha: `m-${head}` }),
      deleteBranch: async (_gh, _c, branch) => {
        deleted.push(branch);
        return true;
      },
      dispatch: async () => {},
      listRuns: async () => [{ id: 7001, head_sha: 'm-h502', status: 'in_progress', conclusion: null }],
      cancelRun: async (_gh, _c, id) => {
        cancelled.push(id);
        return true;
      },
    },
  });

  gr.enqueue({ workId: 'w1', repo: REPO, ref: `${REPO}#501`, pr: 501, head: 'h501', files: [] });
  gr.enqueue({ workId: 'w2', repo: REPO, ref: `${REPO}#502`, pr: 502, head: 'h502', files: [] });
  await gr.tick();
  await gr.tick(); // records runId 7001

  // Flip kill-switch to off.
  mode = 'off';
  await gr.tick();
  assert.deepEqual(cancelled, [7001]);
  assert.equal(deleted.length, 1);
  assert.equal(gr.status(`${REPO}#501`, 'h501'), 'solo');
  assert.equal(gr.status(`${REPO}#502`, 'h502'), 'solo');
});

test('w10758: no-run timeout and wall-time timeout clean up branch and fall back to solo', async () => {
  let clock = 1_000_000;
  const deleted: string[] = [];
  const cancelled: number[] = [];
  let runs: ActionsRun[] = [];

  const gr = new GroupedRecheck({
    gh: () => noopGh,
    mode: () => 'on',
    now: () => clock,
    log: () => {},
    hasIdleRunner: () => false,
    ops: {
      trunkTip: async () => 'main000',
      createBranch: async () => {},
      mergeIntoBranch: async (_gh, _c, _b, head) => ({ ok: true, sha: `m-${head}` }),
      deleteBranch: async (_gh, _c, b) => {
        deleted.push(b);
        return true;
      },
      dispatch: async () => {},
      listRuns: async () => runs,
      cancelRun: async (_gh, _c, id) => {
        cancelled.push(id);
        return true;
      },
    },
  });

  // 1. No run appears within GROUP_RECHECK_NO_RUN_MS.
  gr.enqueue({ workId: 'w1', repo: REPO, ref: `${REPO}#601`, pr: 601, head: 'h601', files: [] });
  gr.enqueue({ workId: 'w2', repo: REPO, ref: `${REPO}#602`, pr: 602, head: 'h602', files: [] });
  await gr.tick();
  clock += GROUP_RECHECK_NO_RUN_MS + 1000;
  await gr.tick();
  assert.equal(deleted.length, 1);
  assert.equal(gr.status(`${REPO}#601`, 'h601'), 'solo');
  assert.equal(gr.status(`${REPO}#602`, 'h602'), 'solo');

  // 2. Run stays in_progress past GROUP_RECHECK_TIMEOUT_MS.
  gr.enqueue({ workId: 'w3', repo: REPO, ref: `${REPO}#603`, pr: 603, head: 'h603', files: [] });
  gr.enqueue({ workId: 'w4', repo: REPO, ref: `${REPO}#604`, pr: 604, head: 'h604', files: [] });
  await gr.tick();
  runs = [{ id: 8001, head_sha: 'm-h604', status: 'in_progress', conclusion: null }];
  clock += GROUP_RECHECK_TIMEOUT_MS + 1000;
  await gr.tick();
  assert.deepEqual(cancelled, [8001]);
  assert.equal(deleted.length, 2);
  assert.equal(gr.status(`${REPO}#603`, 'h603'), 'solo');
  assert.equal(gr.status(`${REPO}#604`, 'h604'), 'solo');
});

test('w10758: checkPostBatchFreshness ignores partner merge commit but catches other overlapping commits', async () => {
  const fakeGh: Runner = async (_cmd, args) => {
    const url = args[args.length - 1] ?? '';
    if (url.includes('/compare/base0...main')) {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          status: 'ahead',
          ahead_by: 2,
          commits: [
            { sha: 'other1', parents: [{ sha: 'base0' }] },
            { sha: 'partnerA', parents: [{ sha: 'other1' }] },
          ],
          files: [
            { filename: 'crates/ffu-ui/src/panel.rs' },
            { filename: 'crates/ffu-sim/src/partner.rs' },
          ],
        }),
      };
    }
    if (url.endsWith('/commits/other1')) {
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({ files: [{ filename: 'crates/ffu-ui/src/panel.rs' }] }),
      };
    }
    return { code: 1, stdout: '', stderr: `unexpected ${url}` };
  };

  // PR B touches ffu-sim; partnerA also touched ffu-sim, other1 only touched ffu-ui.
  // Excluding partnerA -> NO overlap -> merge!
  const ok = await checkPostBatchFreshness(fakeGh, FFU, ['crates/ffu-sim/src/b.rs'], 'base0', new Set(['partnera']));
  assert.equal(ok.action, 'merge');

  // PR B touches ffu-ui -> other1 touched ffu-ui -> stale!
  const stale = await checkPostBatchFreshness(fakeGh, FFU, ['crates/ffu-ui/src/b.rs'], 'base0', new Set(['partnera']));
  assert.equal(stale.action, 'stale');
  assert.deepEqual(stale.crates, ['ffu-ui']);
});

/** A started #101+#102 pair whose GitHub calls are fakes; `runs` and `waiting` steer it. */
async function startedPair(o: { bSha?: string } = {}) {
  const st = { clock: 1_000_000, runs: [] as ActionsRun[], gone: new Set<string>(), branches: [] as string[] };
  const gr = new GroupedRecheck({
    gh: () => noopGh,
    mode: () => 'on',
    now: () => st.clock,
    log: () => {},
    hasIdleRunner: () => false,
    isStillWaiting: (workId) => !st.gone.has(workId),
    ops: {
      trunkTip: async () => 'main000',
      createBranch: async (_gh, _c, branch) => void st.branches.push(branch),
      mergeIntoBranch: async (_gh, _c, _branch, head) => ({ ok: true, sha: head === 'bbb222' ? (o.bSha ?? 'tipB') : 'tipA' }),
      deleteBranch: async () => true,
      dispatch: async () => {},
      listRuns: async () => st.runs,
      postBatchFreshness: async () => ({ action: 'merge' }),
    },
  });
  gr.enqueue({ workId: 'w1', repo: REPO, ref: `${REPO}#101`, pr: 101, head: 'aaa111', files: [] });
  gr.enqueue({ workId: 'w2', repo: REPO, ref: `${REPO}#102`, pr: 102, head: 'bbb222', files: [] });
  await gr.tick();
  return { gr, st };
}
const greenRun = (head_sha: string): ActionsRun => ({ id: 1, head_sha, status: 'completed', conclusion: 'success' });

test('w10758: a green run of another commit on the branch never passes a pair', async () => {
  const { gr, st } = await startedPair();
  st.runs = [greenRun('older')];
  await gr.tick();
  assert.equal(gr.status(`${REPO}#101`, 'aaa111'), 'running');
  st.runs = [greenRun('tipB'), greenRun('older')];
  await gr.tick();
  assert.equal(gr.status(`${REPO}#101`, 'aaa111'), 'ready');
});

test('w10758: a restarted portal never reuses a pair branch name', async () => {
  const first = await startedPair();
  const again = new Set(first.st.branches);
  const second = new GroupedRecheck({
    gh: () => noopGh,
    mode: () => 'on',
    now: () => first.st.clock + 60_000,
    log: () => {},
    ops: {
      trunkTip: async () => 'main000',
      createBranch: async (_gh, _c, branch) => {
        assert.ok(!again.has(branch), branch);
        again.add(branch);
      },
      mergeIntoBranch: async (_gh, _c, _b, head) => ({ ok: true, sha: `m-${head}` }),
      dispatch: async () => {},
    },
  });
  second.enqueue({ workId: 'w1', repo: REPO, ref: `${REPO}#101`, pr: 101, head: 'aaa111', files: [] });
  second.enqueue({ workId: 'w2', repo: REPO, ref: `${REPO}#102`, pr: 102, head: 'bbb222', files: [] });
  await second.tick();
  assert.equal(again.size, 2);
});

test('w10758: B already contained in A (no merge commit): the run is matched on the branch tip', async () => {
  const { gr, st } = await startedPair({ bSha: 'bbb222' });
  st.runs = [greenRun('tipA')];
  await gr.tick();
  assert.equal(gr.status(`${REPO}#102`, 'bbb222'), 'ready');
});

test('w10758: when one of a green pair leaves unmerged, the other is rechecked alone', async () => {
  for (const leave of ['merge refused', 'wait ended'] as const) {
    const { gr, st } = await startedPair();
    st.runs = [greenRun('tipB')];
    await gr.tick();
    if (leave === 'merge refused') gr.noteFailedMerge(`${REPO}#101`, 'aaa111');
    else {
      st.gone.add('w1');
      await gr.tick();
    }
    const v = await gr.verifyReadyToMerge(`${REPO}#102`, 'bbb222');
    assert.equal(v.action, 'solo', leave);
    assert.equal(gr.status(`${REPO}#102`, 'bbb222'), 'solo', leave);
  }
});

test('w10758: a pair survives a portal restart: its run is read, not started again, and both merge on it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grouped-recheck-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'grouped-recheck.json');
  let mode: 'off' | 'on' = 'on';
  let runs: ActionsRun[] = [];
  const dispatched: string[] = [];
  const cancelled: number[] = [];
  const ignored: string[][] = [];
  const waiting = new Set(['w1', 'w2', 'w3']);
  const portal = () =>
    new GroupedRecheck({
      gh: () => noopGh,
      mode: () => mode,
      now: () => 1_000_000,
      log: () => {},
      file,
      hasIdleRunner: () => false,
      isStillWaiting: (id) => waiting.has(id),
      ops: {
        trunkTip: async () => 'main000',
        createBranch: async () => {},
        mergeIntoBranch: async (_gh, _c, _branch, head) => ({ ok: true, sha: `merged-${head}` }),
        deleteBranch: async () => true,
        dispatch: async (_gh, _c, _wf, ref) => void dispatched.push(ref),
        listRuns: async () => runs,
        cancelRun: async (_gh, _c, run) => {
          cancelled.push(run);
          return true;
        },
        postBatchFreshness: async (_gh, _c, _files, _baseMain, ignore) => {
          ignored.push([...ignore]);
          return { action: 'merge' };
        },
      },
    });
  const add = (gr: GroupedRecheck, n: number, head: string) =>
    gr.enqueue({ workId: `w${n}`, repo: REPO, ref: `${REPO}#10${n}`, pr: 100 + n, head, files: [] });

  const first = portal();
  add(first, 1, 'aaa111');
  add(first, 2, 'bbb222');
  add(first, 3, 'ccc333');
  await first.tick();
  assert.equal(dispatched.length, 1);

  const second = portal();
  assert.equal(second.status(`${REPO}#101`, 'aaa111'), 'running');
  assert.equal(second.status(`${REPO}#102`, 'bbb222'), 'running');
  assert.equal(second.status(`${REPO}#103`, 'ccc333'), 'pending');
  runs = [{ id: 7, status: 'completed', conclusion: 'success', head_sha: 'merged-bbb222', head_branch: dispatched[0] } as ActionsRun];
  await second.tick();
  assert.equal(dispatched.length, 1, 'the pair is not run twice');
  assert.equal((await second.verifyReadyToMerge(`${REPO}#101`, 'aaa111')).action, 'merge');
  waiting.delete('w1');
  second.noteMerged(`${REPO}#101`, 'aaa111', 'FEED01');

  const third = portal();
  await third.tick();
  assert.equal(third.status(`${REPO}#102`, 'bbb222'), 'ready');
  assert.equal((await third.verifyReadyToMerge(`${REPO}#102`, 'bbb222')).action, 'merge');
  assert.deepEqual(ignored.at(-1), ['feed01'], "the partner's merge is still left out of the freshness check");
  third.noteMerged(`${REPO}#102`, 'bbb222', 'FEED02');
  assert.equal(portal().activeBatches().length, 0);

  // Switched off while the portal was down: the resumed pair's run is cancelled and both go solo.
  waiting.add('w4').add('w5').delete('w3');
  runs = [];
  const fourth = portal();
  add(fourth, 4, 'ddd444');
  add(fourth, 5, 'eee555');
  await fourth.tick();
  runs = [{ id: 9, status: 'queued', head_sha: 'merged-eee555', head_branch: dispatched[1] } as ActionsRun];
  await fourth.tick();
  mode = 'off';
  const fifth = portal();
  await fifth.tick();
  assert.deepEqual(cancelled, [9]);
  assert.equal(fifth.status(`${REPO}#104`, 'ddd444'), 'solo');
});

test('w10758: a partner merged just before a restart that was not recorded sends the other one solo', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grouped-recheck-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'grouped-recheck.json');
  const member = (n: number, head: string) => ({ workId: `w${n}`, repo: REPO, ref: `${REPO}#10${n}`, pr: 100 + n, head, files: [], enqueuedAt: 1 });
  fs.writeFileSync(
    file,
    JSON.stringify({
      pending: [member(1, 'aaa111')],
      batches: [{ id: 'gr-1', repo: REPO, branch: 'ff-recheck/101-102-1-x', baseMain: 'main000', batchSha: 'b', members: [member(1, 'aaa111'), member(2, 'bbb222')], createdAt: 1, state: 'passed', mergedPartnerShas: [], leftUnmerged: [] }],
      soloFallback: [],
    }),
  );
  const gr = new GroupedRecheck({ gh: () => noopGh, mode: () => 'on', now: () => 1_000, log: () => {}, file, isStillWaiting: (id) => id === 'w2' });
  assert.equal(gr.status(`${REPO}#101`, 'aaa111'), 'ready', 'paired wins over the pending entry a crash left');
  await gr.tick();
  assert.equal((await gr.verifyReadyToMerge(`${REPO}#102`, 'bbb222')).action, 'solo');
});

test('w10758: a damaged state file starts with no pairs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grouped-recheck-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'grouped-recheck.json');
  fs.writeFileSync(file, '{"batches":[{"id"');
  const gr = new GroupedRecheck({ gh: () => noopGh, mode: () => 'on', log: () => {}, file });
  assert.equal(gr.activeBatches().length, 0);
});

test('w10758: a pair run GitHub started before the second merge is cancelled and asked for once more', async () => {
  let clock = 1_000_000;
  let runs: any[] = [];
  const cancelled: number[] = [];
  const dispatched: string[] = [];
  const gr = new GroupedRecheck({
    gh: () => async () => ({ code: 0, stdout: '', stderr: '' }),
    mode: () => 'on',
    now: () => clock,
    ops: {
      trunkTip: async () => 'main',
      createBranch: async () => {},
      mergeIntoBranch: async (_gh, _c, _b, head) => ({ ok: true, sha: `m-${head}` }),
      deleteBranch: async () => true,
      dispatch: async (_gh, _c, _wf, ref) => void dispatched.push(ref),
      listRuns: async () => runs,
      cancelRun: async (_gh, _c, id) => {
        cancelled.push(id);
        return true;
      },
    },
  });
  gr.enqueue({ workId: 'w1', repo: REPO, ref: `${REPO}#701`, pr: 701, head: 'h701', files: [] });
  gr.enqueue({ workId: 'w2', repo: REPO, ref: `${REPO}#702`, pr: 702, head: 'h702', files: [] });
  await gr.tick();
  assert.equal(dispatched.length, 1);

  const head_branch = dispatched[0];
  runs = [{ id: 1, head_branch, head_sha: 'm-h701', status: 'queued', conclusion: null }];
  clock += 60_000;
  await gr.tick();
  assert.deepEqual(cancelled, [1]);
  assert.deepEqual(dispatched, [head_branch, head_branch]);

  runs = [{ id: 1, head_branch, head_sha: 'm-h701', status: 'completed', conclusion: 'success' }, { id: 2, head_branch, head_sha: 'm-h702', status: 'completed', conclusion: 'success' }];
  clock += 60_000;
  await gr.tick();
  assert.deepEqual(cancelled, [1]);
  assert.equal(dispatched.length, 2);
  assert.equal(gr.status(`${REPO}#701`, 'h701'), 'ready');
  assert.equal(gr.status(`${REPO}#702`, 'h702'), 'ready');
});
