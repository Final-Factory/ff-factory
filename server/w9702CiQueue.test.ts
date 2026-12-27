// w9702: FF Factory's CI priority queue. The pure rules (order, room, plan, fail-open), then the queue driven through the
// whole BlockerWatch look against a fake GitHub: PR gate runs past the free runners held back (cancelled while queued) with
// their workers left asleep, admitted by priority as runners free (a re-run on today's trunk, or the trunk merged in and
// the wait moved to the new head), a conflict waking its worker, other people's runs counted and never touched, nothing done
// under a CI hold or in dry mode, and fail-open: a queue that stops looking lets its held-back waits wake as plain cancels.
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
import { BlockerWatch, type BlockerWatchDeps } from './blockerWatch.ts';
import { CiQueueWatch } from './ciQueueWatch.ts';
import { ADMIT_OLDEST_EVERY, CONFLICT_PASSOVER_MAX, EARLY_CONFLICT_COOLDOWN_MS, EARLY_CONFLICT_FRONT_DEFAULT, EARLY_CONFLICT_MAX_WAKES, FRANTIC_ALONE_MS, QUEUE_FLOOR, QUEUE_STALE_MS, RECHECK_ALONE_MS, admitRetryMs, ciEarlyConflictFrontLimit, ciOnceGreenFirstOn, ciQueueConflictsMode, ciQueueScaleMode, heldBackText, heldSinceOf, placeOf, poolOf, queueAlive, queueOrder, queuePlan, type QueueCand, pickText } from './ciQueue.ts';
import { onceGreen, repoCi, type ActionsRun, type ActionsRunner } from './repoCi.ts';
import { gatesOf } from '../shared/blockers.ts';
import { isTemporaryGithubError, type Runner } from './githubTokens.ts';
import type { Config } from './config.ts';
import type { CiHold, Requester, SessionInfo, UserInfo, WorkItem, WorkPriority } from '../shared/types.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-12-18T09:00:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const FFU = 'Final-Factory/ffu';
const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' } as UserInfo];

const cand = (ref: string, priority: WorkPriority, sinceMin: number, more: Partial<QueueCand> = {}): QueueCand => ({ ref, pr: Number(ref.split('#')[1] ?? 1), head: `h${ref}`, run: 1, queued: true, request: `w-${ref}`, priority, since: T0 + sinceMin * MIN, ...more });

test('w9702 order: frantic > urgent > high > normal > low, then oldest; every 4th place goes to the oldest waiter left', () => {
  const cs = [cand('a', 'normal', 0), cand('b', 'frantic', 50), cand('c', 'urgent', 40), cand('d', 'low', -100), cand('e', 'normal', 10), cand('f', 'high', 30)];
  assert.equal(ADMIT_OLDEST_EVERY, 4);
  // Places 1-3 by priority (frantic, urgent, high), place 4 the oldest left (the low one, waiting longest), then priority.
  assert.deepEqual(queueOrder(cs).map((c) => c.ref), ['b', 'c', 'f', 'd', 'a', 'e']);
  // Counted on from the admissions so far: the oldest's turn comes first when three were admitted before.
  assert.deepEqual(queueOrder(cs, 3).map((c) => c.ref), ['d', 'b', 'c', 'f', 'a', 'e']);
  // Admitted ones first; held ones (a CI hold holds them) left out.
  assert.deepEqual(queueOrder([cand('x', 'low', 5, { admitted: true }), cand('y', 'frantic', 0, { held: true }), cand('z', 'normal', 0)]).map((c) => c.ref), ['x', 'z']);
  // Unknown priority reads as normal.
  assert.deepEqual(queueOrder([cand('u', undefined as unknown as WorkPriority, 0), cand('n', 'normal', 1), cand('l', 'low', -5)]).map((c) => c.ref), ['u', 'n', 'l']);
});

test('w9702 plan: room is the idle runners plus one, less other queued jobs and pending admissions; one place more is kept, the rest held back', () => {
  const cs = [cand('a', 'normal', 0), cand('b', 'normal', 1), cand('c', 'normal', 2), cand('d', 'urgent', 3)];
  // No idle runner: room 1 (the buffer). Order d, a, b, c: d keeps its place, a is the one place more, b and c are held back.
  let p = queuePlan({ cands: cs, idle: 0, otherQueued: 0, pending: 0, jobs: 1, floor: 0 });
  assert.equal(p.room, 1);
  assert.deepEqual(p.cancel.map((c) => c.ref), ['b', 'c']);
  assert.deepEqual(p.admit, []);
  // Every runner idle: nothing held back (never a runner idle while a check waits).
  p = queuePlan({ cands: cs, idle: 4, otherQueued: 0, pending: 0, jobs: 1 });
  assert.deepEqual(p.cancel, []);
  // Other people's queued jobs and pending admissions take room first.
  p = queuePlan({ cands: cs, idle: 2, otherQueued: 2, pending: 1, jobs: 1, floor: 0 });
  assert.equal(p.room, 0);
  assert.deepEqual(p.cancel.map((c) => c.ref), ['a', 'b', 'c']);
  // Held-back ones are admitted into free places by priority; a queued one is never cancelled to admit a held one.
  const held = [cand('a', 'normal', 0, { queued: false }), cand('b', 'urgent', 5, { queued: false }), cand('c', 'normal', 1)];
  p = queuePlan({ cands: held, idle: 1, otherQueued: 0, pending: 0, jobs: 1 });
  assert.equal(p.room, 2);
  assert.deepEqual(p.admit.map((c) => c.ref), ['b', 'a']);
  assert.deepEqual(p.cancel, []);
  // Paused (a CI hold): nothing admitted or held back.
  p = queuePlan({ cands: cs, idle: 0, otherQueued: 5, pending: 0, jobs: 1, paused: true });
  assert.deepEqual([p.cancel, p.admit], [[], []]);
  // The floor (the default): however many other jobs are queued, the top QUEUE_FLOOR runs stay in or join GitHub's
  // queue, so other people's queued jobs never starve the queue's own runs (live 2026-12-18: 1 of 17 admitted without it).
  assert.equal(QUEUE_FLOOR, 2);
  p = queuePlan({ cands: cs, idle: 0, otherQueued: 6, pending: 0, jobs: 1 });
  assert.equal(p.room, 0);
  assert.deepEqual(p.cancel.map((c) => c.ref), ['c'], 'd and a in the floor, b the one place more');
  const starving = [cand('f', 'urgent', 5, { queued: false }), cand('h', 'high', 0, { queued: false }), cand('n', 'normal', -10, { queued: false })];
  p = queuePlan({ cands: starving, idle: 0, otherQueued: 6, pending: 0, jobs: 2 });
  assert.deepEqual(p.admit.map((c) => c.ref), ['f', 'h'], 'the urgent one is admitted at once into a busy pool');
  // An admission not started yet fills a floor place: no more admitted until it shows.
  p = queuePlan({ cands: [cand('f', 'urgent', 5, { queued: false, admitted: true }), cand('h', 'high', 0, { queued: false, admitted: true }), cand('n', 'normal', -10, { queued: false })], idle: 0, otherQueued: 6, pending: 2, jobs: 1 });
  assert.deepEqual(p.admit, []);
});

test('w9702 pool: online runners carrying every label of the gate, and the idle ones among them', () => {
  const rs: ActionsRunner[] = [
    { name: 'a', status: 'online', busy: false, labels: ['self-hosted', 'Linux', 'ffu'] },
    { name: 'b', status: 'online', busy: true, labels: ['self-hosted', 'Windows', 'ffu'] },
    { name: 'c', status: 'offline', busy: false, labels: ['self-hosted', 'ffu'] },
    { name: 'd', status: 'online', busy: false, labels: ['self-hosted', 'ffgithubrunners'] },
  ];
  assert.deepEqual(poolOf(rs, ['ffu']), { online: 2, idle: 1 });
  assert.deepEqual(poolOf(rs, ['FFGitHubRunners']), { online: 1, idle: 1 });
});

test('w9702 fail open: a queue holds until its looks failed for an hour; how old its last look is says nothing (w10845)', () => {
  const s = { entries: [{ ref: `${FFU}#5`, head: 'abc', run: 1, since: at(0), why: 'queue' }], lookedAt: at(0) };
  assert.equal(queueAlive(undefined), true);
  assert.equal(queueAlive({ since: T0, last: T0 }), true, 'one failed look, however late it is judged');
  assert.equal(queueAlive({ since: T0, last: T0 + QUEUE_STALE_MS - 1 }), true);
  assert.equal(queueAlive({ since: T0, last: T0 + QUEUE_STALE_MS }), false);
  const p = placeOf(s, `${FFU}#5`, 'abcdef', [`${FFU}#9`, `${FFU}#5`])!;
  assert.equal(p.place, 2);
  assert.match(heldBackText(`${FFU}#5`, p), /held back in FF Factory's CI queue, place 2 of 2 \(no free runner, since 09:00Z\)/);
  assert.equal(placeOf(s, `${FFU}#5`, 'fff'), undefined, 'another head is not the held-back run');
});

// ——— The queue through the whole look, against a fake GitHub ———

/** GitHub as the queue reads it: runs and their jobs, the org's runners, cancels, re-runs, compares, update-branch. */
class FakeGitHub {
  runs: ActionsRun[] = [];
  runners: ActionsRunner[] = [];
  /** The runner groups restricted to selected workflows, or undefined: GitHub refuses the read (403). */
  restricted?: Record<number, string[]>;
  /** Runs that start between the queue's read of the runs and its cancel. */
  startsLate = new Set<number>();
  behind = new Map<string, number>();
  conflict = new Set<number>();
  heads = new Map<number, string>();
  /** w10750: trunk tip SHA for early conflict checks (undefined = fail open / no route). */
  trunkSha?: string;
  /** w10750: per-PR mergeability (true, false, or null while GitHub is computing). */
  mergeable = new Map<number, boolean | null>();
  /** w10750: per-PR changed file paths. */
  prFiles = new Map<number, string[]>();
  /** w10750: count of PR mergeability reads. */
  mergeableReads: number[] = [];
  /** Called as GitHub has taken a cancel, before the queue hears back (the portal may stop right there). */
  onCancel?: () => void;
  /** GitHub refuses every cancel (HTTP 500). */
  refuseCancel = false;
  cancelled: number[] = [];
  reran: number[] = [];
  updated: number[] = [];
  /** w10856: GitHub's own merges of the trunk: the merge commit, and the head it was made on. */
  merges = new Map<string, string>();
  down = false;
  /** w10856: starts (a re-run, an update-branch) GitHub answers with `error`, `times` over; `happens`: it does them all the same. */
  startFails = new Map<number, { error: string; times: number; happens?: boolean }>();
  /** w10856: the PRs whose start was asked for, failed ones too. */
  tried: number[] = [];
  /** w10856: reads of these answer HTTP 502. */
  readFails?: RegExp;
  private start(pr: number, go: () => { code: number; stdout: string; stderr: string }) {
    this.tried.push(pr);
    const f = this.startFails.get(pr);
    if (!f || f.times <= 0) return go();
    f.times--;
    if (f.happens) go();
    return { code: 1, stdout: '', stderr: f.error };
  }
  gh: Runner = async (_cmd, args) => {
    const ok = (o: unknown) => ({ code: 0, stdout: JSON.stringify(o), stderr: '' });
    if (this.down) return { code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' };
    const a = args.filter((x) => !['api', '-X', 'GET', 'POST', 'PUT', '--jq'].includes(x));
    const url = a[0];
    let m: RegExpExecArray | null;
    if (this.readFails?.test(url)) return { code: 1, stdout: '', stderr: 'gh: HTTP 502' };
    if ((m = /actions\/runs\/(\d+)\/cancel$/.exec(url))) {
      const r = this.runs.find((x) => x.id === Number(m![1]));
      if (!r || r.status === 'completed') return { code: 1, stdout: '', stderr: 'HTTP 409' };
      if (this.refuseCancel) return { code: 1, stdout: '', stderr: 'HTTP 500' };
      Object.assign(r, { status: 'completed', conclusion: 'cancelled' });
      this.cancelled.push(r.id);
      this.onCancel?.();
      return ok({});
    }
    if ((m = /actions\/runs\/(\d+)\/rerun$/.exec(url))) {
      const r = this.runs.find((x) => x.id === Number(m![1]))!;
      return this.start(90 + r.id, () => {
        Object.assign(r, { status: 'queued', conclusion: null });
        this.reran.push(r.id);
        return ok({});
      });
    }
    if ((m = /pulls\/(\d+)\/update-branch$/.exec(url))) {
      const n = Number(m[1]);
      if (this.conflict.has(n)) return { code: 1, stdout: '', stderr: 'gh: merge conflict between base and head (HTTP 422)' };
      return this.start(n, () => {
      this.updated.push(n);
      const head = `merged${n}000000`;
      const from = args.find((x) => x.startsWith('expected_head_sha='))!.split('=')[1];
      this.merges.set(head, from);
      this.heads.set(n, head);
      this.runs.push({ id: 900 + n, event: 'pull_request', path: '.github/workflows/ci.yml', status: 'queued', head_sha: head, created_at: at(0), pull_requests: [] });
      return ok({ message: 'Updating pull request branch.' });
      });
    }
    if ((m = /pulls\/(\d+)\/files/.exec(url))) {
      const files = this.prFiles.get(Number(m[1])) ?? [];
      return ok(files.map((filename) => ({ filename })));
    }
    if ((m = /pulls\/(\d+)$/.exec(url))) {
      const n = Number(m[1]);
      const sha = this.heads.get(n) ?? '';
      if (args.includes('--jq')) return ok({ head: sha, state: 'open' });
      return ok({ state: 'open', head: { sha } });
    }
    if (args.includes('graphql')) {
      const repository: Record<string, unknown> = {};
      for (const [, d] of args.join(' ').matchAll(/pullRequest\(number:(\d+)\)/g)) {
        const n = Number(d);
        this.mergeableReads.push(n);
        const mg = this.mergeable.has(n) ? this.mergeable.get(n)! : true;
        repository[`p${n}`] = { state: 'OPEN', mergeable: mg === null ? 'UNKNOWN' : mg ? 'MERGEABLE' : 'CONFLICTING', headRefOid: this.heads.get(n) ?? '' };
      }
      return ok({ data: { repository } });
    }
    if ((m = /commits\/(merged\w+|f00f00f)$/.exec(url))) {
      const from = this.merges.get(m[1]);
      return ok(from ? { committer: { login: 'web-flow' }, commit: { message: "Merge branch 'main' into w3-branch" }, parents: [{ sha: from }, { sha: 'trunk00' }] } : { committer: { login: 'someone' }, commit: { message: 'More work' }, parents: [{ sha: 'ccc3333' }] });
    }
    if (/commits\/(main|master)$/.test(url)) {
      if (!this.trunkSha) return { code: 1, stdout: '', stderr: 'HTTP 404' };
      return ok({ sha: this.trunkSha });
    }
    if ((m = /compare\/main\.\.\.(.+)$/.exec(url))) return ok({ behind_by: this.behind.get(m[1]) ?? 0 });
    if (/orgs\/Final-Factory\/actions\/runner-groups/.test(url)) {
      if (!this.restricted) return { code: 1, stdout: '', stderr: 'gh: Resource not accessible by personal access token (HTTP 403)' };
      const g = /runner-groups\/(\d+)\/runners/.exec(url);
      if (g) return ok({ runners: this.restricted[Number(g[1])].map((name) => ({ name })) });
      return ok({ runner_groups: [{ id: 7, restricted_to_workflows: false }, ...Object.keys(this.restricted).map((id) => ({ id: Number(id), restricted_to_workflows: true }))] });
    }
    if (/orgs\/Final-Factory\/actions\/runners/.test(url)) return ok({ runners: this.runners.map((r) => ({ ...r, labels: r.labels.map((name) => ({ name })) })) });
    if ((m = /actions\/runs\?head_sha=(\w+)/.exec(url))) return ok({ workflow_runs: this.runs.filter((r) => r.head_sha === m![1]) });
    if ((m = /actions\/runs\?status=(\w+)/.exec(url))) return ok({ workflow_runs: this.runs.filter((r) => r.status === m![1]) });
    if ((m = /actions\/runs\/(\d+)\/jobs/.exec(url))) {
      const r = this.runs.find((x) => x.id === Number(m![1]));
      if (r && this.startsLate.has(r.id)) r.status = 'in_progress';
      return ok({ jobs: [{ id: Number(m[1]) * 10, name: 'gate', status: r?.status === 'in_progress' ? 'in_progress' : 'queued', labels: ['ffu'] }] });
    }
    if ((m = /actions\/runs\/(\d+)$/.exec(url))) {
      const r = this.runs.find((x) => x.id === Number(m![1]));
      return r ? ok(r) : { code: 1, stdout: '', stderr: 'HTTP 404' };
    }
    return { code: 1, stdout: '', stderr: `fake gh: no route for ${args.join(' ')}` };
  };
  gate(id: number, head: string, status = 'queued', more: Partial<ActionsRun> = {}) {
    this.runs.push({ id, event: 'pull_request', path: '.github/workflows/ci.yml', status, head_sha: head, created_at: at(0), pull_requests: [], ...more });
  }
  pool(idle: number, busy: number) {
    this.runners = [...Array.from({ length: idle }, (_, i) => ({ name: `i${i}`, status: 'online', busy: false, labels: ['self-hosted', 'Linux', 'ffu'] })), ...Array.from({ length: busy }, (_, i) => ({ name: `b${i}`, status: 'online', busy: true, labels: ['self-hosted', 'Linux', 'ffu'] }))];
  }
}

/** w10890: what the wait watcher's harness needs changed: why a worker cannot run, and its CI reads failing. */
const world: { away?: string; ciFails?: boolean; health?: object; merged: string[] } = { merged: [] };

async function setup(t: { after: (fn: () => void | Promise<void>) => void }, repo = repoCi(FFU)!, floor = 0, conflictsMode?: () => unknown, earlyConflictFront?: () => unknown, onceGreenFirst?: () => unknown) {
  Object.assign(world, { away: undefined, ciFails: undefined, health: undefined, merged: [] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w9702-'));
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
  const wakes: { sid: string; note: string }[] = [];
  (o as unknown as { wakeNow: (sid: string, note: string) => boolean }).wakeNow = (sid, note) => (wakes.push({ sid, note }), true);
  const waiter = (id: string, pr: number, head: string, priority: WorkPriority, setMin: number) => {
    const sid = `s-${id}`;
    store.putSession({ id: sid, kind: 'worker', title: `worker ${sid}`, status: 'stopped', permissionMode: 'default', createdAt: at(-60 * MIN), lastActivityAt: at(-5 * MIN), turns: 3, costUsd: 0, pendingPermissions: [], machineId: 'lothdesktop' } as unknown as SessionInfo);
    store.putWork({ id, title: `Request ${id}`, brief: 'Do it.', priority, keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'blocked', createdAt: at(-120 * MIN), updatedAt: at(-5 * MIN), sessionIds: [sid], overlaps: [], asks: 0, log: [], blocked: { kind: 'ci', ref: `${repo.repo}#${pr}`, what: `CI on ${repo.repo}#${pr}`, at: at(setMin * MIN), by: `worker ${sid}`, head } } as WorkItem);
  };
  const gh = new FakeGitHub();
  const lines: string[] = [];
  const reads: string[] = [];
  /** How long one read of a wait's CI takes (w10845). */
  const readMs = { each: 0 };
  /** What GitHub's runs read as for each PR: the run of the wait's head, as the CI read would see it. */
  const ciRead = async (ref: string, _p?: string, head?: string) => {
    reads.push(ref);
    if (world.ciFails) throw new Error('HTTP 502');
    now += readMs.each;
    const r = gh.runs.filter((x) => x.head_sha && head && x.head_sha.startsWith(head.slice(0, 7))).pop();
    if (!r) return { done: false, none: true, text: `no CI run on ${ref} yet` };
    if (r.conclusion === 'cancelled') return { done: true, cancelled: true as const, text: `CI on ${ref} finished: 1 of 1 workflow runs cancelled`, head };
    if (r.status === 'completed') return { done: true, ...(r.conclusion === 'success' ? { green: true as const } : { failed: 'ci: failure' }), text: `CI on ${ref} finished: ${r.conclusion}`, head };
    return { done: false, text: `1 of 1 workflow runs on ${ref} still ${r.status}`, head };
  };
  let queueWatch = new CiQueueWatch({ ledger: o, gh: () => gh.gh, now: () => now, repos: [repo], log: (l) => lines.push(l), runners: async () => gh.runners, floor, ...(conflictsMode ? { conflictsMode } : {}), ...(earlyConflictFront ? { earlyConflictFront } : {}), ...(onceGreenFirst ? { onceGreenFirst } : {}) });
  const newWatch = (skipHeld = false) => new BlockerWatch({
    store, orchestrators: o, now: () => now,
    ci: ciRead,
    pr: async (ref: string) => ({ state: 'open', text: `PR ${ref} is open` }),
    prHealth: async () => ({ state: 'open', ...world.health }),
    workerAway: () => world.away,
    merge: async (ref: string) => void world.merged.push(ref),
    ciQueue: { tick: () => queueWatch.tick(), hold: (ref: string, head: string | undefined, r: never) => queueWatch.hold(ref, head, r), ...(skipHeld ? { isHeldBack: (ref: string, head: string | undefined) => queueWatch.isHeldBack(ref, head) } : {}) },
  } as unknown as BlockerWatchDeps);
  let watch = newWatch();
  o.ciQueueListing = () => queueWatch.listing();
  const run = async (from: number, to: number) => {
    for (let m = from; m <= to; m++) {
      now = T0 + m * MIN;
      await watch.tick();
    }
  };
  return {
    store, o, agents, gh, wakes, lines, run, reads, readMs,
    waiter,
    /** The portal starts again as a new process; `skipHeld` wires the wait watcher's skip of held-back waits (w10758). */
    restart: (skipHeld = false) => {
      watch = newWatch(skipHeld);
      queueWatch = new CiQueueWatch({ ledger: o, gh: () => gh.gh, now: () => now, repos: [repo], log: (l) => lines.push(l), runners: async () => gh.runners, floor });
    },
    head: (id: string) => gatesOf(s(id)).find((g) => g.kind === 'ci')?.head,
    s,
  };
  function s(id: string) {
    return store.work.get(id)!;
  }
}

test('w9702 watch: runs past the free runners are held back with their workers asleep; admitted by priority on today\'s trunk as runners free', async (t) => {
  const s = await setup(t);
  s.gh.pool(0, 2); // both runners busy
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'normal', -30);
  s.waiter('w3', 103, 'ccc3333', 'normal', -20);
  s.waiter('w4', 104, 'ddd4444', 'frantic', -1);
  for (const [i, h] of ['aaa1111', 'bbb2222', 'ccc3333', 'ddd4444'].entries()) s.gh.gate(11 + i, h);
  // Ben's own push and main's batch: counted, never touched.
  s.gh.gate(50, 'eee5555', 'queued', { head_branch: 'ben-thing' });
  s.gh.runs.push({ id: 51, event: 'workflow_dispatch', path: '.github/workflows/ci.yml', status: 'queued', head_branch: 'main', head_sha: 'fff6666', created_at: at(0) });
  await s.run(1, 1);
  // Room: 0 idle + 1 buffer - 2 other queued jobs = 0. Order: w4 (frantic), w1, w2, w3. The frantic one keeps the one
  // place more; the three normal ones are held back.
  assert.deepEqual(s.gh.cancelled.sort(), [11, 12, 13]);
  assert.ok(!s.gh.cancelled.includes(50) && !s.gh.cancelled.includes(51));
  await s.run(2, 4);
  assert.equal(s.wakes.length, 0, 'held-back workers sleep on');
  assert.equal(s.s('w2').status, 'blocked');
  const list = s.o.ciHold({ info: { id: 'orch', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: LOTH }, turnFrom: 'human', lastFrom: 'human', turnRelayed: false } as never, {});
  assert.match(list, /CI queue on Final-Factory\/ffu \(on\): 3 held back/);
  assert.match(list, /1\. Final-Factory\/ffu#104 w4 in GitHub's queue \(frantic/);
  assert.match(list, /#102 w2 held back \(normal/);
  assert.match(s.s('w2').blocked!.read?.text ?? '', /held back in FF Factory's CI queue, place 3 of 4 \(no free runner/);
  // Runners free (the other runs started): room 2 + 1. w1 and w2 hold main's tip, so their runs are re-run; w3 is behind,
  // so main is merged in.
  s.gh.behind.set('ccc3333', 7);
  for (const id of [14, 50, 51]) s.gh.runs.find((r) => r.id === id)!.status = 'in_progress';
  s.gh.pool(2, 2);
  await s.run(5, 5);
  assert.deepEqual(s.gh.reran, [11, 12]);
  assert.deepEqual(s.gh.updated, [103]);
  assert.match(s.lines.join('\n'), /admit Final-Factory\/ffu#103 w3 \(normal\): merged main in \(7 behind\)/);
  await s.run(6, 6);
  assert.equal(s.head('w3'), 'merged103000000', "the wait moved to the merged head, so merge-on-green merges what was tested");
  assert.equal(s.wakes.length, 0);
  // Started: the entries end; a pass then wakes the worker as ever.
  for (const id of [11, 12, 1003]) s.gh.runs.find((r) => r.id === id)!.status = 'in_progress';
  await s.run(7, 7);
  assert.equal((s.store.settings.ciQueue?.['final-factory/ffu']?.entries ?? []).length, 0);
  Object.assign(s.gh.runs.find((r) => r.id === 1003)!, { status: 'completed', conclusion: 'success' });
  await s.run(8, 9);
  assert.deepEqual(s.wakes.map((w) => w.sid), ['s-w3']);
  assert.deepEqual(s.store.settings.ciQueue?.['final-factory/ffu']?.counts, { deferred: 3, admitted: 3, merged: 1, conflicts: 0 });
});

test('w9702 watch: the floor admits held-back runs while other people\'s jobs keep GitHub\'s queue full (no starvation)', async (t) => {
  const s = await setup(t, repoCi(FFU)!, QUEUE_FLOOR);
  s.gh.pool(0, 2);
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'normal', -30);
  s.waiter('w3', 103, 'ccc3333', 'normal', -20);
  s.waiter('w4', 104, 'ddd4444', 'urgent', -1);
  for (const [i, h] of ['aaa1111', 'bbb2222', 'ccc3333', 'ddd4444'].entries()) s.gh.gate(11 + i, h);
  for (let i = 0; i < 4; i++) s.gh.gate(50 + i, `eee555${i}`, 'queued', { head_branch: `ffbox-${i}` });
  await s.run(1, 1);
  // Room 0 (4 other jobs queued), but the floor keeps w4 and w1, and w2 is the one place more: only w3 is held back.
  assert.deepEqual(s.gh.cancelled, [13]);
  // w4 and w1 start; GitHub's queue still holds the others' four jobs, so the room stays 0, yet w3 is admitted.
  for (const id of [11, 14]) s.gh.runs.find((r) => r.id === id)!.status = 'in_progress';
  await s.run(2, 2);
  assert.deepEqual(s.gh.reran, [13]);
  assert.match(s.lines.join('\n'), /admit Final-Factory\/ffu#103 w3 \(normal\)/);
  assert.deepEqual(s.gh.cancelled, [13], 'nothing of the others touched');
});

test('w9702 watch: merging the trunk in conflicts on admission: its worker is woken to resolve, and keeps its place by age', async (t) => {
  const s = await setup(t);
  s.gh.pool(0, 1);
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'normal', -30);
  s.waiter('w3', 103, 'ccc3333', 'normal', -20);
  for (const [i, h] of ['aaa1111', 'bbb2222', 'ccc3333'].entries()) s.gh.gate(11 + i, h);
  await s.run(1, 1);
  assert.deepEqual(s.gh.cancelled, [13]);
  s.gh.behind.set('ccc3333', 3);
  s.gh.conflict.add(103);
  for (const id of [11, 12]) s.gh.runs.find((r) => r.id === id)!.status = 'in_progress';
  s.gh.pool(1, 1);
  await s.run(2, 2);
  assert.deepEqual(s.wakes.map((w) => w.sid), ['s-w3']);
  assert.match(s.wakes[0].note, /merging main into it conflicts/);
  assert.equal(s.store.settings.ciQueue?.['final-factory/ffu']?.entries[0]?.conflict !== undefined, true, 'its entry stays, for its place');
  // It resolves and blocks on CI again at a new head: its age is that of its first wait.
  s.waiter('w3', 103, 'ccc9999', 'normal', 2);
  s.gh.gate(23, 'ccc9999');
  s.gh.pool(0, 2);
  s.waiter('w5', 105, 'eee5555', 'normal', -25);
  s.gh.gate(25, 'eee5555');
  await s.run(3, 3);
  // w5 waited since -25 min, w3 since -20 min: w5 first, w3 the one place more; neither held back.
  assert.deepEqual(s.gh.cancelled, [13]);
});

test('w9702 fail open: the queue\'s looks failing for an hour without a good one let a held-back wait wake as a plain cancel', async (t) => {
  const s = await setup(t);
  s.gh.pool(0, 1);
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'normal', -30);
  s.waiter('w3', 103, 'ccc3333', 'low', -20);
  for (const [i, h] of ['aaa1111', 'bbb2222', 'ccc3333'].entries()) s.gh.gate(11 + i, h);
  await s.run(1, 1);
  assert.deepEqual(s.gh.cancelled, [13]);
  s.gh.down = true;
  // A new push while the queue cannot look is not touched; the good look at 41 min holds it back.
  s.waiter('w4', 104, 'ddd4444', 'low', 1);
  s.gh.gate(14, 'ddd4444');
  await s.run(2, 40);
  s.gh.down = false;
  await s.run(41, 41);
  s.gh.down = true;
  await s.run(42, 42 + QUEUE_STALE_MS / MIN - 1);
  assert.equal(s.wakes.length, 0, 'held back: a good look at 41 min started the hour again');
  await s.run(42 + QUEUE_STALE_MS / MIN, 44 + QUEUE_STALE_MS / MIN);
  assert.deepEqual(s.wakes.map((w) => w.sid), ['s-w3', 's-w4'], 'an hour of failed looks: the cancels read as cancels and wake their workers');
  assert.match(s.wakes[0].note, /cancelled/);
});

test('w9702 fail open: GitHub down for the queue cancels nothing and admits nothing', async (t) => {
  const s = await setup(t);
  s.gh.pool(0, 1);
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'normal', -30);
  s.waiter('w3', 103, 'ccc3333', 'normal', -20);
  for (const [i, h] of ['aaa1111', 'bbb2222', 'ccc3333'].entries()) s.gh.gate(11 + i, h);
  s.gh.down = true;
  await s.run(1, 3);
  s.gh.down = false;
  assert.deepEqual(s.gh.cancelled, []);
  assert.match(s.lines.join('\n'), /Final-Factory\/ffu: .*502/);
});

test('w9702 watch: under a CI hold the queue holds back and admits nothing (the hold is the queue\'s paused state)', async (t) => {
  const s = await setup(t);
  s.gh.pool(0, 1);
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'normal', -30);
  s.waiter('w3', 103, 'ccc3333', 'normal', -20);
  for (const [i, h] of ['aaa1111', 'bbb2222', 'ccc3333'].entries()) s.gh.gate(11 + i, h);
  s.o.putRepoCiHold({ id: 'ffu-trunk-1', repo: FFU, prs: [], by: 'FF Factory', why: 'main does not build', at: at(0), kind: 'trunk-red' });
  assert.equal(s.o.ciQueuePaused(FFU), true);
  assert.equal(s.o.ciQueuePaused('Final-Factory/FinalFactory'), false);
  // Only the queue's part: the trunk watch (not run here) does the hold's own cancels.
  const q = new CiQueueWatch({ ledger: s.o, gh: () => s.gh.gh, now: () => T0 + MIN, repos: [repoCi(FFU)!], runners: async () => s.gh.runners, log: () => {} });
  await q.look(repoCi(FFU)!);
  assert.deepEqual(s.gh.cancelled, []);
});

test('w9702 watch: a repo in dry mode logs what it would hold back and touches nothing (FF1 is on, with 2 runners a run)', async (t) => {
  const on = repoCi('Final-Factory/FinalFactory')!;
  assert.equal(on.queue.mode, 'on');
  assert.deepEqual(on.queue.labels, ['ffgithubrunners']);
  assert.equal(on.queue.jobs, 2);
  const ff1 = { ...on, queue: { ...on.queue, mode: 'dry' as const } };
  const s = await setup(t, ff1);
  s.gh.runners = [{ name: 'l1', status: 'online', busy: true, labels: ['self-hosted', 'ffgithubrunners'] }];
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'normal', -30);
  s.waiter('w3', 103, 'ccc3333', 'urgent', -20);
  for (const [i, h] of ['aaa1111', 'bbb2222', 'ccc3333'].entries()) s.gh.runs.push({ id: 11 + i, event: 'pull_request', path: '.github/workflows/main.yml', status: 'queued', head_sha: h, created_at: at(0), pull_requests: [] });
  // The fake's compare answers for main; FF1's trunk is master, but dry mode admits nothing anyway.
  await s.run(1, 2);
  assert.deepEqual(s.gh.cancelled, []);
  assert.match(s.lines.join('\n'), /dry: would hold back Final-Factory\/FinalFactory#102 w2 \(normal\)/);
  assert.equal(s.wakes.length, 0);
});

test('w9702 watch: with nothing to order a look reads no runners and no jobs (one runs read a minute when idle)', async (t) => {
  const s = await setup(t);
  let runnerReads = 0;
  const q = new CiQueueWatch({ ledger: s.o, gh: () => s.gh.gh, now: () => T0 + MIN, repos: [repoCi(FFU)!], runners: async () => (runnerReads++, s.gh.runners), log: () => {} });
  s.gh.runs.push({ id: 77, event: 'pull_request', path: '.github/workflows/ci.yml', status: 'queued', head_sha: 'fff9999', created_at: at(0), pull_requests: [] });
  await q.look(repoCi(FFU)!);
  assert.equal(runnerReads, 0);
  assert.ok(s.o.getCiQueue(FFU)?.lookedAt, 'the look still counts as a look (fail open keys on it)');
  s.waiter('w1', 101, 'aaa1111', 'normal', -10);
  s.gh.gate(11, 'aaa1111');
  await q.look(repoCi(FFU)!);
  assert.equal(runnerReads, 1);
});

test('w9702: the trunk merged in by the queue moves the merge on green to the new head (it was refused "Head branch was modified")', async (t) => {
  const { store, o, waiter, head } = await setup(t);
  const from = 'a'.repeat(40);
  const to = 'B'.repeat(40);
  waiter('w1', 11, from, 'urgent', -10);
  waiter('w2', 12, 'c'.repeat(40), 'normal', -10);
  for (const id of ['w1', 'w2']) {
    const w = store.work.get(id)!;
    w.blocked = { ...w.blocked!, mergeOnGreen: { head: w.blocked!.head!, report: `DONE: ${id}`, session: `s-${id}` } };
    store.putWork(w);
  }
  o.moveCiHead(`${FFU}#11`, from.slice(0, 12), to);
  assert.equal(head('w1'), to);
  assert.equal(store.work.get('w1')!.blocked!.mergeOnGreen!.head, to.toLowerCase(), 'merged at the commit whose CI the gate waits on');
  assert.equal(store.work.get('w1')!.blocked!.mergeOnGreen!.report, 'DONE: w1', 'the report it left is kept');
  assert.equal(store.work.get('w2')!.blocked!.mergeOnGreen!.head, 'c'.repeat(40), 'another pull request is untouched');
});

// ——— w10518: a waiting frantic run is not raced by lower ones; a runner reserved for the trunk is no room ———

test('w10518 plan: while a frantic run waits nothing lower joins or stays in GitHub\'s queue, but idle runners left over are used', () => {
  const cs = [cand('f', 'frantic', 5), cand('u', 'urgent', 0), cand('h', 'high', -5, { queued: false }), cand('l', 'low', -90, { queued: false })];
  const plan = (o: Partial<Parameters<typeof queuePlan>[0]>) => {
    const p = queuePlan({ cands: cs, idle: 0, otherQueued: 6, pending: 0, jobs: 1, ...o });
    return { admit: p.admit.map((c) => c.ref), cancel: p.cancel.map((c) => c.ref) };
  };
  assert.deepEqual(plan({}), { admit: [], cancel: ['u'] });
  // Not even on the oldest waiter's turn, nor for the one idle runner the frantic run itself is to take.
  assert.deepEqual(plan({ admittedSoFar: ADMIT_OLDEST_EVERY - 1 }), { admit: [], cancel: ['u'] });
  assert.deepEqual(plan({ idle: 1, otherQueued: 0 }), { admit: [], cancel: ['u'] });
  // Runners to spare once every queued job and the frantic run have one: no race, so no runner idles.
  assert.deepEqual(plan({ idle: 3, otherQueued: 0 }), { admit: ['h'], cancel: [] });
  // A held-back frantic run is admitted alone; a CI-held one leads nothing.
  assert.deepEqual(plan({ cands: [{ ...cs[0], queued: false }, ...cs.slice(1)] }), { admit: ['f'], cancel: ['u'] });
  assert.deepEqual(plan({ cands: [{ ...cs[0], held: true }, ...cs.slice(1)] }), { admit: ['h'], cancel: [] });
  // Runs already let through (admitted, a freshness recheck) are never cancelled.
  assert.deepEqual(plan({ cands: [cs[0], cand('a', 'high', 0, { admitted: true }), cand('r', 'low', 0, { recheck: true })] }), { admit: [], cancel: [] });
});

test('w10518 plan: past FRANTIC_ALONE_MS the oldest lower run gets one place at a time (no starvation)', () => {
  const f = cand('f', 'frantic', 5);
  const u = cand('u', 'urgent', 0);
  const l = cand('l', 'low', -90, { queued: false });
  const plan = (cands: QueueCand[], franticFor: number) => queuePlan({ cands, idle: 0, otherQueued: 6, pending: 0, jobs: 1, franticFor });
  assert.deepEqual(plan([f, u, l], FRANTIC_ALONE_MS - 1).admit, []);
  const p = plan([f, u, l], FRANTIC_ALONE_MS);
  assert.deepEqual([p.admit.map((c) => c.ref), p.cancel.map((c) => c.ref)], [['l'], ['u']]);
  // Its place stays taken until its run starts.
  assert.deepEqual(plan([f, { ...u, queued: false }, { ...l, admitted: true, queued: true }], FRANTIC_ALONE_MS).admit, []);
});

test('w10518 watch: lower runs wait held back until the frantic run starts; after 45 min of waiting the oldest goes in', async (t) => {
  const s = await setup(t, repoCi(FFU)!, QUEUE_FLOOR);
  s.gh.pool(0, 2);
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'urgent', -30);
  s.waiter('w3', 103, 'ccc3333', 'frantic', -1);
  for (const [i, h] of ['aaa1111', 'bbb2222', 'ccc3333'].entries()) s.gh.gate(11 + i, h);
  await s.run(1, 1);
  assert.deepEqual(s.gh.cancelled.sort(), [11, 12]);
  await s.run(2, 44);
  assert.deepEqual(s.gh.reran, [], 'nothing lower while the frantic run waits');
  await s.run(46, 47);
  assert.deepEqual(s.gh.reran, [11], 'the oldest, one at a time');
  s.gh.runs.find((r) => r.id === 13)!.status = 'in_progress';
  await s.run(48, 48);
  assert.deepEqual(s.gh.reran, [11, 12], 'the frantic run started: the floor is open again');
  assert.equal(s.store.settings.ciQueue?.['final-factory/ffu']?.franticSince, undefined);
  assert.equal(s.wakes.length, 0);
});

test('w10518 watch: a run that started after the queue read the runs is not cancelled', async (t) => {
  const s = await setup(t);
  s.gh.pool(0, 2);
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'frantic', -1);
  s.gh.gate(11, 'aaa1111');
  s.gh.gate(12, 'bbb2222');
  s.gh.startsLate.add(11);
  await s.run(1, 1);
  assert.deepEqual(s.gh.cancelled, []);
  assert.match(s.lines.join('\n'), /#101: not held back, run 11 has started/);
});

test('w10518 pool: an idle runner reserved for the trunk by its runner group is no room for a PR gate', async (t) => {
  const labels = ['self-hosted', 'Windows', 'ffu-windows', 'ffu'];
  assert.deepEqual(poolOf([{ name: 'r', status: 'online', busy: false, labels, reserved: true }, { name: 'b', status: 'online', busy: true, labels }], ['ffu']), { online: 1, idle: 0 });
  // GitHub's own list of restricted groups; and, when it answers 403, the repo's configured names.
  for (const [restricted, name] of [[{ 8: ['main-only'] }, 'main-only'], [undefined, 'ffu-beast-3']] as const) {
    const s = await setup(t);
    s.gh.restricted = restricted as Record<number, string[]> | undefined;
    s.gh.pool(0, 2);
    s.gh.runners.push({ name, status: 'online', busy: false, labels });
    for (const [i, h] of ['aaa1111', 'bbb2222', 'ccc3333'].entries()) {
      s.waiter(`w${i + 1}`, 101 + i, h, 'normal', -40 + i);
      s.gh.gate(11 + i, h);
    }
    await s.run(1, 1);
    // Room 0 idle + 1, and one place more: the third is held back. Counted idle, the reserved runner kept all three queued.
    assert.deepEqual(s.gh.cancelled, [13], name);
    assert.match(s.lines.join('\n'), /run 13: 0 of 2 runners idle/);
  }
});

// ——— w10624: a hold back survives the portal's restart, and the queue's own cancel never reads as a plain one ———

const queueState = (s: Awaited<ReturnType<typeof setup>>) => s.store.settings.ciQueue?.['final-factory/ffu'];

/** w3 held back (run 13) behind w1 and w2 on two busy runners, with a merge on green left on its wait. */
async function heldThird(t: Parameters<typeof setup>[0], first?: (s: Awaited<ReturnType<typeof setup>>) => void) {
  const s = await setup(t);
  s.gh.pool(0, 2);
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'normal', -30);
  s.waiter('w3', 103, 'ccc3333', 'normal', -20);
  const w = s.store.work.get('w3')!;
  w.blocked = { ...w.blocked!, mergeOnGreen: { head: 'ccc3333', report: 'DONE: w3', session: 's-w3' } };
  s.store.putWork(w);
  for (const [i, h] of ['aaa1111', 'bbb2222', 'ccc3333'].entries()) s.gh.gate(11 + i, h);
  first?.(s);
  await s.run(1, 1);
  return s;
}
const free = (s: Awaited<ReturnType<typeof setup>>) => {
  for (const id of [11, 12]) s.gh.runs.find((r) => r.id === id)!.status = 'in_progress';
  s.gh.pool(2, 2);
};

test('w10624: the portal stops right after a cancel, mid-look: started again from its saved state the wait stays blocked, and the run is admitted later', async (t) => {
  let saved = '';
  const s = await heldThird(t, (s) => {
    // stopServer saves the state as it is and exits: what the stopped look would have written afterwards is lost.
    s.gh.onCancel = () => (saved = JSON.stringify(queueState(s) ?? null));
  });
  assert.deepEqual(s.gh.cancelled, [13]);
  s.gh.onCancel = undefined;
  s.store.putSettings({ ciQueue: { 'final-factory/ffu': JSON.parse(saved) ?? undefined } });
  s.restart();
  await s.run(2, 15);
  assert.equal(s.wakes.length, 0, 'its worker sleeps on');
  assert.equal(s.s('w3').status, 'blocked');
  assert.match(s.s('w3').blocked!.read?.text ?? '', /held back in FF Factory's CI queue/);
  assert.equal(s.s('w3').blocked!.mergeOnGreen?.report, 'DONE: w3', 'the merge on green it left is kept');
  assert.equal(queueState(s)?.entries[0]?.since, at(-20 * MIN), 'and its place by age');
  free(s);
  await s.run(16, 16);
  assert.deepEqual(s.gh.reran, [13]);
  assert.equal(s.wakes.length, 0);
});

test('w10624: a wait set again on the head whose run the queue cancelled stays blocked, keeps its age and is admitted', async (t) => {
  const s = await heldThird(t);
  await s.run(2, 2);
  // Woken by something else (a person's message): its wait goes, and its entry with it.
  const w = s.store.work.get('w3')!;
  s.store.putWork({ ...w, status: 'active', blocked: undefined } as WorkItem);
  await s.run(3, 4);
  assert.equal(queueState(s)?.entries.length, 0);
  s.waiter('w3', 103, 'ccc3333', 'normal', 5);
  await s.run(5, 6);
  assert.equal(s.wakes.length, 0, 'never "cancelled, not failed" for the queue\'s own cancel');
  assert.match(s.s('w3').blocked!.read?.text ?? '', /held back in FF Factory's CI queue/);
  assert.equal(queueState(s)?.entries[0]?.since, at(-20 * MIN));
  free(s);
  await s.run(7, 7);
  assert.deepEqual(s.gh.reran, [13]);
  // Its run started, so the cancel is forgotten: someone else's cancel later wakes its worker as ever.
  s.gh.runs.find((r) => r.id === 13)!.status = 'in_progress';
  await s.run(8, 8);
  assert.deepEqual(queueState(s)?.cancelled, []);
  Object.assign(s.gh.runs.find((r) => r.id === 13)!, { status: 'completed', conclusion: 'cancelled' });
  await s.run(9, 11);
  assert.deepEqual(s.wakes.map((x) => x.sid), ['s-w3']);
});

test('w10624: the portal stops as it merges the trunk in: started again it follows the merged head', async (t) => {
  const s = await heldThird(t);
  await s.run(2, 2);
  s.gh.behind.set('ccc3333', 7);
  free(s);
  let saved = '';
  const gh = s.gh.gh;
  s.gh.gh = async (cmd, args) => {
    const r = await gh(cmd, args);
    if (args.some((a) => a.endsWith('/update-branch'))) saved = JSON.stringify(queueState(s));
    return r;
  };
  await s.run(3, 3);
  assert.deepEqual(s.gh.updated, [103]);
  s.store.putSettings({ ciQueue: { 'final-factory/ffu': JSON.parse(saved) } });
  s.restart();
  await s.run(4, 4);
  assert.equal(s.head('w3'), 'merged103000000');
  assert.equal(s.wakes.length, 0);
});

test('w10624: a refused cancel is tried again and dropped once its run starts; a held-back run that passed meanwhile is not re-run', async (t) => {
  const s = await heldThird(t, (s) => (s.gh.refuseCancel = true));
  assert.equal(queueState(s)?.counts?.deferred, 0);
  assert.doesNotMatch(s.s('w3').blocked!.read?.text ?? '', /held back/, 'its run still waits in GitHub\'s queue');
  s.gh.runs.find((r) => r.id === 13)!.status = 'in_progress';
  await s.run(2, 2);
  assert.deepEqual([queueState(s)?.entries, queueState(s)?.cancelled], [[], []], 'started: not held back');
  s.gh.runs.find((r) => r.id === 13)!.status = 'queued';
  await s.run(3, 3);
  s.gh.refuseCancel = false;
  await s.run(4, 4);
  assert.deepEqual(s.gh.cancelled, [13]);
  assert.equal(queueState(s)?.counts?.deferred, 1);
  // Re-run by hand and passed while the portal was down: never re-run again, its result stands.
  Object.assign(s.gh.runs.find((r) => r.id === 13)!, { status: 'completed', conclusion: 'success' });
  free(s);
  await s.run(5, 5);
  assert.deepEqual(s.gh.reran, []);
  assert.deepEqual(queueState(s)?.entries, []);
});

// ——— w10845: a restart whose first tick is slow, or whose saved queue is lost, wakes nobody ———

const HELD = 60;
const headOf = (i: number) => `${(0xa000000 + i).toString(16)}`;
/** Two runs in progress on two busy runners' queue and HELD more held back, each with a merge on green on its wait. */
async function manyHeld(t: Parameters<typeof setup>[0]) {
  const s = await setup(t);
  s.gh.pool(0, 2);
  for (let i = 0; i < HELD + 2; i++) {
    s.waiter(`w${i}`, 100 + i, headOf(i), 'normal', i - 100);
    const w = s.store.work.get(`w${i}`)!;
    w.blocked = { ...w.blocked!, mergeOnGreen: { head: headOf(i), report: `DONE: w${i}`, session: `s-w${i}` } };
    s.store.putWork(w);
    s.gh.gate(1000 + i, headOf(i));
  }
  await s.run(1, 2);
  assert.equal(queueState(s)?.entries.length, HELD);
  return s;
}
const places = (s: Awaited<ReturnType<typeof setup>>) => [...(queueState(s)?.entries ?? [])].sort((a, b) => a.since.localeCompare(b.since)).map((e) => `${e.ref}@${e.head} ${e.since}`);
const allHeld = (s: Awaited<ReturnType<typeof setup>>, before: string[]) => {
  assert.equal(s.wakes.length, 0, 'no worker woken');
  assert.deepEqual(places(s), before, 'every hold back at its place');
  for (let i = 2; i < HELD + 2; i++) {
    assert.equal(s.s(`w${i}`).status, 'blocked');
    assert.equal(s.s(`w${i}`).blocked!.mergeOnGreen?.report, `DONE: w${i}`);
  }
};
/** Runners free: every held-back run starts, the oldest first. */
const drain = async (s: Awaited<ReturnType<typeof setup>>, from: number) => {
  s.readMs.each = 0;
  for (let m = from; m < from + 4 * HELD && s.gh.reran.length < HELD; m++) {
    for (const r of s.gh.runs) if (r.status === 'in_progress' || r.status === 'queued') Object.assign(r, { status: 'completed', conclusion: 'success' });
    s.gh.pool(2, 0);
    await s.run(m, m);
  }
  assert.deepEqual([...s.gh.reran].sort((a, b) => a - b), Array.from({ length: HELD }, (_, i) => 1002 + i), 'each admitted once');
  assert.equal(s.gh.reran[0], 1002, 'the oldest first');
};

for (const skipHeld of [false, true])
  test(`w10845: a restart whose first tick reads CI for longer than 10 min keeps ${HELD} hold backs, in order, and wakes nobody (${skipHeld ? 'held waits skipped' : 'every wait read'})`, async (t) => {
    const s = await manyHeld(t);
    const before = places(s);
    s.restart(skipHeld);
    s.readMs.each = 11_000; // 62 reads: over 11 min in one tick, as on 2026-12-24 (02:27:18Z to 02:37:55Z)
    s.reads.length = 0;
    await s.run(10, 10);
    allHeld(s, before);
    if (skipHeld) assert.ok(s.reads.length <= 2 + HELD / 15, `${s.reads.length} reads: only a fifteenth of the held waits a tick`);
    else assert.equal(s.reads.length, HELD + 2);
    s.readMs.each = 0;
    s.reads.length = 0;
    await s.run(25, 41);
    allHeld(s, before);
    assert.equal(new Set(s.reads).size, HELD + 2, 'and each is still read within about 15 min');
    await drain(s, 42);
  });

test('w10845: the saved queue lost across a restart is rebuilt from the ledger\'s CI waits, though GitHub refuses the first looks', async (t) => {
  const s = await manyHeld(t);
  const before = places(s);
  s.store.putSettings({ ciQueue: {} });
  s.restart(true);
  s.gh.down = true;
  await s.run(3, 5);
  assert.equal(s.wakes.length, 0, 'held by what the ledger last read of them');
  assert.match(s.s('w9').blocked!.read?.text ?? '', /held back in FF Factory's CI queue/);
  s.gh.down = false;
  await s.run(6, 8);
  allHeld(s, before);
  assert.match(s.lines.join('\n'), /60 waits were held back before the restart and are not in the saved queue; 60 put back/);
  await drain(s, 9);
});

test('w10845: a lost hold whose run was started again meanwhile is not put back, and a cancel the queue never made still wakes', async (t) => {
  const s = await heldThird(t);
  s.waiter('w4', 104, 'ddd4444', 'normal', 1);
  s.gh.gate(14, 'ddd4444', 'completed', { conclusion: 'cancelled' });
  Object.assign(s.gh.runs.find((r) => r.id === 13)!, { status: 'completed', conclusion: 'success' });
  s.store.putSettings({ ciQueue: {} });
  s.restart(true);
  await s.run(2, 4);
  assert.deepEqual(queueState(s)?.entries, []);
  assert.ok(s.wakes.some((w) => w.sid === 's-w4' && /cancelled/.test(w.note)));
  assert.match(s.lines.join('\n'), /1 waits were held back before the restart and are not in the saved queue; 0 put back/);
});

test('w10845: heldSinceOf reads since when a wait was held from its last read, on the day before when the time is later than the wait', () => {
  const text = heldBackText(`${FFU}#5`, { place: 1, of: 1, entry: { ref: `${FFU}#5`, head: 'abc', run: 1, since: '2026-12-23T23:50:00.000Z', why: 'queue' } });
  assert.equal(heldSinceOf(text, '2026-12-24T00:10:00.000Z'), '2026-12-23T23:50:00.000Z');
  assert.equal(heldSinceOf(text, '2026-12-23T23:55:00.000Z'), '2026-12-23T23:50:00.000Z');
  assert.equal(heldSinceOf('1 of 1 workflow runs still queued', '2026-12-24T00:10:00.000Z'), undefined);
});

test('w10750: ciQueueConflictsMode defaults to on and accepts off, early, on', () => {
  assert.equal(ciQueueConflictsMode(undefined), 'on');
  assert.equal(ciQueueConflictsMode('bogus'), 'on');
  assert.equal(ciQueueConflictsMode('off'), 'off');
  assert.equal(ciQueueConflictsMode('early'), 'early');
  assert.equal(ciQueueConflictsMode('on'), 'on');
});

test('w10750 plan (B1): avoids admitting file-overlapping PRs concurrently within a tier, with anti-starvation and priority/frantic preserved', () => {
  const inFlight = new Set(['crates/ffu-client/src/place.rs']);
  const c1 = cand(`${FFU}#1`, 'normal', 0, { queued: false, files: ['crates/ffu-client/src/place.rs'] });
  const c2 = cand(`${FFU}#2`, 'normal', 5, { queued: false, files: ['crates/ffu-ui/src/hud.rs'] });
  const c3 = cand(`${FFU}#3`, 'low', -50, { queued: false, files: ['crates/ffu-sim/src/world.rs'] });
  // Normal #1 overlaps in-flight place.rs; normal #2 (same tier) does not -> #2 admitted, #1 passed over.
  let p = queuePlan({ cands: [c1, c2, c3], idle: 0, otherQueued: 0, pending: 0, jobs: 1, floor: 1, conflictAware: true, inFlightFiles: inFlight });
  assert.deepEqual(p.admit.map((c) => c.ref), [`${FFU}#2`]);
  assert.deepEqual(p.passedOver?.map((c) => c.ref), [`${FFU}#1`]);

  // Anti-starvation: once #1 has reached CONFLICT_PASSOVER_MAX, it is admitted even though it overlaps.
  const c1Starved = { ...c1, passovers: CONFLICT_PASSOVER_MAX };
  p = queuePlan({ cands: [c1Starved, c2], idle: 0, otherQueued: 0, pending: 0, jobs: 1, floor: 1, conflictAware: true, inFlightFiles: inFlight });
  assert.deepEqual(p.admit.map((c) => c.ref), [`${FFU}#1`]);
  assert.equal(p.passedOver, undefined);

  // Never crosses priority tiers: urgent #10 overlapping place.rs is NOT passed over for normal #2.
  const u10 = cand(`${FFU}#10`, 'urgent', 10, { queued: false, files: ['crates/ffu-client/src/place.rs'] });
  p = queuePlan({ cands: [u10, c2], idle: 0, otherQueued: 0, pending: 0, jobs: 1, floor: 1, conflictAware: true, inFlightFiles: inFlight });
  assert.deepEqual(p.admit.map((c) => c.ref), [`${FFU}#10`]);
  assert.equal(p.passedOver, undefined);

  // Never leaves a runner idle: if all PRs in the tier overlap, the oldest is still admitted.
  const c4 = cand(`${FFU}#4`, 'normal', 3, { queued: false, files: ['crates/ffu-client/src/place.rs'] });
  p = queuePlan({ cands: [c1, c4], idle: 0, otherQueued: 0, pending: 0, jobs: 1, floor: 1, conflictAware: true, inFlightFiles: inFlight });
  assert.deepEqual(p.admit.map((c) => c.ref), [`${FFU}#1`]);
  assert.equal(p.passedOver, undefined);

  // Two slots: picking #1 (place.rs) adds place.rs to active files, so slot 2 skips #4 (place.rs) and picks #2 (hud.rs).
  p = queuePlan({ cands: [c1, c4, c2], idle: 1, otherQueued: 0, pending: 0, jobs: 1, floor: 2, conflictAware: true, inFlightFiles: new Set() });
  assert.deepEqual(p.admit.map((c) => c.ref), [`${FFU}#1`, `${FFU}#2`]);
  assert.deepEqual(p.passedOver?.map((c) => c.ref), [`${FFU}#4`]);
});

test('w10750 watch (a): early conflict detection wakes held PR while keeping queue place, retries mergeable=null, enforces cap & cooldown, and respects off switch', async (t) => {
  let mode: 'off' | 'early' | 'on' = 'on';
  const s = await setup(t, repoCi(FFU)!, 0, () => mode);
  s.gh.pool(0, 1);
  s.gh.trunkSha = 'main1111111111';
  // w1 and w2 stay in queue (room=1 + 1 extra); w3 is held back.
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'normal', -30);
  s.waiter('w3', 103, 'ccc3333', 'normal', -20);
  s.gh.heads.set(103, 'ccc3333');
  s.gh.gate(11, 'aaa1111');
  s.gh.gate(12, 'bbb2222');
  s.gh.gate(13, 'ccc3333');
  // First look holds back #103, and checks mergeability: null (GitHub still computing) -> no wake, not marked checked.
  s.gh.mergeable.set(103, null);
  await s.run(1, 1);
  assert.deepEqual(s.gh.cancelled, [13]);
  assert.equal(s.wakes.length, 0);
  assert.equal(queueState(s)?.entries[0]?.checkedTrunk, undefined);

  // Next look: GitHub reports mergeable=false -> worker woken early while keeping its original queue age!
  s.gh.mergeable.set(103, false);
  await s.run(2, 2);
  assert.equal(s.wakes.length, 1);
  assert.match(s.wakes[0].note, /caught early, before admission/);
  assert.match(s.wakes[0].note, /python3 tools\/keep_sorted\.py --remerge <files>/);
  assert.ok(s.lines.includes('ci queue: ffu conflict: route=early pr=Final-Factory/ffu#103 request=w3 woke=w3'), s.lines.join('\n'));
  assert.equal(queueState(s)?.counts?.earlyConflicts, 1);
  assert.equal(queueState(s)?.entries[0]?.earlyWakes, 1);
  assert.equal(queueState(s)?.entries[0]?.since, at(-20 * MIN), 'keeps original queue place');

  // Worker resolves & pushes new head, gets held back again; main moves 5 min later (within 30m cooldown) -> NOT woken early.
  s.waiter('w3', 103, 'ccc4444', 'normal', 5);
  s.gh.heads.set(103, 'ccc4444');
  s.gh.gate(14, 'ccc4444');
  s.gh.trunkSha = 'main2222222222';
  s.gh.mergeable.set(103, false);
  await s.run(6, 6);
  assert.equal(s.wakes.length, 1, 'rate-limited by EARLY_CONFLICT_COOLDOWN_MS');

  // Past cooldown (35 min later): 2nd early wake fires (hits EARLY_CONFLICT_MAX_WAKES = 2).
  await s.run(6 + Math.ceil(EARLY_CONFLICT_COOLDOWN_MS / MIN) + 1, 6 + Math.ceil(EARLY_CONFLICT_COOLDOWN_MS / MIN) + 1);
  assert.equal(s.wakes.length, 2);
  assert.equal(queueState(s)?.counts?.earlyConflicts, 2);

  // Worker pushes 3rd head; even after cooldown + trunk move, capped at EARLY_CONFLICT_MAX_WAKES (no 3rd early wake).
  const t3 = 6 + Math.ceil(EARLY_CONFLICT_COOLDOWN_MS / MIN) + 5;
  s.waiter('w3', 103, 'ccc5555', 'normal', t3);
  s.gh.heads.set(103, 'ccc5555');
  s.gh.gate(15, 'ccc5555');
  s.gh.trunkSha = 'main3333333333';
  s.gh.mergeable.set(103, false);
  await s.run(t3 + 1, t3 + 1);
  const t4 = t3 + Math.ceil(EARLY_CONFLICT_COOLDOWN_MS / MIN) + 5;
  await s.run(t4, t4);
  assert.equal(s.wakes.length, 2, `capped at EARLY_CONFLICT_MAX_WAKES=${EARLY_CONFLICT_MAX_WAKES}`);

  // Instant-off switch: with mode='off', no mergeable reads happen even for a fresh held PR.
  mode = 'off';
  const readsBefore = s.gh.mergeableReads.length;
  s.waiter('w4', 104, 'ddd4444', 'normal', t4 + 1);
  s.gh.heads.set(104, 'ddd4444');
  s.gh.gate(16, 'ddd4444');
  s.gh.mergeable.set(104, false);
  s.gh.trunkSha = 'main4444444444';
  await s.run(t4 + 2, t4 + 2);
  assert.equal(s.gh.mergeableReads.length, readsBefore, 'off switch disables early conflict reads at once');
  assert.equal(s.wakes.length, 2);
});

test('w10750 watch (a): a long queue whose front cannot be judged yet does not starve the check of those behind', async (t) => {
  const s = await setup(t, repoCi(FFU)!);
  s.gh.pool(0, 1);
  s.gh.trunkSha = 'main1111111111';
  const N = 130;
  for (let i = 0; i < N; i++) {
    const head = `abc${String(1000 + i)}`;
    s.waiter(`w${i + 1}`, 201 + i, head, 'normal', -N + i);
    s.gh.gate(1000 + i, head);
    // The front: GitHub still computing (null), or the branch pushed since (another head).
    s.gh.heads.set(201 + i, i < 30 && i % 2 ? 'fff9999' : head);
    if (i < 30 && !(i % 2)) s.gh.mergeable.set(201 + i, null);
  }
  for (let i = N - 10; i < N; i++) s.gh.mergeable.set(201 + i, false);
  await s.run(1, 1);
  assert.equal(queueState(s)?.counts?.earlyConflicts, 8, 'the back is reached in the first look, 8 workers woken at most');
  await s.run(2, 2);
  assert.equal(queueState(s)?.counts?.earlyConflicts, 10, 'the rest in the next');
});

test('w10750 watch (b): skips held PR overlapping an in-flight gate run and records passover; mode=early disables reordering', async (t) => {
  let mode: 'off' | 'early' | 'on' = 'on';
  const s = await setup(t, repoCi(FFU)!, 0, () => mode);
  s.gh.pool(0, 1);
  // #100 is already in_progress touching place.rs.
  s.gh.gate(10, 'inprog0', 'in_progress', { pull_requests: [{ number: 100 }] });
  s.gh.prFiles.set(100, ['crates/ffu-client/src/place.rs']);
  // #101 (held, overlaps place.rs) and #102 (held, disjoint hud.rs), plus #99 queued in room.
  s.waiter('w0', 99, 'qqq0000', 'urgent', -50);
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'normal', -30);
  s.gh.prFiles.set(101, ['crates/ffu-client/src/place.rs']);
  s.gh.prFiles.set(102, ['crates/ffu-ui/src/hud.rs']);
  s.gh.gate(9, 'qqq0000');
  s.gh.gate(11, 'aaa1111');
  s.gh.gate(12, 'bbb2222');
  await s.run(1, 1);
  assert.deepEqual(s.gh.cancelled, [12]);
  // Put #101 into held-back state as well, then remove #99 so room=1 admits 1 of {#101, #102}.
  s.gh.runs.find((r) => r.id === 11)!.status = 'completed';
  s.gh.runs.find((r) => r.id === 11)!.conclusion = 'cancelled';
  const qst = queueState(s)!;
  qst.entries.push({ ref: `${FFU}#101`, head: 'aaa1111', run: 11, since: at(-40 * MIN), why: 'queue' });
  s.store.putSettings({ ciQueue: { 'final-factory/ffu': qst } });
  s.gh.runs = s.gh.runs.filter((r) => r.id !== 9);
  s.store.work.delete('w0');
  await s.run(2, 2);
  // #102 (disjoint) is admitted instead of #101 (overlaps in-flight #100), and #101 records passovers=1!
  assert.deepEqual(s.gh.reran, [12]);
  assert.equal(queueState(s)?.entries.find((e) => e.ref === `${FFU}#101`)?.passovers, 1);
  assert.equal(queueState(s)?.counts?.conflictPassovers, 1);
});

test('w10758: ciQueueScaleMode defaults to on and accepts off, poll-only, on', () => {
  assert.equal(ciQueueScaleMode(undefined), 'on');
  assert.equal(ciQueueScaleMode('on'), 'on');
  assert.equal(ciQueueScaleMode('poll-only'), 'poll-only');
  assert.equal(ciQueueScaleMode('off'), 'off');
  assert.equal(ciQueueScaleMode('bogus'), 'on');
});

test('w10758 plan: recheckExclusive holds back fresh normal PRs while a recheck is queued, keeps frantic first, and respects RECHECK_ALONE_MS', () => {
  const rec = cand(`${FFU}#1`, 'normal', 20, { run: 1, queued: true, recheck: true });
  const freshQ = cand(`${FFU}#2`, 'high', 10, { run: 2, queued: true });
  const freshH = cand(`${FFU}#3`, 'normal', 5, { run: 3, queued: false });

  // No idle runners: recheck stays, fresh queued PR is held back, held fresh PR is not admitted.
  const p1 = queuePlan({ cands: [rec, freshQ, freshH], idle: 0, otherQueued: 0, pending: 0, jobs: 1, recheckExclusive: true });
  assert.deepEqual(p1.cancel.map((c) => c.pr), [2]);
  assert.deepEqual(p1.admit.map((c) => c.pr), []);

  // Overdue past RECHECK_ALONE_MS: one fresh PR gets through (anti-starvation).
  const pOverdue = queuePlan({ cands: [rec, freshQ, freshH], idle: 0, otherQueued: 0, pending: 0, jobs: 1, recheckExclusive: true, recheckFor: RECHECK_ALONE_MS });
  assert.deepEqual(pOverdue.cancel.map((c) => c.pr), []);

  // Off switch (recheckExclusive: false): fresh queued PR stays under QUEUE_FLOOR.
  const pOff = queuePlan({ cands: [rec, freshQ, freshH], idle: 0, otherQueued: 0, pending: 0, jobs: 1, recheckExclusive: false });
  assert.deepEqual(pOff.cancel.map((c) => c.pr), []);

  // Frantic still strictly beats recheck when frantic is waiting.
  const frantic = cand(`${FFU}#9`, 'frantic', 30, { run: 9, queued: false });
  const pFrantic = queuePlan({ cands: [rec, freshQ, frantic], idle: 0, otherQueued: 0, pending: 0, jobs: 1, recheckExclusive: true });
  assert.deepEqual(pFrantic.admit.map((c) => c.pr), [9]);
  assert.deepEqual(pFrantic.cancel.map((c) => c.pr), [2]);
});

test('w10758 watch: backfills admission conflict from next held-back PR in same look, and skips held-back polling in BlockerWatch', async (t) => {
  const s = await setup(t, repoCi(FFU)!, 0);
  s.gh.pool(0, 2);
  // Queue #100 and #101 (places=1 + 1 slack), #102 (will conflict on admission), #103 (clean backfill).
  s.waiter('w0', 100, '0000000', 'urgent', -60);
  s.waiter('w1', 101, 'aaa1111', 'urgent', -50);
  s.waiter('w2', 102, 'bbb2222', 'normal', -40);
  s.waiter('w3', 103, 'ccc3333', 'normal', -30);
  s.gh.gate(10, '0000000');
  s.gh.gate(11, 'aaa1111');
  s.gh.gate(12, 'bbb2222');
  s.gh.gate(13, 'ccc3333');
  await s.run(1, 1);
  // #102 and #103 held back
  assert.deepEqual(s.gh.cancelled.sort(), [12, 13]);
  assert.match(s.s('w2').blocked!.read?.text ?? '', /held back in FF Factory's CI queue/);
  assert.match(s.s('w3').blocked!.read?.text ?? '', /held back in FF Factory's CI queue/);
  // Now #100 and #101 start running (0 idle, QUEUE_BUFFER=1 -> room=1) -> admits #102, which conflicts -> #103 is backfilled in the SAME look!
  s.gh.runs.find((r) => r.id === 10)!.status = 'in_progress';
  s.gh.runs.find((r) => r.id === 11)!.status = 'in_progress';
  s.gh.pool(0, 2);
  s.gh.behind.set('bbb2222', 3);
  s.gh.conflict.add(102);
  s.gh.behind.set('ccc3333', 0);
  await s.run(2, 2);
  assert.deepEqual(s.wakes.map((x) => x.sid), ['s-w2'], 'conflicting #102 woke its worker');
  assert.deepEqual(s.gh.reran, [13], 'clean #103 was backfilled immediately in the same look');
  assert.equal(queueState(s)?.counts?.conflictBackfills, 1);
});

test('w10758 order: a once-green pull request goes ahead of older first gates of its priority, never of a higher one, and the oldest keeps every 4th place', () => {
  const first = cand(`${FFU}#1`, 'normal', -90, { queued: false });
  const first2 = cand(`${FFU}#2`, 'normal', -80, { queued: false });
  const green = cand(`${FFU}#3`, 'normal', -10, { queued: false, onceGreen: true });
  const high = cand(`${FFU}#4`, 'high', -5, { queued: false });
  const all = [first, first2, green, high];
  assert.deepEqual(queueOrder(all, 0).map((c) => c.pr), [4, 3, 1, 2]);
  assert.deepEqual(queueOrder(all, ADMIT_OLDEST_EVERY - 1).map((c) => c.pr), [1, 4, 3, 2]);
  assert.equal(ciOnceGreenFirstOn(undefined), true);
  assert.equal(ciOnceGreenFirstOn('off'), false);
});

test('w10758 plan: queued rechecks do not use up the place of those held back; one admitted run waiting for a runner does', () => {
  const rec = cand(`${FFU}#1`, 'normal', -20, { run: 1, recheck: true });
  const frantic = cand(`${FFU}#2`, 'frantic', -15, { run: 2 });
  const first = cand(`${FFU}#3`, 'normal', -90, { run: 3, queued: false });
  const green = cand(`${FFU}#4`, 'normal', -30, { run: 4, queued: false, onceGreen: true });
  const base = { idle: 0, otherQueued: 0, pending: 0, jobs: 1, recheckExclusive: true };
  const admits = (cands: QueueCand[], aloneFor?: number) =>
    queuePlan({ ...base, cands, franticFor: FRANTIC_ALONE_MS, recheckFor: RECHECK_ALONE_MS, ...(aloneFor === undefined ? {} : { aloneFor }) }).admit.map((c) => c.pr);

  // With a frantic run and a recheck both queued: nothing before the limit, then one place, and it goes to the once-green one.
  assert.deepEqual(admits([rec, frantic, first, green], FRANTIC_ALONE_MS - 1), []);
  assert.deepEqual(admits([rec, frantic, first, green], FRANTIC_ALONE_MS), [4]);
  assert.deepEqual(admits([rec, frantic, first, green]), [], 'switched off: the recheck uses the place up');

  const oldest = queuePlan({ ...base, cands: [rec, frantic, first, green], aloneFor: FRANTIC_ALONE_MS, admittedSoFar: ADMIT_OLDEST_EVERY - 1 });
  assert.deepEqual(oldest.admit.map((c) => c.pr), [3], "every 4th place is the oldest's");

  // The same with rechecks alone, at their own limit.
  assert.deepEqual(admits([rec, first, green], RECHECK_ALONE_MS - 1), []);
  assert.deepEqual(admits([rec, first, green], RECHECK_ALONE_MS), [4]);

  // One at a time: the one admitted before still waits for its runner.
  const waiting = cand(`${FFU}#5`, 'normal', -60, { run: 5, admitted: true });
  assert.deepEqual(admits([rec, frantic, first, green, waiting], FRANTIC_ALONE_MS), []);
  assert.deepEqual(admits([rec, first, green, waiting], RECHECK_ALONE_MS), []);
});

test('w10758: onceGreen follows only GitHub\'s merges of the trunk back to a passed gate', async () => {
  const gh = new FakeGitHub();
  const c = repoCi(FFU)!;
  const done = (id: number, head: string, conclusion: string) => gh.gate(id, head, 'completed', { conclusion });
  gh.merges.set('mergedb', 'mergeda');
  gh.merges.set('mergeda', 'own1111');
  done(1, 'own1111', 'success');
  done(2, 'mergeda', 'cancelled');
  assert.deepEqual(await onceGreen(gh.gh, c, 'mergedb'), { green: true }, 'through a held-back run');
  assert.deepEqual(await onceGreen(gh.gh, c, 'f00f00f'), { green: false }, "a worker's own commit is a first gate");
  done(3, 'mergeda', 'failure');
  assert.deepEqual(await onceGreen(gh.gh, c, 'mergedb'), { green: false, failed: 3 }, 'its content failed on a later trunk');
  gh.readFails = /commits/;
  await assert.rejects(onceGreen(gh.gh, c, 'mergedb'), /502/);
});

test("w11660: a gate that failed on the trunk's own break does not clear the green mark; one that failed on its own content, and a worker's commit, do", async () => {
  const gh = new FakeGitHub();
  const c = repoCi(FFU)!;
  gh.merges.set('mergedb', 'mergeda');
  gh.merges.set('mergeda', 'own1111');
  gh.gate(1, 'own1111', 'completed', { conclusion: 'success' });
  gh.gate(2, 'mergeda', 'completed', { conclusion: 'failure' });
  assert.deepEqual(await onceGreen(gh.gh, c, 'mergedb', new Set([2])), { green: true });
  assert.deepEqual(await onceGreen(gh.gh, c, 'mergedb', new Set([99])), { green: false, failed: 2 });
  gh.gate(3, 'mergeda', 'completed', { conclusion: 'failure' });
  assert.deepEqual(await onceGreen(gh.gh, c, 'mergedb', new Set([2])), { green: false, failed: 3 }, 'a second failure, its own');
  // ffu#3588, 2026-12-27: green, then a worker's commit whose gate failed on main's break, then main merged in.
  gh.merges.set('mergedc', 'f00f00f');
  gh.gate(4, 'f00f00f', 'completed', { conclusion: 'failure' });
  assert.deepEqual(await onceGreen(gh.gh, c, 'mergedc', new Set([4])), { green: false });
});

test("w11660 watch: a green mark lost to the trunk's break comes back once the break is known, and reads GitHub again only then", async (t) => {
  const s = await setup(t);
  s.gh.pool(0, 2);
  s.waiter('w0', 100, 'aaa0000', 'frantic', -5);
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w3', 103, 'mergedb', 'normal', -20);
  s.gh.merges.set('mergedb', 'mergeda');
  s.gh.merges.set('mergeda', 'own3333');
  s.gh.gate(8, 'own3333', 'completed', { conclusion: 'success' });
  s.gh.gate(9, 'mergeda', 'completed', { conclusion: 'failure' });
  for (const [i, h] of ['aaa0000', 'aaa1111', 'mergedb'].entries()) s.gh.gate(10 + i, h);
  let reads = 0;
  const gh = s.gh.gh;
  s.gh.gh = async (cmd, args) => {
    if (args.some((a) => /commits\/mergedb$/.test(a))) reads++;
    return gh(cmd, args);
  };
  const mark = () => queueState(s)?.entries.find((e) => e.ref === `${FFU}#103`)?.onceGreen;
  await s.run(1, 3);
  assert.deepEqual(s.gh.cancelled.sort(), [11, 12]);
  assert.equal(mark(), undefined, 'a "no" that rests on a failure is not kept on the entry');
  assert.equal(reads, 1);
  s.o.putRepoCiHold({
    id: 'ffu-trunk-1', repo: FFU, prs: [], by: 'FF Factory', why: 'main does not build', at: at(0), kind: 'trunk-red', cleared: { at: at(MIN), why: 'fixed' },
    trunk: { key: 'a.rs:1:1 error', file: 'a.rs', error: 'error', bases: [], runs: [7], lateRuns: [9], branches: [] },
  } as unknown as CiHold);
  await s.run(4, 5);
  assert.equal(mark(), true);
  assert.equal(reads, 2);
  starts(s, 10);
  await s.run(6, 6);
  assert.deepEqual(s.gh.reran, [12]);
  assert.match(s.lines.find((l) => l.includes(`admit ${FFU}#103`))!, /picked over Final-Factory\/ffu#101: green before$/);
});

test('w11660: every pick has the rule that decided it, and the pull request it was picked over', () => {
  const held = (n: number, priority: WorkPriority, sinceMin: number, more: Partial<QueueCand> = {}) => cand(`#${n}`, priority, sinceMin, { queued: false, ...more });
  const base = { idle: 0, otherQueued: 0, pending: 0, jobs: 1, floor: 1 };
  const picks = (cands: QueueCand[], more: Partial<Parameters<typeof queuePlan>[0]> = {}) => {
    const p = queuePlan({ ...base, cands, ...more });
    assert.deepEqual([...p.why.keys()], p.admit, 'one reason a pick');
    return p.admit.map((c) => `${c.ref}${pickText(p.why.get(c))}`);
  };
  const old = held(1, 'normal', -90);
  const older = held(2, 'low', -200);
  const green = held(3, 'normal', -10, { onceGreen: true });
  assert.deepEqual(picks([old, held(4, 'normal', 0, { trunkFix: true })]), ['#4; picked over #1: main fix']);
  assert.deepEqual(picks([old, held(4, 'normal', 0, { recheck: true })]), ['#4; picked over #1: recheck']);
  assert.deepEqual(picks([old, held(4, 'high', 0)]), ['#4; picked over #1: priority']);
  assert.deepEqual(picks([old, green]), ['#3; picked over #1: green before']);
  assert.deepEqual(picks([old, held(4, 'normal', 0)]), ['#1; picked over #4: longest waiting']);
  assert.deepEqual(picks([old]), ['#1; picked: only one waiting']);
  const fair = { admittedSoFar: ADMIT_OLDEST_EVERY - 1 };
  assert.deepEqual(picks([old, older, green], fair), ['#2; picked over #3: fairness place']);
  assert.deepEqual(picks([old, held(4, 'normal', 0)], fair), ['#1; picked over #4: longest waiting'], 'the place for the oldest changed nothing');
  // Several places in one look: each against those left; runs already in GitHub's queue are nobody's next.
  assert.deepEqual(picks([old, older, green, cand('#9', 'urgent', 0)], { floor: 3 }), ['#3; picked over #1: green before', '#1; picked over #2: priority']);
  // One GitHub failed to start a moment ago is out of the pick, so nothing was picked over it.
  assert.deepEqual(picks([old, held(4, 'urgent', 0, { backoff: true })]), ['#1; picked: only one waiting']);
  const overlap = { conflictAware: true, inFlightFiles: new Set(['a.rs']) };
  assert.deepEqual(picks([held(1, 'normal', -90, { files: ['a.rs'] }), held(4, 'normal', 0, { files: ['b.rs'] })], overlap), ['#4; picked over #1: overlap pass-over']);
  assert.deepEqual(picks([old, green], overlap), ['#3; picked over #1: green before']);
  // The one place past the frantic limit goes by once-green and age, whatever the priority.
  const frantic = cand('#8', 'frantic', -50);
  assert.deepEqual(picks([frantic, held(4, 'high', -5), green], { aloneFor: FRANTIC_ALONE_MS }), ['#3; picked over #4: green before']);
  assert.deepEqual(picks([frantic, old, green], { aloneFor: FRANTIC_ALONE_MS, ...fair }), ['#1; picked over #3: fairness place']);
});

/** #101 (oldest) and #102 first gates, #103 (youngest) a merge of the trunk on a commit that passed, whose wait lost its mark: all held back. */
async function heldOnceGreen(t: Parameters<typeof setup>[0], mode: () => unknown) {
  const s = await setup(t, repoCi(FFU)!, 0, undefined, undefined, mode);
  s.gh.pool(0, 2);
  s.waiter('w0', 100, 'aaa0000', 'frantic', -5);
  s.waiter('w1', 101, 'aaa1111', 'normal', -40);
  s.waiter('w2', 102, 'bbb2222', 'normal', -30);
  s.waiter('w3', 103, 'merged3', 'normal', -20);
  s.gh.merges.set('merged3', 'own3333');
  s.gh.gate(9, 'own3333', 'completed', { conclusion: 'success' });
  for (const [i, h] of ['aaa0000', 'aaa1111', 'bbb2222', 'merged3'].entries()) s.gh.gate(10 + i, h);
  await s.run(1, 1);
  assert.deepEqual(s.gh.cancelled.sort(), [11, 12, 13]);
  return s;
}
const starts = (s: Awaited<ReturnType<typeof setup>>, id: number) => (s.gh.runs.find((r) => r.id === id)!.status = 'in_progress');

test('w10758 watch: a held-back pull request that passed before is started first, and "off" starts the oldest', async (t) => {
  const on = await heldOnceGreen(t, () => undefined);
  assert.equal(queueState(on)?.entries.find((e) => e.ref === `${FFU}#103`)?.onceGreen, true);
  starts(on, 10);
  await on.run(2, 2);
  assert.deepEqual(on.gh.reran, [13]);
  assert.deepEqual(on.lines.filter((l) => /^(ci queue: )?admit /.test(l)).map((l) => l.replace(/^ci queue: /, '')), [`admit ${FFU}#103 w3 (normal): re-ran run 13, its branch holds main's tip; picked over ${FFU}#101: green before`]);
});

test('w10758 watch: ciOnceGreenFirst "off" starts the oldest and reads nothing for it', async (t) => {
  const off = await heldOnceGreen(t, () => 'off');
  assert.equal(queueState(off)?.entries.find((e) => e.ref === `${FFU}#103`)?.onceGreen, undefined);
  starts(off, 10);
  await off.run(2, 2);
  assert.deepEqual(off.gh.reran, [11]);
  assert.match(off.lines.find((l) => l.includes(`admit ${FFU}#101`))!, /; picked over Final-Factory\/ffu#102: longest waiting$/);
});

for (const mode of ['on', 'off'] as const)
  test(`w10758 watch: frantic runs and rechecks taking turns ${mode === 'on' ? 'still leave a place after 45 min' : 'keep the rest out ("off")'}`, async (t) => {
    const s = await heldOnceGreen(t, () => mode);
    // From minute 20 the frantic run has started and a recheck waits instead; from minute 40 another frantic run waits too.
    s.waiter('w4', 104, 'ddd4444', 'normal', -10);
    const w = s.store.work.get('w4')!;
    w.blocked = { ...w.blocked!, mergeOnGreen: { head: 'ddd4444', report: 'DONE: w4', session: 's-w4', recheck: true } };
    s.store.putWork(w);
    for (let m = 2; m <= 60; m++) {
      if (m === 20) {
        s.gh.gate(14, 'ddd4444');
        starts(s, 10);
      }
      if (m === 40) {
        s.waiter('w5', 105, 'eee5555', 'frantic', 39);
        s.gh.gate(15, 'eee5555');
      }
      await s.run(m, m);
    }
    assert.deepEqual(s.gh.reran, mode === 'on' ? [13] : []);
  });

test('w10758: ciEarlyConflictFrontLimit defaults to 0 (uncapped) and accepts off, on (5), or 1..50', () => {
  assert.equal(ciEarlyConflictFrontLimit(undefined), 0);
  assert.equal(ciEarlyConflictFrontLimit('off'), 0);
  assert.equal(ciEarlyConflictFrontLimit('on'), EARLY_CONFLICT_FRONT_DEFAULT);
  assert.equal(ciEarlyConflictFrontLimit(4), 4);
  assert.equal(ciEarlyConflictFrontLimit(6), 6);
  assert.equal(ciEarlyConflictFrontLimit(0), 0);
  assert.equal(ciEarlyConflictFrontLimit(51), 0);
  assert.equal(ciEarlyConflictFrontLimit('bogus'), 0);
});

test('w10758 watch (c2): ciEarlyConflictFront limits early conflict checks to the front N held-back PRs and turns off at once', async (t) => {
  let front: 'off' | 'on' | number = 2;
  const s = await setup(t, repoCi(FFU)!, 0, () => 'on', () => front);
  s.gh.pool(0, 1);
  s.gh.trunkSha = 'main1111111111';
  // w1, w2 stay queued (room=1 + 1 slack); w3, w4, w5, w6 are held back in age order.
  s.waiter('w1', 101, 'aaa1111', 'normal', -60);
  s.waiter('w2', 102, 'bbb2222', 'normal', -50);
  s.waiter('w3', 103, 'ccc3333', 'normal', -40);
  s.waiter('w4', 104, 'ddd4444', 'normal', -30);
  s.waiter('w5', 105, 'eee5555', 'normal', -20);
  s.waiter('w6', 106, 'fff6666', 'normal', -10);
  for (const [pr, h, runId] of [[101, 'aaa1111', 11], [102, 'bbb2222', 12], [103, 'ccc3333', 13], [104, 'ddd4444', 14], [105, 'eee5555', 15], [106, 'fff6666', 16]] as const) {
    s.gh.heads.set(pr, h);
    s.gh.gate(runId, h);
  }
  // #103 (front #1) is clean; #104 (front #2) conflicts; #105 (pos #3) & #106 (pos #4) also conflict but are past front=2!
  s.gh.mergeable.set(103, true);
  s.gh.mergeable.set(104, false);
  s.gh.mergeable.set(105, false);
  s.gh.mergeable.set(106, false);

  await s.run(1, 1);
  assert.deepEqual(s.gh.mergeableReads, [103, 104], 'only front 2 held-back PRs were checked');
  assert.deepEqual(s.wakes.map((x) => x.sid), ['s-w4'], 'only front conflicting PR #104 woke; deep #105 and #106 were not woken');

  // Turning ciEarlyConflictFront off immediately restores uncapped sweep on next look.
  front = 'off';
  await s.run(2, 2);
  assert.ok(s.gh.mergeableReads.includes(105) && s.gh.mergeableReads.includes(106), 'uncapped when turned off');
  assert.ok(s.wakes.some((x) => x.sid === 's-w5') && s.wakes.some((x) => x.sid === 's-w6'));
});

// ——— w10856: GitHub fails while a held-back run is being started ———

/** #103 held back and behind the trunk, with both runners' runs started and runners free for the next look. */
async function readyToAdmit(t: Parameters<typeof setup>[0], behind = 3) {
  const s = await heldThird(t);
  assert.deepEqual(s.gh.cancelled, [13]);
  if (behind) s.gh.behind.set('ccc3333', behind);
  free(s);
  return s;
}
const entry = (s: Awaited<ReturnType<typeof setup>>, pr = 103) => queueState(s)?.entries.find((e) => e.ref === `${FFU}#${pr}`);
const E502 = 'gh: Server Error (HTTP 502)';

test('w10856: which GitHub errors pass, and how long the queue waits after each failed try', () => {
  for (const x of [E502, 'HTTP 500', 'gh: HTTP 503: Service Unavailable', 'gh: You have exceeded a secondary rate limit (HTTP 403)', 'API rate limit exceeded for user ID 1', 'error connecting to api.github.com', 'net/http: TLS handshake timeout', 'read: connection reset by peer', 'context deadline exceeded', 'Unexpected end of JSON input', 'unexpected EOF', 'HTTP 429', 'Command failed: gh api -X PUT x'])
    assert.equal(isTemporaryGithubError(x), true, x);
  for (const x of ['', undefined, 'gh: Not Found (HTTP 404)', 'gh: Resource not accessible by personal access token (HTTP 403)', 'gh: Bad credentials (HTTP 401)', 'gh: merge conflict between base and head (HTTP 422)', 're-run 502: gh: Not Found (HTTP 404)'])
    assert.equal(isTemporaryGithubError(x), false, String(x));
  assert.deepEqual([1, 2, 3, 4, 5, 50].map((n) => admitRetryMs(n) / MIN), [1, 2, 4, 8, 15, 15]);
});

for (const how of ['merged', 'rerun'] as const)
  test(`w10856: a temporary error, then success (${how}): held at its place, its worker asleep, started once`, async (t) => {
    const s = await readyToAdmit(t, how === 'merged' ? 3 : 0);
    const since = entry(s)!.since;
    s.gh.startFails.set(103, { error: E502, times: 2 });
    await s.run(2, 2);
    assert.equal(s.wakes.length, 0, 'its worker sleeps on');
    assert.equal(s.s('w3').status, 'blocked');
    assert.equal(s.s('w3').blocked?.mergeOnGreen?.report, 'DONE: w3', 'its merge on green stays');
    assert.equal(entry(s)?.since, since, 'at its place');
    assert.equal(entry(s)?.admittedAt, undefined);
    assert.match(s.lines.join('\n'), /HTTP 502\); a temporary GitHub error \(try 1\), still held back/);
    // Tried at 2 min, again at 3, then 2 min later.
    await s.run(3, 4);
    assert.deepEqual(s.gh.tried, [103, 103], 'the wait doubles');
    await s.run(5, 6);
    assert.deepEqual(s.gh.tried, [103, 103, 103]);
    assert.deepEqual(how === 'merged' ? s.gh.updated : s.gh.reran, how === 'merged' ? [103] : [13]);
    assert.equal(s.wakes.length, 0);
    assert.equal(s.head('w3'), how === 'merged' ? 'merged103000000' : 'ccc3333');
    assert.equal(entry(s)?.tries, undefined);
  });

test('w10856: an error before GitHub is asked to start it (the compare, the run\'s read) holds it the same way', async (t) => {
  const s = await readyToAdmit(t);
  s.gh.readFails = /compare\/|actions\/runs\/13$/;
  await s.run(2, 6);
  assert.equal(s.wakes.length, 0);
  assert.deepEqual(s.gh.tried, []);
  assert.equal(entry(s)?.asked, undefined);
  s.gh.readFails = undefined;
  await s.run(7, 14);
  assert.deepEqual(s.gh.updated, [103]);
  assert.equal(s.wakes.length, 0);
});

test('w10856: GitHub keeps failing one PR for hours: it stays held at its place, the others are admitted, across a restart too', async (t) => {
  const s = await heldThird(t, (s) => {
    s.waiter('w4', 104, 'ddd4444', 'normal', -10);
    s.waiter('w5', 105, 'eee5555', 'normal', -5);
    s.gh.gate(14, 'ddd4444');
    s.gh.gate(15, 'eee5555');
  });
  assert.deepEqual([...s.gh.cancelled].sort(), [13, 14, 15]);
  s.gh.behind.set('ccc3333', 3);
  s.gh.startFails.set(103, { error: E502, times: Infinity });
  // Room for one run at a time: #103 is first, fails, and the place goes to the next.
  for (const id of [11, 12]) s.gh.runs.find((r) => r.id === id)!.status = 'in_progress';
  await s.run(2, 2);
  assert.deepEqual([s.gh.tried, s.gh.reran], [[103], []]);
  await s.run(3, 4);
  assert.deepEqual(s.gh.reran, [14]);
  s.gh.runs.find((r) => r.id === 14)!.status = 'in_progress';
  await s.run(5, 20);
  s.gh.runs.find((r) => r.id === 15)!.status = 'in_progress';
  s.restart(true);
  await s.run(21, 200);
  assert.deepEqual([...s.gh.reran].sort(), [14, 15], 'the other held PRs run');
  assert.equal(s.wakes.filter((w) => w.sid === 's-w3').length, 0);
  assert.equal(entry(s)?.head, 'ccc3333');
  assert.ok(entry(s)!.tries! > 5);
  assert.ok(s.gh.tried.filter((n) => n === 103).length < 25, 'at most every 15 min');
  s.gh.startFails.clear();
  await s.run(201, 216);
  assert.deepEqual(s.gh.updated, [103]);
});

test('w10856 plan: one in backoff keeps its place in the order and takes no room, a frantic one included', () => {
  const cs = [cand('a', 'frantic', 0, { queued: false, backoff: true }), cand('b', 'normal', 1, { queued: false }), cand('c', 'normal', 2, { queued: false })];
  const p = queuePlan({ cands: cs, idle: 0, otherQueued: 0, pending: 0, jobs: 1, floor: 0 });
  assert.deepEqual(p.order.map((c) => c.ref), ['a', 'b', 'c']);
  assert.deepEqual(p.admit.map((c) => c.ref), ['b']);
});

test('w10856: a lasting refusal (no permission, the pull request gone) ends the hold and tells the worker why', async (t) => {
  for (const error of ['gh: Resource not accessible by personal access token (HTTP 403)', 'gh: Not Found (HTTP 404)']) {
    const s = await readyToAdmit(t);
    s.gh.startFails.set(103, { error, times: Infinity });
    await s.run(2, 5);
    assert.deepEqual(s.gh.tried, [103], 'asked once');
    assert.deepEqual(s.wakes.map((w) => w.sid), ['s-w3']);
    assert.ok(s.wakes[0].note.includes(error), s.wakes[0].note);
    assert.equal(entry(s), undefined);
  }
});

for (const how of ['merged', 'rerun'] as const)
  test(`w10856: GitHub answers 502 but did start it (${how}): no second start, and its run is let through`, async (t) => {
    const s = await readyToAdmit(t, how === 'merged' ? 3 : 0);
    s.gh.startFails.set(103, { error: E502, times: 1, happens: true });
    await s.run(2, 2);
    assert.equal(s.wakes.length, 0);
    // No runner is free now: a run the queue did not know for its own would be held back again.
    s.gh.pool(0, 4);
    await s.run(3, 12);
    assert.deepEqual(s.gh.tried, [103], 'started once');
    assert.deepEqual(s.gh.cancelled, [13], 'and not cancelled again');
    assert.equal(s.wakes.length, 0);
    const head = how === 'merged' ? 'merged103000000' : 'ccc3333';
    assert.equal(s.head('w3'), head, 'the wait follows it');
    assert.equal(s.s('w3').blocked?.mergeOnGreen?.head, head);
    assert.equal(queueState(s)?.counts?.admitted, 1);
    assert.match(s.lines.join('\n'), /GitHub had started it although it answered/);
  });

test('w10856: whether it started cannot be read: nothing is asked again until it can', async (t) => {
  const s = await readyToAdmit(t);
  s.gh.startFails.set(103, { error: E502, times: 1, happens: true });
  await s.run(2, 2);
  s.gh.readFails = /pulls\/103$/;
  await s.run(3, 20);
  assert.deepEqual(s.gh.tried, [103]);
  assert.equal(s.wakes.length, 0);
  s.gh.readFails = undefined;
  await s.run(21, 21);
  assert.equal(s.head('w3'), 'merged103000000');
  assert.deepEqual(s.gh.tried, [103]);
});

test('w10856: someone else\'s push after a failed start is never taken for the queue\'s merge: the worker is told', async (t) => {
  const s = await readyToAdmit(t);
  s.gh.startFails.set(103, { error: E502, times: 1 });
  await s.run(2, 2);
  s.gh.heads.set(103, 'f00f00f');
  await s.run(3, 3);
  assert.equal(s.head('w3') === 'f00f00f', false);
  assert.deepEqual(s.wakes.map((w) => w.sid), ['s-w3']);
  assert.match(s.wakes[0].note, /its branch was pushed/);
  assert.deepEqual(s.gh.tried, [103]);
});

// ——— w10890: time held back in our own queue is not the run's, and a worker that cannot run loses nothing ———
// On 2026-12-23 nine ffu pull requests lost their wait at 6 h, all of it spent held back, and their workers' computer (m5) was
// on hold: nobody set the wait again, so they lost their place, their merge on green and their report for good.

const HOUR_MIN = 60;
const awayHeld = async (t: Parameters<typeof setup>[0]) => {
  const s = await heldThird(t);
  world.away = 'm5 is on hold (Ben: very low battery)';
  world.health = { headRef: 'w3-branch', headRepo: 'Final-Factory/ffu', head: 'ccc3333' };
  const w = s.store.work.get('w3')!;
  w.blocked = { ...w.blocked!, mergeOnGreen: { ...w.blocked!.mergeOnGreen!, headRef: 'w3-branch' } };
  s.store.putWork(w);
  return s;
};
/** w3's own wakes: the two builds the runners hold belong to other waits, whose hung runs wake their own workers. */
const wokeW3 = (s: Awaited<ReturnType<typeof setup>>) => s.wakes.filter((w) => w.sid === 's-w3');
const finish = (s: Awaited<ReturnType<typeof setup>>, conclusion: string) => Object.assign(s.gh.runs.find((r) => r.id === 13)!, { status: 'completed', conclusion });

for (const skipHeld of [false, true])
  test(`w10890: held back past 6 h with its worker's computer on hold, a wait keeps its place, is admitted in order and merges on green (${skipHeld ? 'held waits skipped' : 'every wait read'})`, async (t) => {
    const s = await awayHeld(t);
    if (skipHeld) s.restart(true);
    await s.run(2, 7 * HOUR_MIN);
    assert.deepEqual(wokeW3(s), []);
    assert.equal(s.s('w3').status, 'blocked');
    assert.equal(s.s('w3').blocked!.at, at(-20 * MIN), 'its place is by when it was set');
    assert.equal(queueState(s)?.entries[0]?.since, at(-20 * MIN));
    // A younger one set meanwhile goes after it.
    s.waiter('w4', 104, 'ddd4444', 'normal', 7 * HOUR_MIN);
    s.gh.gate(14, 'ddd4444');
    await s.run(7 * HOUR_MIN + 1, 7 * HOUR_MIN + 1);
    for (const id of [11, 12]) s.gh.runs.find((r) => r.id === id)!.status = 'in_progress';
    s.gh.pool(0, 2);
    await s.run(7 * HOUR_MIN + 2, 7 * HOUR_MIN + 2);
    assert.deepEqual(s.gh.reran, [13], 'the older one first');
    // The 6 h limit starts at its admission: not over at once, nor after a restart.
    if (skipHeld) s.restart(true);
    s.gh.runs.find((r) => r.id === 13)!.status = 'in_progress';
    await s.run(7 * HOUR_MIN + 3, 9 * HOUR_MIN);
    assert.equal(s.s('w3').status, 'blocked');
    finish(s, 'success');
    await s.run(9 * HOUR_MIN + 1, 9 * HOUR_MIN + 2);
    assert.deepEqual(world.merged, ['Final-Factory/ffu#103'], 'merged with its worker still away');
    assert.notEqual(s.s('w3').status, 'blocked');
    assert.ok(!s.wakes.some((w) => w.sid === 's-w3'));
  });

test('w10890: a wait held back before this deploy (no heldUntil yet) is not late at its admission', async (t) => {
  const s = await awayHeld(t);
  world.away = undefined;
  await s.run(2, 3);
  const w = s.store.work.get('w3')!;
  delete w.blocked!.heldUntil;
  s.store.putWork(w);
  s.restart(true);
  free(s);
  await s.run(7 * HOUR_MIN, 7 * HOUR_MIN + 3);
  assert.deepEqual(s.gh.reran, [13]);
  assert.equal(s.s('w3').status, 'blocked');
  assert.deepEqual(wokeW3(s), []);
});

test('w10890: a run that hangs 6 h after its admission still wakes a worker that can run, and waits for one that cannot', async (t) => {
  const s = await awayHeld(t);
  await s.run(2, 5);
  free(s);
  await s.run(6, 6);
  assert.deepEqual(s.gh.reran, [13]);
  s.gh.runs.find((r) => r.id === 13)!.status = 'in_progress';
  await s.run(7, 7);
  await s.run(6 * HOUR_MIN + 10, 6 * HOUR_MIN + 12);
  assert.equal(s.s('w3').status, 'blocked');
  assert.deepEqual(wokeW3(s), []);
  world.away = undefined;
  await s.run(6 * HOUR_MIN + 13, 6 * HOUR_MIN + 13);
  assert.equal(wokeW3(s).length, 1);
  assert.match(wokeW3(s)[0].note, /CI has not finished in 6 h/);
});

test("w10890: a stale green's recheck near the 6 h limit starts it again, and the wait keeps its place", async (t) => {
  const s = await awayHeld(t);
  world.away = undefined;
  await s.run(2, 5);
  free(s);
  await s.run(6, 6);
  assert.deepEqual(s.gh.reran, [13]);
  s.gh.runs.find((r) => r.id === 13)!.status = 'in_progress';
  await s.run(7, 7);
  await s.run(5 * HOUR_MIN + 50, 5 * HOUR_MIN + 50);
  const { at: set, head } = s.s('w3').blocked!;
  s.o.moveCiHead('Final-Factory/ffu#103', head!, 'eee5555', { by: 'fresh-before-merge', recheck: true });
  world.health = { ...world.health!, head: 'eee5555' };
  s.gh.gate(15, 'eee5555');
  s.gh.runs.find((r) => r.id === 15)!.status = 'in_progress';
  await s.run(6 * HOUR_MIN + 10, 6 * HOUR_MIN + 12);
  assert.equal(s.s('w3').status, 'blocked', 'the fresh run is minutes old');
  assert.equal(s.s('w3').blocked!.at, set, 'its place');
  assert.deepEqual(wokeW3(s), []);
  // A recheck that hangs is still looked at, 6 h after it started.
  await s.run(12 * HOUR_MIN, 12 * HOUR_MIN + 1);
  assert.equal(wokeW3(s).length, 1);
  assert.match(wokeW3(s)[0].note, /CI has not finished in 6 h/);
});

test('w10890: CI reads that fail do not clear a held-back wait, nor an armed one whose worker cannot run', async (t) => {
  const s = await awayHeld(t);
  s.restart(true);
  world.away = undefined;
  world.ciFails = true;
  await s.run(2, 60);
  assert.equal(s.s('w3').status, 'blocked', 'held back: its failed backstop reads say nothing');
  world.ciFails = false;
  world.away = 'm5 is offline';
  free(s);
  await s.run(61, 61);
  s.gh.runs.find((r) => r.id === 13)!.status = 'in_progress';
  await s.run(62, 63);
  world.ciFails = true;
  await s.run(64, 100);
  assert.equal(s.s('w3').status, 'blocked');
  assert.ok(!s.wakes.some((w) => w.sid === 's-w3'));
  world.ciFails = false;
  finish(s, 'success');
  await s.run(101, 104);
  assert.deepEqual(world.merged, ['Final-Factory/ffu#103']);
});

test('w10890: a red run of an armed wait still goes to its worker, whose computer is on hold', async (t) => {
  const s = await awayHeld(t);
  free(s);
  await s.run(2, 2);
  finish(s, 'failure');
  await s.run(3, 5);
  assert.deepEqual(world.merged, []);
  assert.deepEqual(s.wakes.map((w) => w.sid), ['s-w3']);
  assert.match(s.wakes[0].note, /failure/);
});

/** w3 cleared as on 2026-12-23: its wait gone, its worker's own blocked_on call in its transcript. */
async function clearedW3(t: Parameters<typeof setup>[0], input: Record<string, unknown> = {}) {
  const s = await awayHeld(t);
  await s.run(2, 2);
  s.store.append('s-w3', { kind: 'tool_use', toolUseId: 'b1', name: 'mcp__machine__blocked_on', input: { prs: ['ci:Final-Factory/ffu#103'], head: 'ccc3333', merge_on_green: 'DONE: w3', what: 'CI on ffu#103', ...input } });
  s.store.append('s-w3', { kind: 'tool_result', toolUseId: 'b1', isError: false, text: 'Recorded' });
  s.store.append('s-w3', { kind: 'result', ok: true, text: 'w3: still open: blocked on CI', costUsd: 0, turns: 1, durationMs: 1 });
  const w = s.store.work.get('w3')!;
  s.store.putWork({ ...w, status: 'active', blocked: undefined } as WorkItem);
  await s.run(3, 4);
  assert.equal(queueState(s)?.entries.length, 0);
  const a = s.agents as unknown as { prHealth: () => Promise<unknown>; mergeEvidenceProblem: () => Promise<undefined>; requeueCiWaits: (chat: unknown, ids: string[]) => Promise<string>; isTrunkMerge: (c: unknown, now: string, head: string) => Promise<boolean> };
  a.isTrunkMerge = async (_c, now, head) => now === 'merged103' && head === 'ccc3333';
  a.prHealth = async () => ({ state: 'open', head: 'ccc3333', headRef: 'w3-branch', headRepo: 'Final-Factory/ffu', ...world.health });
  a.mergeEvidenceProblem = async () => undefined;
  (s.o as unknown as { d: { mergeOnGreenPilot: () => boolean } }).d.mergeOnGreenPilot = () => true;
  (s.o as unknown as { mergeOwnerOf: () => unknown }).mergeOwnerOf = () => ({ request: 'w3', sandboxBranches: ['w3-branch'] });
  const chat = { info: { id: 'orch', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: LOTH } };
  return { ...s, requeue: (...ids: string[]) => a.requeueCiWaits(chat, ids), refused: () => a.requeueCiWaits({ info: { id: 's-w3', kind: 'worker' } }, ['w3']) };
}

test('w10890: ci_hold requeue sets a cleared wait again at its old place, merge on green, waking nobody', async (t) => {
  const s = await clearedW3(t);
  await assert.rejects(s.refused(), /only the dispatcher or an owner/);
  assert.match(await s.requeue('w3', 'w77'), /w3: Final-Factory\/ffu#103 at ccc3333 is back in the CI queue, merge on green\n- w77: left out: not in the ledger/);
  assert.match(await s.requeue('w3'), /left out: it is Blocked on .* already/);
  assert.equal(s.s('w3').blocked!.mergeOnGreen?.report, 'DONE: w3');
  await s.run(5, 6);
  assert.equal(queueState(s)?.entries[0]?.since, at(-20 * MIN), 'its old place');
  assert.deepEqual(wokeW3(s), []);
  free(s);
  await s.run(7, 7);
  assert.deepEqual(s.gh.reran, [13]);
});

test('w10890: ci_hold requeue takes a wait cleared just after its admission at the head the queue merged the trunk into', async (t) => {
  const s = await clearedW3(t);
  const q = queueState(s)!;
  s.store.putSettings({ ciQueue: { 'final-factory/ffu': { ...q, cancelled: [] } } });
  world.health = { head: 'pushed9' };
  assert.match(await s.requeue('w3'), /left out: .*its head is not the queue's merge/);
  assert.equal(s.s('w3').status, 'active');
  world.health = { head: 'merged103' };
  assert.match(await s.requeue('w3'), /ffu#103 at merged103 is back in the CI queue, merge on green/);
  const b = s.s('w3').blocked!;
  assert.equal(b.mergeOnGreen?.head, 'merged103');
  assert.ok(b.heldUntil && b.at < b.heldUntil, 'its old place, and 6 h from now');
});

test("w10890: ci_hold requeue: a system notice the worker answered with the same wait does not count, a person's message does", async (t) => {
  const s = await clearedW3(t);
  const said = (text: string) => s.store.append('s-w3', { kind: 'result', ok: true, text, costUsd: 0, turns: 1, durationMs: 1 });
  s.store.append('s-w3', { kind: 'user', text: '[ffu files shared with work in flight (w5197)] w9 just started', from: 'system' });
  assert.match(await s.requeue('w3'), /left out: its worker was sent a message/, 'not answered');
  said('Noted.\n\nw3: still open: blocked on CI on Final-Factory/ffu#1034');
  assert.match(await s.requeue('w3'), /left out: its worker was sent a message/, 'answered with another wait');
  said('Noted.\n\nw3: still open: blocked on CI on Final-Factory/ffu#103');
  const sessions = (s.agents as unknown as { sessions: { queued: () => unknown[] } }).sessions;
  const queued = sessions.queued;
  sessions.queued = () => [{ id: 's-w3', from: 'orchestrator', text: 'do not merge' }];
  assert.match(await s.requeue('w3'), /left out: a message to its worker s-w3 waits to be delivered/);
  sessions.queued = queued;
  assert.match(await s.requeue('w3'), /ffu#103 at ccc3333 is back in the CI queue, merge on green/);
  const s2 = await clearedW3(t);
  s2.store.append('s-w3', { kind: 'user', text: 'do not merge', from: 'human' });
  s2.store.append('s-w3', { kind: 'result', ok: true, text: 'w3: still open: blocked on CI on Final-Factory/ffu#103', costUsd: 0, turns: 1, durationMs: 1 });
  assert.match(await s2.requeue('w3'), /left out: its worker was sent a message/);
});

test('w10890: ci_hold requeue leaves out a worker that went on, a wait not merged on green, a conflict and a run the queue did not cancel', async (t) => {
  const s = await clearedW3(t);
  world.health = { conflict: { base: 'main' } };
  assert.match(await s.requeue('w3'), /left out: .*conflict/);
  world.health = { head: 'eeeeeeee' };
  assert.match(await s.requeue('w3'), /left out: .*head is eeeeeeee/);
  world.health = undefined;
  const q = queueState(s)!;
  s.store.putSettings({ ciQueue: { 'final-factory/ffu': { ...q, cancelled: [] } } });
  assert.match(await s.requeue('w3'), /left out: the CI queue holds no cancelled run/);
  s.store.append('s-w3', { kind: 'user', text: 'stop', from: 'human' });
  assert.match(await s.requeue('w3'), /left out: its worker was sent a message/);
  assert.equal(s.s('w3').status, 'active');
  const s2 = await clearedW3(t, { merge_on_green: undefined });
  assert.match(await s2.requeue('w3'), /left out: .*left no merge on green/);
});
