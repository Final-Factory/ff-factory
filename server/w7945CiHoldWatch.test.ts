// w7945: a repo-wide CI hold driven through the whole BlockerWatch look (server/ciHold.ts): a held wait still wakes its
// worker for anything but a plain cancel (a conflict, a failure, no run, a hung run) at the same minute as without a hold,
// and a plain cancel stays parked until the hold clears. Review 5 found a conflicting PR whose runs were cancelled parked
// and re-caught every look, and a run with no CI or a hung run woken only after the whole hold.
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
import { gatesOf, ranLongNote } from '../shared/blockers.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-12-03T16:00:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const FFU = 'Final-Factory/ffu';
const PR = `${FFU}#1500`;
const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' } as UserInfo];
type Reading = { done: boolean; text: string; head?: string; cancelled?: true; failed?: string; none?: true };
const CANCELLED: Reading = { done: true, cancelled: true, failed: 'ci: cancelled', text: `CI on ${PR} finished: 1 of 1 workflow runs cancelled, not failed (ci)`, head: 'abc1234' };
const FAILED: Reading = { done: true, failed: 'ci: failure', text: `CI on ${PR} finished: 1 of 1 workflow runs failed (ci: failure)`, head: 'abc1234' };

async function setup(t: { after: (fn: () => void | Promise<void>) => void }, setAt = at(-10 * MIN), more: Partial<WorkItem> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w7945watch-'));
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
  store.putWork(item('w7942'));
  store.putSession({ id: 's1', kind: 'worker', title: 'worker s1', status: 'stopped', permissionMode: 'default', createdAt: at(-60 * MIN), lastActivityAt: at(-5 * MIN), turns: 3, costUsd: 0, pendingPermissions: [], machineId: 'lothdesktop' } as unknown as SessionInfo);
  store.putWork(item('w100', { status: 'blocked', sessionIds: ['s1'], blocked: { kind: 'ci', ref: PR, what: `CI on ${PR}`, at: setAt, by: 'worker s1', head: 'abc1234' }, ...more }));
  const person = { info: { id: 'orch', kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: LOTH }, turnFrom: 'human', lastFrom: 'human', turnRelayed: false } as unknown as SessionHandle;
  const ci: Record<string, Reading> = {};
  const prs: Record<string, { state: string; text: string }> = {};
  const health: Record<string, { state: string; head: string; conflict?: { base: string } }> = {};
  const watch = new BlockerWatch({
    store, orchestrators: o, now: () => now,
    ci: async (ref: string) => ci[ref] ?? { done: false, text: `1 of 1 workflow runs on ${ref} still running (ci)`, head: 'abc1234' },
    pr: async (ref: string) => prs[ref] ?? { state: 'open', text: `PR ${ref} is open` },
    prHealth: async (ref: string) => health[ref] ?? { state: 'open', head: 'abc1234' },
  } as unknown as BlockerWatchDeps);
  /** Looks once a `step` minutes from `from` to `to`; the minute of the first wake, or undefined. */
  const run = async (from: number, to: number, step = 1, each?: (m: number) => void) => {
    for (let m = from; m <= to; m += step) {
      each?.(m);
      now = T0 + m * MIN;
      await watch.tick();
      if (wakes.length) return m;
    }
    return undefined;
  };
  const hold = () => o.ciHold(person, { repo: FFU, prs: [1605], request: 'w7942', why: 'queue-jump' });
  return { store, o, wakes, ci, prs, health, run, hold, setNow: (m: number) => (now = T0 + m * MIN) };
}

test('w7945 watch: a plain cancel stays parked for the whole hold, then gets its wait back with the re-run window', async (t) => {
  const s = await setup(t);
  s.ci[PR] = CANCELLED;
  assert.match(s.hold(), /Held now: w100/);
  assert.equal(await s.run(1, 60), undefined, 'not woken in an hour of hold');
  assert.equal(s.store.work.get('w100')!.ciHeld?.hold, 'w7942.h1');
  s.prs[`${FFU}#1605`] = { state: 'merged', text: `PR ${FFU}#1605 merged` };
  await s.run(61, 61);
  const g = gatesOf(s.store.work.get('w100')!);
  assert.deepEqual(g.map((x) => [x.kind, x.ref, !!x.afterHold]), [['ci', PR, true]], 'its CI wait is back, marked after the hold');
});

test('w7945 watch: a cancelled run on a PR that conflicts wakes its worker at the first look, told to merge main, as without a hold', async (t) => {
  const s = await setup(t);
  s.ci[PR] = CANCELLED;
  s.hold();
  s.health[PR] = { state: 'open', head: 'abc1234', conflict: { base: 'main' } };
  assert.equal(await s.run(1, 30), 1);
  assert.equal(s.wakes.length, 1);
  assert.match(s.wakes[0].note, /conflicts with main/);
  assert.doesNotMatch(s.wakes[0].note, /Do not re-run/);
  const w = s.store.work.get('w100')!;
  assert.equal(w.status, 'active', 'unblocked, not re-caught by the hold');
  assert.equal(w.ciHeld, undefined);
});

test('w7945 watch: a held run that fails wakes its worker at that look', async (t) => {
  const s = await setup(t);
  s.hold();
  assert.equal(await s.run(1, 2), undefined);
  s.ci[PR] = FAILED;
  assert.equal(await s.run(3, 3), 3);
  assert.match(s.wakes[0].note, /runs failed/);
});

test('w7945 watch: no CI run, or a run hung for 6 h, wakes its worker at the same minute with or without a hold', async (t) => {
  const none: Reading = { done: false, none: true, text: `no CI run on ${PR} at abc1234 yet`, head: 'abc1234' };
  const minute = async (held: boolean, setAt: string, reading: Reading | undefined, to: number, step: number) => {
    const s = await setup(t, setAt);
    if (reading) s.ci[PR] = reading;
    if (held) s.hold();
    return s.run(step, to, step);
  };
  const noRun = await minute(false, at(-1 * MIN), none, 120, 1);
  assert.ok(noRun !== undefined);
  assert.equal(await minute(true, at(-1 * MIN), none, 120, 1), noRun, 'no run: not delayed by the hold');
  const hung = await minute(false, at(-5 * 60 * MIN), undefined, 11 * 60, 5);
  assert.ok(hung !== undefined);
  assert.equal(await minute(true, at(-5 * 60 * MIN), undefined, 11 * 60, 5), hung, 'hung: not delayed by the hold');
});

test('w7945 watch: a run hung when the hold clears keeps its own 6 h clock (review 6)', async (t) => {
  const base = await (await setup(t, at(-5 * 60 * MIN))).run(1, 120);
  assert.ok(base !== undefined);
  const s = await setup(t, at(-5 * 60 * MIN));
  s.hold();
  const m = await s.run(1, 120, 1, (mm) => {
    if (mm === 30) s.prs[`${FFU}#1605`] = { state: 'merged', text: `PR ${FFU}#1605 merged` };
  });
  assert.equal(m, base, 'given back with its own start time, not the hold clearing');
});

test('w7945 watch: a worker that also waits on a time is not held, and its wake says its CI was cancelled under the hold (review 6)', async (t) => {
  const s = await setup(t, at(-10 * MIN), { alsoBlocked: [{ kind: 'time', until: at(20 * MIN), what: 'cool-down', at: at(-10 * MIN), by: 'worker s1' }] });
  s.hold();
  assert.equal(s.store.work.get('w100')!.ciHeld, undefined);
  const m = await s.run(1, 40, 1, (mm) => {
    if (mm === 2) s.ci[PR] = CANCELLED;
  });
  assert.equal(m, 20, 'woken when its time comes, as without a hold');
  assert.match(s.wakes[0].note, /cancelled, not failed, and on purpose/);
  assert.match(s.wakes[0].note, /w7942\.h1/);
  assert.match(s.wakes[0].note, /Do not re-run/);
});

test('w7945: the cancel note is chosen per pull request: held, the hold’s own, or plain (review 6)', async (t) => {
  const s = await setup(t);
  s.hold();
  const w = s.store.work.get('w100')!;
  const mixed = s.o.cancelNotes(w, [PR, 'Final-Factory/FinalFactory#300']);
  assert.match(mixed, new RegExp(`For CI on ${PR}: Its runs were cancelled, not failed, and on purpose`));
  assert.match(mixed, /For CI on Final-Factory\/FinalFactory#300: Its runs were cancelled, not failed\. A cancel is often on purpose/);
  assert.doesNotMatch(mixed, /this pull request is one of them/);
  assert.match(s.o.cancelNotes(w, [`${FFU}#1605`]), /this pull request is one of them: re-run/);
  assert.match(s.o.cancelNotes(s.store.work.get('w7942')!, [PR]), /this pull request is one of them: re-run/, 'the hold’s own request re-runs its CI');
});

test('w7945 watch: a held request moved to another computer keeps its set-aside waits in the new worker’s name (review 6)', async (t) => {
  const minute = async (held: boolean) => {
    const s = await setup(t);
    s.store.putSession({ id: 's2', kind: 'worker', title: 'worker s2', status: 'stopped', permissionMode: 'default', createdAt: at(0), lastActivityAt: at(0), turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'm2' } as unknown as SessionInfo);
    if (held) s.hold();
    s.setNow(1);
    const mv = s.o as unknown as { movedForRoom: (...a: unknown[]) => void; linkWorker: (...a: unknown[]) => void };
    mv.movedForRoom(s.store.work.get('w100'), { id: 's1', title: 'worker s1' }, { machine: 'lothdesktop', sandbox: 'slot0', why: 'offline', note: 'n', how: 'moved by FF Factory', to: 'm2/slot1' });
    mv.linkWorker('w100', { id: 's2', title: 'worker s2', machineId: 'm2' }, 'moved', { moved: true });
    if (held) assert.deepEqual(s.store.work.get('w100')!.ciHeld?.gates.map((g) => g.by), ['worker s2']);
    const m = await s.run(2, 30, 1, (mm) => {
      if (mm === 5) s.ci[PR] = FAILED;
    });
    return { m, sid: s.wakes[0]?.sid };
  };
  const base = await minute(false);
  assert.ok(base.m !== undefined);
  assert.deepEqual(await minute(true), base, 'its failure wakes the new worker at the same minute');
});

test('w7945 watch: runs re-run while held start the hung clock at the re-run, never at the wait or the clear (review 7)', async (t) => {
  // P1b: an old wait read cancelled, re-run by the owner 5 h into the hold: not woken as "hung" at the re-run.
  const s = await setup(t, at(-60 * MIN));
  s.ci[PR] = CANCELLED;
  s.hold();
  assert.equal(await s.run(5, 400, 5, (m) => {
    if (m === 300) delete s.ci[PR];
  }), undefined, 'a re-run that just started is not hung');
  // P7: re-run at minute 10, hung; the hold clears at 120: woken 6 h after the re-run, as a worker that re-blocked then.
  const control = await (await setup(t, at(10 * MIN))).run(15, 600, 5);
  assert.ok(control !== undefined);
  const h = await setup(t, at(-5 * MIN));
  h.ci[PR] = CANCELLED;
  h.hold();
  assert.equal(await h.run(5, 600, 5, (m) => {
    if (m === 10) delete h.ci[PR];
    if (m === 120) h.prs[`${FFU}#1605`] = { state: 'merged', text: `PR ${FFU}#1605 merged` };
  }), control, 'the hung wake is not put off by the hold');
});

test('w7945 watch: a cancel after a long run on a runner (a time-limit hang) wakes its worker at the same minute with or without a hold (review 7)', async (t) => {
  const minute = async (held: boolean) => {
    const s = await setup(t);
    if (held) s.hold();
    const m = await s.run(1, 30, 1, (mm) => {
      if (mm === 3) s.ci[PR] = { ...CANCELLED, ranLong: true } as Reading;
    });
    return { m, note: s.wakes[0]?.note ?? '' };
  };
  const base = await minute(false);
  assert.equal(base.m, 3);
  const held = await minute(true);
  assert.equal(held.m, base.m);
  assert.match(held.note, /hit its time limit, it hung: that is yours to fix/);
});

test('w7945 watch: a time-limit cancel under a hold wakes its worker once; its wait set again after that is held, not woken every look (review 8)', async (t) => {
  const s = await setup(t);
  s.hold();
  const first = await s.run(1, 30, 1, (mm) => {
    if (mm === 3) s.ci[PR] = { ...CANCELLED, ranLong: true } as Reading;
  });
  assert.equal(first, 3);
  // A hold on the mixed-case `Final-Factory/ffu` gives the one-repo note, never the cross-repo one (review 14).
  assert.match(s.wakes[0].note, /FF Factory holds that wait/);
  assert.doesNotMatch(s.wakes[0].note, /no hold can park it/);
  // The worker read the log (no hang) and blocked on its CI again, as its note says.
  const w = s.store.work.get('w100')!;
  s.store.putWork({ ...w, status: 'blocked', blocked: { kind: 'ci', ref: PR, what: `CI on ${PR}`, at: at(5 * MIN), by: 'worker s1', head: 'abc1234' } });
  s.wakes.length = 0;
  assert.equal(await s.run(6, 90), undefined, 'not woken again while the hold holds');
  assert.equal(s.store.work.get('w100')!.ciHeld?.hold, 'w7942.h1', 'held like any cancel');
});

test('w7945 watch: under a hold, a re-run that hangs again at the same head wakes its worker as without a hold (review 9)', async (t) => {
  const minute = async (held: boolean, rerunSeen: boolean) => {
    const s = await setup(t);
    if (held) s.hold();
    assert.equal(await s.run(1, 30, 1, (mm) => {
      if (mm === 3) s.ci[PR] = { ...CANCELLED, ranLong: true, cancelId: 'runs:7/1' } as Reading;
    }), 3);
    s.wakes.length = 0;
    // gh run rerun on the same head, read running (or not, between two looks: its attempt then names a new cancel).
    if (rerunSeen) delete s.ci[PR];
    const w = s.store.work.get('w100')!;
    s.store.putWork({ ...w, status: 'blocked', blocked: { kind: 'ci', ref: PR, what: `CI on ${PR}`, at: at(5 * MIN), by: 'worker s1', head: 'abc1234' } });
    return s.run(6, 300, 1, (mm) => {
      if (mm === 100) s.ci[PR] = { ...CANCELLED, ranLong: true, cancelId: 'runs:7/2' } as Reading;
    });
  };
  const base = await minute(false, true);
  assert.equal(base, 100);
  assert.equal(await minute(true, true), base, 're-run seen running');
  assert.equal(await minute(true, false), base, 're-run never seen running: a new attempt');
});

test('w7945 watch: the re-run hang wakes at 100 under a hold with the orchestrators clock a millisecond after the watch clock (review 10)', async (t) => {
  const s = await setup(t);
  const oo = s.o as unknown as { now: () => Date };
  const orig = oo.now;
  oo.now = () => new Date(orig().getTime() + 1);
  s.hold();
  assert.equal(await s.run(1, 30, 1, (mm) => {
    if (mm === 3) s.ci[PR] = { ...CANCELLED, ranLong: true, cancelId: 'runs:7/1', text: CANCELLED.text + ranLongNote(PR) } as Reading;
  }), 3);
  s.wakes.length = 0;
  const w = s.store.work.get('w100')!;
  s.store.putWork({ ...w, status: 'blocked', blocked: { kind: 'ci', ref: PR, what: `CI on ${PR}`, at: at(5 * MIN), by: 'worker s1', head: 'abc1234' } });
  assert.equal(await s.run(6, 300, 1, (mm) => {
    if (mm === 100) s.ci[PR] = { ...CANCELLED, ranLong: true, cancelId: 'runs:7/2', text: CANCELLED.text + ranLongNote(PR) } as Reading;
  }), 100);
});

test('w7945 watch: a time-limit cancel that cleared beside another CI wait keeps the hold off that worker (reviews 10, 11: job names with parentheses)', async (t) => {
  const PR2 = `${FFU}#1501`;
  for (const name of ['ci', 'hashcheck (ffu-linux)', 'select, Typecheck, build (Linux)']) {
  const minute = async (held: boolean, holdAt: number) => {
    const s = await setup(t, at(-10 * MIN), { alsoBlocked: [{ kind: 'ci', ref: PR2, what: `CI on ${PR2}`, at: at(-10 * MIN), by: 'worker s1', head: 'abc1234' }] });
    if (held && holdAt === 0) s.hold();
    return s.run(1, 120, 1, (mm) => {
      if (mm === 3) s.ci[PR] = { ...CANCELLED, ranLong: true, cancelId: 'checks:x', text: `CI on ${PR} finished: 1 of 2 checks cancelled, not failed (${name})` + ranLongNote(PR) } as Reading;
      if (held && mm === holdAt) s.hold();
      if (mm === 10) s.ci[PR2] = { ...CANCELLED, cancelId: 'runs:8/1', text: `CI on ${PR2} finished: 1 of 1 workflow runs cancelled, not failed (ci)` } as Reading;
    });
  };
  const base = await minute(false, 0);
  assert.ok(base !== undefined && base >= 10 && base <= 12, `${name}: ${base}`);
  assert.equal(await minute(true, 0), base, `${name}: hold set first`);
  assert.equal(await minute(true, 6), base, `${name}: hold set after the time-limit cancel cleared beside`);
  }
});

test('w7945 watch: a hang, a conflict or a pass that cleared beside another CI wait keeps the hold off that worker (review 12)', async (t) => {
  const PR2 = `${FFU}#1501`;
  const cancelledOf = (ref: string) => ({ ...CANCELLED, cancelId: `runs:${ref.split('#')[1]}/1`, text: `CI on ${ref} finished: 1 of 1 workflow runs cancelled, not failed (ci)` }) as Reading;
  const sibling = [{ kind: 'ci' as const, ref: PR2, what: `CI on ${PR2}`, at: at(0), by: 'worker s1', head: 'abc1234' }];
  // A 6 h hang: #1500's wait is 5 h old and hangs at minute 60; the owner cancels #1501 at minute 90.
  const hang = async (holdAt?: number) => {
    const s = await setup(t, at(-5 * 60 * MIN), { alsoBlocked: sibling });
    if (holdAt === 0) s.hold();
    return s.run(1, 300, 1, (mm) => {
      if (holdAt && mm === holdAt) s.hold();
      if (mm === 90) s.ci[PR2] = cancelledOf(PR2);
    });
  };
  const hb = await hang();
  assert.ok(hb !== undefined && hb >= 90 && hb <= 92, `hang: ${hb}`);
  assert.equal(await hang(0), hb, 'hang: hold set first');
  assert.equal(await hang(70), hb, 'hang: hold set after the hang cleared beside');
  // A conflict (#1500 cancelled on a PR that conflicts) or a pass at minute 5; #1501 cancelled at minute 30.
  for (const kind of ['conflict', 'green'] as const) {
    const go = async (holdAt?: number) => {
      const s = await setup(t, at(-10 * MIN), { alsoBlocked: sibling });
      if (holdAt === 0) s.hold();
      return s.run(1, 200, 1, (mm) => {
        if (mm === 5 && kind === 'conflict') { s.ci[PR] = cancelledOf(PR); s.health[PR] = { state: 'open', head: 'abc1234', conflict: { base: 'main' } }; }
        if (mm === 5 && kind === 'green') s.ci[PR] = { done: true, green: true, text: `CI on ${PR} finished: all 1 workflow runs passed or skipped`, head: 'abc1234' } as Reading;
        if (holdAt && mm === holdAt) s.hold();
        if (mm === 30) s.ci[PR2] = cancelledOf(PR2);
      });
    };
    const base = await go();
    assert.ok(base !== undefined && base >= 30 && base <= 32, `${kind}: ${base}`);
    assert.equal(await go(0), base, `${kind}: hold set first`);
    assert.equal(await go(10), base, `${kind}: hold set after it cleared beside`);
  }
});

test('w7945 watch: a held PR merged at a head someone else moved wakes its worker at the same minute as without a hold (review 7)', async (t) => {
  const minute = async (held: boolean) => {
    const s = await setup(t);
    if (held) s.hold();
    return s.run(1, 60, 1, (m) => {
      if (m === 3) {
        s.ci[PR] = { done: true, text: `${PR} is merged`, head: 'def5678' };
        s.health[PR] = { state: 'merged', head: 'def5678' };
        s.prs[PR] = { state: 'merged', text: `PR ${PR} merged` };
      }
    });
  };
  const base = await minute(false);
  assert.ok(base !== undefined);
  assert.equal(await minute(true), base);
});

test('w7945 watch: the wake after the re-run window still names a cancel that cleared earlier beside it (review 7)', async (t) => {
  const PR2 = `${FFU}#1501`;
  const s = await setup(t, at(-10 * MIN), { status: 'active', blocked: undefined });
  s.hold();
  const w = s.store.work.get('w100')!;
  w.status = 'blocked';
  w.blocked = { kind: 'ci', ref: PR, what: `CI on ${PR}`, at: at(0), by: 'worker s1', head: 'abc1234' };
  w.alsoBlocked = [{ kind: 'ci', ref: PR2, what: `CI on ${PR2}`, at: at(0), by: 'worker s1', head: 'abc1234' }];
  s.store.putWork(w);
  const m = await s.run(1, 40, 1, (mm) => {
    if (mm === 2) s.ci[PR] = CANCELLED;
    if (mm === 8) s.ci[PR2] = { ...CANCELLED, text: `CI on ${PR2} finished: 1 of 1 workflow runs cancelled, not failed (ci)` };
    if (mm === 14) s.prs[`${FFU}#1605`] = { state: 'merged', text: `PR ${FFU}#1605 merged` };
  });
  assert.ok(m !== undefined);
  assert.match(s.wakes[0].note, /re-run its cancelled runs once/);
  assert.match(s.wakes[0].note, /any message about Final-Factory\/ffu#1500/, '#1500 is named too');
});

test('w7945 watch: a pair run leg is not marked failed by the other leg’s failure in the same look (review 7)', async (t) => {
  const PR2 = `${FFU}#1501`;
  const PR3 = `${FFU}#1502`;
  const s = await setup(t, at(-5 * MIN), {
    sessionIds: ['s1', 's2'],
    blocked: { kind: 'ci', ref: PR, what: `CI on ${PR}`, at: at(-5 * MIN), by: 'worker s1', head: 'abc1234' },
    alsoBlocked: [
      { kind: 'ci', ref: PR2, what: `CI on ${PR2}`, at: at(-5 * MIN), by: 'worker s2', head: 'abc1234' },
      { kind: 'ci', ref: PR3, what: `CI on ${PR3}`, at: at(-5 * MIN), by: 'worker s2', head: 'abc1234' },
    ],
  });
  s.store.putSession({ id: 's2', kind: 'worker', title: 'worker s2', status: 'stopped', permissionMode: 'default', createdAt: at(-60 * MIN), lastActivityAt: at(-5 * MIN), turns: 3, costUsd: 0, pendingPermissions: [], machineId: 'm2' } as unknown as SessionInfo);
  s.ci[PR] = FAILED;
  s.ci[PR2] = { done: true, green: true, text: `CI on ${PR2} finished: all 1 workflow runs passed or skipped`, head: 'abc1234' } as Reading;
  await s.run(1, 1);
  const left = gatesOf(s.store.work.get('w100')!);
  assert.deepEqual(left.map((g) => [g.ref, g.failedBeside]), [[PR3, undefined]], "s2's wait keeps no failure of s1's");
  // s2's own #1501 passed beside it (review 12): a real result, so the hold does not set s2's CI aside either.
  assert.equal(left[0].resultBeside, true);
  assert.doesNotMatch(s.hold(), /Held now: w100/);
});
