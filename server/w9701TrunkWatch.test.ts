// w9701: a trunk-red hold and a mass merge driven through the whole BlockerWatch look, with GitHub played by a fake gh:
// detected from two branches' gate logs, the workers whose gate failed on the break held (not woken), the queued PR runs
// cancelled but the fix's, main's and a release's; cleared when main changes the broken file, and each held worker woken
// once, a minute apart, to merge main and push. A mass merge starts only on an owner's words, cancels PR and main runs while
// it merges, dispatches one main check once merged, and clears when it passes. Merging is never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, type SessionHandle } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { BlockerWatch, type BlockerWatchDeps } from './blockerWatch.ts';
import { TrunkWatch } from './trunkWatch.ts';
import { CiQueueWatch } from './ciQueueWatch.ts';
import { repoCi, type ActionsRun } from './repoCi.ts';
import { gatesOf } from '../shared/blockers.ts';
import type { Runner } from './githubTokens.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-12-17T23:00:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const FFU = 'Final-Factory/ffu';
const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const SAM: Requester = { userId: 'sam', displayName: 'Sam' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' } as UserInfo, { ...SAM, role: 'member' } as UserInfo];
const BUILD_STEP = 'the test build, clippy inside it; beside it the pull request\'s row numbers and row docs (w3640, w3844)';
const KEY_FILE = 'crates/ffu-sim/tests/it/waypoints.rs';
const LOG = `2026-12-17T23:24:48.1Z HEAD is now at 618996c48 Merge 62cbd855ec into d10df7ba70f5\n2026-12-17T23:28:52.9Z error: unnecessary \`>= y + 1\` or \`x - 1 >=\`\n2026-12-17T23:28:52.9Z     --> ${KEY_FILE}:1458:9\n`;
type Reading = { done: boolean; text: string; head?: string; cancelled?: true; failed?: string; none?: true };
const failed = (n: number, head: string): Reading => ({ done: true, failed: 'ci: failure', text: `CI on ${FFU}#${n} finished: 1 of 1 workflow runs failed (ci: failure)`, head });

/** GitHub as the trunk watch reads it: runs, their gate jobs and logs, main's tip and changes, cancels and dispatches. */
class FakeGitHub {
  runs: ActionsRun[] = [];
  logs = new Map<number, string>();
  failedStep = new Map<number, string>();
  tip = 'd10df7ba70f5';
  changed: string[] = [];
  prFiles = new Map<number, string[]>();
  cancelled: number[] = [];
  dispatched: string[] = [];
  merges = 0;
  calls = 0;
  gh: Runner = async (_cmd, args) => {
    this.calls++;
    const ok = (o: unknown) => ({ code: 0, stdout: JSON.stringify(o), stderr: '' });
    const a = args.filter((x) => !['api', '-X', 'GET', '--allow-escape-sequences'].includes(x));
    if (args[0] === 'pr' && args[1] === 'merge') this.merges++;
    if (args[0] === 'pr' && args[1] === 'view') return ok({ files: (this.prFiles.get(Number(args[2])) ?? ['README.md']).map((p) => ({ path: p })), labels: [], title: `PR ${args[2]}`, headRefOid: 'x' });
    const url = a[0] === 'POST' ? a[1] : a[0];
    let m: RegExpExecArray | null;
    if (a[0] === 'POST' && (m = /actions\/runs\/(\d+)\/cancel$/.exec(url))) {
      const r = this.runs.find((x) => x.id === Number(m![1]));
      if (!r || r.status === 'completed') return { code: 1, stdout: '', stderr: 'HTTP 409' };
      r.status = 'completed';
      r.conclusion = 'cancelled';
      this.cancelled.push(r.id);
      return ok({});
    }
    if (a[0] === 'POST' && (m = /workflows\/([^/]+)\/dispatches$/.exec(url))) {
      this.dispatched.push(`${m[1]}@${args.find((x) => x.startsWith('ref='))!.slice(4)}`);
      return ok({});
    }
    if ((m = /actions\/workflows\/([^/]+)\/runs\?(.*)$/.exec(url))) {
      const q = new URLSearchParams(m[2]);
      const since = q.get('created')?.replace('>=', '');
      return ok({
        workflow_runs: this.runs
          .filter((r) => r.path?.endsWith(`/${m![1]}`))
          .filter((r) => !q.get('status') || (q.get('status') === 'failure' ? r.conclusion === 'failure' : q.get('status') === 'completed' ? r.status === 'completed' : r.status === q.get('status')))
          .filter((r) => !q.get('branch') || r.head_branch === q.get('branch'))
          .filter((r) => !q.get('event') || r.event === q.get('event'))
          .filter((r) => !since || (r.created_at ?? '') >= since)
          .reverse(),
      });
    }
    if ((m = /actions\/runs\?status=(\w+)/.exec(url))) return ok({ workflow_runs: this.runs.filter((r) => r.status === m![1]) });
    if ((m = /actions\/runs\/(\d+)\/jobs/.exec(url))) {
      const id = Number(m[1]);
      const step = this.failedStep.get(id);
      return ok({ jobs: [{ id: id * 10, name: 'gate', conclusion: step ? 'failure' : 'success', steps: step ? [{ name: 'checkout', conclusion: 'success' }, { name: step, conclusion: 'failure' }] : [] }] });
    }
    if ((m = /actions\/jobs\/(\d+)\/logs$/.exec(url))) return { code: 0, stdout: this.logs.get(Number(m[1]) / 10) ?? '', stderr: '' };
    if (/commits\/main$/.test(url)) return ok({ sha: this.tip });
    if ((m = /compare\/([^.]+)\.\.\.(.+)$/.exec(url))) return ok({ files: this.tip.startsWith(m[1]) || m[1].startsWith(this.tip) ? [] : this.changed.map((filename) => ({ filename })) });
    return { code: 1, stdout: '', stderr: `fake gh: no route for ${args.join(' ')}` };
  };
  /** A pull request gate run that failed on the break, on `branch` at `head`. */
  breakRun(id: number, pr: number, head: string, ms: number, log = LOG) {
    this.runs.push({ id, event: 'pull_request', path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'failure', head_branch: `b${pr}`, head_sha: head, created_at: at(ms), pull_requests: [{ number: pr }] });
    this.failedStep.set(id, BUILD_STEP);
    this.logs.set(id, log);
  }
  run(id: number, over: Partial<ActionsRun>) {
    this.runs.push({ id, event: 'pull_request', path: '.github/workflows/ci.yml', status: 'queued', created_at: at(0), head_branch: `b${id}`, pull_requests: [], ...over });
  }
}

async function setup(t: { after: (fn: () => void | Promise<void>) => void }, more: { ciQueue?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w9701-'));
  const cfg = {
    dataDir: dir, sandboxRoot: dir, standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master', models: ['opus'], defaultModel: 'opus', protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' }, unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  t.after(async () => {
    agents.orchestrators.close();
    clearInterval(agents.placeAgainTick);
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const o = agents.orchestrators;
  let now = T0;
  (o as unknown as { now: () => Date }).now = () => new Date(now);
  (sessions as unknown as { send: () => void }).send = () => {};
  const wakes: { sid: string; note: string; at: number }[] = [];
  (o as unknown as { wakeNow: (sid: string, note: string) => boolean }).wakeNow = (sid, note) => (wakes.push({ sid, note, at: now }), true);
  const item = (id: string, more: Partial<WorkItem> = {}) =>
    ({ id, title: `Request ${id}`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'active', createdAt: at(-120 * MIN), updatedAt: at(-5 * MIN), sessionIds: [], overlaps: [], asks: 0, log: [], ...more }) as WorkItem;
  const waiter = (id: string, sid: string, pr: number, head: string) => {
    store.putSession({ id: sid, kind: 'worker', title: `worker ${sid}`, status: 'stopped', permissionMode: 'default', createdAt: at(-60 * MIN), lastActivityAt: at(-5 * MIN), turns: 3, costUsd: 0, pendingPermissions: [], machineId: 'lothdesktop' } as unknown as SessionInfo);
    store.putWork(item(id, { status: 'blocked', sessionIds: [sid], blocked: { kind: 'ci', ref: `${FFU}#${pr}`, what: `CI on ${FFU}#${pr}`, at: at(-30 * MIN), by: `worker ${sid}`, head } }));
  };
  const gh = new FakeGitHub();
  const ci: Record<string, Reading> = {};
  const watch = new BlockerWatch({
    store, orchestrators: o, now: () => now,
    ci: async (ref: string) => ci[ref] ?? { done: false, text: `1 of 1 workflow runs on ${ref} still running (ci)` },
    pr: async (ref: string) => ({ state: 'open', text: `PR ${ref} is open` }),
    prHealth: async () => ({ state: 'open', head: 'abc1234' }),
    ...(more.ciQueue ? { ciQueue: new CiQueueWatch({ ledger: o, gh: () => gh.gh, now: () => now, repos: [repoCi(FFU)!], log: () => {} }) } : {}),
    trunkWatch: new TrunkWatch({ ledger: o, gh: () => gh.gh, now: () => now, repos: [repoCi(FFU)!], log: (l: string) => process.env.W9701_DEBUG && console.log("WATCH", l) }),
  } as unknown as BlockerWatchDeps);
  const run = async (from: number, to: number, each?: (m: number) => void) => {
    for (let m = from; m <= to; m++) {
      each?.(m);
      now = T0 + m * MIN;
      await watch.tick();
    }
  };
  const handle = (r: Requester) => ({ info: { id: `orch-${r.userId}`, kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: r }, turnFrom: 'human', lastFrom: 'human', turnRelayed: false }) as unknown as SessionHandle;
  return { store, o, wakes, ci, gh, run, item, waiter, handle, setNow: (m: number) => (now = T0 + m * MIN) };
}

test('w9701 watch: two branches failing on one error hold PR CI; the held fail is not woken; queued runs cancelled but the fix, main and a release', async (t) => {
  const s = await setup(t);
  s.waiter('w100', 's1', 1500, 'abc1234aaaa');
  s.waiter('w101', 's2', 1501, 'def5678bbbb');
  s.ci[`${FFU}#1500`] = failed(1500, 'abc1234aaaa');
  s.gh.breakRun(11, 1500, 'abc1234aaaa', -20 * MIN);
  s.gh.breakRun(12, 1501, 'def5678bbbb', -10 * MIN);
  s.gh.run(21, { pull_requests: [{ number: 1600 }] }); // queued PR run: cancelled
  s.gh.run(22, { status: 'in_progress', pull_requests: [{ number: 1601 }] }); // running PR run: the hold's probe (w10270)
  s.gh.run(26, { status: 'in_progress', created_at: at(-MIN), pull_requests: [{ number: 1603 }] }); // another: fails on the break anyway
  s.gh.run(23, { pull_requests: [{ number: 1602 }] }); // the fix: it changes waypoints.rs
  s.gh.prFiles.set(1602, [KEY_FILE]);
  s.gh.run(24, { event: 'workflow_dispatch', head_branch: 'main' }); // main's own batch
  s.gh.run(25, { event: 'push', head_branch: 'v0.9.1', path: '.github/workflows/release.yml' });
  await s.run(1, 1);
  const holds = s.store.settings.ciHolds ?? [];
  assert.equal(holds.length, 1);
  assert.equal(holds[0].id, 'ffu-trunk-1');
  assert.equal(holds[0].kind, 'trunk-red');
  assert.equal(holds[0].trunk?.file, KEY_FILE);
  assert.deepEqual(s.gh.cancelled.sort(), [21, 26]);
  assert.equal(holds[0].trunk?.probe?.run, 22);
  assert.deepEqual(holds[0].cancelled, { pr: 2, trunk: 0 });
  assert.equal(s.wakes.length, 0, 'the gate that failed on the break does not wake its worker');
  assert.equal(s.store.work.get('w100')!.ciHeld?.hold, 'ffu-trunk-1');
  assert.equal(s.store.work.get('w100')!.status, 'blocked');
  // A worker whose run failed on its own error is woken as ever.
  s.waiter('w103', 's3', 1503, '7777777aaaa');
  s.ci[`${FFU}#1503`] = failed(1503, '7777777aaaa');
  await s.run(2, 3);
  assert.deepEqual(s.wakes.map((w) => w.sid), ['s3']);
  assert.match(s.wakes[0].note, /runs failed/);
  assert.match(s.o.ciHold(s.handle(LOTH), {}), /ffu-trunk-1: PR CI on Final-Factory\/ffu held: main does not build: 2 pull requests' gates failed .*cancelled 2 PR runs.*FF Factory's own; 1 held/);
});

test('w9701 watch: main changing the broken file clears the hold, and each held wait is back in the CI queue at its old place, waking nobody (w11474)', async (t) => {
  const s = await setup(t, { ciQueue: true });
  for (const [i, id] of ['w100', 'w101', 'w102'].entries()) {
    s.waiter(id, `s${i}`, 1500 + i, `abc123${i}0000`);
    s.ci[`${FFU}#${1500 + i}`] = failed(1500 + i, `abc123${i}0000`);
    s.gh.breakRun(11 + i, 1500 + i, `abc123${i}0000`, -20 * MIN + i * MIN);
  }
  await s.run(1, 30);
  assert.equal(s.wakes.length, 0);
  assert.deepEqual(['w100', 'w101', 'w102'].map((id) => s.store.work.get(id)!.ciHeld?.hold), ['ffu-trunk-1', 'ffu-trunk-1', 'ffu-trunk-1']);
  // The fix merges on main (it changed waypoints.rs): within one look of the trunk watch the hold clears.
  s.gh.tip = '068533b85abc';
  s.gh.changed = [KEY_FILE, 'crates/ffu-sim/src/lib.rs'];
  await s.run(31, 40);
  const h = s.store.settings.ciHolds![0];
  assert.match(h.cleared?.why ?? '', /main changed crates\/ffu-sim\/tests\/it\/waypoints\.rs since the break \(now at 068533b85a/);
  assert.deepEqual(s.wakes, [], 'a run that failed on the break is started again by the queue, not by its worker');
  for (const id of ['w100', 'w101', 'w102']) {
    const w = s.store.work.get(id)!;
    assert.deepEqual([w.status, w.ciHeld, w.blocked?.kind, w.blocked?.at], ['blocked', undefined, 'ci', at(-30 * MIN)], id);
  }
  const back = s.o.getCiQueue(FFU)!.cancelled!;
  assert.deepEqual(back.map((x) => [x.ref, x.moot, x.since, x.why]), [1500, 1501, 1502].map((n) => [`${FFU}#${n}`, true, at(-30 * MIN), 'ffu-trunk-1']));
  assert.equal(s.gh.merges, 0, 'never merges');
  // w11660: a gate on the old trunk that fails on the break after it cleared is noted for the CI queue, holding nothing; another error is not.
  s.gh.breakRun(31, 1600, 'aaaa3333bbbb', 25 * MIN);
  s.gh.breakRun(32, 1601, 'aaaa4444bbbb', 25 * MIN, LOG.replace('1458:9', '99:1'));
  await s.run(41, 43);
  assert.deepEqual(s.store.settings.ciHolds!.map((x) => [x.id, !!x.cleared, x.trunk?.lateRuns]), [['ffu-trunk-1', true, [31]]]);
  assert.deepEqual([...s.o.trunkBreakRuns(FFU)].sort(), [11, 12, 13, 31]);
  assert.equal(s.o.trunkBreakRuns('Final-Factory/FinalFactory').size, 0);
  // Two new failures on the same error after it cleared (a fix that did not fix it) hold again.
  const onFix = LOG.replace('d10df7ba70f5', '068533b85abc');
  s.gh.breakRun(41, 1700, 'aaaa1111bbbb', 44 * MIN, onFix);
  s.gh.breakRun(42, 1701, 'aaaa2222bbbb', 45 * MIN, onFix);
  await s.run(46, 48);
  assert.equal(s.store.settings.ciHolds!.filter((x) => !x.cleared).map((x) => x.id).join(), 'ffu-trunk-2');
});

test('w9701 watch: a mass merge starts only on an owner\'s words, cancels PR and main runs while merging, checks main once, clears when green', async (t) => {
  const s = await setup(t);
  s.store.putWork(s.item('w9800'));
  s.waiter('w100', 's1', 1500, 'abc1234aaaa');
  assert.throws(() => s.o.ciHold(s.handle(SAM), { repo: FFU, request: 'w9800', why: 'merge them all', mode: 'mass-merge' }), /only in a turn that owner started|not one/);
  assert.equal(s.store.work.get('w100')!.ciHeld, undefined, 'nothing started');
  const said = s.o.ciHold(s.handle(LOTH), { repo: FFU, request: 'w9800', why: '150 PRs backed up: mass merge them', mode: 'mass-merge' });
  assert.match(said, /Started mass merge w9800\.h1 on Final-Factory\/ffu\. Held now: w100/);
  s.gh.run(21, { pull_requests: [{ number: 1600 }] });
  s.gh.run(22, { status: 'in_progress', pull_requests: [{ number: 1601 }] });
  s.gh.run(24, { event: 'push', head_branch: 'main', path: '.github/workflows/mainhash.yml', created_at: at(MIN) });
  s.gh.run(25, { event: 'push', head_branch: 'v0.9.1', path: '.github/workflows/release.yml', created_at: at(MIN) });
  await s.run(1, 10);
  assert.deepEqual(s.gh.cancelled.sort(), [21, 22, 24]);
  const h = () => s.store.work.get('w9800')!.ciHolds![0];
  assert.deepEqual(h().cancelled, { pr: 2, trunk: 1 });
  assert.equal(s.gh.dispatched.length, 0, 'no main check while it merges');
  assert.match(s.o.ciHold(s.handle(LOTH), { merged: 'w9800.h1' }), /Marked w9800\.h1 merged/);
  s.gh.tip = 'feed1234beef';
  await s.run(11, 20);
  assert.deepEqual(s.gh.dispatched, ['ci.yml@main'], 'one check of main, once');
  // It fails; clean-up lands a new main commit: one more check, at that commit.
  s.gh.run(31, { event: 'workflow_dispatch', head_branch: 'main', status: 'completed', conclusion: 'failure', created_at: at(12 * MIN) });
  await s.run(21, 25);
  assert.equal(s.gh.dispatched.length, 1, 'no second check of the same main');
  s.gh.tip = 'c1ea9999abcd';
  await s.run(26, 30);
  assert.equal(s.gh.dispatched.length, 2);
  assert.equal(s.wakes.length, 0);
  s.gh.run(32, { event: 'workflow_dispatch', head_branch: 'main', status: 'completed', conclusion: 'success', created_at: at(27 * MIN) });
  await s.run(31, 35);
  assert.match(h().cleared?.why ?? '', /main's check after the mass merge passed \(run 32/);
  assert.deepEqual(s.wakes, [], 'w11474: its CI wait is back in the queue, its worker sleeps on');
  const w = s.store.work.get('w100')!;
  assert.deepEqual([w.status, w.ciHeld, w.blocked?.kind, w.blocked?.at], ['blocked', undefined, 'ci', at(-30 * MIN)]);
  assert.equal(s.gh.merges, 0);
});
