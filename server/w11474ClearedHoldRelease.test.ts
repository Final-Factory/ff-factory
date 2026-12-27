// w11474: a cleared CI hold gives every held request its CI wait back at once, in FF Factory's CI queue at the place it had,
// with its merge on green, and wakes a worker only for a conflict. On 2026-12-25 13 ffu pull requests still waited 95 min after
// their mass merge hold had cleared: one came back a look, and none while any other hold held.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { CiQueueWatch } from './ciQueueWatch.ts';
import { TrunkWatch } from './trunkWatch.ts';
import { repoCi, type ActionsRun, type ActionsRunner } from './repoCi.ts';
import { gatesOf } from '../shared/blockers.ts';
import type { Runner } from './githubTokens.ts';
import type { Config } from './config.ts';
import type { CiHold, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-12-25T00:35:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const FFU = 'Final-Factory/ffu';
const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' } as UserInfo];

const ok = (body: unknown) => ({ code: 0, stdout: typeof body === 'string' ? body : JSON.stringify(body), stderr: '' });

class FakeGh {
  runs: ActionsRun[] = [];
  runners: ActionsRunner[] = [];
  heads = new Map<number, string>();
  behind = new Map<string, number>();
  trunkSha = 'trunk1000000';
  cancelled: number[] = [];
  updated: number[] = [];
  conflicts = new Set<number>();
  reran: number[] = [];

  run: Runner = async (_cmd, args) => {
    if (args[0] === 'pr' && args[1] === 'view') {
      const n = Number(args[2]);
      return ok({ files: [{ path: `crates/ffu-sim/src/pr_${n}.rs` }], labels: [], title: `PR ${n}`, headRefOid: this.heads.get(n) ?? '', headRefName: `w-${n}` });
    }
    const url = args.find((a) => a.startsWith('repos/') || a.startsWith('orgs/')) ?? '';
    let m: RegExpExecArray | null;
    if ((m = /actions\/runs\/(\d+)\/cancel$/.exec(url))) {
      const r = this.runs.find((x) => x.id === Number(m![1]));
      if (!r || r.status === 'completed') return { code: 1, stdout: '', stderr: 'HTTP 409' };
      Object.assign(r, { status: 'completed', conclusion: 'cancelled' });
      this.cancelled.push(r.id);
      return ok({});
    }
    if ((m = /actions\/runs\/(\d+)\/rerun$/.exec(url))) {
      const r = this.runs.find((x) => x.id === Number(m![1]))!;
      Object.assign(r, { status: 'queued', conclusion: null });
      this.reran.push(r.id);
      return ok({});
    }
    if ((m = /pulls\/(\d+)\/update-branch$/.exec(url))) {
      const n = Number(m[1]);
      if (this.conflicts.has(n)) return { code: 1, stdout: '', stderr: 'gh: merge conflict between base and head (HTTP 422)' };
      this.updated.push(n);
      const head = `merged${n}000000`;
      this.heads.set(n, head);
      this.runs.push({
        id: 9000 + n,
        event: 'pull_request',
        path: '.github/workflows/ci.yml',
        status: 'queued',
        head_sha: head,
        created_at: at(30 * MIN),
        pull_requests: [{ number: n }],
      });
      return ok({ message: 'Updating pull request branch.' });
    }
    if ((m = /pulls\/(\d+)$/.exec(url))) {
      const n = Number(m[1]);
      const sha = this.heads.get(n) ?? '';
      if (args.includes('--jq')) return ok({ head: sha, state: 'open' });
      return ok({ state: 'open', head: { sha }, head_ref: `w-${n}`, title: `PR ${n}`, labels: [] });
    }
    if ((m = /pulls\/(\d+)\/files/.exec(url))) return ok([{ filename: `crates/ffu-sim/src/pr_${m[1]}.rs` }]);
    if (/commits\/(main|master)$/.test(url)) return ok({ sha: this.trunkSha });
    if ((m = /compare\/main\.\.\.(.+)$/.exec(url))) return ok({ behind_by: this.behind.get(m[1]) ?? 0 });
    if (/orgs\/Final-Factory\/actions\/runner-groups/.test(url)) return { code: 1, stdout: '', stderr: 'HTTP 403' };
    if (/orgs\/Final-Factory\/actions\/runners/.test(url)) {
      return ok({ runners: this.runners.map((r) => ({ ...r, labels: r.labels.map((name) => ({ name })) })) });
    }
    if ((m = /actions\/runs\?head_sha=(\w+)/.exec(url))) return ok({ workflow_runs: this.runs.filter((r) => r.head_sha === m![1]) });
    if ((m = /actions\/runs\?status=(\w+)/.exec(url))) return ok({ workflow_runs: this.runs.filter((r) => r.status === m![1]) });
    if ((m = /actions\/runs\/(\d+)\/jobs/.exec(url))) {
      const r = this.runs.find((x) => x.id === Number(m![1]));
      return ok({ jobs: [{ id: Number(m[1]) * 10, name: 'gate', status: r?.status === 'in_progress' ? 'in_progress' : 'queued', labels: ['ffu'] }] });
    }
    if ((m = /actions\/runs\/(\d+)$/.exec(url))) {
      const r = this.runs.find((x) => x.id === Number(m![1]));
      return r ? ok(r) : { code: 1, stdout: '', stderr: 'HTTP 404' };
    }
    return { code: 1, stdout: '', stderr: `fake gh: no route for ${args.join(' ')}` };
  };

  gate(id: number, pr: number, head: string, status = 'queued', createdAt = at(0)) {
    this.heads.set(pr, head);
    this.runs.push({
      id,
      event: 'pull_request',
      path: '.github/workflows/ci.yml',
      status,
      head_sha: head,
      created_at: createdAt,
      pull_requests: [{ number: pr }],
    });
  }

  pool(idle: number, busy: number) {
    this.runners = [
      ...Array.from({ length: idle }, (_, i) => ({ name: `i${i}`, status: 'online' as const, busy: false, labels: ['self-hosted', 'Linux', 'ffu'] })),
      ...Array.from({ length: busy }, (_, i) => ({ name: `b${i}`, status: 'online' as const, busy: true, labels: ['self-hosted', 'Linux', 'ffu'] })),
    ];
  }
}

/** One portal; with `from`, the next one on the same folder and the same GitHub (a restart). */
async function setup(t: { after: (fn: () => void | Promise<void>) => void }, from?: { dir: string; gh: FakeGh; now: number }) {
  const dir = from?.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11474-'));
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
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    agents.orchestrators.close();
    clearInterval(agents.placeAgainTick);
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
  };
  t.after(async () => {
    await stop();
    if (!from) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  let now = from?.now ?? T0;
  const o = agents.orchestrators;
  (o as unknown as { now: () => Date }).now = () => new Date(now);
  (sessions as unknown as { send: () => void }).send = () => {};
  const gh = from?.gh ?? new FakeGh();
  const c = repoCi(FFU)!;
  const ciQueue = new CiQueueWatch({
    ledger: o,
    gh: () => gh.run,
    now: () => now,
    repos: [c],
    floor: 0,
    log: () => {},
    conflictsMode: () => 'off',
    onceGreenFirst: () => 'off',
  });
  const trunkWatch = new TrunkWatch({
    ledger: o,
    gh: () => gh.run,
    now: () => now,
    repos: [c],
    log: () => {},
  });
  const wakes: { sid: string; note: string }[] = [];
  (o as unknown as { wakeNow: (sid: string, note: string) => boolean }).wakeNow = (sid, note) => (wakes.push({ sid, note }), true);
  let ranLongPrs = new Set<number>();
  const watch = new BlockerWatch({
    store,
    orchestrators: o,
    ciQueue,
    now: () => now,
    scaleMode: () => 'on',
    prHealth: async (ref) => {
      const pr = Number(ref.split('#')[1]);
      return { state: 'open', head: gh.heads.get(pr) ?? '' };
    },
    pr: async (ref) => ({ state: 'open', text: `${ref} is still open` }),
    ci: async (ref, _person, head) => {
      const pr = Number(ref.split('#')[1]);
      const sha = head ?? gh.heads.get(pr) ?? '';
      const rs = gh.runs.filter((r) => r.head_sha === sha);
      if (!rs.length) return { done: false, none: true, head: sha, text: `${ref} has no workflow runs yet` };
      if (rs.some((r) => r.status !== 'completed')) return { done: false, head: sha, text: `1 of ${rs.length} workflow runs on ${ref} still running` };
      const cancelled = rs.filter((r) => r.conclusion === 'cancelled');
      if (cancelled.length && cancelled.length === rs.length) {
        const cancelId = `runs:${cancelled.map((r) => `${r.id}/1`).sort().join(',')}`;
        const ranLong = ranLongPrs.has(pr);
        return {
          done: true,
          cancelled: true,
          cancelId,
          head: sha,
          ...(ranLong ? { ranLong: true as const } : {}),
          text: `CI on ${ref} finished: ${cancelled.length} of ${rs.length} workflow runs cancelled, not failed (ci)${ranLong ? `; CI on ${ref} may have hit its time limit (a job or check ran 5 min or more before the cancel, or its jobs or times could not be read)` : ''}`,
        };
      }
      if (rs.some((r) => r.conclusion === 'failure')) return { done: true, failed: 'ci: failure', head: sha, text: `CI on ${ref} finished: 1 workflow run failed` };
      return { done: true, green: true, head: sha, text: `CI on ${ref} finished: all passed` };
    },
  });

  const addWork = (id: string, pr: number, head: string | undefined, opts: { atMs?: number; mergeOnGreen?: boolean; report?: string } = {}) => {
    const sid = `s-${id}`;
    store.putSession({
      id: sid, kind: 'worker', title: `${id}: test`, machineId: 'local', model: 'opus', status: 'stopped',
      permissionMode: 'default', createdAt: at(0), lastActivityAt: at(0), turns: 1, costUsd: 0, pendingPermissions: [],
    } as unknown as SessionInfo);
    const gateAt = at(opts.atMs ?? 0);
    const w: WorkItem = {
      id, title: `Fix ${id}`, brief: `Fix ${id}`, status: 'blocked', priority: 'normal',
      requestedBy: LOTH, requesters: [LOTH], humanAsked: true, sessionIds: [sid], keys: [], overlaps: [], asks: 0, repo: FFU,
      createdAt: gateAt, updatedAt: gateAt, log: [],
      blocked: {
        kind: 'ci',
        ref: `${FFU}#${pr}`,
        ...(head ? { head } : {}),
        what: `CI on ${FFU}#${pr}`,
        at: gateAt,
        by: `worker ${sid}`,
        ...(opts.mergeOnGreen && head ? { mergeOnGreen: { head, headRef: `${id}-branch`, report: opts.report ?? `DONE: ${id}`, session: sid } } : {}),
      },
      ...(opts.report && head ? { keptMergeReport: { ref: `${FFU}#${pr}`, head, report: opts.report, session: sid, at: gateAt } } : {}),
    };
    store.putWork(w);
    return w;
  };

  return {
    store, o, gh, c, ciQueue, trunkWatch, watch, wakes, ranLongPrs, addWork,
    dir, agents, stop,
    setNow: (ms: number) => { now = T0 + ms; },
    getNow: () => now,
  };
}

const PRS = [3420, 3473, 3468];
const idOf = (pr: number) => `w${pr}`;
const headOf = (pr: number) => `aaa${pr}000`;
type Env = Awaited<ReturnType<typeof setup>>;
const get = (s: Env, pr: number) => s.store.work.get(idOf(pr))!;

const trunkHold = (id: string, ms: number, more: Partial<NonNullable<CiHold['trunk']>> = {}): CiHold => ({
  id, repo: FFU, prs: [], by: 'FF Factory', why: 'main does not build', at: at(ms), kind: 'trunk-red',
  trunk: {
    kind: 'test', test: 'ffu-client/ui_drive::guardian', key: `test:${id}`, file: 'crates/ffu-client/tests/it/ui_drive.rs', since: at(0), error: 'failed',
    bases: ['trunk000'], runs: [4999], branches: ['other'], probe: { run: 9999, pr: 9999, at: at(ms) }, ...more,
  },
});

/** Hold `hold`, cancel its repo's runs as the trunk watch does, and let the blocker watch hold the waits. */
async function holdAll(s: Env, hold: CiHold, ms: number, ids: number[] = PRS) {
  s.setNow(ms);
  s.o.putRepoCiHold(hold);
  s.o.applyCiHold(hold);
  await (s.trunkWatch as unknown as { cancel: (gh: Runner, c: ReturnType<typeof repoCi>, holds: CiHold[]) => Promise<void> }).cancel(s.gh.run, s.c, [hold]);
  s.setNow(ms + MIN);
  await s.watch.tick();
  for (const pr of ids) assert.equal(get(s, pr).ciHeld?.hold, hold.id, `${pr} is held by ${hold.id}`);
}

/** Three merge-on-green waits, set at minutes 1, 2 and 3, whose runs wait for a runner; every runner is busy. */
async function three(t: Parameters<typeof setup>[0]) {
  const s = await setup(t);
  s.gh.pool(0, 4);
  PRS.forEach((pr, i) => {
    s.gh.gate(5000 + i, pr, headOf(pr), 'queued', at((i + 1) * MIN));
    s.gh.behind.set(headOf(pr), 1);
    s.addWork(idOf(pr), pr, headOf(pr), { atMs: (i + 1) * MIN, mergeOnGreen: true });
  });
  return s;
}

/** Every wait is a CI wait again, at the time it was first set, merging on green, and nobody was woken. */
function assertBack(s: Env, prs = PRS) {
  for (const pr of prs) {
    const w = get(s, pr);
    assert.deepEqual([w.status, w.ciHeld, gatesOf(w).length, w.blocked?.kind, w.blocked?.ref, w.blocked?.at], ['blocked', undefined, 1, 'ci', `${FFU}#${pr}`, at((PRS.indexOf(pr) + 1) * MIN)], `#${pr} waits on CI at its old place`);
    assert.equal(w.blocked?.mergeOnGreen?.report, `DONE: ${idOf(pr)}`, `#${pr} still merges on green`);
  }
  assert.deepEqual(s.wakes, [], 'no worker is woken');
}
/** The queue's entries, the one it starts ahead of a free runner (the oldest) included. */
const queued = (s: Env) => (s.o.getCiQueue(FFU)?.entries ?? []).map((e) => [Number(e.ref.split('#')[1]), e.since]);
const inOrder = PRS.map((pr, i) => [pr, at((i + 1) * MIN)]);

test('w11474: a cleared hold gives every wait back in one look, in the CI queue at its old place, waking nobody; the queue starts them on today\'s trunk', async (t) => {
  const s = await three(t);
  const h = trunkHold('ffu-trunk-6', 5 * MIN);
  await holdAll(s, h, 5 * MIN);
  s.setNow(60 * MIN);
  s.o.clearCiHold(h, 'fixed on main');
  await s.watch.tick();
  assertBack(s);
  s.setNow(62 * MIN);
  await s.watch.tick();
  assert.deepEqual(queued(s), inOrder);
  assertBack(s);
  s.gh.pool(3, 1);
  s.setNow(64 * MIN);
  await s.watch.tick();
  assert.equal(s.gh.updated[0], PRS[0], 'the oldest wait first');
  for (let m = 66; m <= 72; m += 2) (s.setNow(m * MIN), await s.watch.tick());
  assert.deepEqual(s.gh.updated, PRS, 'each on today\'s trunk, once');
  assert.deepEqual(s.wakes, []);
});

test('w11474: a trunk hold that starts while a mass merge\'s waits come back keeps none of them behind the old hold, and gives all back when it clears', async (t) => {
  const s = await three(t);
  const mass: CiHold = { id: 'w9800.h1', repo: FFU, prs: [], by: 'lothsahn', why: 'mass merge', at: at(5 * MIN), kind: 'mass-merge' };
  const owner = s.addWork('w9800', 9800, undefined);
  s.store.putWork({ ...owner, status: 'active', blocked: undefined, ciHolds: [mass] } as WorkItem);
  const m = s.store.work.get('w9800')!.ciHolds![0];
  s.setNow(5 * MIN);
  s.o.applyCiHold(m);
  for (const pr of PRS) assert.equal(get(s, pr).ciHeld?.hold, 'w9800.h1');
  // It clears, and before one look of the blocker watch a trunk hold starts.
  s.setNow(60 * MIN);
  s.o.clearCiHold(m, 'main passed');
  const h = trunkHold('ffu-trunk-7', 60 * MIN);
  s.o.putRepoCiHold(h);
  s.o.applyCiHold(h);
  for (let i = 61; i <= 67; i += 2) (s.setNow(i * MIN), await s.watch.tick());
  for (const pr of PRS) assert.notEqual(get(s, pr).ciHeld?.hold, 'w9800.h1', `#${pr} is no more behind the cleared hold`);
  assert.deepEqual(s.gh.updated, [], 'nothing starts while the trunk is broken');
  assert.deepEqual(s.wakes, []);
  s.setNow(80 * MIN);
  s.o.clearCiHold(h, 'fixed on main');
  await s.watch.tick();
  s.setNow(82 * MIN);
  await s.watch.tick();
  assertBack(s);
});

test('w11474: two trunk holds in a row on one pull request keep its place and its merge on green', async (t) => {
  const s = await three(t);
  const h1 = trunkHold('ffu-trunk-6', 5 * MIN);
  await holdAll(s, h1, 5 * MIN);
  s.setNow(20 * MIN);
  s.o.clearCiHold(h1, 'fixed on main');
  await s.watch.tick();
  assertBack(s);
  const h2 = trunkHold('ffu-trunk-7', 22 * MIN);
  s.setNow(22 * MIN);
  s.o.putRepoCiHold(h2);
  s.o.applyCiHold(h2);
  for (let i = 23; i <= 29; i += 2) (s.setNow(i * MIN), await s.watch.tick());
  assert.deepEqual(s.gh.updated, []);
  s.setNow(40 * MIN);
  s.o.clearCiHold(h2, 'fixed again');
  await s.watch.tick();
  s.setNow(42 * MIN);
  await s.watch.tick();
  assertBack(s);
  assert.deepEqual(queued(s), inOrder);
});

test('w11474: a portal restart in the middle of the release loses no wait', async (t) => {
  const s = await three(t);
  const h = trunkHold('ffu-trunk-6', 5 * MIN);
  await holdAll(s, h, 5 * MIN);
  s.setNow(60 * MIN);
  s.o.clearCiHold(h, 'fixed on main');
  // The portal stops after the first wait is back: the other two are still behind the cleared hold.
  s.o.requeueCiHeld(idOf(PRS[0]), 'the test');
  assert.deepEqual(PRS.map((pr) => get(s, pr).ciHeld?.hold), [undefined, 'ffu-trunk-6', 'ffu-trunk-6']);
  await s.stop();
  const n = await setup(t, { dir: s.dir, gh: s.gh, now: T0 + 61 * MIN });
  assert.deepEqual(PRS.map((pr) => get(n, pr).ciHeld?.hold), [undefined, 'ffu-trunk-6', 'ffu-trunk-6'], 'saved as it stood');
  await n.watch.tick();
  n.setNow(63 * MIN);
  await n.watch.tick();
  assertBack(n);
  assert.deepEqual(queued(n), inOrder);
});

test('w11474: a run that failed on the trunk\'s break is started again by the queue; one whose merge of main conflicts wakes its worker', async (t) => {
  const s = await setup(t);
  s.gh.pool(0, 4);
  PRS.slice(0, 2).forEach((pr, i) => {
    s.gh.gate(5000 + i, pr, headOf(pr), 'completed', at((i + 1) * MIN));
    s.gh.runs.at(-1)!.conclusion = 'failure';
    s.gh.behind.set(headOf(pr), 1);
    s.addWork(idOf(pr), pr, headOf(pr), { atMs: (i + 1) * MIN, mergeOnGreen: true });
  });
  const h = trunkHold('ffu-trunk-6', 5 * MIN, { heads: PRS.slice(0, 2).map(headOf) });
  await holdAll(s, h, 5 * MIN, PRS.slice(0, 2));
  s.setNow(60 * MIN);
  s.o.clearCiHold(h, 'fixed on main');
  await s.watch.tick();
  s.setNow(62 * MIN);
  await s.watch.tick();
  assertBack(s, PRS.slice(0, 2));
  s.gh.conflicts.add(PRS[1]);
  s.gh.pool(4, 0);
  for (let m = 64; m <= 70; m += 2) (s.setNow(m * MIN), await s.watch.tick());
  assert.deepEqual(s.gh.updated, [PRS[0]]);
  assert.equal(get(s, PRS[0]).status, 'blocked');
  assert.deepEqual(s.wakes.map((w) => w.sid), [`s-${idOf(PRS[1])}`], 'only the one that conflicts');
  assert.match(s.wakes[0].note, /conflicts/);
});

test('w11474: ci_hold requeue takes a request whose only wait is a cleared hold, and refuses while the hold holds', async (t) => {
  const s = await three(t);
  const h = trunkHold('ffu-trunk-6', 5 * MIN);
  await holdAll(s, h, 5 * MIN);
  const requeue = (id: string) => (s.agents as unknown as { requeueCiWaits: (chat: unknown, ids: string[]) => Promise<string> }).requeueCiWaits({ info: { id: 'orch', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: LOTH } }, [id]);
  assert.match(await requeue(idOf(PRS[0])), /left out: the CI hold ffu-trunk-6 on Final-Factory\/ffu still holds it/);
  s.setNow(60 * MIN);
  s.o.clearCiHold(h, 'fixed on main');
  assert.match(await requeue(idOf(PRS[0])), /its CI wait is back in the CI queue/);
  assertBack(s, [PRS[0]]);
  assert.equal(get(s, PRS[1]).ciHeld?.hold, 'ffu-trunk-6', 'only the one asked for');
});
