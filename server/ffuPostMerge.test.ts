import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { useFakeVault } from './testVault.ts';
import type { Config } from './config.ts';
import { JOB_SKIPPED, ghMasterBatch, parseJobs, type BatchRun, type MasterBatchGh, type PrFacts, type RunJob } from './masterBatch.ts';
import { CULPRIT_JOB, FfuPostMergeWatch, ffuPostMergeSettings, parsePostMergeVerdict, type PostMergeVerdict, RUNS_PER_PAGE } from './ffuPostMerge.ts';
import type { RunResult } from './proc.ts';
import type { RevertOpened } from './batchRevert.ts';
import type { Requester, UserInfo, WorkItem } from '../shared/types.ts';

// The end-to-end test starts orchestrators on the real Agents with the scripted fake SDK.
useFakeVault();
setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

/**
 * The ffu post-merge watch (w4930, docs/intake.md "ffu post-merge reverts"): the POSTMERGE_VERDICT line of ffu ci.yml's
 * culprit job (tools/ci-runners/postmerge_culprit.py in ffu), a reverted PR handed back to its request, every verdict a
 * person must look at sent to the ops people, and each run handled once. GitHub is faked; the last test runs through the
 * real orchestrators.
 */

const NOW = Date.now();
const REPO = 'Final-Factory/ffu';
const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const sha = (c: string) => c.repeat(40);
const TIP = sha('a');
const CULPRIT = sha('b');
const REVERT = sha('c');

// What postmerge_culprit.py's finish() prints for a revert (its dict: tip, branch, check, checks, culprit, pr, revert, verdict, why, good).
const verdict = (o: Record<string, unknown> = {}) => ({
  tip: TIP,
  branch: 'main',
  check: "bash '/tmp/postmerge/postmerge_check.sh' test clippy hash",
  checks: [{ commit: TIP, passed: false }, { commit: CULPRIT, passed: false }],
  culprit: CULPRIT,
  pr: 921,
  revert: REVERT,
  verdict: 'reverted',
  why: 'bbbbbbbbbb (the first failing commit after dddddddddd) reverted by cccccccccc',
  good: sha('d'),
  dispatched: 'ci.yml',
  ...o,
});
const ts = '2026-11-20T18:58:03.1234567Z';
const logOf = (v: unknown) => `${ts} check at aaaaaaaaaa: FAIL (exit 1)\n${ts} POSTMERGE_VERDICT ${JSON.stringify(v)}\n${ts} Post job cleanup.\n`;

const run = (id: number, o: Partial<BatchRun> = {}): BatchRun => ({
  id,
  attempt: 1,
  sha: TIP,
  status: 'completed',
  conclusion: 'failure',
  createdAt: new Date(NOW - 3_600_000 + id * 1000).toISOString(),
  updatedAt: new Date(NOW - 1_800_000 + id * 1000).toISOString(),
  url: `https://github.com/${REPO}/actions/runs/${id}`,
  ...o,
});

class FakeGh implements MasterBatchGh {
  list: BatchRun[] = [];
  logs = new Map<number, string | typeof JOB_SKIPPED | Error | undefined>();
  prs = new Map<number, PrFacts | Error>();
  /** w8162: runs of a workflow other than ci.yml (culprit.yml); `list` is ci.yml's. */
  lists = new Map<string, BatchRun[] | Error>();
  jobsOf = new Map<number, RunJob[] | Error>();
  jobLogById?: (repo: string, jobId: number) => Promise<string | { missing: true }>;
  calls: string[] = [];
  async runs(repo: string, workflow: string) {
    this.calls.push(`runs ${repo} ${workflow}`);
    const l = this.lists.get(workflow);
    if (l instanceof Error) throw l;
    return l ?? (workflow === 'ci.yml' ? this.list : []);
  }
  async jobs(_repo: string, id: number) {
    this.calls.push(`jobs ${id}`);
    const j = this.jobsOf.get(id);
    if (j instanceof Error) throw j;
    return j ?? [];
  }
  async jobLog(_repo: string, id: number) {
    this.calls.push(`log ${id}`);
    const l = this.logs.get(id);
    if (l instanceof Error) throw l;
    return l;
  }
  async pr(_repo: string, n: number) {
    this.calls.push(`pr ${n}`);
    const p = this.prs.get(n);
    if (p instanceof Error) throw p;
    return p;
  }
}

// ---------------------------------------------------------------- parsing

test('w4930: parsePostMergeVerdict reads the line postmerge_culprit.py prints, the last one, and refuses what it cannot trust', () => {
  const v = parsePostMergeVerdict(logOf(verdict()))!;
  assert.deepEqual([v.verdict, v.tip, v.branch, v.culprit, v.pr, v.revert], ['reverted', TIP, 'main', CULPRIT, 921, REVERT]);
  assert.equal(parsePostMergeVerdict(`POSTMERGE_VERDICT ${JSON.stringify(verdict({ verdict: 'no culprit', culprit: null, pr: null, revert: null }))}\r\n`)!.verdict, 'no culprit', 'no prefix, CRLF');
  assert.equal(parsePostMergeVerdict(`${logOf(verdict({ pr: 1 }))}${logOf(verdict({ pr: 2 }))}`)!.pr, 2, 'the last line');
  // An echoed line is not the verdict; nor is a broken one, a missing verdict or a short tip.
  assert.equal(parsePostMergeVerdict(`${ts} + echo "POSTMERGE_VERDICT {}"`), undefined);
  assert.equal(parsePostMergeVerdict(`${ts} POSTMERGE_VERDICT {"tip":`), undefined);
  assert.equal(parsePostMergeVerdict(logOf(verdict({ verdict: null }))), undefined);
  assert.equal(parsePostMergeVerdict(logOf(verdict({ tip: 'abc' }))), undefined);
  // Bad fields are dropped, not trusted; an unknown verdict is kept as one, with its words.
  const bad = parsePostMergeVerdict(logOf(verdict({ pr: -3, culprit: 'nope', revert: 12, verdict: 'reverted twice', why: 'x\u001b[31m\ny' })))!;
  assert.deepEqual([bad.pr, bad.culprit, bad.revert, bad.verdict, bad.said], [null, null, null, 'unknown', 'reverted twice']);
  assert.ok(!/[\n\u001b]/.test(bad.why));
});

test('w4930: settings default to ffu ci.yml, on, and refuse a malformed repo or workflow', () => {
  assert.deepEqual(ffuPostMergeSettings({}), { enabled: true, repo: REPO, workflow: 'ci.yml', culpritWorkflow: 'culprit.yml' });
  assert.deepEqual(ffuPostMergeSettings({ ffuPostMerge: { enabled: false, repo: 'x y', workflow: 'ci.sh', culpritWorkflow: '../x' } }), { enabled: false, repo: REPO, workflow: 'ci.yml', culpritWorkflow: 'culprit.yml' });
});

test('w4930: the gh reads ask for main and the culprit job', async () => {
  const calls: string[] = [];
  const gh = ghMasterBatch(() => async (_cmd: string, args: string[]): Promise<RunResult> => {
    calls.push(args.join(' '));
    if (args.join(' ').includes('/jobs?')) return { code: 0, stdout: JSON.stringify({ jobs: [{ id: 7, name: 'macos' }, { id: 8, name: CULPRIT_JOB }] }), stderr: '' };
    if (args.join(' ').includes('/runs?')) return { code: 0, stdout: JSON.stringify({ workflow_runs: [] }), stderr: '' };
    return { code: 0, stdout: 'the log', stderr: '' };
  }, { branch: 'main', job: CULPRIT_JOB, perPage: 30 });
  await gh.runs(REPO, 'ci.yml');
  assert.equal(await gh.jobLog(REPO, 5), 'the log');
  assert.deepEqual(calls, [
    `api repos/${REPO}/actions/workflows/ci.yml/runs?branch=main&per_page=30`,
    `api repos/${REPO}/actions/runs/5/jobs?per_page=100`,
    `api --allow-escape-sequences repos/${REPO}/actions/jobs/8/logs`,
  ]);
});

// ---------------------------------------------------------------- the watch on a fake ledger

function setup(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-fpm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const cfg = { dataDir: dir } as unknown as Config;
  const work = new Map<string, WorkItem>();
  const told: { id: string; mark: string; text: string }[] = [];
  const people: { to: string[]; text: string }[] = [];
  const answer = new Map<string, 'reopened' | 'told' | 'already' | false>();
  const orchestrators = {
    tellPostMergeRevert: (id: string, a: { mark: string; line: string; text: string }) => {
      told.push({ id, mark: a.mark, text: a.text });
      return answer.get(id) ?? 'reopened';
    },
    toPeople: (to: readonly Requester[], text: string) => void people.push({ to: to.map((r) => r.userId), text }),
  };
  const known = new Map([BEN, LOTH].map((r) => [r.userId, r]));
  const identity = { systemPayer: () => BEN, requester: (id?: string) => (id ? known.get(id) : undefined) };
  const gh = new FakeGh();
  const clock = { t: NOW };
  const make = (reverts?: FakeReverts, onVerdict?: (repo: string, v: PostMergeVerdict) => void, linuxGpuSince?: () => Promise<string | null>) =>
    new FfuPostMergeWatch({ cfg, store: { work } as never, identity: identity as never, orchestrators: orchestrators as never, gh, reverts, onVerdict, linuxGpuSince, now: () => clock.t });
  return { dir, work, told, people, answer, gh, make, clock };
}

const item = (id: string, o: Partial<WorkItem> = {}): WorkItem =>
  ({ id, title: id, brief: 'x', status: 'done', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], createdAt: '', updatedAt: '', sessionIds: [], overlaps: [], asks: 0, log: [], ...o }) as WorkItem;

test('w4930: a reverted verdict goes to the request that lists the reverted PR, once per run', async (t) => {
  const { work, told, people, gh, make } = setup(t);
  work.set('w900', item('w900', { prs: [{ repo: REPO, number: 921, state: 'merged', via: 'line' }] }));
  // The same PR number in the game repo is another request's: never told.
  work.set('w901', item('w901', { prs: [{ repo: 'Final-Factory/FinalFactory', number: 921, state: 'merged', via: 'line' }] }));
  gh.list = [run(10)];
  gh.logs.set(10, logOf(verdict()));
  const w = make();
  const did = await w.tick();
  assert.deepEqual(told.map((x) => x.id), ['w900'], did.join('; '));
  assert.equal(told[0].mark, 'ffu post-merge run 10 reverted bbbbbbbbbb');
  assert.ok(told[0].text.includes('PR #921') && told[0].text.includes('cccccccccc') && told[0].text.includes(`https://github.com/${REPO}/actions/runs/10`));
  assert.deepEqual(people, [], 'nobody else hears a routed revert');
  // Looked at again, and after a restart (the state file): the run is not handled twice.
  await w.tick();
  await make().tick();
  assert.equal(told.length, 1);
  assert.equal(gh.calls.filter((c) => c === 'log 10').length, 1);
});

test('w4930: a reverted PR found by its description\'s Request line', async (t) => {
  const { work, told, gh, make } = setup(t);
  work.set('w930', item('w930'));
  gh.list = [run(11)];
  gh.logs.set(11, logOf(verdict({ pr: 950 })));
  gh.prs.set(950, { body: 'Fixes the thing.\n\nRequest: w930\n', title: 'T', url: '', author: 'a' });
  await make().tick();
  assert.deepEqual(told.map((x) => x.id), ['w930']);
});

test('w4930: a PR read that fails is read again at the next look, not sent to a person', async (t) => {
  const { work, told, people, gh, make } = setup(t);
  work.set('w930', item('w930'));
  gh.list = [run(12)];
  gh.logs.set(12, logOf(verdict({ pr: 950 })));
  gh.prs.set(950, new Error('HTTP 502'));
  const w = make();
  await w.tick();
  assert.deepEqual([told.length, people.length], [0, 0]);
  gh.prs.set(950, { body: 'Part of: w930', title: 'T', url: '', author: 'a' });
  await w.tick();
  assert.deepEqual(told.map((x) => x.id), ['w930']);
});

test('w10867: a log GitHub does not have is asked for once an hour once its run ended an hour ago, and still acted on when it comes', async (t) => {
  const { work, told, gh, make, clock } = setup(t);
  work.set('w930', item('w930', { prs: [{ repo: REPO, number: 921, state: 'merged', via: 'line' }] }));
  const missing = new Error('gh api --allow-escape-sequences: gh: HTTP 404');
  const old = { updatedAt: new Date(NOW - 2 * 3_600_000).toISOString() };
  gh.list = [run(13, old), run(14), run(15, old)];
  gh.logs.set(13, missing);
  gh.logs.set(14, missing); // ended half an hour ago: its log may still come
  gh.logs.set(15, new Error('HTTP 502')); // not an answer about the log
  const reads = (id: number) => gh.calls.filter((c) => c === `log ${id}`).length;
  const w = make();
  await w.tick();
  clock.t += 3 * 60_000;
  await w.tick();
  assert.deepEqual([reads(13), reads(14), reads(15)], [1, 2, 2]);
  clock.t += 60 * 60_000;
  gh.logs.set(13, logOf(verdict()));
  await w.tick();
  assert.equal(reads(13), 2);
  assert.deepEqual(told.map((x) => x.id), ['w930']);
});

test('w4930: what a person must look at reaches the ops people: not reverted, no culprit, no request, no verdict, an unknown verdict', async (t) => {
  const { work, told, people, answer, gh, make } = setup(t);
  // A cancelled request: tellPostMergeRevert answers false (the real one is tested at the end).
  answer.set('w902', false);
  work.set('w902', item('w902', { status: 'cancelled', prs: [{ repo: REPO, number: 77, state: 'merged', via: 'line' }] }));
  const cases: [number, string | undefined, RegExp][] = [
    [20, logOf(verdict({ verdict: 'not reverted', revert: null, why: 'the culprit bbbbbbbbbb is itself a post-merge revert: a person decides' })), /did NOT revert it: the culprit bbbbbbbbbb is itself a post-merge revert/],
    [21, logOf(verdict({ verdict: 'no culprit', culprit: null, pr: null, revert: null, why: 'no green run of the post-merge checks on this branch to bisect from' })), /found no merge to blame: no green run/],
    [22, logOf(verdict({ pr: 4040 })), /PR #4040 .* was reverted by cccccccccc on main, but no request lists it/],
    [23, logOf(verdict({ pr: null })), /names no pull request/],
    [24, logOf(verdict({ pr: 77 })), /its request w902 \(cancelled\) cannot take it/],
    [25, `${ts} error: the runner lost its connection\n`, /printed no POSTMERGE_VERDICT line/],
    [26, logOf(verdict({ verdict: 'half reverted' })), /a verdict FF Factory does not know \("half reverted"\)/],
  ];
  for (const [id, log] of cases) {
    gh.list.push(run(id));
    gh.logs.set(id, log);
  }
  gh.prs.set(4040, { body: 'no request line', title: 'T', url: '', author: 'a' });
  const w = make();
  await w.tick();
  assert.equal(people.length, cases.length, people.map((p) => p.text).join('\n'));
  for (const [i, [id, , re]] of cases.entries()) {
    const p = people[i];
    assert.deepEqual(p.to, ['lothsahn', 'ben'], 'the ops people (OPS_PEOPLE)');
    assert.ok(p.text.startsWith('[ffu post-merge] A person must look:') && p.text.includes(`run ${id} `) && re.test(p.text), `${id}: ${p.text}`);
  }
  assert.deepEqual(told.map((x) => x.id), ['w902'], 'asked, since it lists PR #77, and it could not take it');
  await w.tick();
  assert.equal(people.length, cases.length, 'each run once');
});

test('w4930: not reproduced, already reverted, a dry run, a skipped culprit job and a run with none tell nobody', async (t) => {
  const { told, people, gh, make } = setup(t);
  gh.list = [run(30), run(31), run(32), run(33, { conclusion: 'success' }), run(34, { conclusion: 'success' }), run(35, { status: 'in_progress', conclusion: null })];
  gh.logs.set(30, logOf(verdict({ verdict: 'not reproduced', culprit: null, pr: null, revert: null })));
  gh.logs.set(31, logOf(verdict({ verdict: 'already reverted' })));
  gh.logs.set(32, logOf(verdict({ verdict: 'would revert' })));
  gh.logs.set(33, JOB_SKIPPED);
  gh.logs.set(34, undefined);
  const did = await make().tick();
  assert.deepEqual([told.length, people.length], [0, 0], did.join('; '));
  assert.ok(!gh.calls.includes('log 35'), 'a run still going is read when it finishes');
});

// w8718: what ffu's tools/ci-runners/culprit_queue.py prints (its turn(), ffu #2031, w8713) when a newer red's bisect covers
// this one: the job ran no check. On 2026-12-06 that would have been several "verdict FF Factory does not know" a day.
const superseded = (o: Record<string, unknown> = {}) => ({
  tip: TIP,
  branch: 'main',
  check: '',
  checks: [],
  culprit: null,
  pr: null,
  revert: null,
  verdict: 'superseded',
  why: 'culprit run 47685885894 bisects the newer red of ci run 47680065487 at bfd27a7676 and covers this one (ci run 47637913784 attempt 1, early, a7cb4849d8): it bisects check-oracle over a range that holds this one. No check ran here',
  superseded_by: 47685885894,
  ...o,
});

test('w8718: a superseded culprit run opens no revert, tells nobody and stays out of the test history', async (t) => {
  const { work, told, people, gh, make } = setup(t);
  // A request that lists a PR: a superseded line that names one (it never does) still reverts nothing.
  work.set('w900', item('w900', { prs: [{ repo: REPO, number: 921, state: 'merged', via: 'line' }] }));
  gh.list = [run(36, { conclusion: 'success' }), run(37, { conclusion: 'success' }), run(38)];
  gh.logs.set(36, `${ts} not superseded yet\n${ts} POSTMERGE_VERDICT ${JSON.stringify(superseded())}\n`);
  gh.logs.set(37, logOf(superseded({ pr: 921, culprit: CULPRIT, superseded_by: 'the newest' })));
  gh.logs.set(38, logOf(verdict({ verdict: 'not reproduced', culprit: null, pr: null, revert: null })));
  const reverts = new FakeReverts();
  const kept: string[] = [];
  const w = make(reverts, (_repo, v) => void kept.push(v.verdict));
  const did = await w.tick();
  assert.deepEqual([people.length, told.length, reverts.asked.length], [0, 0, 0], did.join('; '));
  assert.deepEqual(kept, ['not reproduced'], 'only a run that judged the commit reaches the test history');
  assert.ok(did.includes('run 36: superseded by culprit run 47685885894, nobody told'), did.join('; '));
  assert.ok(did.includes('run 37: superseded, nobody told'), did.join('; '));
  // Handled once: the next look reads neither log again.
  gh.calls.length = 0;
  await w.tick();
  assert.ok(!gh.calls.some((c) => c === 'log 36' || c === 'log 37'), gh.calls.join('; '));
  const v = parsePostMergeVerdict(logOf(superseded()))!;
  assert.deepEqual([v.verdict, v.said, v.tip, v.supersededBy, v.culprit, v.pr, v.revert], ['superseded', 'superseded', TIP, 47685885894, null, null, null]);
  assert.equal(parsePostMergeVerdict(logOf(verdict()))!.supersededBy, null);
});

test('w4930: a run finished more than 48 hours ago is never acted on', async (t) => {
  const { people, gh, make } = setup(t);
  gh.list = [run(40, { updatedAt: new Date(NOW - 49 * 3_600_000).toISOString() })];
  gh.logs.set(40, logOf(verdict({ verdict: 'no culprit' })));
  await make().tick();
  assert.equal(people.length, 0);
  assert.ok(!gh.calls.includes('log 40'));
});

// ---------------------------------------------------------------- through the real orchestrators

test('w4930: end to end on the real ledger: a done request is reopened with the re-land note, an open one keeps its state, once per mark', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-fpm-e2e-'));
  const users: UserInfo[] = [{ ...BEN, role: 'owner' }, { ...LOTH, role: 'owner' }];
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'master',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    intake: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => users));
  agents.boot();
  (agents.orchestrators as unknown as { d: { gatherMs: number } }).d.gatherMs = 20;
  const o = agents.orchestrators;
  t.after(async () => {
    o.close();
    agents.close(); // w6152: Agents' timers stop before the folder goes (w5915: a release pass wrote into a removed transcript, ENOENT).
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const stamp = new Date(NOW).toISOString();
  const base = { priority: 'normal' as const, keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, createdAt: stamp, updatedAt: stamp, sessionIds: [], overlaps: [], asks: 0, log: [] };
  store.putWork({ ...base, id: 'w50', title: 'Faster belts in ffu', brief: 'x', status: 'done', prs: [{ repo: REPO, number: 921, state: 'merged', via: 'line' }] } as WorkItem);
  store.putWork({ ...base, id: 'w51', title: 'Still going', brief: 'x', status: 'active', prs: [{ repo: REPO, number: 922, state: 'merged', via: 'line' }] } as WorkItem);
  store.putWork({ ...base, id: 'w52', title: 'Dropped', brief: 'x', status: 'cancelled', prs: [{ repo: REPO, number: 923, state: 'merged', via: 'line' }] } as WorkItem);
  const gh = new FakeGh();
  gh.list = [run(100), run(101), run(102)];
  gh.logs.set(100, logOf(verdict()));
  gh.logs.set(101, logOf(verdict({ pr: 922, culprit: sha('e') })));
  gh.logs.set(102, logOf(verdict({ pr: 923, culprit: sha('f') })));
  const w = new FfuPostMergeWatch({ cfg, store, identity: agents.identity, orchestrators: o, gh, now: () => NOW });
  const did = await w.tick();
  const w50 = store.work.get('w50')!;
  assert.equal(w50.status, 'new', did.join('; '));
  assert.ok(w50.reopenedAt, 'reopened: its earlier DONEs and the reverted PR no longer count');
  assert.deepEqual(w50.prs, []);
  assert.ok(w50.log.some((l) => l.includes('ffu post-merge run 100 reverted bbbbbbbbbb: PR #921 broke ffu main') && l.includes('reopened')));
  assert.ok(w50.notes?.some((n) => n.text.includes('Land the fix again') && n.text.includes('git revert cccccccccc')), 'the next worker\'s brief carries how to re-land');
  const w51 = store.work.get('w51')!;
  assert.equal(w51.status, 'active');
  assert.ok(w51.log.some((l) => l.includes('ffu post-merge run 101 reverted eeeeeeeeee')));
  // A cancelled request is not reopened by a machine: the ops people hear it instead.
  assert.equal(store.work.get('w52')!.status, 'cancelled');
  assert.ok(did.some((d) => d.startsWith('run 102: told lothsahn, ben')), did.join('; '));
  // The same mark again changes nothing.
  assert.equal(o.tellPostMergeRevert('w50', { mark: 'ffu post-merge run 100 reverted bbbbbbbbbb', line: 'again', text: 't' }), 'already');
  assert.equal(store.work.get('w50')!.log.filter((l) => l.includes('ffu post-merge run 100')).length, 1);
});

// ---------------------------------------------------------------- w7754: a named culprit's revert is a pull request

class FakeReverts {
  asked: { repo: string; pr: number; body: string; by: string; tip?: string }[] = [];
  answer: RevertOpened = { ok: true, number: 1601, url: `https://github.com/${REPO}/pull/1601`, repeat: false };
  async open(a: { repo: string; pr: number; title?: string; body: string; by: string; tip?: string }): Promise<RevertOpened> {
    this.asked.push({ repo: a.repo, pr: a.pr, body: a.body, by: a.by, tip: a.tip });
    return this.answer;
  }
  attached: string[] = [];
  attach(repo: string, pr: number, ids: readonly string[]) {
    this.attached.push(`${repo}#${pr} ${ids.join(',')}`);
  }
}

test('w7754: a named culprit gets FF Factory revert PR, and its request is told to land the fix again, not to revert', async (t) => {
  const { work, told, people, gh, make } = setup(t);
  work.set('w900', item('w900', { prs: [{ repo: REPO, number: 921, state: 'merged', via: 'line' }] }));
  gh.list = [run(50)];
  gh.logs.set(50, logOf(verdict({ verdict: 'named', revert: null, why: 'bbbbbbbbbb is the first failing commit after dddddddddd' })));
  const reverts = new FakeReverts();
  const w = make(reverts);
  await w.tick();
  assert.equal(reverts.asked.length, 1);
  assert.deepEqual([reverts.asked[0].repo, reverts.asked[0].pr, reverts.asked[0].by], [REPO, 921, "ffu's post-merge run 50"]);
  assert.ok(reverts.asked[0].body.startsWith('Reverts #921.\n') && reverts.asked[0].body.includes('first failing commit'));
  assert.deepEqual(told.map((x) => [x.id, x.mark]), [['w900', 'ffu post-merge revert PR #1601 of PR #921']]);
  assert.ok(told[0].text.includes('do not revert it yourself') && told[0].text.includes('PR #1601'), told[0].text);
  assert.ok(told[0].text.includes('Only if FF Factory tells this request it could not merge it') && told[0].text.includes('revert PR #921 by hand'), told[0].text);
  assert.deepEqual(reverts.attached, [`${REPO}#921 w900`], 'told if the revert cannot merge');
  assert.deepEqual(people, []);
  await w.tick();
  await make(reverts).tick();
  assert.equal(reverts.asked.length, 1, 'each run once');
});

test('w7754: a named culprit FF Factory cannot revert goes to the ops people; a repeat tells nobody', async (t) => {
  const { work, told, people, gh, make } = setup(t);
  work.set('w900', item('w900', { prs: [{ repo: REPO, number: 921, state: 'merged', via: 'line' }] }));
  const named = (o: Record<string, unknown> = {}) => logOf(verdict({ verdict: 'named', revert: null, ...o }));
  gh.list = [run(60), run(61)];
  gh.logs.set(60, named({ pr: null }));
  gh.logs.set(61, named());
  const reverts = new FakeReverts();
  reverts.answer = { ok: false, why: 'GitHub: This pull request cannot be reverted automatically' };
  await make(reverts).tick();
  assert.equal(people.length, 2, people.map((p) => p.text).join('\n'));
  assert.match(people[0].text, /run 60 .*no pull request, so FF Factory opened no revert/);
  assert.match(people[1].text, /run 61 .*did not open its revert: GitHub: This pull request cannot be reverted automatically/);
  assert.deepEqual(told, []);
  // No reverts at all (a portal without the module): the ops people, never a silent drop.
  gh.list.push(run(62));
  gh.logs.set(62, named());
  await make().tick();
  assert.match(people[2].text, /run 62 .*this portal opens no reverts/);
  // The same PR named again by a later run while its revert is open: a did line only.
  reverts.answer = { ok: true, number: 1601, url: '', repeat: true };
  gh.list.push(run(63));
  gh.logs.set(63, named());
  await make(reverts).tick();
  assert.equal(people.length, 3);
  assert.deepEqual(told, []);
});

test('w9204: a culprit named again on a tip from before its merged revert tells nobody; a real repeat break tells the ops people', async (t) => {
  const { work, told, people, gh, make } = setup(t);
  work.set('w900', item('w900', { prs: [{ repo: REPO, number: 921, state: 'merged', via: 'line' }] }));
  const named = () => logOf(verdict({ verdict: 'named', revert: null }));
  // Stale (ffu culprit runs 49267016920 and 49316025676): the bisected tip is from before the revert merged.
  gh.list = [run(70)];
  gh.logs.set(70, named());
  const reverts = new FakeReverts();
  reverts.answer = { ok: true, number: 1601, url: '', repeat: true, stale: { merge: 'b'.repeat(40) } };
  const did = await make(reverts).tick();
  assert.equal(reverts.asked[0].tip, TIP, 'the verdict\'s tip is passed on');
  assert.deepEqual([people.length, told.length], [0, 0], did.join('; '));
  assert.match(did.join('; '), /run 70: PR #921 named again on tip \w{10}, from before its revert PR #1601 merged; already handled, nobody told/);
  // GitHub unreadable: the run is read again at the next look, nobody told yet.
  gh.list.push(run(71));
  gh.logs.set(71, named());
  reverts.answer = { ok: false, why: 'could not read its revert PR #1601: HTTP 502', later: true };
  await make(reverts).tick();
  assert.equal(people.length, 0);
  // A real repeat break (the revert is in the tip): the ops people hear, as before w9204.
  reverts.answer = { ok: false, why: "FF Factory already opened (or tried to open) a revert of PR #921 once; a second culprit verdict on it is a person's to read: its revert, PR #1601 (bbbbbbbbbb), is in the bisected tip aaaaaaaaaa, so PR #921 landed again and broke main again" };
  await make(reverts).tick();
  assert.equal(people.length, 1, people.map((p) => p.text).join('\n'));
  assert.match(people[0].text, /A person must look: .*run 71 .*is in the bisected tip/);
  assert.deepEqual(told, []);
});

// ---------------------------------------------------------------- w8162: culprit.yml and the red-main notice

const job = (name: string, conclusion: string | null, o: Partial<RunJob> = {}): RunJob => ({
  name,
  status: conclusion ? 'completed' : 'in_progress',
  conclusion,
  runnerName: conclusion ? 'ffu-biscuit-2' : '',
  completedAt: conclusion ? '2026-12-04T04:11:30Z' : null,
  ...o,
});

test('w8162: the culprit job of a culprit.yml run is read and routed as one of ci.yml', async (t) => {
  const { people, gh, make } = setup(t);
  gh.lists.set('culprit.yml', [run(70)]);
  gh.logs.set(70, logOf(verdict({ verdict: 'no culprit' })));
  await make().tick();
  assert.ok(gh.calls.includes(`runs ${REPO} ci.yml`) && gh.calls.includes(`runs ${REPO} culprit.yml`), gh.calls.join(', '));
  assert.equal(people.length, 1);
  assert.match(people[0].text, /run 70 .*found no merge to blame/);
  // A failed read of one workflow does not stop the other's.
  gh.lists.set('culprit.yml', new Error('HTTP 502'));
  gh.list = [run(71)];
  gh.logs.set(71, logOf(verdict({ verdict: 'no culprit' })));
  await make().tick();
  assert.match(people[1].text, /run 71 /);
});

test('w8162: the first red leg of a ci.yml run on main tells the ops people at once, once per run attempt', async (t) => {
  const { people, gh, make } = setup(t);
  gh.list = [run(80, { status: 'in_progress', conclusion: null }), run(81, { status: 'queued', conclusion: null }), run(82, { status: 'in_progress', conclusion: null })];
  gh.jobsOf.set(80, [job('check (Linux)', null), job('check-oracle', 'failure'), job('check-release', 'success'), job('crosscompare', 'cancelled', { runnerName: '' })]);
  gh.jobsOf.set(82, [job('check (Linux)', 'success'), job('test (Windows)', null)]);
  const w = make();
  await w.tick();
  assert.equal(people.length, 1, people.map((p) => p.text).join('\n'));
  assert.deepEqual(people[0].to, ['lothsahn', 'ben']);
  assert.match(people[0].text, /^\[ffu main RED\] ffu main is red: run 80 \(aaaaaaaaaa\) failed check-oracle, the first at 04:11Z\./);
  assert.ok(!gh.calls.includes('jobs 81'), 'a run waiting in the queue has run no leg');
  // A second red leg, the run's end and a restart tell nobody again; run 82's first red does.
  gh.jobsOf.set(80, [job('check (Linux)', 'failure'), job('check-oracle', 'failure')]);
  gh.jobsOf.set(82, [job('check (Linux)', 'success'), job('test (Windows)', 'timed_out')]);
  await w.tick();
  gh.list[0] = run(80);
  await make().tick();
  assert.equal(people.length, 2);
  assert.match(people[1].text, /run 82 .*failed test \(Windows\)/);
  // A leg cancelled after it started on a runner is a hang (w7754) when the run itself was not cancelled;
  // a run that ended long ago is not told.
  gh.list = [run(83, { status: 'completed', conclusion: 'failure' }), run(84, { updatedAt: new Date(NOW - 2 * 3_600_000).toISOString() })];
  gh.jobsOf.set(83, [job('check-release', 'cancelled')]);
  gh.jobsOf.set(84, [job('check-release', 'failure')]);
  await make().tick();
  assert.equal(people.length, 3);
  assert.match(people[2].text, /run 83 .*failed check-release/);
});

test('w11392: a ci.yml run cancelled by hand does not alert [ffu main RED], during wind-down or after completion', async (t) => {
  const { people, gh, make } = setup(t);
  const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
  // 1. Mid-cancel wind-down (like run 51757091977 at 09:12Z): run still in_progress while three jobs already ended cancelled.
  gh.list = [run(170, { status: 'in_progress', conclusion: null, updatedAt: ago(5) })];
  gh.jobsOf.set(170, [
    job('check-release', 'cancelled', { id: 1701, startedAt: ago(34), completedAt: ago(5) }),
    job('check-oracle', 'cancelled', { id: 1702, startedAt: ago(27), completedAt: ago(5) }),
    job('test (Windows)', 'cancelled', { id: 1703, startedAt: ago(34), completedAt: ago(5) }),
    job('check (Windows)', null),
  ]);
  const w = make();
  await w.tick();
  assert.equal(people.length, 0, 'mid-cancel in_progress run must not send [ffu main RED]');

  // 2. Run finishes cancelled, including a job whose step/conclusion shows failure only because the run was being cancelled.
  gh.list = [run(170, { status: 'completed', conclusion: 'cancelled', updatedAt: ago(4) })];
  gh.jobsOf.set(170, [
    job('check-release', 'cancelled', { id: 1701, startedAt: ago(34), completedAt: ago(5), steps: [{ name: 'test', conclusion: 'failure' }] }),
    job('check-oracle', 'failure', { id: 1702, startedAt: ago(27), completedAt: ago(5), steps: [{ name: 'test', conclusion: 'failure' }] }),
    job('test (Windows)', 'cancelled', { id: 1703, startedAt: ago(34), completedAt: ago(5) }),
    job('culprit-early', 'cancelled', { id: 1704, runnerName: '', completedAt: ago(4) }),
  ]);
  gh.jobLogById = async (_repo, jobId) =>
    jobId === 1702
      ? '2026-12-04T04:12:22Z ##[error]The operation was canceled.\n2026-12-04T04:12:23Z ##[error]Process completed with exit code 143.\n'
      : '2026-12-04T04:12:20Z ##[error]The operation was canceled.\n';
  const did = await w.tick();
  assert.equal(people.length, 0, `cancelled run must not send [ffu main RED]: ${people.map((p) => p.text).join('\n')}`);
  assert.ok(did.some((d) => d.includes('run 170: cancelled, nobody told')), `expected cancelled line, got: ${did.join('; ')}`);
});

test('w11392: a cancelled ci.yml run where a job really failed before the cancel still sends [ffu main RED] naming only the failed job', async (t) => {
  const { people, gh, make } = setup(t);
  const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
  gh.list = [run(171, { status: 'completed', conclusion: 'cancelled', updatedAt: ago(4) })];
  gh.jobsOf.set(171, [
    job('check-oracle', 'failure', { id: 1711, startedAt: ago(34), completedAt: ago(12) }),
    job('check-release', 'cancelled', { id: 1712, startedAt: ago(34), completedAt: ago(4) }),
    job('culprit-early', 'cancelled', { id: 1713, runnerName: '', completedAt: ago(4) }),
  ]);
  gh.jobLogById = async () => 'test result: FAILED. 1 passed; 1 failed;\n';
  await make().tick();
  assert.equal(people.length, 1);
  assert.match(people[0].text, /^\[ffu main RED\] .*run 171 \([0-9a-f]+\) failed check-oracle, the first/);
});

test('w11392: a job that hit its time limit (ending cancelled on GitHub) still sends [ffu main RED]', async (t) => {
  const { people, gh, make } = setup(t);
  const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
  // Case A: lone job hit timeout-minutes (70 min), all other jobs succeeded -> run.conclusion is 'cancelled'.
  gh.list = [run(172, { status: 'completed', conclusion: 'cancelled', updatedAt: ago(5) })];
  gh.jobsOf.set(172, [
    job('check (Linux)', 'success', { id: 1721, startedAt: ago(75), completedAt: ago(50) }),
    job('check-oracle', 'cancelled', { id: 1722, startedAt: ago(75), completedAt: ago(5) }),
    job('check-release', 'success', { id: 1723, startedAt: ago(75), completedAt: ago(35) }),
  ]);
  // Case B: job hit timeout-minutes (70 min) and the run was later cancelled by hand (like run 51665150440).
  gh.list.push(run(173, { status: 'completed', conclusion: 'cancelled', updatedAt: ago(5) }));
  gh.jobsOf.set(173, [
    job('check-oracle', 'cancelled', { id: 1731, startedAt: ago(137), completedAt: ago(67) }),
    job('check (Linux)', 'cancelled', { id: 1732, runnerName: '', completedAt: ago(5) }),
  ]);
  await make().tick();
  assert.equal(people.length, 2, people.map((p) => p.text).join('\n'));
  assert.match(people[0].text, /^\[ffu main RED\] .*run 172 .*failed check-oracle,/);
  assert.match(people[1].text, /^\[ffu main RED\] .*run 173 .*failed check-oracle,/);
});

test('w11392: a cancelled culprit.yml run gets a plain log line without "A person must look"', async (t) => {
  const { people, gh, make } = setup(t);
  gh.lists.set('culprit.yml', [run(174, { status: 'completed', conclusion: 'cancelled' })]);
  gh.logs.set(174, `${ts} ##[error]The operation was canceled.\n`);
  const did = await make().tick();
  assert.equal(people.length, 0, `cancelled culprit run must not alert ops: ${people.map((p) => p.text).join('\n')}`);
  assert.ok(did.some((d) => d.includes('run 174: cancelled, nobody told')), `expected cancelled line, got: ${did.join('; ')}`);
});

test('w11392: a culprit.yml run cancelled while queued (HTTP 404 job log) settles as cancelled without retrying', async (t) => {
  const { people, gh, make } = setup(t);
  const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
  gh.lists.set('culprit.yml', [run(175, { status: 'completed', conclusion: 'cancelled', updatedAt: ago(2) })]);
  gh.logs.set(175, new Error('gh api --allow-escape-sequences: gh: HTTP 404'));
  const w = make();
  const did = await w.tick();
  assert.equal(people.length, 0, `cancelled queued culprit run must not alert ops: ${people.map((p) => p.text).join('\n')}`);
  assert.ok(did.some((d) => d.includes('run 175: cancelled, nobody told')), `expected cancelled line, got: ${did.join('; ')}`);
  // Marked seen so subsequent polls do not retry the 404 job log.
  const callsBefore = gh.calls.filter((c) => c.startsWith('log ')).length;
  await w.tick();
  assert.equal(gh.calls.filter((c) => c.startsWith('log ')).length, callsBefore);
});

test('w8162 review: the jobs of a ci.yml run are read once per change of the run, and culprit.yml only while a culprit may be due', async (t) => {
  const { people, gh, make } = setup(t);
  const jobsReads = () => gh.calls.filter((c) => c.startsWith('jobs ')).length;
  const culpritReads = () => gh.calls.filter((c) => c === `runs ${REPO} culprit.yml`).length;
  const going = (id: number, min: number) => run(id, { status: 'in_progress', conclusion: null, updatedAt: new Date(NOW - min * 60_000).toISOString() });
  // A green batch going, a green, a skipped, a queued and an old red run; a cancelled one with no leg on a runner.
  gh.list = [
    going(100, 10),
    run(101, { conclusion: 'success' }),
    run(102, { conclusion: 'skipped' }),
    run(103, { status: 'queued', conclusion: null }),
    run(104, { createdAt: new Date(NOW - 20 * 3_600_000).toISOString(), updatedAt: new Date(NOW - 15 * 3_600_000).toISOString() }),
    run(105, { conclusion: 'cancelled' }),
  ];
  gh.jobsOf.set(100, [job('check (Linux)', 'success'), job('test (Windows)', null)]);
  gh.jobsOf.set(105, [job('check (Linux)', 'cancelled', { runnerName: '' })]);
  gh.logs.set(101, JOB_SKIPPED);
  gh.logs.set(105, undefined);
  const w = make();
  await w.tick();
  assert.deepEqual(gh.calls.filter((c) => c.startsWith('jobs ')), ['jobs 100', 'jobs 105'], 'green, skipped, queued and old runs: no jobs read');
  assert.equal(culpritReads(), 1, 'one culprit.yml read after a start');
  // Five more looks with nothing changed: no jobs read, and no culprit.yml read while main is green.
  for (let i = 0; i < 5; i++) await w.tick();
  assert.equal(jobsReads(), 2);
  assert.equal(culpritReads(), 1);
  // The run moved: one read. It moved to a red leg: one read, the notice, and culprit.yml is read from then on.
  gh.list[0] = going(100, 5);
  await w.tick();
  assert.equal(jobsReads(), 3);
  gh.list[0] = going(100, 1);
  gh.jobsOf.set(100, [job('check (Linux)', 'failure'), job('test (Windows)', null)]);
  await w.tick();
  assert.equal(jobsReads(), 4);
  assert.equal(people.length, 1);
  assert.equal(culpritReads(), 2);
  await w.tick();
  assert.equal(jobsReads(), 4, 'a noticed run is read no more');
  assert.equal(culpritReads(), 3, 'culprit.yml is read while a red is under 14 h old');
  assert.equal(people.length, 1);
});

test('w8162 review: a jobs read that fails is tried again at the next look; a red ci.yml run alone makes culprit.yml due', async (t) => {
  const { people, gh, make } = setup(t);
  gh.list = [run(110, { status: 'in_progress', conclusion: null })];
  gh.jobsOf.set(110, new Error('HTTP 502'));
  const w = make();
  await w.tick();
  assert.equal(people.length, 0);
  gh.jobsOf.set(110, [job('check-oracle', 'failure')]);
  await w.tick();
  assert.equal(gh.calls.filter((c) => c === 'jobs 110').length, 2);
  assert.equal(people.length, 1);
});

test('w8176 review: a red ci.yml run keeps culprit.yml due after it leaves the list and across a restart; then a sweep every 30 min', async (t) => {
  const { people, gh, make, clock } = setup(t);
  const culpritReads = () => gh.calls.filter((c) => c === `runs ${REPO} culprit.yml`).length;
  // 03:47 the batch starts; its first red leg is noticed; the early culprit run is read and routed.
  gh.list = [run(140, { status: 'in_progress', conclusion: null, createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString() })];
  gh.jobsOf.set(140, [job('check-oracle', 'failure')]);
  gh.lists.set('culprit.yml', [run(141, { createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString() })]);
  gh.logs.set(141, logOf(verdict({ verdict: 'no culprit' })));
  await make().tick();
  assert.equal(people.length, 2, people.map((p) => p.text).join('\n'));
  // 4 h 30 later: run 140 has left ci.yml's list (newer replaced batches only), early run 141 is routed, nothing open.
  clock.t = NOW + 4.5 * 3_600_000;
  gh.list = [run(150, { conclusion: 'cancelled', createdAt: new Date(clock.t).toISOString(), updatedAt: new Date(clock.t).toISOString() })];
  gh.logs.set(150, undefined);
  gh.calls.length = 0;
  const w = make();
  await w.tick();
  await w.tick();
  assert.equal(culpritReads(), 2, 'due from the remembered window after a restart, with the red run off the list');
  // Its late culprit run appears and is routed.
  gh.lists.set('culprit.yml', [run(141, { createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString() }), run(142, { createdAt: new Date(clock.t).toISOString(), updatedAt: new Date(clock.t).toISOString() })]);
  gh.logs.set(142, logOf(verdict({ verdict: 'no culprit' })));
  await w.tick();
  assert.match(people[people.length - 1].text, /run 142 .*found no merge to blame/);
  // Past the window (14 h from the start): culprit.yml only every 30 minutes, which still finds a run started by hand.
  clock.t = NOW + 15 * 3_600_000;
  const w2 = make();
  await w2.tick();
  gh.calls.length = 0;
  for (let i = 0; i < 5; i++) {
    clock.t += 3 * 60_000;
    await w2.tick();
  }
  assert.equal(culpritReads(), 0, 'no read for 15 min while nothing is due');
  gh.lists.set('culprit.yml', [run(160, { createdAt: new Date(clock.t).toISOString(), updatedAt: new Date(clock.t).toISOString() })]);
  gh.logs.set(160, logOf(verdict({ verdict: 'no culprit' })));
  for (let i = 0; i < 5; i++) {
    clock.t += 3 * 60_000;
    await w2.tick();
  }
  assert.equal(culpritReads(), 1, 'one sweep read in the next 15 min');
  assert.match(people[people.length - 1].text, /run 160 .*found no merge to blame/);
});

test('w8176 review: a failed ci.yml read alone (culprit.yml last listed empty) makes culprit.yml due', async (t) => {
  const { gh, make } = setup(t);
  const w = make();
  await w.tick();
  await w.tick();
  assert.equal(gh.calls.filter((c) => c === `runs ${REPO} culprit.yml`).length, 1, 'green main: once after the start');
  gh.lists.set('ci.yml', new Error('HTTP 502'));
  await w.tick();
  assert.equal(gh.calls.filter((c) => c === `runs ${REPO} culprit.yml`).length, 2);
});

test('w8176 review: the runs are listed 100 a read, one call', async () => {
  assert.equal(RUNS_PER_PAGE, 100);
});

test('w8162 review: a failed ci.yml read still routes culprit.yml; a throw in the red notice does not stop routing', async (t) => {
  const { people, gh, make } = setup(t);
  gh.lists.set('ci.yml', new Error('HTTP 502'));
  gh.lists.set('culprit.yml', [run(120)]);
  gh.logs.set(120, logOf(verdict({ verdict: 'no culprit' })));
  await make().tick();
  assert.equal(people.length, 1);
  assert.match(people[0].text, /run 120 .*found no merge to blame/);
  // The notice throws (its people's orchestrators fail): ci.yml's finished runs are still routed.
  gh.lists.delete('ci.yml');
  gh.lists.set('culprit.yml', []);
  gh.list = [run(121, { status: 'in_progress', conclusion: null }), run(122)];
  gh.jobsOf.set(121, [job('check-oracle', 'failure')]);
  gh.logs.set(122, logOf(verdict({ verdict: 'no culprit' })));
  const w = make();
  const real = people.push.bind(people);
  let threw = 0;
  people.push = (...p) => (p[0].text.startsWith('[ffu main RED]') ? (threw++, (() => { throw new Error('orchestrators down'); })()) : real(...p));
  await w.tick();
  assert.equal(threw, 1);
  assert.match(people[people.length - 1].text, /run 122 .*found no merge to blame/);
});

test('w8162 review: a culprit named by both stages (early and late culprit.yml runs) opens one revert', async (t) => {
  const { work, told, people, gh, make } = setup(t);
  work.set('w900', item('w900', { prs: [{ repo: REPO, number: 921, state: 'merged', via: 'line' }] }));
  gh.lists.set('culprit.yml', [run(130), run(131)]);
  const named = logOf(verdict({ verdict: 'named', revert: null }));
  gh.logs.set(130, named);
  gh.logs.set(131, named);
  // As BatchReverts.open: once per repo and PR, a second ask answers the first's revert as a repeat.
  const reverts = new FakeReverts();
  const opened = new Set<number>();
  reverts.open = async (a) => {
    reverts.asked.push({ repo: a.repo, pr: a.pr, body: a.body, by: a.by });
    const repeat = opened.has(a.pr);
    opened.add(a.pr);
    return { ok: true, number: 1601, url: '', repeat };
  };
  await make(reverts).tick();
  assert.equal(reverts.asked.length, 2);
  assert.equal(told.length, 1, told.map((x) => x.mark).join('\n'));
  assert.deepEqual(people, []);
});

test('w8162: parseJobs keeps a job with its runner and end, and drops a malformed one', () => {
  assert.deepEqual(
    parseJobs({ jobs: [{ name: 'check-oracle', status: 'completed', conclusion: 'failure', runner_name: 'ffu-biscuit', completed_at: '2026-12-04T04:11:30Z' }, { name: 7 }, { name: 'test (Windows)', status: 'queued', conclusion: null, runner_name: null, completed_at: null }] }),
    [
      { name: 'check-oracle', status: 'completed', conclusion: 'failure', runnerName: 'ffu-biscuit', completedAt: '2026-12-04T04:11:30.000Z' },
      { name: 'test (Windows)', status: 'queued', conclusion: null, runnerName: '', completedAt: null },
    ],
  );
});

test("w11746: a number both ledgers used, in this app's PR, is not Final Factory's request: its request is not told", async (t) => {
  for (const cell of [true, false]) {
    const { work, told, gh, dir } = setup(t);
    work.set('w11540', item('w11540'));
    const app = 'Final-Factory/ff-factory';
    gh.list = [run(10)];
    gh.logs.set(10, logOf(verdict()));
    gh.prs.set(921, { body: 'Request: w11540', title: 'T', url: '', author: 'a' });
    const cfg = { dataDir: dir, ffuPostMerge: { repo: app }, ...(cell ? { cellMode: { project: 'final-factory' } } : {}) } as unknown as Config;
    const store = { work, numberRule: { own: { from: 100_000, to: 199_999 } }, usedTwice: (id: string) => id === 'w11540' };
    const orchestrators = { tellPostMergeRevert: (id: string) => (told.push({ id, mark: '', text: '' }), 'reopened'), toPeople: () => {} };
    const identity = { systemPayer: () => BEN, requester: () => undefined };
    await new FfuPostMergeWatch({ cfg, store: store as never, identity: identity as never, orchestrators: orchestrators as never, gh, now: () => NOW }).tick();
    assert.deepEqual(told.map((x) => x.id), cell ? [] : ['w11540'], cell ? "Final Factory's portal" : 'one ledger');
  }
});

test('w11744: [ffu main RED] says what each red job\'s log says failed, or that the cause is not known', async (t) => {
  const { people, gh, make } = setup(t);
  gh.list = [run(180, { status: 'in_progress', conclusion: null })];
  gh.jobsOf.set(180, [job('test (Windows)', 'failure', { id: 1801 }), job('check-release', 'failure', { id: 1802 })]);
  const at = '2026-12-27T21:33:21.0Z ';
  gh.jobLogById = async (_repo, id) =>
    [
      '##[group]Run cargo test',
      ...(id === 1801 ? ['temp leak check: the command left 1 entries in its temp folder /t/ffu-leak-check.Oe3E1Y:', '  ffu-save-unreadable-KPoVyM', 'Make each scratch folder'] : ['plain']),
      '##[error]Process completed with exit code 1.',
      '##[group]Run ./golden.sh',
      'running 1 test',
      'ffu: the GPU is out of memory (Out of Memory)',
      'test mesh::tests::an_error ... ok',
      'test result: ok. 1 passed; 0 failed;',
    ].map((l) => at + l).join('\n');
  await make().tick();
  assert.equal(people.length, 1);
  assert.match(people[0].text, /What its log says: test \(Windows\): temp leak check: 1 entry left behind: ffu-save-unreadable-KPoVyM; check-release: cause not known\. /);
});

test('w11800: [ffu main RED] says when the Linux graphics card tests did not run, and says nothing of them when they did', async (t) => {
  const { people, gh, make } = setup(t);
  gh.list = [run(190, { conclusion: 'failure' })];
  gh.jobsOf.set(190, [job('linux-gpu', 'success', { id: 1901 }), job('check (Windows)', 'failure', { id: 1902 })]);
  await make(undefined, undefined, async () => '2026-12-28T08:42:52Z').tick();
  assert.equal(people.length, 1);
  assert.match(people[0].text, /is red: run 190 .* Linux graphics card tests not run \(biscuit offline\) since 2026-12-28 08:42Z\. Its culprit bisect/);
  gh.list = [run(191, { conclusion: 'failure' })];
  gh.jobsOf.set(191, [job('linux-gpu', 'success', { id: 1911 }), job('check (Linux)', 'failure', { id: 1912 }), job('check (Windows)', 'success', { id: 1913 })]);
  await make().tick();
  assert.doesNotMatch(people.at(-1)!.text, /graphics card tests/);
});
