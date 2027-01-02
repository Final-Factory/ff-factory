// w10270: trunk holds for a broken test, replayed from 2026-12-22/23 with the runs' own times (the test history's rows and
// GitHub's created_at), look by look every two minutes, through the real TestHistory and a fake GitHub that answers in REST's
// own shapes. ffu-trunk-3 and ffu-trunk-4 must not hold (or clear within 5 minutes of the fix); the real no_battle_zones
// break that day must hold. Then the rules one by one, the same for ffu and FinalFactory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { failForOwnReasons, failureNames, osOfMode, passEvidence, pickProbe, testNameNeedles, testsOfFailure, trunkHoldClears, TRUNK_QUIET_MS, type TestFailure, type TestPass } from './trunkHold.ts';
import { TrunkWatch } from './trunkWatch.ts';
import { REPO_CI, type ActionsRun, type RepoCi } from './repoCi.ts';
import { recentPrGateTestFailures, recentTestPasses, TestHistory } from './testHistory.ts';
import { setup } from './orchestratorsTestKit.ts';
import type { CiHold, WorkItem } from '../shared/types.ts';

const ffu = REPO_CI.find((c) => c.repo === 'Final-Factory/ffu')!;
const ff1 = REPO_CI.find((c) => c.repo === 'Final-Factory/FinalFactory')!;
const MIN = 60_000;
const ms = (iso: string) => Date.parse(iso);
const iso = (t: number) => new Date(t).toISOString();

const NBZ = 'ffu-ui/no_battle_zones::no_player_facing_crate_names_or_reads_a_battle_zone';
const NBZ_MSG = '/opt/actions-runner/_work/ffu/ffu/crates/ffu-client/src/route.rs:624: .zones()';
const STANDBY = 'shard::tests::the_standby_of_a_loose_shard_takes_over_the_places_it_took';
const STANDBY_MSG = `timed out: ${STANDBY} after 240s`;

/** One recorded gate run: when GitHub created it, when it finished, and what the test did in it. */
interface Rec { run: number; pr?: number; branch: string; created: string; finished: string; ok: boolean; source?: 'pr-gate' | 'master-batch'; name?: string; message?: string; sha?: string; mode?: string }
/** A pull request as GitHub has it. */
interface Pr { branch: string; head: string; files?: string[]; patch?: string; merged?: string; sha?: string; title?: string; mergeable?: boolean; draft?: boolean; gate?: 'success' | 'failure'; base?: string }

/** A repo's day: its test history filled in as runs finish, GitHub as it stood at `now`, and the trunk watch looking at it. */
function day(t: { after: (fn: () => void | Promise<void>) => void }, c: RepoCi, o: { start: string; test: string; recs: Rec[]; prs?: Record<number, Pr>; blind?: boolean; jobs?: Record<number, Record<string, string>>; onTrunk?: string[] }) {
  const { store, o: orch } = setup(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w10270-'));
  const th = new TestHistory({ dataDir: dir });
  t.after(async () => {
    await th.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  let now = ms(o.start);
  (orch as unknown as { now: () => Date }).now = () => new Date(now);
  const prs = o.prs ?? {};
  const recs = [...o.recs];
  const live: ActionsRun[] = [];
  const cancelled: number[] = [];
  const log: string[] = [];
  const logReads: number[] = [];
  const added = new Set<number>();
  const landed = () => Object.values(prs).filter((p) => p.merged && ms(p.merged) <= now).sort((a, b) => ms(b.merged!) - ms(a.merged!));
  const files = (p?: Pr) => [{ filename: 'x', patch: p?.patch ?? '' }];
  const runOfRec = (r: Rec): ActionsRun => ({ id: r.run, path: `.github/workflows/${c.gateWorkflow}`, event: r.source === 'master-batch' ? 'workflow_dispatch' : 'pull_request', status: ms(r.finished) <= now ? 'completed' : 'in_progress', conclusion: ms(r.finished) <= now ? (r.ok ? 'success' : 'failure') : null, head_branch: r.branch, head_sha: r.sha ?? `head${r.run}`, created_at: r.created, pull_requests: r.pr ? [{ number: r.pr }] : [] }) as ActionsRun;
  const runs = () => [...recs.filter((r) => ms(r.created) <= now).map(runOfRec), ...live];
  const gh = async (_cmd: string, args: string[]) => {
    const ok = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
    const no = { code: 1, stdout: '', stderr: `HTTP 404 ${args.join(' ')}` };
    const url = args.find((a) => a.startsWith('repos/')) ?? '';
    let m: RegExpExecArray | null;
    if (args[0] === 'pr') {
      const p = prs[Number(args[2])];
      return ok({ files: (p?.files ?? ['README.md']).map((f) => ({ path: f })), labels: [], title: p?.title ?? 'unrelated', headRefOid: p?.head ?? 'h', headRefName: p?.branch ?? 'b' });
    }
    if ((m = /\/actions\/runs\/(\d+)\/cancel$/.exec(url))) {
      cancelled.push(Number(m[1]));
      return ok({});
    }
    // Its jobs by name, each with its log's lines ('' for a log GitHub does not have).
    if ((m = /\/actions\/runs\/(\d+)\/jobs/.exec(url))) return ok({ jobs: Object.keys(o.jobs?.[Number(m[1])] ?? {}).map((name, i) => ({ id: Number(m![1]) * 10 + i, name, status: 'completed', conclusion: 'failure' })) });
    if ((m = /\/actions\/jobs\/(\d+)(\d)\/logs$/.exec(url))) {
      logReads.push(Number(m[1]));
      const text = Object.values(o.jobs?.[Number(m[1])] ?? {})[Number(m[2])];
      return text ? { code: 0, stdout: text, stderr: '' } : no;
    }
    if ((m = /\/actions\/runs\/(\d+)$/.exec(url))) {
      const r = runs().find((x) => x.id === Number(m![1]));
      return r ? ok(r) : no;
    }
    if (/\/actions\/runs\?status=/.test(url)) return ok({ workflow_runs: runs().filter((r) => url.includes(`status=${r.status}`)) });
    if ((m = /\/actions\/workflows\/([^/]+)\/runs\?(.*)$/.exec(url))) {
      const q = new URLSearchParams(m[2]);
      if (m[1] !== c.gateWorkflow || q.get('status') === 'failure') return ok({ workflow_runs: [] });
      const gates = Object.values(prs).filter((p) => p.gate).map((p, i) => ({ id: 9_000 + i, head_branch: p.branch, head_sha: p.head, status: 'completed', conclusion: p.gate, event: 'pull_request', created_at: o.start }));
      return ok({ workflow_runs: gates.filter((r) => r.head_branch === q.get('branch')) });
    }
    if ((m = /\/pulls\/(\d+)\/files/.exec(url))) return ok(files(prs[Number(m[1])]));
    if ((m = /\/pulls\/(\d+)$/.exec(url))) {
      const p = prs[Number(m[1])];
      if (!p) return no;
      const merged = !!p.merged && ms(p.merged) <= now;
      // As GitHub answers: a merged pull request's state is "closed", never "merged".
      return ok({ state: merged ? 'closed' : 'open', merged, merged_at: merged ? p.merged : null, merge_commit_sha: p.sha ?? null, draft: p.draft ?? false, mergeable: merged ? null : (p.mergeable ?? true), head: { sha: p.head, ref: p.branch }, base: { ref: p.base ?? c.trunk } });
    }
    if (/\/commits\?.*path=/.test(url)) {
      const file = new URLSearchParams(url.split('?')[1]).get('path')!;
      const p = landed().find((x) => x.files?.includes(file));
      return ok(p ? { sha: p.sha, date: p.merged } : null);
    }
    if (/\/commits\?/.test(url)) return ok([...landed().map((p, i, a) => ({ sha: p.sha, parents: [{ sha: a[i + 1]?.sha ?? 'root' }], commit: { committer: { date: p.merged } } })), { sha: 'root', parents: [], commit: { committer: { date: '2026-12-22T00:00:00Z' } } }]);
    if (url.endsWith(`/commits/${c.trunk}`)) return ok({ sha: landed()[0]?.sha ?? 'root000000' });
    if ((m = /\/commits\/(\w+)$/.exec(url))) return ok({ files: files(Object.values(prs).find((p) => p.sha === m![1])) });
    if (o.onTrunk?.some((sha) => url.includes(`/compare/${sha}...${c.trunk}`))) return ok({ status: 'ahead', behind_by: 0 });
    if (/\/compare\//.test(url)) return ok({ status: 'diverged', behind_by: 1, files: [] });
    return no;
  };
  // The history is read again only once a run was added (each read starts a worker thread): the whole of it, cut to `since` here.
  const kept = new Map<string, Promise<readonly { at: string }[]>>();
  const read = async <T extends { at: string }>(what: string, since: string, from: () => Promise<T[]>): Promise<T[]> => {
    const key = `${what} ${added.size}`;
    if (!kept.has(key)) kept.set(key, from());
    return ((await kept.get(key)!) as T[]).filter((x) => ms(x.at) >= ms(since));
  };
  const ever = '2026-12-01T00:00:00Z';
  const watch = new TrunkWatch({
    ledger: orch,
    gh: () => gh as never,
    now: () => now,
    repos: [c],
    log: (l) => log.push(l),
    testFailures: (repo, since) => read('fails', since, () => recentPrGateTestFailures(th, repo, ever)),
    // blind: nothing is known of the passes, so only the other rules can keep or clear a hold.
    testPasses: (repo, name, since) => (o.blind ? [] : read(name, since, () => recentTestPasses(th, repo, name, ever))),
  });
  const holds = () => orch.allCiHolds().map(({ h }) => h).filter((h) => h.kind === 'trunk-red');
  const holding = () => holds().filter((h) => !h.cleared);
  /** Looks every two minutes until `end`. */
  const until = async (end: string) => {
    for (; now <= ms(end); now += 2 * MIN) {
      for (const r of recs) {
        if (added.has(r.run) || ms(r.finished) > now) continue;
        added.add(r.run);
        th.addRun(
          { source: r.source ?? 'pr-gate', key: `gh:${r.run}:a`, repo: c.repo, ciRun: r.run, ...(r.pr ? { pr: r.pr } : {}), branch: r.branch, sha: r.sha ?? `head${r.run}`, started: r.created, finished: r.finished, ...(r.mode ? { mode: r.mode } : {}) },
          [{ name: r.ok ? o.test : (r.name ?? o.test), outcome: r.ok ? 'pass' : 'fail', ms: 500, ...(r.ok ? {} : { message: r.message ?? 'broken' }) }],
        );
      }
      await watch.look(c);
    }
  };
  const request = (id: string, more: Partial<WorkItem>) => store.putWork({ id, title: id, brief: '', repo: c.repo, priority: 'normal', keys: [], requestedBy: { userId: 'lothsahn', displayName: 'Lothsahn' }, requesters: [], humanAsked: true, status: 'active', createdAt: iso(now), updatedAt: iso(now), sessionIds: [], overlaps: [], asks: 0, log: [], ...more } as WorkItem);
  return { store, orch, holds, holding, until, recs, live, cancelled, log, logReads, request, now: () => now };
}

// The recorded runs of no_battle_zones on 2026-12-22 that decide it, by GitHub's created_at and the history's finish.
const NBZ_RECS: Rec[] = [
  { run: 51111643264, pr: 3020, branch: 'w10186-minimap-fps', created: '2026-12-22T16:36:42Z', finished: '2026-12-22T17:22:35Z', ok: true },
  { run: 51116588429, pr: 3018, branch: 'w10142-inserter-station-parent', created: '2026-12-22T16:58:55Z', finished: '2026-12-22T17:09:36Z', ok: true },
  { run: 51119573174, pr: 3018, branch: 'w10142-inserter-station-parent', created: '2026-12-22T17:12:02Z', finished: '2026-12-22T17:32:21Z', ok: false },
  { run: 51121805475, pr: 3031, branch: 'feat/w10160-defense-platforms', created: '2026-12-22T17:22:01Z', finished: '2026-12-22T17:46:08Z', ok: false },
  { run: 51116838144, pr: 3011, branch: 'w10170-supply-call-tech', created: '2026-12-22T17:00:04Z', finished: '2026-12-22T17:47:53Z', ok: false },
  { run: 51128871194, branch: 'main', created: '2026-12-22T17:54:18Z', finished: '2026-12-22T19:36:52Z', ok: false, source: 'master-batch' },
  { run: 51150198731, pr: 3045, branch: 'w10226-landing-zones-rename', created: '2026-12-22T19:32:56Z', finished: '2026-12-22T19:41:51Z', ok: true },
  { run: 51152468778, branch: 'w10226-landing-zones-rename', created: '2026-12-22T19:43:43Z', finished: '2026-12-22T20:29:27Z', ok: true },
  { run: 51158207386, pr: 3043, branch: 'w10224-ship-park-queue-races', created: '2026-12-22T20:10:47Z', finished: '2026-12-22T20:37:23Z', ok: false },
  { run: 51159827646, pr: 3054, branch: 'w10210-broken-pipe', created: '2026-12-22T20:18:22Z', finished: '2026-12-22T20:49:06Z', ok: false },
  { run: 51158686879, pr: 3032, branch: 'feat/w10174-community-credits-links', created: '2026-12-22T20:13:01Z', finished: '2026-12-22T21:00:31Z', ok: false },
  { run: 51163734198, pr: 3051, branch: 'w10211-guardian-beam-building', created: '2026-12-22T20:36:53Z', finished: '2026-12-22T21:04:52Z', ok: true },
  { run: 51163897937, pr: 3057, branch: 'w10236-ru-research-requires-overflow', created: '2026-12-22T20:37:41Z', finished: '2026-12-22T21:10:13Z', ok: true },
  { run: 51166604484, pr: 3050, branch: 'fix/w10227-win-hot-reload', created: '2026-12-22T20:50:46Z', finished: '2026-12-22T21:12:26Z', ok: true },
].map((r) => ({ ...r, message: NBZ_MSG }) as Rec);
const FIX_3045: Pr = { branch: 'w10226-landing-zones-rename', head: 'f3045', files: ['crates/ffu-client/src/route.rs'], merged: '2026-12-22T20:30:17Z', sha: 'c634b351ca' };

// ffu-trunk-4's: three hangs over an hour and a half, and passes on the same main between them.
const HANG = { name: 'ffu-server/ffu_server::(binary)', message: STANDBY_MSG, ok: false };
const STANDBY_RECS: Rec[] = [
  { run: 51198983987, pr: 3063, branch: 'w10212-cells-building-los', created: '2026-12-22T23:34:41Z', finished: '2026-12-22T23:56:30Z', ...HANG },
  { run: 51203203401, pr: 3014, branch: 'w10189-client-autosave', created: '2026-12-22T23:58:48Z', finished: '2026-12-23T00:22:43Z', ...HANG },
  { run: 51206647715, pr: 3030, branch: 'w10116-defense-turret-inspectors', created: '2026-12-23T00:18:02Z', finished: '2026-12-23T00:51:54Z', ok: true },
  { run: 51210695747, pr: 3073, branch: 'w10246-guardian-target-drop', created: '2026-12-23T00:41:10Z', finished: '2026-12-23T00:53:44Z', ok: true },
  { run: 51209813118, branch: 'feat/w10168-achievements', created: '2026-12-23T00:36:04Z', finished: '2026-12-23T00:54:41Z', ok: true },
  { run: 51212890158, pr: 3030, branch: 'w10116-defense-turret-inspectors', created: '2026-12-23T00:53:54Z', finished: '2026-12-23T01:08:56Z', ok: true },
  { run: 51212918339, pr: 3068, branch: 'fix/w10232-fleet-death-explosions', created: '2026-12-23T00:54:04Z', finished: '2026-12-23T01:15:49Z', ok: true },
  { run: 51214011126, pr: 3080, branch: 'w10250-camp-verify', created: '2026-12-23T01:00:41Z', finished: '2026-12-23T01:20:23Z', ok: true },
  { run: 51213710635, pr: 3067, branch: 'w10243-cancelled-waste', created: '2026-12-23T00:58:54Z', finished: '2026-12-23T01:23:37Z', ok: true },
  { run: 51215577647, pr: 3078, branch: 'w10251-console-scroll', created: '2026-12-23T01:09:58Z', finished: '2026-12-23T01:34:08Z', ...HANG },
  { run: 51217055917, pr: 3084, branch: 'lothsahn/w10260-standby-hang', created: '2026-12-23T01:18:32Z', finished: '2026-12-23T01:35:09Z', ok: true },
  { run: 51215712961, branch: 'w10116-defense-turret-inspectors', created: '2026-12-23T01:10:43Z', finished: '2026-12-23T01:35:27Z', ok: true },
];
const STANDBY_TEST = `ffu-server/ffu_server::${STANDBY}`;
const FIX_3084: Pr = { branch: 'lothsahn/w10260-standby-hang', head: '5c1bccac70', patch: '+| w10260 | the_standby_of_a_loose_shard_takes_over_the_places_it_took no longer hangs |', merged: '2026-12-23T01:38:17Z', sha: '1a01059692' };

test('w10270 replay: the real no_battle_zones break of 2026-12-22 holds until #3045 merges, and ffu-trunk-3 does not hold after it', async (t) => {
  const d = day(t, ffu, { start: '2026-12-22T17:30:00Z', test: NBZ, recs: NBZ_RECS, prs: { 3045: FIX_3045 } });
  await d.until('2026-12-22T17:46:30Z');
  assert.equal(d.holds().length, 0, 'two branches are not enough');
  await d.until('2026-12-22T17:50:00Z');
  assert.equal(d.holding().length, 1, 'three branches failed on it and none passed since: it holds');
  assert.equal(d.holding()[0].trunk?.test, NBZ);
  // Meanwhile the recorded gates went on failing on it, one at a time: only the ones that decide it are listed above, so the
  // probe that would have kept it fresh is played here.
  for (const [i, m] of [18, 38, 58, 78, 98, 118, 138].entries()) d.recs.push({ run: 700 + i, pr: 4000 + i, branch: `probe${i}`, created: iso(ms('2026-12-22T17:52:00Z') + (m - 18) * MIN), finished: iso(ms('2026-12-22T17:52:00Z') + m * MIN), ok: false, message: NBZ_MSG });
  await d.until('2026-12-22T20:30:00Z');
  assert.equal(d.holding().length, 1, 'still holding, and the fix passing on its own branch did not clear it');
  assert.equal(d.holds().length, 1, 'one hold all along');
  await d.until('2026-12-22T20:35:17Z');
  assert.equal(d.holding().length, 0, 'cleared within 5 minutes of the fix');
  assert.ok(ms(d.holds()[0].cleared!.at) - ms(FIX_3045.merged!) <= 5 * MIN);
  // 21:00:31Z: the third branch that failed on the old main finishes. ffu-trunk-3 held here at 21:28Z.
  await d.until('2026-12-22T21:40:00Z');
  assert.equal(d.holds().length, 1, 'ffu-trunk-3 is not set');
});

test('w10270 replay: ffu-trunk-3 on its own (the portal restarted, no earlier hold) does not hold', async (t) => {
  const d = day(t, ffu, { start: '2026-12-22T21:00:00Z', test: NBZ, recs: NBZ_RECS.filter((r) => r.created > '2026-12-22T20:00'), prs: { 3045: FIX_3045 } });
  await d.until('2026-12-22T21:40:00Z');
  assert.equal(d.holds().length, 0);
});

test('w10270 replay: ffu-trunk-4, a test that hangs now and then, gets a fix request and never a hold', async (t) => {
  const d = day(t, ffu, { start: '2026-12-22T23:40:00Z', test: STANDBY_TEST, recs: STANDBY_RECS, prs: { 3084: FIX_3084 } });
  await d.until('2026-12-23T01:17:00Z');
  d.request('w9695', { title: 'ffu-server crash safety', brief: 'ffu-server/ffu_server: other work on this crate' });
  d.request('w10260', { title: `Fix the hang in ${STANDBY}`, prs: [{ repo: ffu.repo, number: 3084, url: '', state: 'open' }] as never });
  await d.until('2026-12-23T02:15:00Z');
  assert.equal(d.holds().length, 0);
  assert.deepEqual(d.cancelled, []);
  assert.equal(d.store.work.get('w10260')!.priority, 'high', 'the request that names the test is raised');
  assert.equal(d.store.work.get('w9695')!.priority, 'normal', 'one that only names the crate is not');
  assert.equal([...d.store.work.values()].length, 2, 'and none is filed beside it');
});

test('w10270 replay: had ffu-trunk-4 held anyway, it clears within 5 minutes of #3084 merging, linked to no request', async (t) => {
  const d = day(t, ffu, { start: '2026-12-22T23:40:00Z', test: STANDBY_TEST, recs: STANDBY_RECS, prs: { 3084: FIX_3084 }, blind: true });
  await d.until('2026-12-23T01:37:00Z');
  assert.equal(d.holding().length, 1);
  assert.equal(d.holding()[0].trunk?.test, STANDBY_TEST, 'keyed by the test that hung, not (binary)');
  await d.until('2026-12-23T01:43:17Z');
  assert.equal(d.holding().length, 0);
  assert.match(d.holds()[0].cleared!.why, /merged into main \(1a01059692\)/);
  await d.until('2026-12-23T02:15:00Z');
  assert.equal(d.holds().length, 1, 'and it does not come back');
});

test('w10270 testsOfFailure: a killed program counts under the tests that were running, any other name is itself', () => {
  const b = 'ffu-server/ffu_server::(binary)';
  assert.deepEqual(testsOfFailure(b, STANDBY_MSG), [STANDBY_TEST]);
  assert.deepEqual(testsOfFailure('ffu-lint/tools::(binary)', 'timed out: tools::build_gate after 242s (limit 240s), tools::check_row_docs after 242s'), ['ffu-lint/tools::build_gate', 'ffu-lint/tools::check_row_docs']);
  assert.deepEqual(testsOfFailure('ffu-x/y::(binary)', 'crashed (in flight: a::one, b::two)'), ['ffu-x/y::a::one', 'ffu-x/y::b::two']);
  assert.deepEqual(testsOfFailure('ffu-x/y::(binary)', 'crashed (in flight: a::one, b::tw'), ['ffu-x/y::a::one'], 'a name the clipping cut is left out');
  assert.deepEqual(testsOfFailure(b, 'killed by signal 9'), [], 'names no test: no evidence of one');
  assert.deepEqual(testsOfFailure('FF.Tests.BeltTests.Moves(1)', 'timed out: x after 3s'), ['FF.Tests.BeltTests.Moves(1)']);
  assert.equal(testNameNeedles(STANDBY_TEST).modName, '');
});

test('w10270 passEvidence: ordered by creation, one branch or a fix never enough, the trunk at its tip always', () => {
  const p = (run: number, branch: string, more: Partial<TestPass> = {}): TestPass => ({ run, branch, source: 'pr-gate', at: '2026-12-23T03:00:00Z', test: 'x', ...more });
  const runCreated = new Map([[1, '2026-12-23T01:00:00Z'], [2, '2026-12-23T02:00:00Z'], [3, '2026-12-23T02:30:00Z']]);
  const o = { trunk: 'main', tip: 'abcdef1234', runCreated };
  assert.equal(passEvidence([p(3, 'a')], o), undefined);
  assert.equal(passEvidence([p(3, 'a'), p(2, 'a')], o), undefined);
  assert.equal(passEvidence([p(3, 'a'), p(2, 'b')], o)?.afterMs, ms('2026-12-23T02:00:00Z'));
  assert.equal(passEvidence([p(3, 'a'), p(2, 'b')], { ...o, isFix: (x) => x.branch === 'a' }), undefined);
  assert.equal(passEvidence([p(3, 'a'), p(99, 'b')], o), undefined, 'a run whose creation is unknown proves nothing');
  assert.equal(passEvidence([p(1, 'main', { source: 'master-batch', head: 'abcdef1234' })], o)?.afterMs, Infinity);
  assert.equal(passEvidence([p(1, 'main', { source: 'master-batch', head: '9999999999' })], o)?.afterMs, ms('2026-12-23T01:00:00Z'));
});

for (const [c, name, message] of [
  [ffu, 'ffu-sim/ffu_sim::belts::tests::a_belt_moves_its_items', 'left != right'],
  [ff1, 'FinalFactory.Tests.BeltTests.MovesItsItemsForward(3)', 'Expected: 1 But was: 2'],
] as const) {
  const T = ms('2026-12-20T10:00:00Z');
  const rec = (run: number, created: number, finished: number, ok: boolean, more: Partial<Rec> = {}): Rec => ({ run, pr: 5000 + run, branch: `b${run}`, created: iso(T + created * MIN), finished: iso(T + finished * MIN), ok, message, ...more });
  const three = [rec(1, 0, 20, false), rec(2, 2, 22, false), rec(3, 4, 24, false)];
  const at = (m: number) => iso(T + m * MIN);
  const word = testNameNeedles(name).shortName;
  const prRun = (id: number, m: number, status = 'queued'): ActionsRun => ({ id, path: `.github/workflows/${c.gateWorkflow}`, event: 'pull_request', status, head_branch: `q${id}`, head_sha: `s${id}`, created_at: at(m), pull_requests: [{ number: id }] }) as ActionsRun;
  const on = c.repo.split('/')[1];

  test(`w10270 ${on}: a broken test holds; one run goes through as a probe, its failure makes room for the next, its pass clears`, async (t) => {
    const d = day(t, c, { start: at(20), test: name, recs: three });
    d.live.push(prRun(801, 10), prRun(802, 12), prRun(803, 11, 'in_progress'));
    await d.until(at(25));
    const [h] = d.holding();
    assert.equal(h.trunk?.test, name);
    assert.equal(h.trunk?.probe?.run, 803, 'the one already running');
    assert.deepEqual([...new Set(d.cancelled)].sort(), [801, 802]);
    d.live.length = 0;
    d.recs.push(rec(803, 11, 30, false, { branch: 'q803' }));
    d.live.push(prRun(804, 28));
    await d.until(at(33));
    assert.equal(d.holding().length, 1, 'the probe failed on it: still broken');
    assert.equal(d.holding()[0].trunk?.probe?.run, 804, 'the next goes through');
    d.live.length = 0;
    d.recs.push(rec(804, 28, 40, true, { branch: 'q804', pr: 804 }));
    await d.until(at(41));
    assert.equal(d.holding().length, 0);
    assert.match(d.holds()[0].cleared!.why, new RegExp(`probe run 804 of #804.*passes the test on ${c.trunk}`));
    await d.until(at(80));
    assert.equal(d.holds().length, 1, 'the old failures do not hold again');
  });

  test(`w10270 ${on}: a probe that turns out to be the fix does not clear a hold on a trunk still broken`, async (t) => {
    const d = day(t, c, { start: at(20), test: name, recs: three, prs: { 805: { branch: 'q805', head: 'head805', patch: `+  ${word}` , gate: 'failure' } } });
    d.live.push(prRun(805, 10));
    await d.until(at(25));
    assert.equal(d.holding()[0].trunk?.probe?.run, 805);
    d.live.length = 0;
    d.recs.push(rec(805, 10, 30, true, { branch: 'q805', pr: 805 }));
    await d.until(at(33));
    assert.equal(d.holding().length, 1);
    assert.equal(d.holding()[0].trunk?.probe, undefined, 'its place is free again');
  });

  test(`w10270 ${on}: with no new failure a hold lapses after ${TRUNK_QUIET_MS / MIN} minutes`, async (t) => {
    const d = day(t, c, { start: at(20), test: name, recs: three });
    await d.until(at(25));
    const set = ms(d.holding()[0].at);
    await d.until(iso(set + TRUNK_QUIET_MS - 1));
    assert.equal(d.holding().length, 1);
    await d.until(iso(set + TRUNK_QUIET_MS + 2 * MIN));
    assert.match(d.holds()[0].cleared?.why ?? '', /lapsed: no run has failed on it for 4\d min/);
    await d.until(at(140));
    assert.equal(d.holds().length, 1);
  });

  test(`w10270 ${on}: a merged fix clears a hold by its request, or by its diff alone`, async (t) => {
    for (const linked of [true, false]) {
      const d = day(t, c, { start: at(20), test: name, recs: three, prs: { 806: { branch: 'fix', head: 'h806', ...(linked ? {} : { patch: `-  fn ${word}` }), merged: at(30), sha: 'feed806000' } } });
      if (linked) d.request('w1', { title: `Fix ${name}`, prs: [{ repo: c.repo, number: 806, url: '', state: 'open' }] as never });
      await d.until(at(29));
      assert.equal(d.holding().length, 1);
      if (linked) assert.equal(d.holding()[0].trunk?.fixRequest, 'w1');
      await d.until(at(35));
      assert.equal(d.holding().length, 0);
      assert.match(d.holds()[0].cleared!.why, linked ? /#806 merged into/ : /merged into \w+ \(feed806000\)/);
    }
  });

  test(`w10270 ${on}: no hold while a green fix can merge; a red, draft or conflicting one does not stop it`, async (t) => {
    for (const [over, holds] of [[{}, 0], [{ gate: 'failure' }, 1], [{ draft: true }, 1], [{ mergeable: false }, 1]] as const) {
      const d = day(t, c, { start: at(20), test: name, recs: [...three, rec(807, 6, 23, true, { branch: 'fix', pr: 807, sha: 'h807' })], prs: { 807: { branch: 'fix', head: 'h807', patch: `+  ${word}`, gate: 'success', ...over } as Pr } });
      await d.until(at(33));
      assert.equal(d.holds().length, holds, JSON.stringify(over));
      if (!holds) assert.equal(d.log.filter((l) => /its fix #807 is green and can merge/.test(l)).length, 1, 'said once');
    }
  });

  test(`w10270 ${on}: a test that fails now and then files one high fix request and holds nothing`, async (t) => {
    const recs = [rec(1, 0, 20, false), rec(2, 10, 30, false), rec(11, 12, 31, true), rec(12, 14, 32, true), rec(3, 16, 36, false)];
    const d = day(t, c, { start: at(20), test: name, recs });
    d.live.push(prRun(808, 20));
    await d.until(at(60));
    assert.equal(d.holds().length, 0);
    assert.deepEqual(d.cancelled, []);
    const filed = [...d.store.work.values()];
    assert.equal(filed.length, 1);
    assert.equal(filed[0].priority, 'high');
    assert.equal(filed[0].repo, c.repo);
    assert.ok(filed[0].title.includes('intermittent'));
    // Broken for good afterwards: three branches fail it with no pass since.
    for (const i of [21, 22, 23]) d.recs.push(rec(i, 40 + i, 60 + i, false));
    await d.until(at(86));
    assert.equal(d.holding().length, 1, 'a real break of the same test still holds');
  });

  test(`w10270 ${on}: a mass merge is left alone: no trunk hold beside it, no probe, every PR run cancelled`, async (t) => {
    const d = day(t, c, { start: at(26), test: name, recs: three });
    const mass: CiHold = { id: 'mass-1', repo: c.repo, prs: [], by: 'lothsahn', why: 'batch', at: at(19), kind: 'mass-merge', phase: 'merging' };
    d.orch.putRepoCiHold(mass);
    d.live.push(prRun(809, 20), prRun(810, 21));
    await d.until(at(34));
    assert.equal(d.holds().length, 0);
    assert.deepEqual([...new Set(d.cancelled)].sort(), [809, 810]);
  });
}

test('w10270 pickProbe and the clearing of a build break by its probe', () => {
  const b = { key: 'k', file: 'f', error: 'e', bases: [], runs: [], branches: [], since: '2026-12-20T10:00:00Z', latestFailAt: '2026-12-20T10:10:00Z' };
  const r = (id: number, created_at: string, status = 'queued') => ({ id, created_at, status }) as ActionsRun;
  assert.equal(pickProbe(b, [r(1, '2026-12-20T10:05:00Z', 'in_progress')]), undefined, 'older than the newest failure: says nothing new');
  assert.equal(pickProbe(b, [r(2, '2026-12-20T10:12:00Z'), r(3, '2026-12-20T10:15:00Z')])?.id, 3);
  const h = { id: 'x', repo: ffu.repo, prs: [], by: 'FF Factory', why: '', at: '2026-12-20T10:11:00Z', kind: 'trunk-red', trunk: b } as CiHold;
  assert.match(trunkHoldClears(h, { now: ms('2026-12-20T10:30:00Z'), probePassed: { run: 3 } })!, /probe run 3, .*builds on main/);
});

// w10855: session_end on 2026-12-23. #3143 broke it on Windows at 14:52:51Z, #3209 fixed it at 17:36:07Z. Linux passed it all
// along, which hid the break. Its message is the runner's, cut where the history cut it.
const SESSION = 'ffu-server/session_end::ctrl_c_ends_a_served_session_and_a_service_stop_does_not';
const SESSION_KILLED = { name: 'ffu-server/session_end::(binary)', message: 'exit 1: timed out: session_end::ctrl_c_ends_a_served_session_and_a_service_stop_does_not after 240s (limit 240s); peak 1' };
const SESSION_RECS: Rec[] = [
  { run: 51361838195, pr: 3188, branch: 'w10354-guards', created: '2026-12-23T14:55:17Z', finished: '2026-12-23T15:20:52Z', ok: false, mode: 'gate-Windows', ...SESSION_KILLED },
  { run: 51372059590, pr: 3179, branch: 'w10391-copy-station', created: '2026-12-23T15:42:32Z', finished: '2026-12-23T16:05:21Z', ok: false, mode: 'gate-Windows', ...SESSION_KILLED },
  { run: 51368545725, pr: 3172, branch: 'w10463-nonadjacent-move', created: '2026-12-23T15:26:14Z', finished: '2026-12-23T16:08:35Z', ok: false, mode: 'gate-Windows', ...SESSION_KILLED },
  { run: 51379826487, pr: 3201, branch: 'w10427-planner-organic-compounds', created: '2026-12-23T16:18:45Z', finished: '2026-12-23T16:57:20Z', ok: false, mode: 'gate-Windows', ...SESSION_KILLED },
  { run: 51382963728, pr: 3210, branch: 'w10431-dyson-platform-line', created: '2026-12-23T16:33:14Z', finished: '2026-12-23T17:19:08Z', ok: false, mode: 'gate-Windows', ...SESSION_KILLED },
  { run: 51393510453, pr: 3222, branch: 'w10440-station-heat-variable', created: '2026-12-23T17:23:14Z', finished: '2026-12-23T17:56:41Z', ok: false, mode: 'gate-Windows', ...SESSION_KILLED },
  { run: 51364226247, pr: 3142, branch: 'w10388-before-quit-backup', created: '2026-12-23T15:06:25Z', finished: '2026-12-23T15:14:24Z', ok: true, mode: 'gate-Linux' },
  { run: 51363697692, pr: 3183, branch: 'fix/w10334-imported-world-server-hang', created: '2026-12-23T15:04:02Z', finished: '2026-12-23T15:24:01Z', ok: true, mode: 'gate-Linux' },
  { run: 51365394110, pr: 3165, branch: 'w10332-gate-opt0', created: '2026-12-23T15:11:48Z', finished: '2026-12-23T15:35:16Z', ok: true, mode: 'gate-Linux' },
  { run: 51366210533, pr: 3152, branch: 'w10395-slow-server-reconnect', created: '2026-12-23T15:15:32Z', finished: '2026-12-23T15:40:42Z', ok: true, mode: 'gate-Linux' },
  { run: 51368507377, pr: 3194, branch: 'w10372-ff1-guard-tests', created: '2026-12-23T15:26:04Z', finished: '2026-12-23T15:48:32Z', ok: true, mode: 'gate-Linux' },
  { run: 51371028831, pr: 3137, branch: 'w9035-4b', created: '2026-12-23T15:37:43Z', finished: '2026-12-23T15:59:06Z', ok: true, mode: 'gate-Linux' },
  { run: 51369181966, pr: 3183, branch: 'fix/w10334-imported-world-server-hang', created: '2026-12-23T15:29:16Z', finished: '2026-12-23T16:06:19Z', ok: true, mode: 'gate-Linux' },
  { run: 51372329925, pr: 3153, branch: 'w10404-hold-recount', created: '2026-12-23T15:43:48Z', finished: '2026-12-23T16:07:46Z', ok: true, mode: 'gate-Linux' },
  { run: 51377391209, pr: 3201, branch: 'w10427-planner-organic-compounds', created: '2026-12-23T16:07:31Z', finished: '2026-12-23T16:15:56Z', ok: true, mode: 'gate-Linux' },
  { run: 51377438443, pr: 3157, branch: 'w10401-owner-term-park', created: '2026-12-23T16:07:44Z', finished: '2026-12-23T16:17:36Z', ok: true, mode: 'gate-Linux' },
  { run: 51377458544, pr: 3162, branch: 'w10407-bots-fetch-inventory-boxes', created: '2026-12-23T16:07:50Z', finished: '2026-12-23T16:24:18Z', ok: true, mode: 'gate-Linux' },
  { run: 51378258036, pr: 3153, branch: 'w10404-hold-recount', created: '2026-12-23T16:11:34Z', finished: '2026-12-23T16:31:09Z', ok: true, mode: 'gate-Linux' },
  { run: 51379941573, pr: 3159, branch: 'w10403-host-load-holds', created: '2026-12-23T16:19:17Z', finished: '2026-12-23T16:32:04Z', ok: true, mode: 'gate-Linux' },
  { run: 51380013581, pr: 3206, branch: 'w10278-quit-keeps-last-op', created: '2026-12-23T16:19:37Z', finished: '2026-12-23T16:48:36Z', ok: true, mode: 'gate-Linux' },
  { run: 51382091137, pr: 3192, branch: 'w10462-snapshot-hash', created: '2026-12-23T16:29:14Z', finished: '2026-12-23T16:49:11Z', ok: true, mode: 'gate-Linux' },
  { run: 51386551608, pr: 3219, branch: 'w10551-tool-test-timeouts', created: '2026-12-23T16:50:10Z', finished: '2026-12-23T16:58:11Z', ok: true, mode: 'gate-Linux' },
  { run: 51381545347, pr: 3209, branch: 'w10616-windows-ctrl-c', created: '2026-12-23T16:26:39Z', finished: '2026-12-23T17:01:34Z', ok: true, mode: 'gate-Linux' },
  { run: 51381816095, pr: 3162, branch: 'w10407-bots-fetch-inventory-boxes', created: '2026-12-23T16:27:55Z', finished: '2026-12-23T17:23:48Z', ok: true, mode: 'gate-Linux' },
  { run: 51386612220, pr: 3160, branch: 'w10386-host-menu-presentation', created: '2026-12-23T16:50:27Z', finished: '2026-12-23T17:39:27Z', ok: true, mode: 'gate-Linux' },
  { run: 51396029147, pr: 3168, branch: 'w10408-swap-disabled-slots', created: '2026-12-23T17:35:18Z', finished: '2026-12-23T17:49:04Z', ok: true, mode: 'gate-Linux' },
  { run: 51394895443, pr: 3162, branch: 'w10407-bots-fetch-inventory-boxes', created: '2026-12-23T17:29:57Z', finished: '2026-12-23T17:49:30Z', ok: true, mode: 'gate-Linux' },
  { run: 51397985088, pr: 3227, branch: 'w10441-hover-power-charge', created: '2026-12-23T17:44:50Z', finished: '2026-12-23T17:58:09Z', ok: true, mode: 'gate-Linux' },
  { run: 51399591024, pr: 3231, branch: 'w10323-cheap-los-blockers', created: '2026-12-23T17:52:45Z', finished: '2026-12-23T18:28:13Z', ok: true, mode: 'gate-Linux' },
  { run: 51415388126, pr: 3242, branch: 'w10365-save-blueprint-lists', created: '2026-12-23T19:10:18Z', finished: '2026-12-23T19:22:38Z', ok: true, mode: 'gate-Windows' },
  { run: 51411116204, pr: 3173, branch: 'w10409-barge-start-anchor', created: '2026-12-23T18:49:04Z', finished: '2026-12-23T19:27:10Z', ok: true, mode: 'gate-Windows' },
];
const BREAK_3143: Pr = { branch: 'w10387-session-ended', head: 'head3143', merged: '2026-12-23T14:52:51Z', sha: 'e0b65fe5af' };
const FIX_3209: Pr = { branch: 'w10616-windows-ctrl-c', head: 'head3209', patch: '+fn ctrl_c_ends_a_served_session_and_a_service_stop_does_not() {', merged: '2026-12-23T17:36:07Z', sha: '8c3f614c6b', gate: 'failure' };

test('w10855 replay: session_end, broken on Windows only, gets one frantic fix request and no hold', async (t) => {
  const d = day(t, ffu, { start: '2026-12-23T15:00:00Z', test: SESSION, recs: SESSION_RECS, prs: { 3143: BREAK_3143, 3209: FIX_3209 } });
  await d.until('2026-12-23T16:07:00Z');
  assert.equal(d.store.work.size, 0, 'two branches are not enough');
  await d.until('2026-12-23T16:12:00Z');
  const filed = [...d.store.work.values()];
  assert.equal(filed.length, 1, 'filed within 4 minutes of the third branch failing');
  assert.equal(filed[0].priority, 'frantic');
  assert.match(filed[0].title, /^ffu main \[fixes-trunk\]: fix test broken on Windows: ffu-server\/session_end::/);
  assert.match(filed[0].brief, /it must pass on Windows/);
  await d.until('2026-12-23T17:35:00Z');
  filed[0].prs = [{ repo: ffu.repo, number: 3209, url: '', state: 'open' }] as never;
  await d.until('2026-12-23T17:38:00Z');
  d.store.putWork({ ...d.store.work.get(filed[0].id)!, status: 'done', updatedAt: '2026-12-23T17:38:00Z' });
  await d.until('2026-12-23T19:40:00Z');
  assert.equal(d.store.work.size, 1, 'and none again, though #3222 ran on the old main and failed after the fix');
  assert.equal(d.holds().length, 0);
  assert.deepEqual(d.cancelled, []);
});

test('w10855: an open request that names the test is raised to frantic instead', async (t) => {
  const d = day(t, ffu, { start: '2026-12-23T16:06:00Z', test: SESSION, recs: SESSION_RECS, prs: { 3143: BREAK_3143, 3209: FIX_3209 } });
  d.request('w10616', { title: 'ctrl_c_ends_a_served_session_and_a_service_stop_does_not fails on Windows' });
  await d.until('2026-12-23T16:12:00Z');
  assert.equal(d.store.work.get('w10616')!.priority, 'frantic');
  assert.equal(d.store.work.size, 1);
});

// w10855: tick_census on 2026-12-24. It checks a list, and three pull requests each forgot their own entry: w10834 was filed
// at 01:51:43Z for a test with nothing wrong with it. The messages as recorded, the second cut at 600 characters.
const CENSUS = 'ffu-sim/tick_census::every_station_tick_reader_is_classified';
const census = (n: number, id: number, line: number, sep: string, rest: string) =>
  `thread 'tick_census::every_station_tick_reader_is_classified' (${id}) panicked at crates${sep}ffu-sim${sep}tests${sep}it${sep}tick_census.rs:${line}:5: ${n} function(s) read a station's tick with no class in tick_census::table (docs/station-doze.md section 3): ${rest}`;
const CENSUS_RECS: Rec[] = [
  { run: 51465179905, pr: 3208, branch: 'w10432-research-points-message', created: '2026-12-23T23:37:41Z', finished: '2026-12-24T00:39:50Z', ok: false, mode: 'gate-Windows',
    message: census(1, 21456, 402, '\\', 'sector/research_gains.rs note_research_gain: [(60, "let tick = self.tick;"), (62, ".retain(|g| tick.saturating_sub(g.tick) < KEEP_TICKS);"), (64, "tick,")] note: run with `RUST_BACKTRACE=1`') },
  { run: 51473687650, pr: 3229, branch: 'w10444-platform-abilities', created: '2026-12-24T00:31:01Z', finished: '2026-12-24T00:49:11Z', ok: false, mode: 'gate-Linux',
    message: census(8, 118822, 402, '/', 'sector/abilities.rs cast_seats: [(1029, "fn cast_seats(&self, player: u32, kind: ItemId, tick: u64) -> Option<[Option<Lent>; 4]> {"), (1030, "let own = usize::try_from(self.own_ready_ships(player, kind, tick)).unwrap_or(usize::MAX);"), (1037, "let out = self.platform_lent(i, kind, tick);"), (1041, "x")]').slice(0, 600) },
  { run: 51483507887, pr: 3312, branch: 'w10531-duplicator-marked', created: '2026-12-24T01:33:49Z', finished: '2026-12-24T01:42:26Z', ok: false, mode: 'gate-Linux',
    message: census(1, 90113, 405, '/', 'ff1power.rs runs_phase2: [(4808, "pub fn runs_phase2(heartbeat: u64) -> bool {"), (4809, "heartbeat == 1 || (heartbeat >= CYCLE && heartbeat % CYCLE == 2)")] note: run with `RUST_BACKTRACE=1`') },
  { run: 51457570608, pr: 3284, branch: 'w10348-ff1-bug-guards', created: '2026-12-23T22:52:22Z', finished: '2026-12-23T23:44:09Z', ok: true, mode: 'gate-Windows' },
  { run: 51462877616, pr: 3144, branch: 'w10299-ff1-raid-clock', created: '2026-12-23T23:23:39Z', finished: '2026-12-23T23:47:50Z', ok: true, mode: 'gate-Windows' },
  { run: 51464998030, pr: 3156, branch: 'test/w10392-mp-regression-tests', created: '2026-12-23T23:36:32Z', finished: '2026-12-23T23:53:11Z', ok: true, mode: 'gate-Linux' },
  { run: 51465706692, pr: 3216, branch: 'w10368-save-pictures', created: '2026-12-23T23:40:55Z', finished: '2026-12-24T00:06:35Z', ok: true, mode: 'gate-Linux' },
  { run: 51465373984, pr: 3233, branch: 'w10442-map-transmitter-beams', created: '2026-12-23T23:38:53Z', finished: '2026-12-24T00:20:25Z', ok: true, mode: 'gate-Windows' },
  { run: 51472366579, pr: 3285, branch: 'w10351-circuit-guards', created: '2026-12-24T00:22:40Z', finished: '2026-12-24T00:39:32Z', ok: true, mode: 'gate-Linux' },
  { run: 51468138889, pr: 3284, branch: 'w10348-ff1-bug-guards', created: '2026-12-23T23:56:08Z', finished: '2026-12-24T00:49:54Z', ok: true, mode: 'gate-Linux' },
  { run: 51467411109, pr: 3303, branch: 'w10817-linux-build-throttle', created: '2026-12-23T23:51:29Z', finished: '2026-12-24T00:59:28Z', ok: true, mode: 'gate-Linux' },
  { run: 51472714907, pr: 3305, branch: 'w10812-gate-coverage', created: '2026-12-24T00:24:54Z', finished: '2026-12-24T01:00:07Z', ok: true, mode: 'gate-Windows' },
  { run: 51474635343, pr: 3245, branch: 'w10715-build-gate-closed-console', created: '2026-12-24T00:36:59Z', finished: '2026-12-24T01:06:19Z', ok: true, mode: 'gate-Linux' },
  { run: 51473959445, pr: 3238, branch: 'w10248-aim', created: '2026-12-24T00:32:43Z', finished: '2026-12-24T01:12:48Z', ok: true, mode: 'gate-Windows' },
  { run: 51471008465, pr: 3079, branch: 'w10215-valid-slots-cost', created: '2026-12-24T00:14:07Z', finished: '2026-12-24T01:16:23Z', ok: true, mode: 'gate-Windows' },
  { run: 51479001491, pr: 3236, branch: 'w10429-research-bot-beam', created: '2026-12-24T01:04:54Z', finished: '2026-12-24T01:27:01Z', ok: true, mode: 'gate-Linux' },
  { run: 51477709615, pr: 3173, branch: 'w10409-barge-start-anchor', created: '2026-12-24T00:56:33Z', finished: '2026-12-24T01:35:00Z', ok: true, mode: 'gate-Windows' },
  { run: 51473589647, pr: 3306, branch: 'w10812-oom-retry', created: '2026-12-24T00:30:27Z', finished: '2026-12-24T01:40:15Z', ok: true, mode: 'gate-Linux' },
];

test('w10855 replay: tick_census, failing on each of three branches for its own missing entry, gets no request and no hold', async (t) => {
  const d = day(t, ffu, { start: '2026-12-24T01:30:00Z', test: CENSUS, recs: CENSUS_RECS });
  await d.until('2026-12-24T02:30:00Z');
  assert.deepEqual([...d.store.work.values()].map((w) => w.title), []);
  assert.equal(d.holds().length, 0);
  assert.ok(d.log.some((l) => l.includes(CENSUS) && l.includes('names something of its own')), d.log.join('\n'));
});

// A real flake's messages (ffu-client's desync consent test): the same assertion, in each runner's own random folders.
const leak = (dir: string, n: string) => `thread 'desync::tests::consent' (${n}) panicked at crates/ffu-client/src/desync.rs:306:9: assertion \`left == right\` failed: ["${dir}/crashes/desync-ffu-${n}-1.json"] left: 1 right: 0`;
for (const [c, name, messages, modes] of [
  [ffu, 'ffu-client/ffu_client::desync::tests::a_report_waits_for_the_players_consent', [
    leak('F:\\\\ffw\\\\ffu-runners\\\\ffu-beast-2\\\\_work\\\\_temp\\\\ffu-leak-check.p0AmaZ\\\\u3ywdbo1d\\\\ffu-client-desync-KpMf61', '10').replaceAll('/crashes/', '\\\\crashes\\\\'),
    leak('F:\\\\ffw\\\\ffu-runners\\\\ffu-lothdesktop\\\\_work\\\\_temp\\\\ffu-leak-check.DThWaf\\\\uabcdefgh\\\\ffu-client-desync-QrStuv', '7').replaceAll('/crashes/', '\\\\crashes\\\\'),
    leak('/opt/actions-runner/_work/_temp/ffu-leak-check.NrFqQD/uywr15gxv/ffu-client-desync-YmJQqn', '1'),
  ], ['gate-Windows', 'gate-Windows', 'gate-Linux']],
  [ff1, 'FinalFactory.Tests.HeartbeatTests.CatchesUpAfterAStall', [
    'Expected: less than 50 But was: 61.25 at FinalFactory.Tests.HeartbeatTests.CatchesUpAfterAStall () [0x0001a] in /opt/actions-runner/_work/FinalFactory/Assets/Tests/HeartbeatTests.cs:88',
    'Expected: less than 50 But was: 58 at FinalFactory.Tests.HeartbeatTests.CatchesUpAfterAStall () [0x0001a] in F:\\runner\\_work\\FinalFactory\\Assets\\Tests\\HeartbeatTests.cs:88',
    'Expected: less than 50 But was: 143.5 at FinalFactory.Tests.HeartbeatTests.CatchesUpAfterAStall () [0x0001a] in D:\\build\\Assets\\Tests\\HeartbeatTests.cs:91',
  ], ['EditMode', 'EditMode', 'EditMode']],
] as const) {
  test(`w10855 ${c.repo.split('/')[1]}: a flake whose messages differ only in numbers, times and folders still gets its one high request`, async (t) => {
    const at = (m: number) => iso(ms('2026-12-20T10:00:00Z') + m * MIN);
    const one = (run: number, m: number, ok: boolean, mode: string, message?: string): Rec => ({ run, pr: 5000 + run, branch: `b${run}`, created: at(m), finished: at(m + 15), ok, mode, ...(message ? { message } : {}) });
    const recs = [one(1, 0, false, modes[0], messages[0]), one(2, 5, true, modes[0]), one(3, 6, true, modes[0]), one(4, 10, false, modes[1], messages[1]), one(5, 20, false, modes[2], messages[2]), one(6, 21, true, modes[2]), one(7, 22, true, modes[2])];
    const d = day(t, c, { start: at(30), test: name, recs });
    await d.until(at(60));
    assert.deepEqual([...d.store.work.values()].map((w) => [w.priority, /fix intermittent test/.test(w.title)]), [['high', true]]);
    assert.equal(d.holds().length, 0);
  });
}

test('w10855 osOfMode, failureNames, failForOwnReasons', () => {
  assert.deepEqual(['gate-Linux', 'test-Windows', 'check-oracle-Linux', 'EditMode', '', undefined, null].map(osOfMode), ['Linux', 'Windows', 'Linux', undefined, undefined, undefined, undefined]);
  assert.deepEqual(failureNames('panicked at crates/ffu-sim/tests/it/tick_census.rs:405:5: ff1power.rs runs_phase2 after 240s in note_research_gain, BeltTests'), ['tick_census.rs', 'ff1power.rs', 'note_research_gain', 'BeltTests']);
  assert.deepEqual(failureNames('left_side of some_na', true), ['left_side'], 'the word the cut fell in is left out');
  assert.deepEqual(failureNames('/tmp/random_folder/x/belts.rs:3 and C:\\Users\\some_person\\belts.rs:4'), ['belts.rs']);
  const f = (branch: string, ...names: string[]): TestFailure => ({ run: 1, branch, at: '', test: 'x', error: '', names });
  assert.equal(failForOwnReasons([f('a', 'both', 'one'), f('b', 'both', 'two')]), true);
  assert.equal(failForOwnReasons([f('a', 'both', 'one'), f('b', 'both', 'two'), f('c', 'both')]), false, 'one with nothing of its own');
  assert.equal(failForOwnReasons([f('a', 'one'), f('b', 'one'), f('c', 'two')]), false, 'two alike');
  assert.equal(failForOwnReasons([f('a', 'one'), f('a', 'two')]), false, 'one branch says nothing');
  assert.equal(failForOwnReasons([f('a'), f('b')]), false);
});

// w11144: the three gate runs of 2026-12-24 whose crosscheck failures were filed as w11137 "fails now and then". Run, branch,
// times and log lines are GitHub's (timestamps off); the passes between them are made up, as any two other branches' are.
const GOLDEN = 'ffu-headless/crosscheck_golden::the_gate_crosscheck_every_scenario_matches_its_golden_trace_at_one_thread';
const goldenMsg = (thread: number, runner: string, rest: string) =>
  `thread 'crosscheck_golden::the_gate_crosscheck_every_scenario_matches_its_golden_trace_at_one_thread' (${thread}) panicked at crates/ffu-headless/tests/it/crosscheck_golden.rs:136:5:\n1 of 35 scenarios differ from their golden trace or across thread counts (1). A change meant to move a trace declares a per-PR re-pin (\`ffu-headless crosscheck --scenario <name> --threads 1 --golden golden/crosscheck --repin <request-or-branch-id> --reason "<why>"\`) instead of editing golden/crosscheck/*.csv directly (w10759), and proves the cause in its pull request:\nworld-ff1 (exit status: 1):\n##[error]world-ff1 on linux/x86_64 (${runner}) at 4 threads differs from golden/crosscheck/world-ff1.csv at ${rest}`;
const GOLDEN_FAILS: Rec[] = [
  { run: 51616625104, pr: 3436, branch: 'w10677-raid-notice', created: '2026-12-24T15:38:40Z', finished: '2026-12-24T16:24:57Z', ok: false, mode: 'gate-Linux', message: goldenMsg(26645, 'ffghr-loth2400-ffu3-d2e71b18', 'tick 3: e2bfa0d2e2cc0ecb where 25a6e585093a1ba8 was expected') },
  { run: 51621621485, pr: 3448, branch: 'w10295-signal-per-grid', created: '2026-12-24T16:08:52Z', finished: '2026-12-24T17:46:49Z', ok: false, mode: 'gate-Linux', message: goldenMsg(26363, 'ffghr-loth2400-ffu1-6c59a1b3', 'tick 7: bc5ab05ef3893588 where 0c6efd6d503b6deb was expected') },
  { run: 51622061281, pr: 3439, branch: 'w10603-own-share', created: '2026-12-24T16:11:31Z', finished: '2026-12-24T16:51:05Z', ok: false, mode: 'gate-Linux', message: goldenMsg(747618, 'ffu-biscuit', 'tick 3: c69509196982aac6 where 7c806b43c63cae24 was expected') },
];
const GOLDEN_RECS: Rec[] = [
  ...GOLDEN_FAILS,
  { run: 51617000001, pr: 3401, branch: 'other-a', created: '2026-12-24T15:50:00Z', finished: '2026-12-24T16:30:00Z', ok: true, mode: 'gate-Linux' },
  { run: 51617000002, pr: 3402, branch: 'other-b', created: '2026-12-24T16:00:00Z', finished: '2026-12-24T16:40:00Z', ok: true, mode: 'gate-Linux' },
];
const flakyItem = (verdict: string, run: number) => `FFU-FLAKY {"test": "${GOLDEN}", "verdict": "${verdict}", "blocks": true, "crate": "crates/ffu-headless", "where": "pull_request", "job": "gate", "os": "Linux", "run_url": "https://github.com/Final-Factory/ffu/actions/runs/${run}"}`;
const broken = (run: number, tip: string) => [`run_tests_parallel: rerun alone: ${GOLDEN}: FAILED (broken)`, flakyItem('broken', run), `##[error]${GOLDEN} failed again when it ran alone: a real break`, `inherited: 1 failing tests; each runs at main's tip ${tip} (the merge's first parent)`];
const ownLog = (run: number, tip: string) => [...broken(run, tip), `##[error]${GOLDEN} passes at main's tip ${tip}: this pull request breaks it.`].join('\n');
const inheritedLog = (run: number, tip: string) => [...broken(run, tip), `##[warning]${GOLDEN} fails at main's tip ${tip} too: main is red on it, not this pull request. Main's batch and its culprit job own the fix.`].join('\n');
const passedLog = (run: number) => [`run_tests_parallel: rerun alone: ${GOLDEN}: passed (flaky)`, flakyItem('flaky', run)].join('\n');
const GOLDEN_JOBS = {
  51616625104: { gate: ownLog(51616625104, 'f3a3b97a93') },
  51621621485: { 'gate-linux': ownLog(51621621485, 'fc6dadd879') },
  51622061281: { gate: inheritedLog(51622061281, '5bb70a6bd0') },
};
const goldenDay = (t: Parameters<typeof day>[0], o: Partial<Parameters<typeof day>[2]> = {}) =>
  day(t, ffu, { start: '2026-12-24T16:20:00Z', test: GOLDEN, recs: GOLDEN_RECS, prs: { 3439: { branch: 'w10603-own-share', head: '1c58668d88', base: 'w10261-import-mobile-stations' } }, jobs: GOLDEN_JOBS, ...o });

test('w11144 replay: three pull requests whose own changes break the golden trace get no "fails now and then" request', async (t) => {
  const d = goldenDay(t);
  await d.until('2026-12-24T18:10:00Z');
  assert.deepEqual([...d.store.work.values()].map((w) => w.title), []);
  assert.equal(d.holds().length, 0);
  assert.deepEqual([...d.logReads].sort(), [51616625104, 51621621485, 51622061281], 'each log is read once, not every look');
});

test('w11144: a base that was retargeted to main still counts as stacked while main does not have its commit', async (t) => {
  const d = goldenDay(t, { prs: {} , recs: GOLDEN_RECS.map((r) => (r.pr === 3439 ? { ...r, pr: undefined } : r)) });
  await d.until('2026-12-24T18:10:00Z');
  assert.equal(d.store.work.size, 0);
});

test('w11144: reruns that passed alone, no verdict, unreadable logs and a red main commit still file exactly one request', async (t) => {
  const all = (f: (run: number) => string) => Object.fromEntries(GOLDEN_FAILS.map((r) => [r.run, { gate: f(r.run) }]));
  const cases: [string, Partial<Parameters<typeof day>[2]>][] = [
    ['passed alone', { jobs: all(passedLog) }],
    ['passed alone on one leg, broken on another', { jobs: Object.fromEntries(GOLDEN_FAILS.map((r) => [r.run, { 'gate-linux': passedLog(r.run), 'gate-windows': ownLog(r.run, 'f3a3b97a93') }])) }],
    ['no verdict', { jobs: all(() => 'nothing here') }],
    ['logs GitHub does not have', { jobs: all(() => '') }],
    ['failed again, not tried on main', { jobs: all((run) => broken(run, 'f3a3b97a93').join('\n')) }],
    ['fails on main itself', { jobs: all((run) => inheritedLog(run, 'f3a3b97a93')), onTrunk: ['f3a3b97a93'], prs: Object.fromEntries(GOLDEN_FAILS.map((r) => [r.pr!, { branch: r.branch, head: 'h' }])) }],
  ];
  await Promise.all(
    cases.map(async ([what, o]) => {
      const d = goldenDay(t, o);
      await d.until('2026-12-24T18:10:00Z');
      const filed = [...d.store.work.values()].map((w) => w.title);
      assert.equal(filed.length, 1, `${what}: ${filed.join('; ')}`);
      assert.match(filed[0]!, /^ffu main: fix intermittent test ffu-headless\/crosscheck_golden::/, what);
      assert.equal(d.holds().length, 0, what);
    }),
  );
});

test('w11144: a pull request that breaks the test itself does not make up the third branch', async (t) => {
  const d = goldenDay(t, { jobs: { ...GOLDEN_JOBS, 51621621485: { 'gate-linux': passedLog(51621621485) }, 51622061281: { gate: passedLog(51622061281) } } });
  await d.until('2026-12-24T18:10:00Z');
  assert.equal(d.store.work.size, 0);
});

test('w11144: with no pass on main the test holds as before, whatever the reruns say, and no log is read for it', async (t) => {
  const d = goldenDay(t, { recs: GOLDEN_FAILS });
  await d.until('2026-12-24T17:50:00Z');
  assert.equal(d.holding().length, 1);
  assert.deepEqual(d.logReads, []);
});
