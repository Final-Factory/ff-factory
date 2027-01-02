// w11447: replay tests for trunk-red CI holds when a broken test's fix is already on main/master.
// Covers:
//   1. ffu-trunk-6 (2026-12-25 15:27Z): ffu#3666 (b25b3729bc) merged at 15:18:35Z with branch commit f2a8c358cd (14:33:10Z).
//      Must NOT set a hold, and if a hold was already set it must auto-clear at once without cancelling PR runs.
//   2. ffu-trunk-5 (2026-12-25 00:38Z): real break on main; MUST hold at 00:38Z, and must auto-clear immediately when
//      fix PR #3532 (eb8340eee6, branch commit 1c69677edf at 00:23:38Z) merges at 01:01:44Z.
//   3. Real breaks (with unrelated [fixes-trunk] commits) MUST still hold on both Final-Factory/ffu and Final-Factory/FinalFactory.
//   4. Same skip and auto-clear behaviour on Final-Factory/FinalFactory (master), including [fixes-trunk] fixes touching a
//      production file and git-ancestry checks when run bases are known.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TrunkWatch } from './trunkWatch.ts';
import { REPO_CI, type ActionsRun, type RepoCi } from './repoCi.ts';
import { recentPrGateTestFailures, recentTestPasses, TestHistory } from './testHistory.ts';
import { setup } from './orchestratorsTestKit.ts';
import type { CiHold } from '../shared/types.ts';

const ffu = REPO_CI.find((c) => c.repo === 'Final-Factory/ffu')!;
const ff1 = REPO_CI.find((c) => c.repo === 'Final-Factory/FinalFactory')!;
const MIN = 60_000;
const ms = (iso: string) => Date.parse(iso);

const DOUBLED_WORD_TEST = 'ffu-ui/ffu_ui::locale::names_tests::no_english_text_has_a_reported_misspelling_or_a_doubled_word';
const DOUBLED_WORD_MSG_WIN = `thread 'locale::names_tests::no_english_text_has_a_reported_misspelling_or_a_doubled_word' (54248) panicked at crates\\ffu-ui\\src\\locale.rs:7258:17: "or" is said twice in "The station leaves a stop once AND or OR"`;
const DOUBLED_WORD_MSG_LIN = `thread 'locale::names_tests::no_english_text_has_a_reported_misspelling_or_a_doubled_word' (31405) panicked at crates/ffu-ui/src/locale.rs:7258:17: "or" is said twice in "The station leaves a stop once AND or OR"`;

const GUARDIAN_TEST = 'ffu-client/ui_drive::flying_up_to_the_first_guardian_field_plays_the_guardian_cinematic';
const GUARDIAN_MSG = `thread 'ui_drive::flying_up_to_the_first_guardian_field_plays_the_guardian_cinematic' (3835) panicked at crates/ffu-client/tests/it/ui_drive.rs:412:9: expected guardian cinematic`;

const FF1_TEST = 'FinalFactory.Tests.BeltTests.MovesItsItemsForward';
const FF1_MSG = 'Assets/Tests/EditMode/BeltTests.cs(88,13): Expected 3 items, got 2';

interface Rec {
  run: number;
  pr?: number;
  branch: string;
  created: string;
  finished: string;
  ok: boolean;
  source?: 'pr-gate' | 'master-batch';
  message?: string;
  base?: string;
  sha?: string;
  mode?: string;
}

interface MergedPr {
  number: number;
  branch: string;
  /** The PR's branch commit sha & committer date (what GitHub's `commits?path=...` actually returns!). */
  branchSha: string;
  branchDate: string;
  /** The merge commit on trunk & when it merged. */
  mergeSha: string;
  mergedAt: string;
  title: string;
  files: string[];
  patch?: string;
}

function replayEnv(
  t: { after: (fn: () => void | Promise<void>) => void },
  c: RepoCi,
  o: {
    start: string;
    test: string;
    recs: Rec[];
    mergedPrs?: MergedPr[];
    liveRuns?: ActionsRun[];
    /** Pairs of `${ancestor}...${descendant}` where descendant contains ancestor. */
    contains?: string[];
    tipBeforeMerges?: string;
  },
) {
  const { o: orch } = setup(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11447-'));
  const th = new TestHistory({ dataDir: dir });
  t.after(async () => {
    await th.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  let now = ms(o.start);
  (orch as unknown as { now: () => Date }).now = () => new Date(now);
  const mergedPrs = o.mergedPrs ?? [];
  const live = o.liveRuns ?? [];
  const cancelled: number[] = [];
  const log: string[] = [];
  const added = new Set<number>();

  const landed = () => mergedPrs.filter((p) => ms(p.mergedAt) <= now).sort((a, b) => ms(b.mergedAt) - ms(a.mergedAt));
  const runOfRec = (r: Rec): ActionsRun =>
    ({
      id: r.run,
      path: `.github/workflows/${c.gateWorkflow}`,
      event: r.source === 'master-batch' ? 'workflow_dispatch' : 'pull_request',
      status: ms(r.finished) <= now ? 'completed' : 'in_progress',
      conclusion: ms(r.finished) <= now ? (r.ok ? 'success' : 'failure') : null,
      head_branch: r.branch,
      head_sha: r.sha ?? `head${r.run}`,
      created_at: r.created,
      pull_requests: r.pr ? [{ number: r.pr }] : [],
    }) as ActionsRun;

  const runs = () => [...o.recs.filter((r) => ms(r.created) <= now).map(runOfRec), ...live];

  const gh = async (_cmd: string, args: string[]) => {
    const ok = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
    const no = { code: 1, stdout: '', stderr: `HTTP 404 ${args.join(' ')}` };
    const url = args.find((a) => a.startsWith('repos/')) ?? '';
    let m: RegExpExecArray | null;

    if (args[0] === 'pr') {
      const n = Number(args[2]);
      const p = mergedPrs.find((x) => x.number === n);
      return ok({
        files: (p?.files ?? ['README.md']).map((f) => ({ path: f })),
        labels: [],
        title: p?.title ?? 'unrelated',
        headRefOid: p?.branchSha ?? 'h',
        headRefName: p?.branch ?? 'b',
      });
    }
    if ((m = /\/actions\/runs\/(\d+)\/cancel$/.exec(url))) {
      cancelled.push(Number(m[1]));
      return ok({});
    }
    if ((m = /\/actions\/runs\/(\d+)$/.exec(url))) {
      const r = runs().find((x) => x.id === Number(m![1]));
      return r ? ok(r) : no;
    }
    if (/\/actions\/runs\?status=/.test(url)) {
      return ok({ workflow_runs: runs().filter((r) => url.includes(`status=${r.status}`)) });
    }
    if (/\/actions\/workflows\/[^/]+\/runs\?/.test(url)) {
      return ok({ workflow_runs: [] });
    }
    if ((m = /\/pulls\/(\d+)\/files/.exec(url))) {
      const p = mergedPrs.find((x) => x.number === Number(m![1]));
      return ok((p?.files ?? []).map((f) => ({ filename: f, patch: p?.patch ?? '' })));
    }
    if ((m = /\/pulls\/(\d+)$/.exec(url))) {
      const p = mergedPrs.find((x) => x.number === Number(m![1]));
      if (!p) return no;
      const isMerged = ms(p.mergedAt) <= now;
      return ok({
        state: isMerged ? 'closed' : 'open',
        merged: isMerged,
        merged_at: isMerged ? p.mergedAt : null,
        merge_commit_sha: isMerged ? p.mergeSha : null,
        draft: false,
        mergeable: isMerged ? null : true,
        head: { sha: p.branchSha, ref: p.branch },
        base: { ref: c.trunk },
      });
    }
    // Realistic GitHub commits?path=...: returns the branch commit sha & branch committer date!
    if (/\/commits\?.*path=/.test(url)) {
      const file = new URLSearchParams(url.split('?')[1]).get('path')!;
      const p = landed().find((x) => x.files.includes(file));
      return ok(p ? { sha: p.branchSha, date: p.branchDate } : null);
    }
    // Realistic GitHub commits/{sha}/pulls: maps a branch commit to its merged PR on trunk.
    if ((m = /\/commits\/([0-9a-f]+)\/pulls$/i.exec(url))) {
      const sha = m[1];
      const hits = landed()
        .filter((p) => p.branchSha === sha || p.mergeSha === sha)
        .map((p) => ({ number: p.number, merged_at: p.mergedAt, merge_commit_sha: p.mergeSha, base: { ref: c.trunk } }));
      return ok(hits);
    }
    // First-parent commits on trunk.
    if (/\/commits\?/.test(url)) {
      const baseSha = o.tipBeforeMerges ?? '0000000000';
      return ok([
        ...landed().map((p, i, a) => ({
          sha: p.mergeSha,
          parents: [{ sha: a[i + 1]?.mergeSha ?? baseSha }],
          commit: {
            committer: { date: p.mergedAt },
            message: `Merge pull request #${p.number} from Final-Factory/${p.branch}\n\n${p.title}`,
          },
        })),
        { sha: baseSha, parents: [], commit: { committer: { date: '2026-12-24T00:00:00Z' }, message: 'base' } },
      ]);
    }
    if (url.endsWith(`/commits/${c.trunk}`)) {
      return ok({ sha: landed()[0]?.mergeSha ?? o.tipBeforeMerges ?? '0000000000' });
    }
    if ((m = /\/commits\/([0-9a-f]+)$/i.exec(url))) {
      const sha = m[1];
      const p = landed().find((x) => x.mergeSha === sha || x.branchSha === sha);
      return ok({ files: (p?.files ?? []).map((f) => ({ filename: f, patch: p?.patch ?? '' })) });
    }
    if ((m = /\/compare\/([^/]+)\.\.\.([^/]+)$/.exec(url))) {
      const pair = `${m[1]}...${m[2]}`;
      if (m[1] === m[2]) return ok({ status: 'identical', behind_by: 0, files: [] });
      if (o.contains?.includes(pair)) return ok({ status: 'ahead', behind_by: 0, files: [] });
      return ok({ status: 'diverged', behind_by: 1, files: [] });
    }
    return no;
  };

  const ever = '2026-12-01T00:00:00Z';
  const watch = new TrunkWatch({
    ledger: orch,
    gh: () => gh as never,
    now: () => now,
    repos: [c],
    log: (l) => log.push(l),
    testFailures: (repo) => recentPrGateTestFailures(th, repo, ever),
    testPasses: (repo, name) => recentTestPasses(th, repo, name, ever),
  });

  const ingest = () => {
    for (const r of o.recs) {
      if (added.has(r.run) || ms(r.finished) > now) continue;
      added.add(r.run);
      th.addRun(
        {
          source: r.source ?? 'pr-gate',
          key: `gh:${r.run}:a`,
          repo: c.repo,
          ciRun: r.run,
          ...(r.pr ? { pr: r.pr } : {}),
          branch: r.branch,
          sha: r.sha ?? `head${r.run}`,
          ...(r.base ? { base: r.base } : {}),
          started: r.created,
          finished: r.finished,
          ...(r.mode ? { mode: r.mode } : {}),
        },
        [{ name: o.test, outcome: r.ok ? 'pass' : 'fail', ms: 500, ...(r.ok ? {} : { message: r.message ?? 'failed' }) }],
      );
    }
  };

  const lookAt = async (atIso: string) => {
    now = ms(atIso);
    ingest();
    await watch.look(c);
  };

  const until = async (endIso: string) => {
    for (; now <= ms(endIso); now += 2 * MIN) {
      ingest();
      await watch.look(c);
    }
  };

  const holds = () => orch.allCiHolds().map(({ h }) => h).filter((h) => h.kind === 'trunk-red');
  const holding = () => holds().filter((h) => !h.cleared);
  return { orch, watch, holds, holding, lookAt, until, cancelled, log };
}

test('w11447 replay ffu-trunk-6: ffu#3666 already merged into main at 15:18:35Z (branch commit 14:33:10Z) must not hold', async (t) => {
  // Real recorded PR gate failures from 2026-12-25: all 5 runs were created BEFORE ffu#3666 merged at 15:18:35Z,
  // but AFTER its branch commit f2a8c358cd (14:33:10Z).
  const recs: Rec[] = [
    { run: 51802148373, pr: 3573, branch: 'w10799-pick-owns-drag', created: '2026-12-25T14:48:04Z', finished: '2026-12-25T15:05:13Z', ok: false, mode: 'gate-Windows', message: DOUBLED_WORD_MSG_WIN },
    { run: 51803794115, pr: 3497, branch: 'w10761-slider-last-value', created: '2026-12-25T15:01:38Z', finished: '2026-12-25T15:14:00Z', ok: false, mode: 'gate-Windows', message: DOUBLED_WORD_MSG_WIN },
    { run: 51803820149, pr: 3364, branch: 'w10460-coverage-gaps', created: '2026-12-25T15:01:51Z', finished: '2026-12-25T15:27:08Z', ok: false, mode: 'gate-Linux', message: DOUBLED_WORD_MSG_LIN },
    { run: 51803918779, pr: 3319, branch: 'w10766-window-sounds', created: '2026-12-25T15:02:39Z', finished: '2026-12-25T15:26:25Z', ok: false, mode: 'gate-Windows', message: DOUBLED_WORD_MSG_WIN },
    { run: 51805113567, pr: 3218, branch: 'w10587-join-card', created: '2026-12-25T15:12:01Z', finished: '2026-12-25T15:34:05Z', ok: false, mode: 'gate-Windows', message: DOUBLED_WORD_MSG_WIN },
  ];
  const fix3666: MergedPr = {
    number: 3666,
    branch: 'w11426-doubled-word-test',
    branchSha: 'f2a8c358cd99daa578030e2d43cd338bb36da039',
    branchDate: '2026-12-25T14:33:10Z',
    mergeSha: 'b25b3729bc4551c394cbaa2bfa8cfeaeee19dae4',
    mergedAt: '2026-12-25T15:18:35Z',
    title: '[fixes-trunk] Doubled-word text test: "AND or OR" is not a doubled word (w11426)',
    files: ['crates/ffu-ui/src/locale.rs'],
    // Real diff of b25b3729bc does NOT contain the test's function name.
    patch: '+if let Some(word) = doubled_word(text) {\n+    panic!("{word:?} is said twice in {text:?}");\n+}',
  };
  const inFlight: ActionsRun[] = [
    { id: 51805583868, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'in_progress', head_branch: 'w10661-shield-film-up', created_at: '2026-12-25T15:15:40Z', pull_requests: [{ number: 3404 }] },
    { id: 51805929530, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'queued', head_branch: 'w10761-slider-last-value', created_at: '2026-12-25T15:18:28Z', pull_requests: [{ number: 3497 }] },
  ];

  const env = replayEnv(t, ffu, {
    start: '2026-12-25T15:19:00Z',
    test: DOUBLED_WORD_TEST,
    recs,
    mergedPrs: [fix3666],
    liveRuns: inFlight,
    tipBeforeMerges: 'cc7e7a7e05',
  });
  await env.until('2026-12-25T15:38:00Z');
  assert.equal(env.holds().length, 0, 'ffu-trunk-6 must never be set when ffu#3666 is already on main');
  assert.equal(env.cancelled.length, 0, 'no PR runs may be cancelled');
});

test('w11447 auto-clear: an already-set ffu-trunk-6 hold clears at once against main tip with zero cancellations', async (t) => {
  const fix3666: MergedPr = {
    number: 3666,
    branch: 'w11426-doubled-word-test',
    branchSha: 'f2a8c358cd99daa578030e2d43cd338bb36da039',
    branchDate: '2026-12-25T14:33:10Z',
    mergeSha: 'b25b3729bc4551c394cbaa2bfa8cfeaeee19dae4',
    mergedAt: '2026-12-25T15:18:35Z',
    title: '[fixes-trunk] Doubled-word text test: "AND or OR" is not a doubled word (w11426)',
    files: ['crates/ffu-ui/src/locale.rs'],
    patch: '+if let Some(word) = doubled_word(text) {}',
  };
  const inFlight: ActionsRun[] = [
    { id: 51807489734, path: '.github/workflows/ci.yml', event: 'pull_request', status: 'in_progress', head_branch: 'w10422-inserter-routes-outlines', created_at: '2026-12-25T15:31:02Z', pull_requests: [{ number: 3200 }] },
  ];
  const env = replayEnv(t, ffu, {
    start: '2026-12-25T15:27:46Z',
    test: DOUBLED_WORD_TEST,
    recs: [],
    mergedPrs: [fix3666],
    liveRuns: inFlight,
    tipBeforeMerges: 'cc7e7a7e05',
  });
  const staleHold: CiHold = {
    id: 'ffu-trunk-6',
    repo: ffu.repo,
    prs: [],
    by: 'FF Factory',
    why: `main has a broken test: 3 pull requests' gates failed on ${DOUBLED_WORD_TEST} (main at b25b3729bc)`,
    at: '2026-12-25T15:27:46Z',
    kind: 'trunk-red',
    trunk: {
      kind: 'test',
      test: DOUBLED_WORD_TEST,
      key: `test:${DOUBLED_WORD_TEST}`,
      file: 'crates/ffu-ui/src/locale.rs',
      since: '2026-12-25T14:48:04Z',
      latestFailAt: '2026-12-25T15:12:01Z',
      error: DOUBLED_WORD_MSG_WIN,
      bases: ['b25b3729bc4551c394cbaa2bfa8cfeaeee19dae4'],
      runs: [51802148373, 51803794115, 51803918779],
      branches: ['w10799-pick-owns-drag', 'w10761-slider-last-value', 'w10766-window-sounds'],
    },
  };
  env.orch.putRepoCiHold(staleHold);
  await env.lookAt('2026-12-25T15:29:46Z');
  assert.equal(env.holding().length, 0, 'pre-existing ffu-trunk-6 must auto-clear on the first look');
  assert.ok(env.holds()[0]?.cleared, 'hold must have a cleared reason');
  assert.equal(env.cancelled.length, 0, 'cleared hold must not cancel any PR run');
});

test('w11447 replay ffu-trunk-5 (2026-12-25 00:38Z): real break MUST hold at 00:38Z and auto-clear as soon as #3532 merges at 01:01:44Z', async (t) => {
  // Real recorded failures from 2026-12-24/25: main (8ca6dccb92) was genuinely broken until PR #3532 merged at 01:01:44Z.
  // PR #3532's branch commit 1c69677edf was authored at 00:23:38Z (before the hold!), so previously it failed to clear on #3532.
  const recs: Rec[] = [
    { run: 51687699024, pr: 3437, branch: 'w10688-picker-tab', created: '2026-12-24T23:38:30Z', finished: '2026-12-24T23:58:51Z', ok: false, mode: 'gate-Linux', message: GUARDIAN_MSG },
    { run: 51687049478, pr: 3520, branch: 'w10633-barge-ghost', created: '2026-12-24T23:33:28Z', finished: '2026-12-25T00:09:01Z', ok: false, mode: 'gate-Windows', message: GUARDIAN_MSG },
    { run: 51688697681, pr: 3529, branch: 'w10793-hot-parts', created: '2026-12-24T23:46:19Z', finished: '2026-12-25T00:37:02Z', ok: false, mode: 'gate-Linux', message: GUARDIAN_MSG },
    { run: 51690271216, pr: 3249, branch: 'w10366-second-game-session-reset', created: '2026-12-24T23:59:06Z', finished: '2026-12-25T01:02:52Z', ok: false, mode: 'gate-Windows', message: GUARDIAN_MSG },
    { run: 51696061085, pr: 3281, branch: 'w10501-map-open-keys', created: '2026-12-25T00:43:30Z', finished: '2026-12-25T01:13:04Z', ok: false, mode: 'gate-Linux', message: GUARDIAN_MSG },
  ];
  const fix3532: MergedPr = {
    number: 3532,
    branch: 'w11291-guardian-drive',
    branchSha: '1c69677edf8b41f9c05d04ba1ba2f7367aba9692',
    branchDate: '2026-12-25T00:23:38Z',
    mergeSha: 'eb8340eee691a84f88317a59e81d8793f75c51e5',
    mergedAt: '2026-12-25T01:01:44Z',
    title: 'Play the Guardian cinematic when the ship finds the Nexus',
    files: ['crates/ffu-client/src/story.rs', 'crates/ffu-client/tests/it/ui_drive.rs'],
    patch: '+trigger_guardian_cinematic();',
  };
  const env = replayEnv(t, ffu, {
    start: '2026-12-25T00:36:00Z',
    test: GUARDIAN_TEST,
    recs,
    mergedPrs: [fix3532],
    tipBeforeMerges: '8ca6dccb92',
  });

  // At 00:38Z: 3 distinct branches have failed and no fix is on main -> MUST hold.
  await env.until('2026-12-25T00:40:00Z');
  assert.equal(env.holding().length, 1, 'ffu-trunk-5 was a real break and must hold at 00:38Z');

  // Still holding at 01:00Z (before #3532 merges at 01:01:44Z).
  await env.until('2026-12-25T01:00:00Z');
  assert.equal(env.holding().length, 1, 'ffu-trunk-5 must stay held until #3532 merges');

  // At 01:02Z (immediately after #3532 merges at 01:01:44Z, without needing #3267 at 01:03:21Z): MUST clear!
  await env.lookAt('2026-12-25T01:02:00Z');
  assert.equal(env.holding().length, 0, 'ffu-trunk-5 must clear as soon as #3532 merges at 01:01:44Z');
  assert.match(env.holds()[0]?.cleared?.why ?? '', /eb8340eee6/, 'clearing reason must cite #3532 merge commit');
});

test('w11447 real break must still hold on both ffu and FinalFactory even after an unrelated [fixes-trunk] merge', async (t) => {
  for (const [c, testName, msg, file] of [
    [ffu, DOUBLED_WORD_TEST, DOUBLED_WORD_MSG_LIN, 'crates/ffu-ui/src/locale.rs'],
    [ff1, FF1_TEST, FF1_MSG, 'Assets/Tests/EditMode/BeltTests.cs'],
  ] as const) {
    const olderTouch: MergedPr = {
      number: 3600,
      branch: 'earlier-change',
      branchSha: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
      branchDate: '2026-12-25T13:00:00Z',
      mergeSha: 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
      mergedAt: '2026-12-25T13:10:00Z',
      title: 'Earlier unrelated change to test file',
      files: [file],
    };
    const unrelatedFixesTrunk: MergedPr = {
      number: 3668,
      branch: 'fix/other-test',
      branchSha: 'cccc3333cccc3333cccc3333cccc3333cccc3333',
      branchDate: '2026-12-25T15:10:00Z',
      mergeSha: 'dddd4444dddd4444dddd4444dddd4444dddd4444',
      mergedAt: '2026-12-25T15:18:00Z',
      title: '[fixes-trunk] Fix unrelated black hole range ring test',
      files: [c === ffu ? 'crates/ffu-client/src/range_ring.rs' : 'Assets/Scripts/OtherSystem.cs'],
      patch: '+let unrelated = true;',
    };
    // All 3 failures were created AFTER olderTouch (13:10Z) and test the current broken trunk.
    const recs: Rec[] = [
      { run: 91001, pr: 4001, branch: 'feat-a', created: '2026-12-25T15:00:00Z', finished: '2026-12-25T15:15:00Z', ok: false, message: msg },
      { run: 91002, pr: 4002, branch: 'feat-b', created: '2026-12-25T15:05:00Z', finished: '2026-12-25T15:20:00Z', ok: false, message: msg },
      { run: 91003, pr: 4003, branch: 'feat-c', created: '2026-12-25T15:10:00Z', finished: '2026-12-25T15:25:00Z', ok: false, message: msg },
    ];
    const env = replayEnv(t, c, {
      start: '2026-12-25T15:26:00Z',
      test: testName,
      recs,
      mergedPrs: [olderTouch, unrelatedFixesTrunk],
      tipBeforeMerges: '1111000011',
    });
    await env.lookAt('2026-12-25T15:26:00Z');
    assert.equal(env.holding().length, 1, `${c.repo}: real break must still hold`);
  }
});

test('w11447 FinalFactory (master): skips hold and auto-clears when [fixes-trunk] fix is on master (production file or test file, and base ancestry)', async (t) => {
  // Case A: [fixes-trunk] fix changes a production .cs file (not BeltTests.cs), names BeltTests in title, merged at 15:18Z.
  const prodFix: MergedPr = {
    number: 5100,
    branch: 'fix/belt-moves',
    branchSha: 'eeee5555eeee5555eeee5555eeee5555eeee5555',
    branchDate: '2026-12-25T14:20:00Z',
    mergeSha: 'ffff6666ffff6666ffff6666ffff6666ffff6666',
    mergedAt: '2026-12-25T15:18:00Z',
    title: '[fixes-trunk] Fix BeltTests item stepping regression',
    files: ['Assets/Scripts/Logistics/BeltSystem.cs'],
    patch: '+step++;',
  };
  // Even if run 92003 was created at 15:19Z (after merge), its recorded base `oldbase999` does not contain ffff6666!
  const recs: Rec[] = [
    { run: 92001, pr: 5001, branch: 'ff1-a', created: '2026-12-25T15:00:00Z', finished: '2026-12-25T15:15:00Z', ok: false, message: FF1_MSG },
    { run: 92002, pr: 5002, branch: 'ff1-b', created: '2026-12-25T15:05:00Z', finished: '2026-12-25T15:20:00Z', ok: false, message: FF1_MSG },
    { run: 92003, pr: 5003, branch: 'ff1-c', created: '2026-12-25T15:19:00Z', finished: '2026-12-25T15:25:00Z', ok: false, base: 'oldbase999', message: FF1_MSG },
  ];
  const env = replayEnv(t, ff1, {
    start: '2026-12-25T15:26:00Z',
    test: FF1_TEST,
    recs,
    mergedPrs: [prodFix],
    tipBeforeMerges: 'oldbase999',
  });
  await env.lookAt('2026-12-25T15:26:00Z');
  assert.equal(env.holds().length, 0, 'FinalFactory: must not hold when [fixes-trunk] fix is already on master');

  // Case B: an already-set hold on FinalFactory auto-clears against master tip.
  const preHold: CiHold = {
    id: 'finalfactory-trunk-1',
    repo: ff1.repo,
    prs: [],
    by: 'FF Factory',
    why: `master has a broken test: 3 pull requests' gates failed on ${FF1_TEST} (master at ffff6666ff)`,
    at: '2026-12-25T15:26:00Z',
    kind: 'trunk-red',
    trunk: {
      kind: 'test',
      test: FF1_TEST,
      key: `test:${FF1_TEST}`,
      file: 'Assets/Tests/EditMode/BeltTests.cs',
      since: '2026-12-25T15:00:00Z',
      latestFailAt: '2026-12-25T15:10:00Z',
      error: FF1_MSG,
      bases: ['ffff6666ffff6666ffff6666ffff6666ffff6666'],
      runs: [92001, 92002],
      branches: ['ff1-a', 'ff1-b'],
    },
  };
  env.orch.putRepoCiHold(preHold);
  await env.lookAt('2026-12-25T15:28:00Z');
  assert.equal(env.holding().length, 0, 'FinalFactory: already-set hold must auto-clear on master tip');
  assert.match(env.holds()[0]?.cleared?.why ?? '', /#5100|ffff6666/, 'clearing reason must cite the merged [fixes-trunk] fix');
});
