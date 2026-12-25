// w11371:
// Part A: while a mass merge hold is on, a CI run that FF Factory itself cancelled (including in-progress runs whose
//   async GitHub cancel stays in_progress across the immediately following CiQueueWatch.look, PRs pushed after the hold
//   began, waits set after the cancel, runs with empty pull_requests[], and runs whose jobs cannot be read / ranLong)
//   must never clear its request's CI wait or wake the worker. A cancel by a person or a real time limit (different run
//   or later run_attempt), or green/red/conflict with main, still wakes the worker.
// Part B: BlockerWatch must pace heldReads (and skip massMerged PRs) so a mass-merge hold with many held PRs cannot
//   starve CiQueueWatch/TrunkWatch for 10+ minutes per tick, and both BlockerWatch and CiQueueWatch must log slow ticks
//   and self-recover if a tick ever stalls silently.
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
const T0 = Date.parse('2026-12-25T06:50:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const FFU = 'Final-Factory/ffu';
const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' } as UserInfo];

const ok = (body: unknown) => ({ code: 0, stdout: typeof body === 'string' ? body : JSON.stringify(body), stderr: '' });

class AsyncCancelGh {
  runs: ActionsRun[] = [];
  runners: ActionsRunner[] = [{ name: 'b0', status: 'online', busy: true, labels: ['self-hosted', 'Linux', 'ffu'] }];
  heads = new Map<number, string>();
  cancelled: number[] = [];
  /** Runs whose cancel is async: cancelRun returns 202 but status stays in_progress until finishCancel(id). */
  asyncCancel = new Set<number>();

  run: Runner = async (_cmd, args) => {
    const url = args.find((a) => a.startsWith('repos/') || a.startsWith('orgs/')) ?? '';
    let m: RegExpExecArray | null;
    if ((m = /actions\/runs\/(\d+)\/cancel$/.exec(url))) {
      const id = Number(m[1]);
      const r = this.runs.find((x) => x.id === id);
      if (!r || r.status === 'completed') return { code: 1, stdout: '', stderr: 'HTTP 409' };
      this.cancelled.push(id);
      if (!this.asyncCancel.has(id)) Object.assign(r, { status: 'completed', conclusion: 'cancelled' });
      return ok({});
    }
    if ((m = /pulls\/(\d+)$/.exec(url))) {
      const n = Number(m[1]);
      const sha = this.heads.get(n) ?? '';
      if (args.includes('--jq')) return ok({ head: sha, state: 'open' });
      return ok({ state: 'open', head: { sha }, head_ref: `w-${n}`, title: `PR ${n}`, labels: [] });
    }
    if (/commits\/(main|master)$/.test(url)) return ok({ sha: 'trunk1000000' });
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
    if ((m = /actions\/workflows\/[^/]+\/runs/.exec(url))) return ok({ workflow_runs: this.runs });
    if ((m = /actions\/runs\?per_page=/.exec(url))) return ok({ workflow_runs: this.runs });
    if (/commits\/(main|master)/.test(url)) return ok({ sha: 'trunk1000000', commit: { committer: { date: at(0) } } });
    return { code: 1, stdout: '', stderr: `fake gh: no route for ${args.join(' ')}` };
  };

  finishCancel(id: number) {
    const r = this.runs.find((x) => x.id === id);
    if (r) Object.assign(r, { status: 'completed', conclusion: 'cancelled' });
  }
}

function makeEnv(t: { after: (fn: () => void | Promise<void>) => void }, t0 = T0, existingDir?: string) {
  const dir = existingDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11371-'));
  let now = t0;
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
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
    await new Promise((r) => setTimeout(r, 40));
    store.flush();
    if (!existingDir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const orch = agents.orchestrators;
  (orch as unknown as { now: () => Date }).now = () => new Date(now);
  const sent: { id: string; text: string }[] = [];
  (sessions as unknown as { send: (id: string, text: string) => void }).send = (id, text) => sent.push({ id, text });
  (orch as unknown as { wakeNow: (sid: string, note: string) => boolean }).wakeNow = (sid, note) => (sent.push({ id: sid, text: note }), true);

  const addWorker = (sid: string, workId: string, title: string, atMs = 0) => {
    const s = {
      id: sid,
      machineId: 'lothdesktop',
      sandbox: 'agent15',
      title: `${workId}: ${title}`,
      kind: 'worker',
      status: 'stopped',
      createdAt: at(atMs),
      lastActivityAt: at(atMs),
    } as unknown as SessionInfo;
    store.putSession(s);
    const w = {
      id: workId,
      title,
      brief: title,
      requestedBy: LOTH,
      requesters: [LOTH],
      status: 'active',
      createdAt: at(atMs),
      updatedAt: at(atMs),
      sessionIds: [sid],
      keys: [],
      log: [],
    } as unknown as WorkItem;
    store.putWork(w);
    return w;
  };

  const addMassMergeHold = (batchId = 'w11338', holdId = 'w11338.h1', atMs = 0) => {
    const w = addWorker('batch-sid', batchId, 'FFU mass merge batch 1', atMs);
    const hold: CiHold = {
      id: holdId,
      repo: FFU,
      kind: 'mass-merge',
      phase: 'merging',
      prs: [],
      at: at(atMs),
      by: 'lothsahn',
      why: 'FFU mass merge batch 1',
    };
    w.ciHolds = [hold];
    store.putWork(w);
    return hold;
  };

  return {
    dir,
    store,
    orch,
    sent,
    addWorker,
    addMassMergeHold,
    getNow: () => now,
    setNow: (ms: number) => {
      now = t0 + ms;
    },
    cleanup: () => {},
  };
}

test('Part A: async cancel of in-progress PR run during mass-merge hold never clears wait even with ranLong / unreadable jobs', async (t) => {
  const env = makeEnv(t);
  try {
    env.addMassMergeHold();
    const w = env.addWorker('sid-10298', 'w10298', 'repin rebuild', 32 * MIN);
    const head = 'aabbccdd10298';
    const ref = `${FFU}#3605`;
    w.status = 'blocked';
    w.blocked = {
      kind: 'ci',
      ref,
      head,
      what: `CI on ${ref}`,
      by: 'worker sid-10298',
      at: at(33 * MIN),
      mergeOnGreen: { head: 'w10298-repin-rebuild', headRef: 'w10298-repin-rebuild', report: 'DONE: w10298', session: 'sid-10298' },
    };
    env.store.putWork(w);

    const gh = new AsyncCancelGh();
    gh.heads.set(3605, head);
    gh.runs.push({
      id: 51746746657,
      event: 'pull_request',
      path: '.github/workflows/ci.yml',
      status: 'in_progress',
      run_attempt: 1,
      head_sha: head,
      created_at: at(32 * MIN),
      pull_requests: [{ number: 3605 }],
    });
    // Real GitHub behavior: cancel API returns 202, run stays in_progress for ~26s while tearing down.
    gh.asyncCancel.add(51746746657);

    const cfg = repoCi(FFU)!;
    const trunk = new TrunkWatch({ ledger: env.orch, gh: () => gh.run, now: env.getNow, repos: [cfg], log: () => {} });
    const queue = new CiQueueWatch({ ledger: env.orch, gh: () => gh.run, now: env.getNow, repos: [cfg], log: () => {}, floor: 0 });
    let ciResult: { done: boolean; cancelled?: true; ranLong?: true; cancelId?: string; head?: string; text: string } = {
      done: false,
      head,
      text: `1 of 1 workflow runs on ${ref} still running (ci)`,
    };
    const watch = new BlockerWatch({
      store: env.store,
      orchestrators: env.orch,
      trunkWatch: trunk,
      ciQueue: queue,
      now: env.getNow,
      prHealth: async () => ({ state: 'open', head }),
      ci: async () => ciResult,
    });

    // 07:27:45Z: TrunkWatch cancels the in-progress run; 2s later CiQueueWatch.tick() runs while run is STILL in_progress!
    env.setNow(37 * MIN + 45_000);
    await watch.tick();
    assert.deepEqual(gh.cancelled, [51746746657]);

    // 26s later, GitHub finishes cancelling it; jobs ran >= 5 min (or could not be read) -> ranLong: true.
    gh.finishCancel(51746746657);
    ciResult = {
      done: true,
      cancelled: true,
      ranLong: true,
      cancelId: 'runs:51746746657/1',
      head,
      text: `CI on ${ref} finished: 1 of 1 workflow runs cancelled, not failed (ci); CI on ${ref} may have hit its time limit (a job or check ran 5 min or more before the cancel, or its jobs or times could not be read)`,
    };

    env.setNow(40 * MIN);
    await watch.tick();

    const after = env.store.work.get('w10298')!;
    assert.equal(after.status, 'blocked', 'w10298 must stay blocked when FF Factory cancelled its in-progress run');
    assert.ok(after.blocked?.mergeOnGreen, 'mergeOnGreen must be preserved');
    assert.equal(env.sent.filter((m) => m.id === 'sid-10298').length, 0, 'worker must not be woken');
  } finally {
    env.cleanup();
  }
});

test('Part A: wait set AFTER hold cancelled a run whose pull_requests[] was empty still stays blocked', async (t) => {
  const env = makeEnv(t);
  try {
    env.addMassMergeHold();
    const head = 'bbccdd1055800';
    const ref = `${FFU}#3450`;
    const gh = new AsyncCancelGh();
    gh.heads.set(3450, head);
    gh.runs.push({
      id: 51746529258,
      event: 'pull_request',
      path: '.github/workflows/ci.yml',
      status: 'in_progress',
      run_attempt: 1,
      head_sha: head,
      created_at: at(30 * MIN),
      pull_requests: [], // GitHub sometimes omits pull_requests on workflow runs
    });
    gh.asyncCancel.add(51746529258);

    const cfg = repoCi(FFU)!;
    const trunk = new TrunkWatch({ ledger: env.orch, gh: () => gh.run, now: env.getNow, repos: [cfg], log: () => {} });
    const queue = new CiQueueWatch({ ledger: env.orch, gh: () => gh.run, now: env.getNow, repos: [cfg], log: () => {}, floor: 0 });
    const watch = new BlockerWatch({
      store: env.store,
      orchestrators: env.orch,
      trunkWatch: trunk,
      ciQueue: queue,
      now: env.getNow,
      prHealth: async () => ({ state: 'open', head }),
      ci: async () => ({
        done: true,
        cancelled: true,
        ranLong: true,
        cancelId: 'runs:51746529258/1',
        head,
        text: `CI on ${ref} finished: 1 of 1 workflow runs cancelled, not failed (ci); may have hit its time limit`,
      }),
    });

    // Hold cancels the run BEFORE the worker has even set blocked_on!
    env.setNow(35 * MIN);
    await watch.tick();
    assert.deepEqual(gh.cancelled, [51746529258]);

    // Cancel completes, THEN worker sets blocked_on (even without head!).
    gh.finishCancel(51746529258);
    const w = env.addWorker('sid-10558', 'w10558', 'barge offset export', 36 * MIN);
    w.status = 'blocked';
    w.blocked = { kind: 'ci', ref, what: `CI on ${ref}`, by: 'worker sid-10558', at: at(36 * MIN) };
    env.store.putWork(w);

    env.setNow(38 * MIN);
    await watch.tick();

    const after = env.store.work.get('w10558')!;
    assert.equal(after.status, 'blocked', 'wait set after hold-cancel with empty pull_requests[] must stay blocked');
    assert.equal(env.sent.filter((m) => m.id === 'sid-10558').length, 0);
  } finally {
    env.cleanup();
  }
});

test('Part A: person cancel (new attempt) or conflict with main still wakes worker during hold', async (t) => {
  const env = makeEnv(t);
  try {
    env.addMassMergeHold();
    const head1 = 'ccdd11111111';
    const ref1 = `${FFU}#3455`;
    const w1 = env.addWorker('sid-10724', 'w10724', 'placer bots first', 30 * MIN);
    w1.status = 'blocked';
    w1.blocked = { kind: 'ci', ref: ref1, head: head1, what: `CI on ${ref1}`, by: 'worker sid-10724', at: at(30 * MIN) };
    env.store.putWork(w1);

    const head2 = 'ddee22222222';
    const ref2 = `${FFU}#3463`;
    const w2 = env.addWorker('sid-10726', 'w10726', 'blueprint centre', 30 * MIN);
    w2.status = 'blocked';
    w2.blocked = { kind: 'ci', ref: ref2, head: head2, what: `CI on ${ref2}`, by: 'worker sid-10726', at: at(30 * MIN) };
    env.store.putWork(w2);

    // Record FF Factory's cancels of attempt 1 for both PRs.
    env.orch.recordCiCancel(FFU, { ref: ref1, head: head1, run: 51746381096, attempt: 1, since: at(30 * MIN), why: 'w11338.h1' });
    env.orch.recordCiCancel(FFU, { ref: ref2, head: head2, run: 51746274310, attempt: 1, since: at(30 * MIN), why: 'w11338.h1' });

    const gh = new AsyncCancelGh();
    const cfg = repoCi(FFU)!;
    const queue = new CiQueueWatch({ ledger: env.orch, gh: () => gh.run, now: env.getNow, repos: [cfg], log: () => {}, floor: 0 });
    const watch = new BlockerWatch({
      store: env.store,
      orchestrators: env.orch,
      ciQueue: queue,
      now: env.getNow,
      prHealth: async (r) =>
        r === ref2 ? { state: 'open', head: head2, conflict: { base: 'main' } } : { state: 'open', head: head1 },
      ci: async (r) =>
        r === ref1
          ? {
              done: true,
              cancelled: true,
              ranLong: true,
              cancelId: 'runs:51746381096/2', // attempt 2: re-run cancelled by person or real time limit!
              head: head1,
              text: `CI on ${ref1} finished: 1 of 1 workflow runs cancelled, not failed (ci); may have hit its time limit`,
            }
          : {
              done: true,
              cancelled: true,
              ranLong: true,
              cancelId: 'runs:51746274310/1',
              head: head2,
              text: `CI on ${ref2} finished: 1 of 1 workflow runs cancelled, not failed (ci)`,
            },
    });

    env.setNow(35 * MIN);
    await watch.tick();
    // Second tick (1 min later) reads the second held-back PR's backstop check (heldReadsLeft = ceil(2/15) = 1 per tick).
    env.setNow(36 * MIN);
    await watch.tick();

    assert.equal(env.store.work.get('w10724')!.status, 'active', 'attempt 2 cancel by person/time-limit must wake worker');
    assert.equal(env.store.work.get('w10726')!.status, 'active', 'conflict with main must wake worker even when cancelled by hold');
  } finally {
    env.cleanup();
  }
});

test('Part B: BlockerWatch paces heldReads and skips massMerged PRs so one tick never stalls for minutes', async (t) => {
  const env = makeEnv(t);
  try {
    env.addMassMergeHold();
    for (let i = 0; i < 30; i++) {
      const id = `w200${i}`;
      const pr = 4000 + i;
      const w = env.addWorker(`sid-${id}`, id, `held pr ${pr}`, 0);
      w.status = 'blocked';
      w.blocked = { kind: 'pr', ref: `${FFU}#9999`, what: 'mass merge hold', by: 'worker sid-' + id, at: at(0), ciHold: 'w11338.h1' };
      w.ciHeld = {
        hold: 'w11338.h1',
        at: at(0),
        gates: [
          {
            kind: 'ci',
            ref: `${FFU}#${pr}`,
            head: `head${pr}0000`,
            what: `CI on ${FFU}#${pr}`,
            by: `worker sid-${id}`,
            at: at(0),
            ...(i < 10 ? { massMerged: true } : {}),
          },
        ],
      };
      env.store.putWork(w);
    }

    const readRefs: string[] = [];
    const watch = new BlockerWatch({
      store: env.store,
      orchestrators: env.orch,
      now: env.getNow,
      pr: async () => ({ state: 'open', text: 'PR #9999 is open' }),
      prHealth: async (ref) => {
        readRefs.push(ref);
        return { state: 'open', head: `head${ref.split('#')[1]}0000` };
      },
      ci: async (ref) => ({ done: true, cancelled: true, head: `head${ref.split('#')[1]}0000`, text: `CI on ${ref} cancelled` }),
    });

    env.setNow(5 * MIN);
    await watch.tick();

    // No massMerged PR (#4000..#4009) should be polled on GitHub.
    for (let i = 0; i < 10; i++) {
      assert.ok(!readRefs.includes(`${FFU}#${4000 + i}`), `massMerged PR #${4000 + i} must not be polled`);
    }
    // Remaining 20 held PRs must be paced (fewer than all 20 in one tick).
    assert.ok(readRefs.length < 20, `expected heldReads to be paced (< 20), got ${readRefs.length}`);
    assert.ok(readRefs.length >= 1, `expected at least 1 heldRead per tick, got ${readRefs.length}`);
  } finally {
    env.cleanup();
  }
});

test('Part B: CiQueueWatch logs and self-recovers if a look stalls silently past stuck timeout', async (t) => {
  const env = makeEnv(t);
  try {
    const logs: string[] = [];
    const cfg = repoCi(FFU)!;
    let call = 0;
    const gh: Runner = async (_cmd, args) => {
      call++;
      if (call === 1) {
        // Simulate a hung GitHub call that never resolves.
        return await new Promise(() => {});
      }
      const url = args.find((a) => a.startsWith('repos/')) ?? '';
      if (/actions\/runs\?status=/.test(url)) return ok({ workflow_runs: [] });
      return ok({});
    };
    const queue = new CiQueueWatch({
      ledger: env.orch,
      gh: () => gh,
      now: env.getNow,
      repos: [cfg],
      log: (l) => logs.push(l),
    });

    // Start hung tick at t=0 (do not await — it hangs forever).
    env.setNow(0);
    void queue.tick();
    await new Promise((r) => setImmediate(r));

    // At t=6 min (past stuck timeout), next tick() must log recovery and succeed!
    env.setNow(6 * MIN);
    await queue.tick();

    assert.ok(logs.some((l) => /stuck|recover/i.test(l)), `expected recovery log, got: ${logs.join(' | ')}`);
    const state = env.orch.getCiQueue(FFU);
    assert.equal(state?.lookedAt, at(6 * MIN), 'recovered tick must update lookedAt');
  } finally {
    env.cleanup();
  }
});

test('Part A (restart): portal restart in the middle of a mass-merge hold never re-wakes held cancelled runs, persisted ranLongSeen, or hold-cancelled runs', async (t) => {
  // Process 1: set up mass-merge hold w11338.h1 and 3 requests:
  // 1) w10558 (ffu#3450): legacy held request already in w.ciHeld with heldCancelled: true and NO entry in s.cancelled
  //    (exact state of ~170 runs cancelled before cd3a6e8).
  // 2) w10601 (ffu#3601): run cancelled by TrunkWatch during the hold (recorded in persisted ciQueue.cancelled).
  // 3) w10602 (ffu#3602): ranLong cancel wakes worker once BEFORE restart; worker re-blocks AFTER restart.
  const env1 = makeEnv(t, T0);
  env1.addMassMergeHold();

  const refLegacy = `${FFU}#3450`;
  const headLegacy = 'deadbeef3450';
  const wLegacy = env1.addWorker('sid-10558', 'w10558', 'Cargo Barge range', 30 * MIN);
  wLegacy.status = 'blocked';
  wLegacy.blocked = { kind: 'pr', ref: refLegacy, what: 'PR CI on Final-Factory/ffu is held', at: at(35 * MIN), by: 'worker sid-10558', ciHold: 'w11338.h1' };
  wLegacy.ciHeld = {
    hold: 'w11338.h1',
    at: at(35 * MIN),
    gates: [{ kind: 'ci', ref: refLegacy, head: headLegacy, what: `CI on ${refLegacy}`, by: 'worker sid-10558', at: at(34 * MIN), heldCancelled: true }],
  };
  env1.store.putWork(wLegacy);

  const refNew = `${FFU}#3601`;
  const headNew = 'deadbeef3601';
  const wNew = env1.addWorker('sid-10601', 'w10601', 'New hold cancel before restart', 30 * MIN);
  wNew.status = 'blocked';
  wNew.blocked = { kind: 'ci', ref: refNew, head: headNew, what: `CI on ${refNew}`, by: 'worker sid-10601', at: at(31 * MIN) };
  env1.store.putWork(wNew);

  const refReblock = `${FFU}#3602`;
  const headReblock = 'deadbeef3602';
  const wReblock = env1.addWorker('sid-10602', 'w10602', 'Woken once before restart', 30 * MIN);
  wReblock.status = 'blocked';
  wReblock.blocked = { kind: 'ci', ref: refReblock, head: headReblock, what: `CI on ${refReblock}`, by: 'worker sid-10602', at: at(31 * MIN) };
  env1.store.putWork(wReblock);

  const gh = new AsyncCancelGh();
  gh.heads.set(3450, headLegacy);
  gh.heads.set(3601, headNew);
  gh.heads.set(3602, headReblock);
  gh.runs.push({
    id: 51746529601,
    event: 'pull_request',
    path: '.github/workflows/ci.yml',
    status: 'in_progress',
    run_attempt: 1,
    head_sha: headNew,
    created_at: at(31 * MIN),
    pull_requests: [{ number: 3601 }],
  });

  const cfg = repoCi(FFU)!;
  const trunk1 = new TrunkWatch({ ledger: env1.orch, gh: () => gh.run, now: env1.getNow, repos: [cfg], log: () => {} });
  const queue1 = new CiQueueWatch({ ledger: env1.orch, gh: () => gh.run, now: env1.getNow, repos: [cfg], log: () => {}, floor: 0 });
  let legacyAttempt = 1;
  const ciMap = async (ref: string) => {
    if (ref === refLegacy) {
      return {
        done: true,
        cancelled: true as const,
        ranLong: true as const,
        cancelId: `runs:51746529258/${legacyAttempt}`,
        head: headLegacy,
        text: `CI on ${refLegacy} finished: 1 of 1 workflow runs cancelled, not failed (ci); may have hit its time limit`,
      };
    }
    if (ref === refNew) {
      return {
        done: true,
        cancelled: true as const,
        ranLong: true as const,
        cancelId: 'runs:51746529601/1',
        head: headNew,
        text: `CI on ${refNew} finished: 1 of 1 workflow runs cancelled, not failed (ci); may have hit its time limit`,
      };
    }
    return {
      done: true,
      cancelled: true as const,
      ranLong: true as const,
      cancelId: 'runs:51746529602/1',
      head: headReblock,
      text: `CI on ${refReblock} finished: 1 of 1 workflow runs cancelled, not failed (ci); may have hit its time limit`,
    };
  };
  const watch1 = new BlockerWatch({
    store: env1.store,
    orchestrators: env1.orch,
    trunkWatch: trunk1,
    ciQueue: queue1,
    now: env1.getNow,
    pr: async (ref) => ({ state: 'open', text: `${ref} is open` }),
    prHealth: async (ref) => ({ state: 'open', head: ref === refLegacy ? headLegacy : ref === refNew ? headNew : headReblock }),
    ci: ciMap,
  });

  // Before restart: TrunkWatch cancels 51746529601; w10602 wakes once on its ranLong cancel.
  env1.setNow(38 * MIN);
  await watch1.tick();
  assert.deepEqual(gh.cancelled, [51746529601]);
  assert.equal(env1.store.work.get('w10602')!.status, 'active', 'w10602 wakes once before restart');
  // Re-stamp w10558 as held on disk right before restart (the exact pre-deploy state of ~170 requests in work.json).
  env1.store.putWork(wLegacy);
  // Flush process 1 state to disk to simulate a portal restart.
  env1.store.flush();

  // Process 2: fresh Store + Agents + BlockerWatch + CiQueueWatch + TrunkWatch loaded from the same dataDir.
  const env2 = makeEnv(t, T0, env1.dir);
  const trunk2 = new TrunkWatch({ ledger: env2.orch, gh: () => gh.run, now: env2.getNow, repos: [cfg], log: () => {} });
  const queue2 = new CiQueueWatch({ ledger: env2.orch, gh: () => gh.run, now: env2.getNow, repos: [cfg], log: () => {}, floor: 0 });
  const watch2 = new BlockerWatch({
    store: env2.store,
    orchestrators: env2.orch,
    trunkWatch: trunk2,
    ciQueue: queue2,
    now: env2.getNow,
    pr: async (ref) => ({ state: 'open', text: `${ref} is open` }),
    prHealth: async (ref) => ({ state: 'open', head: ref === refLegacy ? headLegacy : ref === refNew ? headNew : headReblock }),
    ci: ciMap,
  });

  // After restart, w10602's worker re-blocks on the same head/cancelId.
  const wReblock2 = env2.store.work.get('w10602')!;
  wReblock2.status = 'blocked';
  wReblock2.blocked = { kind: 'ci', ref: refReblock, head: headReblock, what: `CI on ${refReblock}`, by: 'worker sid-10602', at: at(40 * MIN) };
  env2.store.putWork(wReblock2);

  env2.setNow(42 * MIN);
  await watch2.tick();

  assert.equal(env2.store.work.get('w10558')!.status, 'blocked', 'legacy held w10558 must NOT wake after restart');
  assert.equal(env2.store.work.get('w10558')!.ciHeld?.hold, 'w11338.h1', 'legacy held w10558 stays in w.ciHeld');
  assert.equal(env2.store.work.get('w10601')!.status, 'blocked', 'hold-cancelled w10601 must NOT wake after restart');
  assert.equal(env2.store.work.get('w10602')!.status, 'blocked', 're-blocked w10602 must NOT wake a second time after restart');
  assert.equal(env2.store.work.get('w10602')!.ciHeld?.hold, 'w11338.h1', 're-blocked w10602 is caught by hold after restart');
  assert.equal(env2.sent.length, 0, `no worker should be woken after restart, got: ${JSON.stringify(env2.sent)}`);

  // If a genuine new re-run (attempt 2) on w10558 later hangs (ranLong), it MUST still wake its worker.
  legacyAttempt = 2;
  env2.setNow(65 * MIN);
  await watch2.tick();
  assert.equal(env2.store.work.get('w10558')!.status, 'active', 'a genuine new ranLong attempt on w10558 must still wake its worker');
});
