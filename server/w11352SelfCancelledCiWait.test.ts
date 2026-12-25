// w11352: a CI wait whose only finished run was cancelled by FF Factory (trunk hold or CI queue, including after a PR
// moves to another grouped request) must stay open, keep merge_on_green and its queue place, and not wake its worker;
// the queue starts a fresh run in the normal order. A cancel by a person or a time limit must still go to the worker.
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

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11352-'));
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
  let now = T0;
  const o = agents.orchestrators;
  (o as unknown as { now: () => Date }).now = () => new Date(now);
  (sessions as unknown as { send: () => void }).send = () => {};
  const gh = new FakeGh();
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
    setNow: (ms: number) => { now = T0 + ms; },
    getNow: () => now,
  };
}

test('w11352 A: run cancelled by trunk-red hold stays open during hold (even ranLong) and after hold ends, keeps merge_on_green and queue place, and queue admits on fixed trunk', async (t) => {
  const s = await setup(t);
  s.gh.pool(0, 4);
  // PR #3503 has an in-progress gate run that already ran >= 5 min (ranLong = true) and has merge_on_green + kept report.
  const head = 'aaa3503000';
  s.gh.gate(5003, 3503, head, 'in_progress', at(2 * MIN));
  s.gh.behind.set(head, 1);
  s.addWork('w10768', 3503, head, { atMs: 1 * MIN, mergeOnGreen: true, report: 'DONE: w10768' });
  s.ranLongPrs.add(3503);

  // Set an active trunk-red hold (ffu-trunk-5) and let TrunkWatch cancel PR #3503's in-progress run.
  const hold: CiHold = {
    id: 'ffu-trunk-5',
    repo: FFU,
    prs: [],
    by: 'FF Factory',
    why: 'main has a broken test',
    at: at(3 * MIN),
    kind: 'trunk-red',
    trunk: {
      kind: 'test',
      test: 'ffu-client/ui_drive::guardian',
      key: 'test:ffu-client/ui_drive::guardian',
      file: 'crates/ffu-client/tests/it/ui_drive.rs',
      since: at(1 * MIN),
      error: 'failed',
      bases: ['trunk000'],
      runs: [4999],
      branches: ['other'],
      probe: { run: 9999, pr: 9999, at: at(3 * MIN) },
    },
  };
  s.o.putRepoCiHold(hold);
  s.setNow(4 * MIN);
  await (s.trunkWatch as unknown as { cancel: (gh: Runner, c: ReturnType<typeof repoCi>, holds: CiHold[]) => Promise<void> }).cancel(s.gh.run, s.c, [hold]);
  assert.deepEqual(s.gh.cancelled, [5003], 'trunk hold cancelled run 5003');

  // 1. DURING the trunk hold: BlockerWatch runs (even with ranLong=true).
  // Wait must stay open, keep merge_on_green and keptMergeReport, and NOT wake its worker.
  s.setNow(5 * MIN);
  await s.watch.tick();
  const during = s.store.work.get('w10768')!;
  assert.equal(during.status, 'blocked', 'w10768 stays blocked during trunk hold');
  assert.equal(during.blocked?.kind, 'ci', 'w10768 keeps its CI gate during trunk hold');
  assert.equal(during.blocked?.mergeOnGreen?.head, head, 'w10768 keeps merge_on_green during trunk hold');
  assert.equal(during.keptMergeReport?.report, 'DONE: w10768', 'w10768 keeps its merge report during trunk hold');
  assert.equal(s.wakes.length, 0, 'worker is not woken during trunk hold');
  assert.deepEqual(s.gh.updated, [], 'queue does not admit while trunk hold is active');

  // 2. AFTER the trunk hold ends: clear ffu-trunk-5, but no runner is free yet (the head's only finished run is still cancelled).
  s.setNow(28 * MIN);
  s.o.clearCiHold(hold, 'main changed ui_drive.rs: the fix is already on main');
  s.setNow(30 * MIN);
  await s.watch.tick();
  const afterHold = s.store.work.get('w10768')!;
  assert.equal(afterHold.status, 'blocked', 'w10768 stays blocked after trunk hold ends');
  assert.equal(afterHold.blocked?.mergeOnGreen?.head, head, 'w10768 keeps merge_on_green after trunk hold ends');
  assert.equal(afterHold.keptMergeReport?.report, 'DONE: w10768', 'w10768 keeps its merge report after trunk hold ends');
  assert.equal(s.wakes.length, 0, 'worker is not woken after trunk hold ends');

  // 3. Once a runner frees up after the hold ends, the queue admits PR #3503 in normal order (merges fixed trunk, moves head).
  s.gh.pool(1, 3);
  s.setNow(32 * MIN);
  await s.ciQueue.look(s.c);
  assert.deepEqual(s.gh.updated, [3503], 'queue admits PR #3503 via update-branch on fixed trunk');
  const admitted = s.store.work.get('w10768')!;
  assert.equal(admitted.status, 'blocked', 'w10768 remains blocked on new merged head');
  assert.equal(admitted.blocked?.head, 'merged3503000000', 'CI gate moved to merged head');
  assert.equal(admitted.blocked?.mergeOnGreen?.head, 'merged3503000000', 'merge_on_green moved to merged head');
  assert.equal(admitted.keptMergeReport?.report, 'DONE: w10768', 'keptMergeReport preserved');
  assert.equal(s.wakes.length, 0, 'worker never woken');
});

test('w11352 A2: non-ranLong run cancelled by trunk-red hold right before hold clears stays open after hold ends (like #3427)', async (t) => {
  const s = await setup(t);
  s.gh.pool(0, 4);
  const head = 'aaa3427000';
  s.gh.gate(5427, 3427, head, 'queued', at(2 * MIN));
  s.addWork('w11028', 3427, head, { atMs: 1 * MIN, mergeOnGreen: true, report: 'DONE: w11028' });

  const hold: CiHold = {
    id: 'ffu-trunk-5',
    repo: FFU,
    prs: [],
    by: 'FF Factory',
    why: 'main has a broken test',
    at: at(3 * MIN),
    kind: 'trunk-red',
    trunk: {
      kind: 'test',
      test: 'ffu-client/ui_drive::guardian',
      key: 'test:ffu-client/ui_drive::guardian',
      file: 'crates/ffu-client/tests/it/ui_drive.rs',
      since: at(1 * MIN),
      error: 'failed',
      bases: ['trunk000'],
      runs: [4999],
      branches: ['other'],
      probe: { run: 9999, pr: 9999, at: at(3 * MIN) },
    },
  };
  s.o.putRepoCiHold(hold);
  s.setNow(4 * MIN);
  await (s.trunkWatch as unknown as { cancel: (gh: Runner, c: ReturnType<typeof repoCi>, holds: CiHold[]) => Promise<void> }).cancel(s.gh.run, s.c, [hold]);
  assert.deepEqual(s.gh.cancelled, [5427]);

  // Hold clears before BlockerWatch ever sees the cancelled run.
  s.setNow(5 * MIN);
  s.o.clearCiHold(hold, 'fixed on main');

  // Now BlockerWatch runs after the hold ended: the head's only finished run is still 5427 (cancelled).
  s.setNow(6 * MIN);
  await s.watch.tick();
  const w = s.store.work.get('w11028')!;
  assert.equal(w.status, 'blocked', 'w11028 stays blocked after trunk hold ends');
  assert.equal(w.blocked?.mergeOnGreen?.head, head, 'w11028 keeps merge_on_green');
  assert.equal(w.keptMergeReport?.report, 'DONE: w11028', 'w11028 keeps its merge report');
  assert.equal(s.wakes.length, 0, 'worker is not woken');
});

test('w11352 B: run cancelled by CI queue before PR moves to another grouped request (even without head on the new wait) stays open and keeps its original queue place', async (t) => {
  const s = await setup(t);
  s.gh.pool(0, 4);
  const head = 'bbb3562000';
  // Two older PRs fill the buffer+1 so #3562 is held back by the CI queue under w10972.
  s.gh.gate(5001, 3560, 'aaa3560000', 'queued', at(0));
  s.gh.gate(5002, 3561, 'aaa3561000', 'queued', at(1 * MIN));
  s.gh.gate(5062, 3562, head, 'queued', at(2 * MIN));
  s.addWork('w10900', 3560, 'aaa3560000', { atMs: 0 });
  s.addWork('w10901', 3561, 'aaa3561000', { atMs: 1 * MIN });
  s.addWork('w10972', 3562, head, { atMs: 2 * MIN });

  s.setNow(3 * MIN);
  await s.ciQueue.look(s.c);
  assert.deepEqual(s.gh.cancelled, [5062], 'queue held back PR #3562 under w10972');

  // Worker moves to another computer: w10972 is unblocked, so queue drops its entry (while remembering s.cancelled).
  s.o.unblock('w10972', 'moved to beast');
  s.wakes.length = 0;
  s.setNow(10 * MIN);
  await s.ciQueue.look(s.c);
  assert.equal(s.o.getCiQueue(FFU)?.entries.some((e) => e.ref === `${FFU}#3562`), false, 'entry dropped when w10972 unblocked');

  // Grouped sibling request w10951 blocks on #3562 WITHOUT head (and before ciQueue's next look).
  s.addWork('w10951', 3562, undefined, { atMs: 12 * MIN });

  // BlockerWatch reads #3562 before ciQueue.look runs (passing undefined as gate head, with r.head = head).
  // Calling watch.tick with ciQueue.tick skipped simulates BlockerWatch judging w10951 before ciQueue's next look.
  s.setNow(12 * MIN + 10_000);
  await s.watch.tick();
  const moved = s.store.work.get('w10951')!;
  assert.equal(moved.status, 'blocked', 'w10951 stays blocked instead of clearing as cancelled, not failed');
  assert.equal(s.wakes.length, 0, 'w10951 worker is not woken');

  // Next ciQueue.look restores #3562 into s.entries with its ORIGINAL since (at(2 * MIN), not at(12 * MIN)).
  s.setNow(14 * MIN);
  await s.ciQueue.look(s.c);
  const restored = s.o.getCiQueue(FFU)?.entries.find((e) => e.ref === `${FFU}#3562`);
  assert.ok(restored, 'PR #3562 is back in s.entries even without head on w10951');
  assert.equal(restored!.since, at(2 * MIN), 'PR #3562 keeps its original queue place from w10972');
});

test('w11352 controls: cancel by a person, time limit, or a different run on the same head still wakes the worker', async (t) => {
  const s = await setup(t);
  s.gh.pool(0, 4);

  // 1. Person cancel (never cancelled by FF Factory) -> wakes worker.
  const head1 = 'ccc4001000';
  s.gh.gate(6001, 4001, head1, 'completed', at(0));
  s.gh.runs.find((r) => r.id === 6001)!.conclusion = 'cancelled';
  s.addWork('w4001', 4001, head1, { atMs: 0 });

  // 2. Time-limit cancel (ranLong, never cancelled by FF Factory) -> wakes worker.
  const head2 = 'ccc4002000';
  s.gh.gate(6002, 4002, head2, 'completed', at(0));
  s.gh.runs.find((r) => r.id === 6002)!.conclusion = 'cancelled';
  s.ranLongPrs.add(4002);
  s.addWork('w4002', 4002, head2, { atMs: 0 });

  // 3. Different run on the same head: FF Factory cancelled run 6003, but a newer run 6099 on head3 was cancelled by a person -> wakes worker.
  // Keep 2 other queued PRs ahead so ciQueue does not admit #4003 during this tick.
  s.gh.gate(6010, 4010, 'ccc4010000', 'queued', at(-2 * MIN));
  s.gh.gate(6011, 4011, 'ccc4011000', 'queued', at(-1 * MIN));
  s.addWork('w4010', 4010, 'ccc4010000', { atMs: -2 * MIN });
  s.addWork('w4011', 4011, 'ccc4011000', { atMs: -1 * MIN });
  const head3 = 'ccc4003000';
  s.gh.gate(6003, 4003, head3, 'completed', at(0));
  s.gh.runs.find((r) => r.id === 6003)!.conclusion = 'cancelled';
  s.gh.gate(6099, 4003, head3, 'completed', at(5 * MIN));
  s.gh.runs.find((r) => r.id === 6099)!.conclusion = 'cancelled';
  s.o.putCiQueue(FFU, {
    entries: [],
    cancelled: [{ ref: `${FFU}#4003`, head: head3, run: 6003, since: at(0), at: at(1 * MIN) }],
  });
  assert.equal(
    s.ciQueue.hold(`${FFU}#4003`, head3, { done: true, cancelled: true, cancelId: 'runs:6099/1', head: head3 }),
    undefined,
    'ciQueue.hold does not suppress a different cancelled run on the same head',
  );
  s.addWork('w4003', 4003, head3, { atMs: 0 });

  s.setNow(10 * MIN);
  await s.watch.tick();

  assert.equal(s.store.work.get('w4001')!.status, 'active', 'person cancel wakes worker');
  assert.equal(s.store.work.get('w4002')!.status, 'active', 'time-limit cancel wakes worker');
  assert.equal(s.store.work.get('w4003')!.status, 'active', 'different run cancelled by person on same head wakes worker');
  assert.equal(s.wakes.length, 3, 'all 3 non-FF-Factory cancels woke their workers');
});
