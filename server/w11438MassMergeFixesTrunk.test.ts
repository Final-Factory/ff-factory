// w11438: CI hold & CI queue tests for `[fixes-trunk]` repairs during a mass merge hold:
// (a) a repair PR opened during a mass merge hold passes through before it is linked in the ledger,
// (b) a repair PR linked or recognised only after its CI run was cancelled is restarted automatically (hold or no hold),
// (c) an ordinary PR — even one that puts `[fixes-trunk]` in its title or label — stays held and cancelled.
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
import { TrunkWatch } from './trunkWatch.ts';
import { CiQueueWatch } from './ciQueueWatch.ts';
import { queuePlan, type QueueCand } from './ciQueue.ts';
import { hasFixMark, prMatchesFixRequest } from './trunkHold.ts';
import { repoCi, type ActionsRun, type ActionsRunner } from './repoCi.ts';
import type { Runner } from './githubTokens.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-12-25T14:30:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const FFU = 'Final-Factory/ffu';
const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' } as UserInfo];

interface FakePr {
  title: string;
  body?: string;
  labels?: string[];
  files?: string[];
  head: string;
  branch: string;
  behind?: number;
}

class FakeGitHub {
  runs: ActionsRun[] = [];
  prs = new Map<number, FakePr>();
  runners: ActionsRunner[] = [{ name: 'ffu-1', status: 'online', busy: false, labels: ['self-hosted', 'ffu'] }];
  tip = 'cc7e7a7e053400bac1c0cd8d42019fccd72de531';
  cancelled: number[] = [];
  reran: number[] = [];
  updatedBranches: number[] = [];
  prViews: number[] = [];

  gh: Runner = async (_cmd, args) => {
    const ok = (o: unknown) => ({ code: 0, stdout: JSON.stringify(o), stderr: '' });
    const a = args.filter((x) => !['api', '-X', 'GET', '--allow-escape-sequences'].includes(x));
    if (args[0] === 'pr' && args[1] === 'view') {
      const n = Number(args[2]);
      this.prViews.push(n);
      const p = this.prs.get(n);
      if (!p) return { code: 1, stdout: '', stderr: `no PR ${n}` };
      return ok({
        files: (p.files ?? ['crates/ffu-sim/src/lib.rs']).map((f) => ({ path: f })),
        labels: (p.labels ?? []).map((name) => ({ name })),
        title: p.title,
        body: p.body ?? '',
        headRefOid: p.head,
        headRefName: p.branch,
      });
    }
    const method = a[0] === 'POST' || a[0] === 'PUT' ? a[0] : 'GET';
    const url = method === 'GET' ? a[0] : a[1];
    let m: RegExpExecArray | null;
    if (method === 'POST' && (m = /actions\/runs\/(\d+)\/cancel$/.exec(url))) {
      const r = this.runs.find((x) => x.id === Number(m![1]));
      if (!r || r.status === 'completed') return { code: 1, stdout: '', stderr: 'HTTP 409' };
      r.status = 'completed';
      r.conclusion = 'cancelled';
      this.cancelled.push(r.id);
      return ok({});
    }
    if (method === 'POST' && (m = /actions\/runs\/(\d+)\/rerun$/.exec(url))) {
      const id = Number(m[1]);
      const r = this.runs.find((x) => x.id === id);
      if (r) {
        r.status = 'queued';
        r.conclusion = null;
        r.run_attempt = (r.run_attempt ?? 1) + 1;
      }
      this.reran.push(id);
      return ok({});
    }
    if (method === 'PUT' && (m = /pulls\/(\d+)\/update-branch$/.exec(url))) {
      const n = Number(m[1]);
      this.updatedBranches.push(n);
      const p = this.prs.get(n);
      if (p) {
        p.head = `${p.head.slice(0, 6)}merged`;
        p.behind = 0;
        this.runs.push({
          id: 90000 + this.updatedBranches.length,
          event: 'pull_request',
          path: '.github/workflows/ci.yml',
          status: 'queued',
          conclusion: null,
          head_branch: p.branch,
          head_sha: p.head,
          created_at: at(10 * MIN),
          pull_requests: [{ number: n }],
        });
      }
      return ok({});
    }
    if ((m = /actions\/runs\/(\d+)$/.exec(url))) {
      const r = this.runs.find((x) => x.id === Number(m![1]));
      return r ? ok(r) : { code: 1, stdout: '', stderr: 'not found' };
    }
    if ((m = /actions\/runs\?status=(\w+)/.exec(url))) {
      return ok({ workflow_runs: this.runs.filter((r) => r.status === m![1]) });
    }
    if ((m = /actions\/workflows\/([^/]+)\/runs/.exec(url))) {
      return ok({ workflow_runs: this.runs.filter((r) => r.path?.endsWith(`/${m![1]}`)) });
    }
    if ((m = /actions\/runs\/(\d+)\/jobs/.exec(url))) {
      return ok({ jobs: [{ id: Number(m[1]) * 10, name: 'gate', status: 'queued', labels: ['self-hosted', 'ffu'] }] });
    }
    if ((m = /pulls\/(\d+)$/.exec(url))) {
      const p = this.prs.get(Number(m[1]));
      return p ? ok({ head: { sha: p.head, ref: p.branch }, state: 'open' }) : { code: 1, stdout: '', stderr: 'not found' };
    }
    if ((m = /compare\/main\.\.\.([^?]+)$/.exec(url))) {
      const sha = m[1];
      const p = [...this.prs.values()].find((x) => x.head === sha);
      return ok({ behind_by: p?.behind ?? 0 });
    }
    if (/commits\/main$/.test(url)) return ok({ sha: this.tip });
    if (/actions\/runner-groups/.test(url)) return ok({ runner_groups: [] });
    return { code: 1, stdout: '', stderr: `fake gh: no route for ${args.join(' ')}` };
  };

  addPrRun(id: number, pr: number, p: FakePr, over: Partial<ActionsRun> = {}) {
    this.prs.set(pr, p);
    this.runs.push({
      id,
      event: 'pull_request',
      path: '.github/workflows/ci.yml',
      status: 'queued',
      conclusion: null,
      head_branch: p.branch,
      head_sha: p.head,
      created_at: at(MIN),
      run_attempt: 1,
      pull_requests: [{ number: pr }],
      ...over,
    });
  }
}

function setup(t: { after: (fn: () => void | Promise<void>) => void }, floor = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11438-'));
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
  (o as unknown as { wakeNow: () => boolean }).wakeNow = () => true;

  const item = (id: string, more: Partial<WorkItem> = {}) =>
    ({
      id,
      title: `Request ${id}`,
      brief: 'Do it.',
      priority: 'normal',
      keys: [],
      requestedBy: LOTH,
      requesters: [LOTH],
      humanAsked: true,
      status: 'active',
      createdAt: at(-60 * MIN),
      updatedAt: at(-5 * MIN),
      sessionIds: [],
      overlaps: [],
      asks: 0,
      log: [],
      repo: FFU,
      ...more,
    }) as WorkItem;

  const addWorker = (sid: string) => {
    store.putSession({
      id: sid,
      kind: 'worker',
      title: `worker ${sid}`,
      status: 'stopped',
      permissionMode: 'default',
      createdAt: at(-60 * MIN),
      lastActivityAt: at(-5 * MIN),
      turns: 3,
      costUsd: 0,
      pendingPermissions: [],
      machineId: 'm3',
    } as unknown as SessionInfo);
  };

  const gh = new FakeGitHub();
  const c = repoCi(FFU)!;
  const trunkWatch = new TrunkWatch({ ledger: o, gh: () => gh.gh, now: () => now, repos: [c], log: () => {} });
  const queueWatch = new CiQueueWatch({
    ledger: o,
    gh: () => gh.gh,
    now: () => now,
    repos: [c],
    log: () => {},
    runners: async () => gh.runners,
    floor,
    conflictsMode: () => 'off',
    onceGreenFirst: () => 'off',
  });
  const handle = { info: { id: 'orch-lothsahn', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: LOTH }, turnFrom: 'human', lastFrom: 'human', turnRelayed: false } as unknown as SessionHandle;

  const startMassMerge = () => {
    store.putWork(item('w11338', { title: 'FFU: mass merge batch 2' }));
    o.ciHold(handle, { repo: FFU, request: 'w11338', why: 'mass merge batch 2', mode: 'mass-merge' });
    return store.work.get('w11338')!.ciHolds![0];
  };

  return { store, o, gh, c, trunkWatch, queueWatch, item, addWorker, startMassMerge, setNow: (ms: number) => (now = T0 + ms) };
}

test('w11438 pure: prMatchesFixRequest ties [fixes-trunk] PRs to open red-main requests and rejects spoofed PRs', () => {
  const fixReqs = new Set(['w11426', 'w11431']);
  assert.equal(hasFixMark({ title: 'w11426: [fixes-trunk] fix doubled-word test' }), true);
  assert.equal(hasFixMark({ labels: ['Fixes-Trunk'], title: 'fix doubled-word test' }), true);
  assert.equal(hasFixMark({ title: 'normal feature' }), false);

  assert.equal(prMatchesFixRequest({ body: 'Request: w11426', title: '[fixes-trunk] fix', branch: 'feat' }, fixReqs), true);
  assert.equal(prMatchesFixRequest({ title: 'w11426: [fixes-trunk] fix', branch: 'other' }, fixReqs), true);
  assert.equal(prMatchesFixRequest({ title: '[fixes-trunk] fix', branch: 'fix/w11431-black-hole-range-ring' }, fixReqs), true);
  // Spoofed ordinary PR: explicit Request: w10999 wins even if title/branch mentions w11426.
  assert.equal(prMatchesFixRequest({ body: 'Request: w10999\nMentions w11426', title: 'w11426: [fixes-trunk] spoof', branch: 'w11426-spoof' }, fixReqs), false);
  // Unlinked ordinary PR with no matching request id.
  assert.equal(prMatchesFixRequest({ body: 'just a feature', title: '[fixes-trunk] feature', branch: 'feat-1' }, fixReqs), false);
  assert.equal(prMatchesFixRequest({ body: 'Request: w11426', title: '[fixes-trunk] fix' }, new Set()), false);
});

test('w11438 pure: queuePlan admits cancelled trunkFix while paused, never ordinary PRs', () => {
  const mk = (over: Partial<QueueCand>): QueueCand => ({
    ref: `${FFU}#1`,
    pr: 1,
    head: 'aaa1111',
    run: 100,
    queued: false,
    request: 'w1',
    priority: 'normal',
    since: T0,
    ...over,
  });
  const plan = queuePlan({
    cands: [
      mk({ ref: `${FFU}#3666`, pr: 3666, run: 51800365399, request: 'w11426', priority: 'frantic', trunkFix: true }),
      mk({ ref: `${FFU}#3699`, pr: 3699, run: 51800365400, request: 'w10999', priority: 'urgent' }),
      mk({ ref: `${FFU}#3700`, pr: 3700, run: 51800365401, request: 'w11000', queued: true }),
    ],
    idle: 4,
    otherQueued: 0,
    pending: 0,
    jobs: 1,
    paused: true,
  });
  assert.deepEqual(plan.admit.map((c) => c.pr), [3666]);
  assert.deepEqual(plan.cancel, []);
});

test('w11438 (a) & (c): during a mass merge hold, a [fixes-trunk] repair tied to an open red-main request passes through while ordinary and spoofed PRs stay held', async (t) => {
  const s = setup(t);
  const hold = s.startMassMerge();
  // Open red-main repair request (not yet linked to PR #3666).
  s.store.putWork(s.item('w11426', { priority: 'frantic', title: 'FFU main is red: doubled-word text test fails' }));
  // Ordinary feature request.
  s.addWorker('s-ord');
  s.store.putWork(s.item('w10999', {
    title: 'Add ordinary widget',
    status: 'blocked',
    sessionIds: ['s-ord'],
    blocked: { kind: 'ci', ref: `${FFU}#3699`, head: 'ord1111aaaa', what: 'CI', at: at(-5 * MIN), by: 'worker s-ord' },
  }));

  // 1. Repair PR #3666 opened during mass merge hold with [fixes-trunk] and Request: w11426 (not yet linked via blocked_on).
  s.gh.addPrRun(51800365399, 3666, {
    title: 'w11426: [fixes-trunk] fix doubled-word test',
    body: 'Request: w11426',
    head: 'fix3666aaaa',
    branch: 'w11426-doubled-word-test',
  });
  // 2. Revert branch PR #3667 passes through even without a linked request.
  s.gh.addPrRun(51800365400, 3667, {
    title: 'Revert "broken PR"',
    head: 'rev3667aaaa',
    branch: 'revert-3600-broken',
  });
  // 3. Ordinary PR #3699 -> must be cancelled.
  s.gh.addPrRun(51800365401, 3699, {
    title: 'w10999: add ordinary widget',
    body: 'Request: w10999',
    head: 'ord1111aaaa',
    branch: 'w10999-widget',
  });
  // 4. Ordinary PR #3698 trying to spoof [fixes-trunk] with its own Request: w10999 -> must STILL be cancelled.
  s.gh.addPrRun(51800365402, 3698, {
    title: 'w10999: [fixes-trunk] sneaky widget',
    body: 'Request: w10999',
    labels: ['fixes-trunk'],
    head: 'spf3698aaaa',
    branch: 'w10999-sneaky',
  });
  // 5. Ordinary PR #3697 trying to spoof [fixes-trunk] with no request id -> must STILL be cancelled.
  s.gh.addPrRun(51800365403, 3697, {
    title: '[fixes-trunk] untied feature',
    body: 'no request line here',
    head: 'spf3697aaaa',
    branch: 'feat-untied',
  });

  await s.trunkWatch.look(s.c);

  assert.deepEqual(s.gh.cancelled.sort((a, b) => a - b), [51800365401, 51800365402, 51800365403], 'only ordinary and spoofed PR runs cancelled; repair #3666 and revert #3667 spared');

  // Now w11426 links #3666 via blocked_on; applyCiHold must NOT hold w11426, while w10999 IS held.
  s.addWorker('s-fix');
  const wFix = s.store.work.get('w11426')!;
  wFix.status = 'blocked';
  wFix.sessionIds = ['s-fix'];
  wFix.blocked = { kind: 'ci', ref: `${FFU}#3666`, head: 'fix3666aaaa', what: 'CI', at: at(2 * MIN), by: 'worker s-fix' };
  s.store.putWork(wFix);

  const applied = s.o.applyCiHold(hold);
  assert.deepEqual(applied.held, ['w10999']);
  assert.equal(s.store.work.get('w11426')!.ciHeld, undefined, 'repair request is not set aside by mass merge hold');
  assert.equal(s.store.work.get('w10999')!.ciHeld?.hold, hold.id, 'ordinary request stays held by mass merge hold');
});

test('w11438 (b): repair PR linked only AFTER its CI run was cancelled during a mass merge hold is restarted automatically while the hold is still active', async (t) => {
  const s = setup(t);
  s.startMassMerge();
  s.store.putWork(s.item('w11431', { priority: 'frantic', title: 'FFU main is red on Linux: black hole range ring fails' }));
  s.addWorker('s-fix');

  // PR #3668 starts WITHOUT [fixes-trunk] in title and before w11431 links it: mass merge hold cancels its run.
  s.gh.addPrRun(51803462419, 3668, {
    title: 'fix black hole range ring',
    head: 'fix3668aaaa',
    branch: 'fix/w11431-black-hole-range-ring',
    behind: 0,
  });
  await s.trunkWatch.look(s.c);
  assert.deepEqual(s.gh.cancelled, [51803462419], 'unmarked, unlinked run was cancelled by mass merge hold');
  assert.equal(s.o.ciQueuePaused(FFU), true, 'mass merge hold is still active');

  // Simulate run still tearing down (`in_progress`) when w11431 links #3668: queue must wait, not drop it.
  const run = s.gh.runs.find((r) => r.id === 51803462419)!;
  run.status = 'in_progress';
  run.conclusion = null;

  const wFix = s.store.work.get('w11431')!;
  wFix.status = 'blocked';
  wFix.sessionIds = ['s-fix'];
  wFix.blocked = { kind: 'ci', ref: `${FFU}#3668`, head: 'fix3668aaaa', what: 'CI', at: at(3 * MIN), by: 'worker s-fix' };
  s.store.putWork(wFix);

  s.setNow(4 * MIN);
  await s.queueWatch.look(s.c);
  assert.deepEqual(s.gh.reran, [], 'waits while hold-cancelled run finishes tearing down');
  assert.equal(s.o.getCiQueue(FFU)?.entries.length, 1, 'entry kept for next look');

  // Now GitHub finishes cancelling the run -> next queue look automatically restarts it even though hold is active!
  run.status = 'completed';
  run.conclusion = 'cancelled';
  s.setNow(5 * MIN);
  await s.queueWatch.look(s.c);
  assert.deepEqual(s.gh.reran, [51803462419], 're-ran cancelled repair run automatically while mass merge hold is still active');

  // Next TrunkWatch look must NOT cancel the restarted run (now linked via w11431).
  s.setNow(7 * MIN);
  await s.trunkWatch.look(s.c);
  assert.deepEqual(s.gh.cancelled, [51803462419], 'restarted repair run is spared by mass merge hold');
});

test('w11438 (b2): repair PR behind main and linked after cancel restarts via update-branch during hold, and already-held request promoted to repair is released and restarted', async (t) => {
  const s = setup(t);
  const hold = s.startMassMerge();
  s.addWorker('s-prom');
  s.store.putWork(s.item('w11500', {
    title: 'Fix widget test',
    priority: 'normal',
    status: 'blocked',
    sessionIds: ['s-prom'],
    blocked: { kind: 'ci', ref: `${FFU}#3700`, head: 'prom3700aaa', what: 'CI', at: at(0), by: 'worker s-prom' },
  }));
  s.gh.addPrRun(51809999001, 3700, {
    title: 'w11500: fix widget test',
    body: 'Request: w11500',
    head: 'prom3700aaa',
    branch: 'w11500-widget',
    behind: 2,
  });

  // Held and cancelled while still an ordinary request.
  s.o.applyCiHold(hold);
  assert.equal(s.store.work.get('w11500')!.ciHeld?.hold, hold.id);
  await s.trunkWatch.look(s.c);
  assert.deepEqual(s.gh.cancelled, [51809999001]);

  // Promoted to frantic [fixes-trunk] repair: ciHoldRelease releases it from ciHeld, and queueWatch restarts it via update-branch.
  const w = s.store.work.get('w11500')!;
  w.priority = 'frantic';
  w.title = 'FFU main [fixes-trunk]: fix widget test';
  s.store.putWork(w);

  const released = s.o.ciHoldRelease(() => false);
  assert.equal(released.length, 1);
  assert.equal(s.store.work.get('w11500')!.ciHeld, undefined, 'released from ciHeld once recognised as a trunk repair');

  s.setNow(5 * MIN);
  await s.queueWatch.look(s.c);
  assert.deepEqual(s.gh.updatedBranches, [3700], 'behind-main repair PR restarted via update-branch while hold is still active');
});

test('w11438 (b3): with no hold active, a PR held back by the CI queue that becomes a recognised repair is restarted immediately even with 0 idle runners', async (t) => {
  const s = setup(t, 0);
  s.gh.runners = [{ name: 'ffu-1', status: 'online', busy: true, labels: ['self-hosted', 'ffu'] }];
  s.addWorker('s-1');
  s.addWorker('s-2');
  s.store.putWork(s.item('w11601', {
    title: 'Normal PR 1',
    priority: 'normal',
    status: 'blocked',
    sessionIds: ['s-1'],
    blocked: { kind: 'ci', ref: `${FFU}#3701`, head: 'n3701aaaa', what: 'CI', at: at(0), by: 'worker s-1' },
  }));
  s.store.putWork(s.item('w11602', {
    title: 'Normal PR 2 (will become repair)',
    priority: 'normal',
    status: 'blocked',
    sessionIds: ['s-2'],
    blocked: { kind: 'ci', ref: `${FFU}#3702`, head: 'n3702aaaa', what: 'CI', at: at(MIN), by: 'worker s-2' },
  }));
  s.gh.addPrRun(7001, 3701, { title: 'w11601: normal 1', head: 'n3701aaaa', branch: 'w11601' });
  s.gh.addPrRun(7002, 3702, { title: 'w11602: normal 2', head: 'n3702aaaa', branch: 'w11602', behind: 0 });

  // First look: room is 0 (0 idle + 1 buffer? Actually 0+1=1, so 7001 stays at place 1, 7002 at place 2 is past room+1? Let's add a 3rd so 7002 is held back).
  s.addWorker('s-0');
  s.store.putWork(s.item('w11600', {
    title: 'Urgent PR 0',
    priority: 'urgent',
    status: 'blocked',
    sessionIds: ['s-0'],
    blocked: { kind: 'ci', ref: `${FFU}#3700`, head: 'u3700aaaa', what: 'CI', at: at(-MIN), by: 'worker s-0' },
  }));
  s.gh.addPrRun(7000, 3700, { title: 'w11600: urgent 0', head: 'u3700aaaa', branch: 'w11600' });

  await s.queueWatch.look(s.c);
  assert.ok(s.gh.cancelled.includes(7002), 'normal PR #3702 was held back by CI queue');

  // Now w11602 becomes a recognised red-main repair (no hold active): next queue look immediately restarts it!
  const w2 = s.store.work.get('w11602')!;
  w2.priority = 'frantic';
  w2.title = 'FFU main is red [fixes-trunk]: fix test';
  s.store.putWork(w2);

  s.setNow(2 * MIN);
  await s.queueWatch.look(s.c);
  assert.deepEqual(s.gh.reran, [7002], 'repair PR restarted immediately with no hold even at 0 idle runners');
});
