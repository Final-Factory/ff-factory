// w11362: during a mass-merge hold (or while its full trunk check has not finished), requests whose PR the batch merged
// wait on that hold's full trunk check instead of waking at merge time and queuing for build slots to re-test main alone.
// Covers: (a) pending trunk check (including built-only clearing unmerged PRs while merged PRs keep waiting), (b) green
// trunk check (waking regular workers with CI evidence and auto-closing merge-on-green requests that left their report),
// (c) red trunk check (waking only the blamed merged PRs while the rest keep waiting until green), and (d) PRs merged
// outside a mass-merge batch (no hold, other repo, or closed unmerged) still waking as today.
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
import { repoCi, type ActionsRun } from './repoCi.ts';
import { blameMergedPr, massMergeGreenText, massMergeRedText, parseTrunkFailureLog, trunkHoldLine, trunkHoldTold } from './trunkHold.ts';
import type { Runner } from './githubTokens.ts';
import type { Config } from './config.ts';
import type { CiHold, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-12-25T07:00:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const FFU = 'Final-Factory/ffu';
const FF1 = 'Final-Factory/FinalFactory';
const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' } as UserInfo];

type Reading = { done: boolean; text: string; head?: string; cancelled?: true; failed?: string; none?: true; merged?: true };

class FakeGitHub {
  runs: ActionsRun[] = [];
  jobs = new Map<number, { id: number; name: string; conclusion: string; steps?: { name: string; conclusion: string }[] }[]>();
  logs = new Map<number, string>();
  tip = 'aaaa1111bbbb';
  prFiles = new Map<number, string[]>();
  prTitles = new Map<number, string>();
  cancelled: number[] = [];
  dispatched: string[] = [];
  gh: Runner = async (_cmd, args) => {
    const ok = (o: unknown) => ({ code: 0, stdout: JSON.stringify(o), stderr: '' });
    const a = args.filter((x) => !['api', '-X', 'GET', '--allow-escape-sequences'].includes(x));
    if (args[0] === 'pr' && args[1] === 'view') {
      const n = Number(args[2]);
      return ok({
        files: (this.prFiles.get(n) ?? ['README.md']).map((p) => ({ path: p })),
        labels: [],
        title: this.prTitles.get(n) ?? `PR ${n}`,
        headRefOid: 'x',
      });
    }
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
      return ok({ jobs: this.jobs.get(id) ?? [{ id: id * 10, name: 'gate', conclusion: 'success', steps: [] }] });
    }
    if ((m = /actions\/jobs\/(\d+)\/logs$/.exec(url))) return { code: 0, stdout: this.logs.get(Number(m[1])) ?? '', stderr: '' };
    if (/commits\/main$/.test(url)) return ok({ sha: this.tip });
    return { code: 1, stdout: '', stderr: `fake gh: no route for ${args.join(' ')}` };
  };
  run(id: number, over: Partial<ActionsRun>) {
    this.runs.push({ id, event: 'workflow_dispatch', path: '.github/workflows/ci.yml', status: 'completed', head_branch: 'main', created_at: at(0), pull_requests: [], ...over });
  }
}

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11362-'));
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
    ({ id, title: `Request ${id}`, brief: 'Fix it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'active', createdAt: at(-120 * MIN), updatedAt: at(-5 * MIN), sessionIds: [], overlaps: [], asks: 0, log: [], ...more }) as WorkItem;
  const waiter = (id: string, sid: string, repo: string, pr: number, head: string, opts?: { mergeOnGreen?: string; title?: string; brief?: string }) => {
    store.putSession({ id: sid, kind: 'worker', title: `worker ${sid}`, status: 'stopped', permissionMode: 'default', createdAt: at(-60 * MIN), lastActivityAt: at(-5 * MIN), turns: 3, costUsd: 0, pendingPermissions: [], machineId: 'lothdesktop' } as unknown as SessionInfo);
    const ref = `${repo}#${pr}`;
    store.putWork(
      item(id, {
        ...(opts?.title ? { title: opts.title } : {}),
        ...(opts?.brief ? { brief: opts.brief } : {}),
        status: 'blocked',
        sessionIds: [sid],
        blocked: {
          kind: 'ci',
          ref,
          what: `CI on ${ref}`,
          at: at(-30 * MIN),
          by: `worker ${sid}`,
          head,
          ...(opts?.mergeOnGreen ? { mergeOnGreen: { head, report: opts.mergeOnGreen, session: sid } } : {}),
        },
      }),
    );
  };
  const gh = new FakeGitHub();
  const ci: Record<string, Reading> = {};
  const health: Record<string, { state: 'open' | 'merged' | 'closed'; head: string }> = {};
  const trunkTestFailures = new Map<number, { test: string; file?: string }[]>();
  const watch = new BlockerWatch({
    store,
    orchestrators: o,
    now: () => now,
    ci: async (ref: string) => ci[ref] ?? { done: false, text: `1 of 1 workflow runs on ${ref} still running (ci)` },
    pr: async (ref: string) => {
      const st = health[ref]?.state ?? 'open';
      return { state: st, text: st === 'merged' ? `${ref} merged` : st === 'closed' ? `${ref} closed` : `PR ${ref} is open` };
    },
    prHealth: async (ref: string) => health[ref] ?? { state: 'open', head: 'abc1234' },
    trunkWatch: new TrunkWatch({
      ledger: o,
      gh: () => gh.gh,
      now: () => now,
      repos: [repoCi(FFU)!],
      trunkTestFailures: (_repo, runId) => trunkTestFailures.get(runId) ?? [],
      linuxGpuSince: async () => '2026-12-28T08:42:52Z',
    }),
  } as unknown as BlockerWatchDeps);
  const run = async (from: number, to: number, each?: (m: number) => void) => {
    for (let m = from; m <= to; m++) {
      each?.(m);
      now = T0 + m * MIN;
      await watch.tick();
    }
  };
  const handle = (r: Requester) => ({ info: { id: `orch-${r.userId}`, kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: r }, turnFrom: 'human', lastFrom: 'human', turnRelayed: false }) as unknown as SessionHandle;
  return { store, o, wakes, ci, health, gh, trunkTestFailures, run, item, waiter, handle };
}

test('w11362 pure: parseTrunkFailureLog and blameMergedPr match files, tests, and explicit PRs without blaming unrelated PRs', () => {
  const rustLog = [
    '2026-12-25T07:10:00Z error[E0308]: mismatched types',
    '2026-12-25T07:10:00Z    --> crates/ffu-sim/src/waypoints.rs:42:5',
    '2026-12-25T07:10:05Z test it::exploration::ring_hover_card ... FAILED',
    "2026-12-25T07:10:06Z thread 'it::exploration::ring_hover_card' panicked at crates/ffu-ui/src/exploration.rs:88:13:",
    '2026-12-25T07:10:07Z culprit: #3452',
  ].join('\n');
  const parsed = parseTrunkFailureLog(rustLog, 'rust');
  assert.deepEqual(parsed.files.sort(), ['crates/ffu-sim/src/waypoints.rs', 'crates/ffu-ui/src/exploration.rs']);
  assert.deepEqual(parsed.tests, ['it::exploration::ring_hover_card']);
  assert.deepEqual(parsed.prs, [3452]);

  assert.ok(blameMergedPr(parsed, { number: 3452, files: ['README.md'] }).some((r) => /names PR #3452/.test(r)));
  assert.ok(blameMergedPr(parsed, { number: 3453, files: ['crates/ffu-sim/src/waypoints.rs'] }).some((r) => /changed crates\/ffu-sim\/src\/waypoints\.rs/.test(r)));
  assert.ok(blameMergedPr(parsed, { number: 3454, files: ['crates/ffu-ui/tests/exploration.rs'] }).some((r) => /maps to/.test(r)));
  assert.deepEqual(blameMergedPr(parsed, { number: 3455, files: ['crates/ffu-render/src/camera.rs'], title: 'Camera zoom' }), []);

  const h: CiHold = {
    id: 'w11338.h1', repo: FFU, prs: [], by: 'lothsahn', why: 'batch 1', at: at(0), kind: 'mass-merge', phase: 'checking',
    trunkCheck: { state: 'green', run: 51743807314, sha: '8dff38b11482' },
  };
  assert.match(massMergeGreenText(h, 'main', [`${FFU}#3452`]), /full check on merged main passed at 8dff38b114 \(run 51743807314\).*CI evidence.*do not take a build slot/i);
  assert.match(massMergeRedText(h, 'main', `${FFU}#3452`, { run: 99, sha: 'deadbeef0000', tests: ['t'], files: [], prs: [], summary: 'tests: t' }, ['PR #3452 changed a.rs'], true), /merge_on_green was not filed/);
  assert.match(trunkHoldTold(h, 'w10713', [`${FFU}#3452`], 'main'), /do not take a build slot/i);
});

test('w11362 watch: batch-merged PRs wait on pending trunk check (even after build-only), then wake with CI evidence or auto-close on green', async (t) => {
  const s = await setup(t);
  s.store.putWork(s.item('w11338'));
  // w100: regular merged PR; w101: merge-on-green merged PR; w200: unmerged PR in same repo.
  s.waiter('w100', 's100', FFU, 3452, 'head100');
  s.waiter('w101', 's101', FFU, 3501, 'head101', {
    mergeOnGreen: 'Merged #3501 cleanly.\n\nDONE: w101\nLearned: nothing new',
  });
  s.waiter('w200', 's200', FFU, 3600, 'head200');

  s.o.ciHold(s.handle(LOTH), { repo: FFU, request: 'w11338', why: 'mass merge batch 1', mode: 'mass-merge' });
  await s.run(1, 2);

  // Batch merges #3452 and #3501; w102 blocks late and its PR #3502 also merges during the batch.
  s.waiter('w102', 's102', FFU, 3502, 'head102');
  for (const pr of [3452, 3501, 3502]) {
    s.health[`${FFU}#${pr}`] = { state: 'merged', head: `head${pr}` };
    s.ci[`${FFU}#${pr}`] = { done: true, merged: true, text: `${FFU}#${pr} is merged` };
  }
  await s.run(3, 6);

  // None of the merged PRs should wake while merging!
  assert.equal(s.wakes.length, 0, 'no worker woken at merge time during mass merge');
  assert.equal(s.store.work.get('w100')!.status, 'blocked');
  assert.equal(s.store.work.get('w101')!.status, 'blocked');
  assert.equal(s.store.work.get('w102')!.status, 'blocked');
  assert.equal(s.store.work.get('w100')!.ciHeld?.gates[0].massMerged, true);
  assert.equal(s.store.work.get('w101')!.ciHeld?.gates[0].massMerged, true);
  assert.equal(s.store.work.get('w102')!.ciHeld?.gates[0].massMerged, true);

  // Mark batch merged -> dispatches ci.yml on main, still pending.
  s.o.ciHold(s.handle(LOTH), { merged: 'w11338.h1' });
  s.gh.tip = '8dff38b11482';
  await s.run(7, 10);
  assert.deepEqual(s.gh.dispatched, ['ci.yml@main']);
  assert.equal(s.wakes.length, 0, 'merged PRs keep waiting while trunk check is pending');

  // Trunk run 50 builds & lints (in_progress tests): unmerged w200 goes back into the CI queue (w11474),
  // while merged PRs w100, w101, w102 STILL wait for the full trunk check to pass!
  s.gh.run(50, { status: 'in_progress', conclusion: null, head_sha: '8dff38b11482', created_at: at(8 * MIN) });
  const buildStep = 'Run tools/ci-runners/build_gate.sh cargo test --workspace --all-features --locked --lib --bins --tests --no-run';
  s.gh.jobs.set(50, [
    { id: 501, name: 'check (Linux)', conclusion: 'success', steps: [{ name: buildStep, conclusion: 'success' }] },
    { id: 502, name: 'check (Windows)', conclusion: 'success', steps: [{ name: buildStep, conclusion: 'success' }] },
  ]);
  await s.run(11, 14);
  assert.equal(s.wakes.length, 0, 'nobody wakes on build-only');
  const w200 = s.store.work.get('w200')!;
  assert.deepEqual([w200.status, w200.ciHeld, w200.blocked?.kind], ['blocked', undefined, 'ci'], 'w11474: only unmerged w200 is back in the CI queue');
  assert.equal(s.store.work.get('w100')!.status, 'blocked', 'merged w100 waits for full trunk check');
  assert.equal(s.store.work.get('w101')!.status, 'blocked', 'merged w101 waits for full trunk check');
  assert.equal(s.store.work.get('w102')!.status, 'blocked', 'merged w102 waits for full trunk check');

  // Full trunk check run 50 passes green!
  s.gh.runs.find((r) => r.id === 50)!.status = 'completed';
  s.gh.runs.find((r) => r.id === 50)!.conclusion = 'success';
  await s.run(15, 18);

  // w101 (merge-on-green) auto-closed as done with NO wake to s101!
  assert.equal(s.store.work.get('w101')!.status, 'done', 'merge-on-green request auto-closes on green trunk check');
  assert.ok(!s.wakes.some((w) => w.sid === 's101'), 'merge-on-green worker s101 is not woken');

  // w100 and w102 woke once with CI evidence telling them not to take a build slot.
  const w100Wake = s.wakes.find((w) => w.sid === 's100');
  const w102Wake = s.wakes.find((w) => w.sid === 's102');
  assert.ok(w100Wake, 'w100 woken on green trunk check');
  assert.ok(w102Wake, 'w102 woken on green trunk check');
  assert.match(w100Wake!.note, /full check on merged main passed at 8dff38b114 \(run 50\)/);
  assert.match(w100Wake!.note, /CI evidence/);
  assert.match(w100Wake!.note, /do not take a build slot/i);
  assert.match(w102Wake!.note, /full check on merged main passed at 8dff38b114 \(run 50\)/);
  assert.equal(s.store.work.get('w100')!.status, 'active');
  assert.equal(s.store.work.get('w102')!.status, 'active');
});

test('w11800 watch: a trunk check that left out the Linux graphics card tests says so wherever its red or green is shown', async (t) => {
  const s = await setup(t);
  const line = 'Linux graphics card tests not run (biscuit offline) since 2026-12-28 08:42Z';
  s.store.putWork(s.item('w11800'));
  s.waiter('w100', 's100', FFU, 3452, 'head100');
  s.o.ciHold(s.handle(LOTH), { repo: FFU, request: 'w11800', why: 'mass merge batch 1', mode: 'mass-merge' });
  await s.run(1, 2);
  s.health[`${FFU}#3452`] = { state: 'merged', head: 'head3452' };
  s.ci[`${FFU}#3452`] = { done: true, merged: true, text: `${FFU}#3452 is merged` };
  await s.run(3, 6);
  s.o.ciHold(s.handle(LOTH), { merged: 'w11800.h1' });
  s.gh.tip = '8dff38b11482';
  await s.run(7, 8);
  const jobs = (id: number, windows: string) => [
    { id: id * 10, name: 'linux-gpu', conclusion: 'success', steps: [] },
    { id: id * 10 + 1, name: 'check (Windows)', conclusion: windows, steps: [] },
  ];
  const hold = () => s.o.allCiHolds().find(({ h }) => h.kind === 'mass-merge')!.h;
  s.gh.run(60, { conclusion: 'failure', head_sha: '8dff38b11482', created_at: at(8 * MIN) });
  s.gh.jobs.set(60, jobs(60, 'failure'));
  await s.run(9, 12);
  assert.equal(hold().trunkCheck?.state, 'red');
  assert.ok(trunkHoldLine(hold()).includes(`failed (run 60), but ${line}; waiting for green`), trunkHoldLine(hold()));
  s.gh.run(61, { conclusion: 'success', head_sha: '8dff38b11482', created_at: at(12 * MIN) });
  s.gh.jobs.set(61, jobs(61, 'success'));
  await s.run(13, 16);
  assert.equal(hold().trunkCheck?.state, 'green');
  assert.ok(hold().cleared?.why.endsWith(`passed (run 61 at 8dff38b114), but ${line}`), hold().cleared?.why ?? "not cleared");
  assert.ok(s.wakes.find((w) => w.sid === 's100')?.note.includes(`passed at 8dff38b114 (run 61), but ${line}. This is your CI evidence`));
});

test('w11362 watch: red trunk check wakes only blamed merged PRs (never auto-closing merge-on-green); others wait until green', async (t) => {
  const s = await setup(t);
  s.store.putWork(s.item('w11338'));
  s.waiter('w100', 's100', FFU, 3452, 'head100');
  s.waiter('w101', 's101', FFU, 3501, 'head101', {
    mergeOnGreen: 'Merged #3501.\n\nDONE: w101\nLearned: nothing new',
  });
  s.waiter('w102', 's102', FFU, 3502, 'head102', {
    mergeOnGreen: 'Merged #3502.\n\nDONE: w102\nLearned: nothing new',
  });

  s.gh.prFiles.set(3452, ['crates/ffu-sim/src/waypoints.rs']);
  s.gh.prFiles.set(3501, ['crates/ffu-ui/src/minimap.rs']);
  s.gh.prFiles.set(3502, ['crates/ffu-render/src/camera.rs']);

  s.o.ciHold(s.handle(LOTH), { repo: FFU, request: 'w11338', why: 'mass merge batch 1', mode: 'mass-merge' });
  await s.run(1, 2);

  for (const pr of [3452, 3501, 3502]) {
    s.health[`${FFU}#${pr}`] = { state: 'merged', head: `head${pr}` };
    s.ci[`${FFU}#${pr}`] = { done: true, merged: true, text: `${FFU}#${pr} is merged` };
  }
  await s.run(3, 5);
  s.o.ciHold(s.handle(LOTH), { merged: 'w11338.h1' });
  s.gh.tip = 'bad11111aaaa';
  await s.run(6, 8);
  assert.equal(s.wakes.length, 0);

  // Trunk check run 60 fails pointing to waypoints.rs (w100) and minimap test (w101, which had merge-on-green); w102 is unrelated.
  s.gh.run(60, { status: 'completed', conclusion: 'failure', head_sha: 'bad11111aaaa', created_at: at(7 * MIN) });
  s.gh.jobs.set(60, [{ id: 601, name: 'test (Linux)', conclusion: 'failure', steps: [] }]);
  s.gh.logs.set(601, '2026-12-25T07:10:00Z error[E0061]: wrong args\n   --> crates/ffu-sim/src/waypoints.rs:10:5\n');
  s.trunkTestFailures.set(60, [{ test: 'ffu-ui/minimap::draws_bot_colors' }]);
  await s.run(9, 12);

  // Only w100 and w101 wake; w101 is NOT auto-closed; w102 keeps waiting!
  assert.deepEqual(s.wakes.map((w) => w.sid).sort(), ['s100', 's101'], 'only blamed PRs wake on red trunk check');
  assert.match(s.wakes.find((w) => w.sid === 's100')!.note, /check failed at bad11111aa \(run 60.*points to your pull request.*waypoints\.rs/);
  assert.match(s.wakes.find((w) => w.sid === 's101')!.note, /check failed at bad11111aa \(run 60.*minimap.*merge_on_green was not filed/);
  assert.equal(s.store.work.get('w101')!.status, 'active', 'blamed merge-on-green wakes instead of auto-closing');
  assert.equal(s.store.work.get('w102')!.status, 'blocked', 'unblamed w102 keeps waiting until trunk is green');

  // Fix lands on main and run 61 passes green -> w102 auto-closes!
  s.gh.tip = '600d2222bbbb';
  s.gh.run(61, { status: 'completed', conclusion: 'success', head_sha: '600d2222bbbb', created_at: at(13 * MIN) });
  await s.run(13, 16);
  assert.equal(s.store.work.get('w102')!.status, 'done', 'unblamed merge-on-green auto-closes once trunk is green');
  assert.ok(!s.wakes.some((w) => w.sid === 's102'), 'unblamed merge-on-green never wakes its worker');
});

test('w11362 watch: a PR merged outside a mass-merge batch (no hold, other repo, or closed unmerged) still wakes as today', async (t) => {
  const s = await setup(t);
  s.store.putWork(s.item('w11338'));
  // 1. No mass-merge hold at all: w300 merges and wakes immediately.
  s.waiter('w300', 's300', FFU, 3000, 'head300');
  s.health[`${FFU}#3000`] = { state: 'merged', head: 'head300' };
  s.ci[`${FFU}#3000`] = { done: true, merged: true, text: `${FFU}#3000 is merged` };
  await s.run(1, 2);
  assert.deepEqual(s.wakes.map((w) => w.sid), ['s300']);
  assert.match(s.wakes[0].note, /is merged/);

  // 2. Mass-merge hold on FFU: a PR merged in FF1 (other repo) and a PR closed unmerged in FFU still wake immediately.
  s.waiter('w301', 's301', FF1, 4000, 'head301');
  s.waiter('w302', 's302', FFU, 3002, 'head302');
  s.o.ciHold(s.handle(LOTH), { repo: FFU, request: 'w11338', why: 'mass merge ffu', mode: 'mass-merge' });
  await s.run(3, 4);
  s.health[`${FF1}#4000`] = { state: 'merged', head: 'head301' };
  s.ci[`${FF1}#4000`] = { done: true, merged: true, text: `${FF1}#4000 is merged` };
  s.health[`${FFU}#3002`] = { state: 'closed', head: 'head302' };
  s.ci[`${FFU}#3002`] = { done: true, text: `${FFU}#3002 is closed` };
  await s.run(5, 7);
  assert.deepEqual(s.wakes.map((w) => w.sid), ['s300', 's301', 's302']);
  assert.match(s.wakes[1].note, /FinalFactory#4000 is merged/);
  assert.match(s.wakes[2].note, /ffu#3002 is closed/);
});

test('w11362 watch: builtOnly mass-merge hold with 0 merged waiters still clears on a later green trunk run without dispatching a new run', async (t) => {
  const s = await setup(t);
  s.store.putWork(s.item('w11338'));
  s.waiter('w100', 's100', FFU, 3452, 'head100');
  s.waiter('w200', 's200', FFU, 3555, 'head200');
  s.waiter('w201', 's201', FFU, 3556, 'head201');

  s.o.ciHold(s.handle(LOTH), { repo: FFU, request: 'w11338', why: 'mass merge batch 1', mode: 'mass-merge' });
  await s.run(1, 2);

  // w100 merges during batch; w200 & w201 stay unmerged.
  s.health[`${FFU}#3452`] = { state: 'merged', head: 'head100' };
  s.ci[`${FFU}#3452`] = { done: true, merged: true, text: `${FFU}#3452 is merged` };
  await s.run(3, 4);
  s.o.ciHold(s.handle(LOTH), { merged: 'w11338.h1' });
  s.gh.tip = '401169c59e00';
  await s.run(5, 6);

  // Run 70 builds and lints -> clears builtOnly for unmerged PRs; then run 70 fails tests -> trunkCheck state='red'.
  s.gh.run(70, { status: 'in_progress', head_sha: '401169c59e00', created_at: at(6 * MIN) });
  const buildStep = 'Run tools/ci-runners/build_gate.sh cargo test --workspace --all-features --locked --lib --bins --tests --no-run';
  s.gh.jobs.set(70, [
    { id: 701, name: 'check (Linux)', conclusion: 'success', steps: [{ name: buildStep, conclusion: 'success' }] },
    { id: 702, name: 'check (Windows)', conclusion: 'success', steps: [{ name: buildStep, conclusion: 'success' }] },
  ]);
  await s.run(7, 8);
  assert.equal(s.store.work.get('w11338')!.ciHolds![0].cleared?.builtOnly, true);

  s.gh.runs.find((r) => r.id === 70)!.status = 'completed';
  s.gh.runs.find((r) => r.id === 70)!.conclusion = 'failure';
  await s.run(9, 10);
  assert.equal(s.store.work.get('w11338')!.ciHolds![0].trunkCheck?.state, 'red');

  // The single merged waiter w100 closes/moves on -> 0 merged waiters remain (unmerged w201 may still be staggered).
  const w100 = s.store.work.get('w100')!;
  w100.status = 'done';
  w100.blocked = undefined;
  w100.ciHeld = undefined;
  s.store.putWork(w100);
  assert.equal(s.o.massMergedWaiters('w11338.h1').length, 0);

  // Advance main tip while still red: must NOT dispatch a new ci.yml run when builtOnly && 0 merged waiters.
  const dispatchesBefore = s.gh.dispatched.length;
  s.gh.tip = '9c9adca13000';
  await s.run(11, 12);
  assert.equal(s.gh.dispatched.length, dispatchesBefore, 'must not dispatch a new main run when builtOnly has 0 merged waiters');

  // A later green full run 71 finishes on 84df3c82b (even after an even newer commit 8487406ba is at tip!).
  s.gh.run(71, { status: 'completed', conclusion: 'success', head_sha: '84df3c82bfb4', created_at: at(12 * MIN) });
  s.gh.tip = '8487406ba6cf';
  await s.run(13, 14);

  const hold = s.store.work.get('w11338')!.ciHolds![0];
  assert.equal(hold.trunkCheck?.state, 'green', 'later green full run clears builtOnly hold even with 0 merged waiters');
  assert.equal(hold.trunkCheck?.run, 71);
  assert.equal(hold.cleared?.builtOnly, undefined, 'builtOnly flag cleared once trunk is green');
  assert.equal(s.o.isMassMergeHold('w11338.h1'), false, 'hold no longer active for merged PRs');
  assert.equal(s.gh.dispatched.length, dispatchesBefore, 'still no new main run dispatched');
  const listing = s.o.ciHold(s.handle(LOTH), {});
  assert.doesNotMatch(listing, /merged PRs waiting on full main check/);
  assert.match(listing, /full main check passed \(run 71 at 84df3c82bf\)/);
});

test('w11362: ci_hold lift ends a builtOnly mass-merge hold whose full trunk check is still pending/red', async (t) => {
  const s = await setup(t);
  s.store.putWork(s.item('w11338'));
  s.waiter('w100', 's100', FFU, 3452, 'head100');
  s.o.ciHold(s.handle(LOTH), { repo: FFU, request: 'w11338', why: 'mass merge batch 1', mode: 'mass-merge' });
  await s.run(1, 2);
  s.health[`${FFU}#3452`] = { state: 'merged', head: 'head100' };
  s.ci[`${FFU}#3452`] = { done: true, merged: true, text: `${FFU}#3452 is merged` };
  await s.run(3, 4);
  s.o.ciHold(s.handle(LOTH), { merged: 'w11338.h1' });
  s.gh.tip = '401169c59e00';
  s.gh.run(70, { status: 'in_progress', head_sha: '401169c59e00', created_at: at(5 * MIN) });
  const buildStep = 'Run tools/ci-runners/build_gate.sh cargo test --workspace --all-features --locked --lib --bins --tests --no-run';
  s.gh.jobs.set(70, [
    { id: 701, name: 'check (Linux)', conclusion: 'success', steps: [{ name: buildStep, conclusion: 'success' }] },
    { id: 702, name: 'check (Windows)', conclusion: 'success', steps: [{ name: buildStep, conclusion: 'success' }] },
  ]);
  await s.run(6, 7);
  assert.equal(s.o.isMassMergeHold('w11338.h1'), true);

  const msg = s.o.ciHold(s.handle(LOTH), { lift: 'w11338.h1', why: 'clear before batch 2' });
  assert.match(msg, /Lifted w11338\.h1's merged-PR trunk wait \(1 merged PR waiting\)/);
  assert.equal(s.o.isMassMergeHold('w11338.h1'), false);
  await s.run(8, 9);
  assert.ok(s.wakes.some((w) => w.sid === 's100'), 'merged waiter wakes when builtOnly hold is lifted');
});

test('w11362: new mass-merge hold adopts older cleared hold stagger waiters and pauses older stagger releases', async (t) => {
  const s = await setup(t);
  s.store.putWork(s.item('w11338'));
  // Two unmerged PRs held by batch 1 (w11338.h1): w200 will be merged in batch 2, w201 stays unmerged.
  s.waiter('w200', 's200', FFU, 3347, 'head200');
  s.waiter('w201', 's201', FFU, 3572, 'head201');
  s.o.ciHold(s.handle(LOTH), { repo: FFU, request: 'w11338', why: 'mass merge batch 1', mode: 'mass-merge' });
  await s.run(1, 2);
  s.o.ciHold(s.handle(LOTH), { merged: 'w11338.h1' });
  s.gh.tip = '84df3c82bfb4';
  s.gh.run(80, { status: 'completed', conclusion: 'success', head_sha: '84df3c82bfb4', created_at: at(3 * MIN) });
  await s.run(4, 5);
  // Both w200 and w201 are still in w11338.h1's stagger queue (or w200 released once at t=5; keep w201 + add w202).
  // Actually let's check: first stagger release happens on the first ciHoldsPass after clear; set releasedAt on h1 to simulate mid-stagger.
  const h1 = s.store.work.get('w11338')!.ciHolds![0];
  assert.ok(h1.cleared, 'h1 cleared on green run 80');

  // Re-seed two fresh waiters still in h1's stagger queue (as happens with 75 unmerged PRs mid-stagger when batch 2 starts).
  s.waiter('w202', 's202', FFU, 3348, 'head202');
  s.waiter('w203', 's203', FFU, 3573, 'head203');
  const w202 = s.store.work.get('w202')!;
  const w203 = s.store.work.get('w203')!;
  w202.ciHeld = { hold: 'w11338.h1', at: at(1 * MIN), gates: [w202.blocked!] };
  w202.blocked = { kind: 'pr', ref: `${FFU}#3348`, what: 'held by h1', at: at(1 * MIN), by: 's202', ciHold: 'w11338.h1' };
  w203.ciHeld = { hold: 'w11338.h1', at: at(1 * MIN), gates: [w203.blocked!] };
  w203.blocked = { kind: 'pr', ref: `${FFU}#3573`, what: 'held by h1', at: at(1 * MIN), by: 's203', ciHold: 'w11338.h1' };
  s.store.putWork(w202);
  s.store.putWork(w203);

  // Batch 2 (w11338.h2) starts: it adopts w202 and w203 from h1's stagger queue.
  s.o.ciHold(s.handle(LOTH), { repo: FFU, request: 'w11338', why: 'mass merge batch 2', mode: 'mass-merge' });
  assert.equal(s.store.work.get('w202')!.ciHeld?.hold, 'w11338.h2', 'w202 adopted by h2');
  assert.equal(s.store.work.get('w203')!.ciHeld?.hold, 'w11338.h2', 'w203 adopted by h2');

  // Also test the live-upgrade case: a waiter left on h1's stagger queue when h2 is already active must NOT be staggered out while h2 is active.
  s.waiter('w204', 's204', FFU, 3574, 'head204');
  const w204 = s.store.work.get('w204')!;
  w204.ciHeld = { hold: 'w11338.h1', at: at(1 * MIN), gates: [w204.blocked!] };
  w204.blocked = { kind: 'pr', ref: `${FFU}#3574`, what: 'held by h1', at: at(1 * MIN), by: 's204', ciHold: 'w11338.h1' };
  s.store.putWork(w204);

  // Advance well past CI_HOLD_STAGGER_MS while h2 is active: neither w203 nor w204 wakes.
  s.wakes.length = 0;
  // Merge w202 in batch 2: it must be marked massMerged under h2 instead of waking.
  s.health[`${FFU}#3348`] = { state: 'merged', head: 'head202' };
  s.ci[`${FFU}#3348`] = { done: true, merged: true, text: `${FFU}#3348 is merged` };
  await s.run(20, 21);
  assert.equal(s.wakes.filter((w) => ['s202', 's203', 's204'].includes(w.sid)).length, 0, 'none of h2-adopted or h1-stagger waiters wake while h2 is active');
  assert.equal(s.store.work.get('w202')!.ciHeld?.gates[0].massMerged, true, 'adopted w202 merged in batch 2 is marked massMerged on h2');
});
