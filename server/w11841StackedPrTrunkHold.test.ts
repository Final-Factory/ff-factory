// w11841: stacked PRs (non-trunk base branch, base === another PR's head, shared unmerged non-trunk commits, or shared
// worker/session) must count as one failing source rather than 2 independent PRs failing on main, while two genuinely
// independent PRs targeting main with the same error still trigger a trunk-red hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectBreak,
  detectTestBreak,
  independentSourceCount,
  type BuildFailure,
  type TestFailure,
} from './trunkHold.ts';
import { TrunkWatch } from './trunkWatch.ts';
import { REPO_CI, type ActionsRun } from './repoCi.ts';
import { setup } from './orchestratorsTestKit.ts';
import type { Runner } from './githubTokens.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';

const ffu = REPO_CI.find((c) => c.repo === 'Final-Factory/ffu')!;
const MIN = 60_000;
const T0 = Date.parse('2026-12-29T07:00:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();

const BUILD_STEP = "the test build, clippy inside it; beside it the pull request's row numbers and row docs (w3640, w3844)";
const INCIDENT_FILE = 'crates/ffu-sim/tests/it/zone_ship_copy.rs';
const INCIDENT_KEY = `${INCIDENT_FILE}:368:55 very complex type used. Consider factoring parts into 'type' definitions`;
const INCIDENT_LOG = [
  '2026-12-29T07:05:00.0Z HEAD is now at 111111111 Merge 6ff72a30ab into aaaa00001111',
  "2026-12-29T07:09:10.0Z error: very complex type used. Consider factoring parts into 'type' definitions",
  `2026-12-29T07:09:10.1Z     --> ${INCIDENT_FILE}:368:55`,
].join('\n');
const OTHER_FILE = 'crates/ffu-client/src/sound.rs';
const OTHER_LOG = [
  '2026-12-29T07:05:00.0Z HEAD is now at 222222222 Merge 9999999999 into aaaa00001111',
  '2026-12-29T07:09:10.0Z error[E0061]: this method takes 7 arguments but 6 arguments were supplied',
  `2026-12-29T07:09:10.1Z     --> ${OTHER_FILE}:1085:17`,
].join('\n');

const bfail = (run: number, branch: string, ms: number, extra: Partial<BuildFailure> = {}): BuildFailure => ({
  run,
  branch,
  at: at(ms),
  key: INCIDENT_KEY,
  file: INCIDENT_FILE,
  error: "error: very complex type used. Consider factoring parts into 'type' definitions",
  base: 'aaaa00001111',
  ...extra,
});

const tfail = (run: number, branch: string, ms: number, extra: Partial<TestFailure> = {}): TestFailure => ({
  run,
  branch,
  at: at(ms),
  test: 'ffu-sim/it::zone_ship_copy::land_command_zone_starts_with_creating_ships_copy',
  error: 'assertion failed',
  base: 'aaaa00001111',
  ...extra,
});

test('w11841 pure: stacked PRs are deduplicated across base branch, shared unmerged commits, and worker sessions', () => {
  const now = T0 + 20 * MIN;

  // 1. Explicit stack: PR B targets PR A's head branch.
  const explicitStack = [
    bfail(1, 'w100229-zone-ship-copies', 0, { pr: 4010, baseRef: 'main', head: 'aaaa111111' }),
    bfail(2, 'w100231-zone-ship-blocked', 5 * MIN, { pr: 4009, baseRef: 'w100229-zone-ship-copies', head: 'bbbb222222' }),
  ];
  assert.equal(independentSourceCount(explicitStack, 'main'), 1);
  assert.equal(independentSourceCount(explicitStack), 1, 'even without trunk specified, baseRef === other.branch unions them');
  assert.equal(detectBreak(explicitStack, { now, trunk: 'main' }), undefined);

  // 2. Non-default base branch alongside 1 PR targeting main: only 1 PR targets main -> no hold.
  const nonDefaultBase = [
    bfail(1, 'feat-a', 0, { baseRef: 'main', commits: ['c1111111'] }),
    bfail(2, 'feat-b', 5 * MIN, { baseRef: 'release-0.9', commits: ['c2222222'] }),
  ];
  assert.equal(independentSourceCount(nonDefaultBase, 'main'), 1);
  assert.equal(detectBreak(nonDefaultBase, { now, trunk: 'main' }), undefined);

  // 3. Implicit stack (exact #4009 + #4010 incident): both target main, share unmerged commit 292735517f.
  const sharedCommitStack = [
    bfail(1, 'w100229-zone-ship-copies', 0, {
      pr: 4010,
      baseRef: 'main',
      head: '76cb92815cb79eb859c1a7563de7002fe69f8469',
      commits: ['292735517f67eb70e866de03577d4454a3b32057', '76cb92815cb79eb859c1a7563de7002fe69f8469'],
    }),
    bfail(2, 'w100231-zone-ship-blocked', 5 * MIN, {
      pr: 4009,
      baseRef: 'main',
      head: '787accd67ac819b095c1c48a5d1ec874b9df1b55',
      commits: [
        '292735517f67eb70e866de03577d4454a3b32057',
        '76cb92815cb79eb859c1a7563de7002fe69f8469',
        '787accd67ac819b095c1c48a5d1ec874b9df1b55',
      ],
    }),
  ];
  assert.equal(independentSourceCount(sharedCommitStack, 'main'), 1);
  assert.equal(detectBreak(sharedCommitStack, { now, trunk: 'main' }), undefined);

  // 4. Same worker session (e.g., cherry-picked commits with different SHAs): still 1 source.
  const sameWorker = [
    bfail(1, 'branch-a', 0, { baseRef: 'main', head: '1111111aaa', commits: ['1111111aaa'], sessions: ['worker-1'] }),
    bfail(2, 'branch-b', 5 * MIN, { baseRef: 'main', head: '2222222bbb', commits: ['2222222bbb'], sessions: ['worker-1'] }),
  ];
  assert.equal(independentSourceCount(sameWorker, 'main'), 1);
  assert.equal(detectBreak(sameWorker, { now, trunk: 'main' }), undefined);

  // 5. 3-PR transitive chain A -> B -> C counts as 1 source (for both build and test breaks).
  const chainBuild = [
    bfail(1, 'stack-1', 0, { baseRef: 'main', commits: ['c1111111'] }),
    bfail(2, 'stack-2', 2 * MIN, { baseRef: 'main', commits: ['c1111111', 'c2222222'] }),
    bfail(3, 'stack-3', 4 * MIN, { baseRef: 'main', commits: ['c2222222', 'c3333333'] }),
  ];
  assert.equal(independentSourceCount(chainBuild, 'main'), 1);
  assert.equal(detectBreak(chainBuild, { now, trunk: 'main' }), undefined);

  const chainTest = [
    tfail(1, 'stack-1', 0, { baseRef: 'main', commits: ['c1111111'] }),
    tfail(2, 'stack-2', 2 * MIN, { baseRef: 'main', commits: ['c1111111', 'c2222222'] }),
    tfail(3, 'stack-3', 4 * MIN, { baseRef: 'main', commits: ['c2222222', 'c3333333'] }),
  ];
  assert.equal(detectTestBreak(chainTest, { now, trunk: 'main' }), undefined);

  // 6. Two genuinely independent PRs targeting main STILL trigger the hold.
  const independent = [
    bfail(1, 'w100300-unrelated-a', 0, {
      pr: 4020,
      baseRef: 'main',
      head: 'aaaa11111111',
      commits: ['aaaa11111111'],
      sessions: ['worker-a'],
    }),
    bfail(2, 'w100301-unrelated-b', 5 * MIN, {
      pr: 4021,
      baseRef: 'main',
      head: 'bbbb22222222',
      commits: ['bbbb22222222'],
      sessions: ['worker-b'],
    }),
  ];
  assert.equal(independentSourceCount(independent, 'main'), 2);
  const brk = detectBreak(independent, { now, trunk: 'main' });
  assert.ok(brk, 'two genuinely independent PRs targeting main must trigger a break');
  assert.equal(brk.file, INCIDENT_FILE);
  assert.deepEqual(brk.branches, ['w100300-unrelated-a', 'w100301-unrelated-b']);

  // 7. Stacked pair + 1 genuinely independent PR = 2 independent sources -> triggers hold.
  const stackPlusIndependent = [...sharedCommitStack, independent[0]];
  assert.equal(independentSourceCount(stackPlusIndependent, 'main'), 2);
  assert.ok(detectBreak(stackPlusIndependent, { now, trunk: 'main' }));

  // 8. Three genuinely independent PRs targeting main STILL trigger a test break.
  const independentTests = [
    tfail(1, 'b1', 0, { baseRef: 'main', commits: ['1111111a'], sessions: ['s1'] }),
    tfail(2, 'b2', 2 * MIN, { baseRef: 'main', commits: ['2222222b'], sessions: ['s2'] }),
    tfail(3, 'b3', 4 * MIN, { baseRef: 'main', commits: ['3333333c'], sessions: ['s3'] }),
  ];
  assert.ok(detectTestBreak(independentTests, { now, trunk: 'main' }));
});

interface FakePr {
  branch: string;
  base: string;
  head: string;
  commits: string[];
}

function makeHarness(t: { after: (fn: () => void | Promise<void>) => void }) {
  const { store, o: orch } = setup(t);
  let now = T0 + 10 * MIN;
  (orch as unknown as { now: () => Date }).now = () => new Date(now);
  const runs: ActionsRun[] = [];
  const logs = new Map<number, string>();
  const prs = new Map<number, FakePr>();
  const cancelled: number[] = [];
  const watchLogs: string[] = [];

  const gh: Runner = async (_cmd, args) => {
    const ok = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
    const no = { code: 1, stdout: '', stderr: `HTTP 404 ${args.join(' ')}` };
    const url = args.find((a) => a.startsWith('repos/')) ?? '';
    let m: RegExpExecArray | null;
    if (args[0] === 'pr' && args[1] === 'view') {
      const n = Number(args[2]);
      const p = prs.get(n);
      return ok({ files: [{ path: 'README.md' }], labels: [], title: `PR ${n}`, headRefOid: p?.head ?? 'x', headRefName: p?.branch ?? `b${n}` });
    }
    if ((m = /\/actions\/runs\/(\d+)\/cancel$/.exec(url))) {
      cancelled.push(Number(m[1]));
      return ok({});
    }
    if ((m = /\/actions\/workflows\/([^/]+)\/runs\?(.*)$/.exec(url))) {
      const q = new URLSearchParams(m[2]);
      return ok({
        workflow_runs: runs.filter(
          (r) =>
            r.path?.endsWith(`/${m![1]}`) &&
            (!q.get('status') || (q.get('status') === 'failure' ? r.conclusion === 'failure' : r.status === q.get('status'))),
        ),
      });
    }
    if ((m = /\/actions\/runs\?status=(\w+)/.exec(url))) {
      return ok({ workflow_runs: runs.filter((r) => r.status === m![1]) });
    }
    if ((m = /\/actions\/runs\/(\d+)\/jobs/.exec(url))) {
      const id = Number(m[1]);
      return ok({
        jobs: [{ id: id * 10, name: 'gate', status: 'completed', conclusion: 'failure', steps: [{ name: BUILD_STEP, conclusion: 'failure' }] }],
      });
    }
    if ((m = /\/actions\/jobs\/(\d+)\/logs$/.exec(url))) {
      return { code: 0, stdout: logs.get(Number(m[1]) / 10) ?? '', stderr: '' };
    }
    if ((m = /\/pulls\/(\d+)$/.exec(url))) {
      const p = prs.get(Number(m[1]));
      return p ? ok({ state: 'open', merged: false, head: { sha: p.head, ref: p.branch }, base: { ref: p.base } }) : no;
    }
    if ((m = /\/compare\/main\.\.\.([0-9a-f]+)$/.exec(url))) {
      const p = [...prs.values()].find((x) => x.head === m![1]);
      return p ? ok({ commits: p.commits.map((sha) => ({ sha })), files: [] }) : ok({ commits: [], files: [] });
    }
    if (/\/commits\/main$/.test(url)) return ok({ sha: 'aaaa00001111' });
    if (/\/commits\?.*path=/.test(url)) return ok(null);
    if (/\/commits\?/.test(url)) return ok([]);
    if (/\/compare\//.test(url)) return ok({ files: [] });
    return no;
  };

  const watch = new TrunkWatch({
    ledger: orch,
    gh: () => gh,
    now: () => now,
    repos: [ffu],
    log: (l) => watchLogs.push(l),
  });

  const addFailedRun = (id: number, pr: number, p: FakePr, ms: number, log = INCIDENT_LOG) => {
    prs.set(pr, p);
    runs.push({
      id,
      event: 'pull_request',
      path: '.github/workflows/ci.yml',
      status: 'completed',
      conclusion: 'failure',
      head_branch: p.branch,
      head_sha: p.head,
      created_at: at(ms),
      pull_requests: [{ number: pr }],
    });
    logs.set(id, log);
  };

  const addQueuedRun = (id: number, pr: number, ms: number) => {
    runs.push({
      id,
      event: 'pull_request',
      path: '.github/workflows/ci.yml',
      status: 'queued',
      head_branch: `b${pr}`,
      head_sha: `head${pr}`,
      created_at: at(ms),
      pull_requests: [{ number: pr }],
    });
  };

  const addWorkWithPr = (id: string, sid: string, pr: number) => {
    if (!store.sessions.has(sid)) {
      store.putSession({
        id: sid,
        kind: 'worker',
        title: `worker ${sid}`,
        status: 'running',
        permissionMode: 'default',
        createdAt: at(-30 * MIN),
        lastActivityAt: at(0),
        turns: 2,
        costUsd: 0,
        pendingPermissions: [],
        machineId: 'lothdesktop',
      } as unknown as SessionInfo);
    }
    store.putWork({
      id,
      title: id,
      brief: '',
      repo: ffu.repo,
      priority: 'normal',
      keys: [],
      requestedBy: { userId: 'lothsahn', displayName: 'lothsahn' },
      requesters: [],
      humanAsked: true,
      status: 'blocked',
      createdAt: at(-20 * MIN),
      updatedAt: at(0),
      sessionIds: [sid],
      overlaps: [],
      asks: 0,
      log: [],
      prs: [{ repo: ffu.repo, number: pr, url: `https://github.com/${ffu.repo}/pull/${pr}`, state: 'open' }],
    } as unknown as WorkItem);
  };

  const holds = () => orch.allCiHolds().map(({ h }) => h).filter((h) => h.kind === 'trunk-red' && !h.cleared);
  return { store, orch, watch, addFailedRun, addQueuedRun, addWorkWithPr, holds, cancelled, watchLogs };
}

test('w11841 watch replay (2026-12-29 07:10Z): stacked PRs #4009 and #4010 sharing unmerged commit do NOT trigger trunk-red hold', async (t) => {
  const h = makeHarness(t);
  const shared = '292735517f67eb70e866de03577d4454a3b32057';
  h.addFailedRun(1001, 4010, { branch: 'w100229-zone-ship-copies', base: 'main', head: '76cb92815cb7', commits: [shared, '76cb92815cb7'] }, 2 * MIN);
  h.addFailedRun(1002, 4009, { branch: 'w100231-zone-ship-blocked', base: 'main', head: '787accd67ac8', commits: [shared, '76cb92815cb7', '787accd67ac8'] }, 4 * MIN);
  h.addWorkWithPr('w100229', 'worker-stack', 4010);
  h.addWorkWithPr('w100231', 'worker-stack', 4009);
  h.addQueuedRun(2001, 3999, 6 * MIN);
  h.addQueuedRun(2002, 4007, 7 * MIN);

  await h.watch.look(ffu);

  assert.equal(h.holds().length, 0, 'stacked PRs must not open a trunk-red hold');
  assert.deepEqual(h.cancelled, [], 'unrelated PR CI runs (#3999, #4007) must not be cancelled');
  assert.equal([...h.store.work.values()].filter((w) => w.priority === 'frantic').length, 0, 'no frantic fix request filed');
  assert.ok(h.watchLogs.some((l) => /ignoring stacked\/same-worker build failures/.test(l)), 'logs why stacked PRs were ignored');
});

test('w11841 watch: stacked PRs sharing only an unmerged commit, only a worker session, or explicit base branch do NOT trigger a hold', async (t) => {
  // (a) Shared unmerged commit only (no ledger sessions).
  {
    const h = makeHarness(t);
    h.addFailedRun(1, 4010, { branch: 'b-4010', base: 'main', head: '1111aaaa', commits: ['cccc9999', '1111aaaa'] }, 1 * MIN);
    h.addFailedRun(2, 4009, { branch: 'b-4009', base: 'main', head: '2222bbbb', commits: ['cccc9999', '2222bbbb'] }, 3 * MIN);
    await h.watch.look(ffu);
    assert.equal(h.holds().length, 0, 'shared unmerged commit alone prevents hold');
  }
  // (b) Shared worker session only (distinct cherry-picked commits).
  {
    const h = makeHarness(t);
    h.addFailedRun(1, 4010, { branch: 'b-4010', base: 'main', head: '1111aaaa', commits: ['1111aaaa'] }, 1 * MIN);
    h.addFailedRun(2, 4009, { branch: 'b-4009', base: 'main', head: '2222bbbb', commits: ['2222bbbb'] }, 3 * MIN);
    h.addWorkWithPr('w100229', 'same-worker', 4010);
    h.addWorkWithPr('w100231', 'same-worker', 4009);
    await h.watch.look(ffu);
    assert.equal(h.holds().length, 0, 'same worker session alone prevents hold');
  }
  // (c) Explicit stacked base branch (#4009 targets #4010's branch).
  {
    const h = makeHarness(t);
    h.addFailedRun(1, 4010, { branch: 'w100229-zone-ship-copies', base: 'main', head: '1111aaaa', commits: ['1111aaaa'] }, 1 * MIN);
    h.addFailedRun(2, 4009, { branch: 'w100231-zone-ship-blocked', base: 'w100229-zone-ship-copies', head: '2222bbbb', commits: ['2222bbbb'] }, 3 * MIN);
    await h.watch.look(ffu);
    assert.equal(h.holds().length, 0, 'PR targeting another PR branch does not count as a second PR on main');
  }
});

test('w11841 watch: two genuinely independent PRs targeting main STILL trigger trunk-red hold, even beside a stacked-PR error', async (t) => {
  const h = makeHarness(t);
  // Newer stacked-PR error that must be ignored and must not hide the real break below it.
  h.addFailedRun(101, 4010, { branch: 'w100229-zone-ship-copies', base: 'main', head: '76cb9281', commits: ['29273551', '76cb9281'] }, 7 * MIN, INCIDENT_LOG);
  h.addFailedRun(102, 4009, { branch: 'w100231-zone-ship-blocked', base: 'main', head: '787accd6', commits: ['29273551', '787accd6'] }, 8 * MIN, INCIDENT_LOG);
  h.addWorkWithPr('w100229', 'worker-stack', 4010);
  h.addWorkWithPr('w100231', 'worker-stack', 4009);

  // Two genuinely independent PRs targeting main failing on OTHER_FILE.
  h.addFailedRun(201, 4020, { branch: 'w100400-ind-a', base: 'main', head: 'aaaa1111', commits: ['aaaa1111'] }, 2 * MIN, OTHER_LOG);
  h.addFailedRun(202, 4021, { branch: 'w100401-ind-b', base: 'main', head: 'bbbb2222', commits: ['bbbb2222'] }, 4 * MIN, OTHER_LOG);
  h.addWorkWithPr('w100400', 'worker-a', 4020);
  h.addWorkWithPr('w100401', 'worker-b', 4021);
  h.addQueuedRun(301, 4030, 5 * MIN);
  h.addQueuedRun(302, 4031, 6 * MIN);

  await h.watch.look(ffu);

  const live = h.holds();
  assert.equal(live.length, 1, 'two genuinely independent PRs targeting main must trigger a trunk-red hold');
  assert.equal(live[0].trunk?.file, OTHER_FILE, 'holds on the real trunk break, not the stacked-PR error');
  assert.deepEqual(live[0].trunk?.branches, ['w100400-ind-a', 'w100401-ind-b']);
  assert.equal(h.cancelled.length, 1, 'cancels unrelated queued run (sparing one as probe)');
});
