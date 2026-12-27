// w11691: a pull request's worker is woken only for what it must do. A red run's wake says what failed; a run whose every
// failure is another's, with its fix open, wakes nobody and runs again once that merges; a failure nobody is fixing, its own
// failure and a conflict wake it; and the CI queue never moves a branch under its worker.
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
import type { Runner } from './githubTokens.ts';
import { readRedLogs, openFixes, FIX_WAIT_MAX_MS } from './redRun.ts';
import { repoCi, type ActionsRun, type ActionsRunner } from './repoCi.ts';
import { gatesOf } from '../shared/blockers.ts';
import { capLines, notThisPrs, verdictLines, VERDICT_LINES_MAX } from '../shared/ciVerdict.ts';
import type { Config } from './config.ts';
import type { Requester, UserInfo, WorkItem } from '../shared/types.ts';

const MIN = 60_000;
const T0 = Date.parse('2026-12-27T09:00:00Z');
const at = (min: number) => new Date(T0 + min * MIN).toISOString();
const FFU = 'Final-Factory/ffu';
const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const stamped = (...lines: string[]) => lines.map((l) => `2026-12-27T08:00:00.0000000Z ${l}`).join('\n');
const HEAD = 'a'.repeat(40);
const DOCK = 'ffu-client/ffu::near::tests::two_ships_dock_at_once';
const BANK = 'ffu-client/ffu::sound::tests::the_bank_attaches_in_time';
const checked = (n: number) => `inherited: ${n} failing tests; each runs at main's tip ab0613e21a (the merge's first parent)`;
const runner = (t: string) => `##[error]${t} ran out of time here and passes at main's tip ab0613e21a in the same program: this pull request changes neither that program nor a script. Look at the runner's load and memory.`;
const flake = (t: string) => `##[error]${t} failed in the parallel run (solo rerun was skipped) but passes when run alone at HEAD: likely a flake or runner stall, not broken by this pull request.`;
const inherited = (t: string) => `##[warning]${t} fails at main's tip ab0613e21a too: main is red on it, not this pull request.`;
const own = (t: string) => `##[error]${t} passes at main's tip ab0613e21a: this pull request breaks it.`;
const EXIT = '##[error]Process completed with exit code 1.';
const NOT_ITS_OWN = stamped(`test near::tests::two_ships_dock_at_once ... FAILED <240.000s>`, checked(1), runner(DOCK), EXIT);

// Lines of real ffu runs (52072200042, 52104757424, 52100912233, 52097511440; 2026-12-26 and 27).
const CLASH = 'ffu-client/ffu::steam::tests::real_world_clash_keeps_both_loadable_worlds_with_their_hashes';
const REAL: Record<string, string> = {
  own: stamped(
    'test steam::tests::real_world_clash_keeps_both_loadable_worlds_with_their_hashes ... FAILED <20.778s>',
    'test steam::tests::real_world_clash_keeps_both_loadable_worlds_with_their_hashes ... FAILED <5.460s>',
    `##[error]${CLASH} failed again when it ran alone: a real break`,
    "inherited: 1 failing tests; each runs at main's tip ca89eb5a99 (the merge's first parent)",
    `##[error]${CLASH} passes at main's tip ca89eb5a99: this pull request breaks it.`,
    EXIT,
  ),
  binary: stamped(
    '##[error]run_tests_parallel: ffu-client bin ffu::ffu: sound::tests::async_bank_attach_plays_menu_music_and_first_click timed out after 240s (limit 240s, pid 51824): killing process tree',
    '##[error]ffu-client/ffu::(binary) failed, then passed alone, in a crate this pull request changes: blocking, as the change may have made it flaky',
    checked(1),
    "##[error]ffu-client/ffu::(binary) failed in this run, then passed alone on the same commit, and passes at main's tip ab0613e21a: one pass there does not show it is flaky.",
    '##[error]fp-math planted fault: hash de13466e',
    EXIT,
  ),
  suite: stamped(
    'test sector::raid_signal::tests::grid_heat_productions_sums_signal_once_for_many_dampeners ... FAILED <0.034s>',
    '##[error]run_tests_parallel: whole suite timed out after 1201s (limit 1200s); 329/503 binaries ran',
    'inherited: the suite timed out, so the red stays.',
    '##[error]Process completed with exit code 4.',
  ),
  build: stamped('error[E0061]: this method takes 6 arguments but 4 arguments were supplied', 'error: could not compile `ffu-client` (bin "ffu" test) due to 1 previous error', EXIT),
};

test('w11691 lines: a real log gives its failures, the verdicts first, without exit codes, the planted fault or a repeat', () => {
  assert.deepEqual(verdictLines(REAL.own), [
    `${CLASH} passes at main's tip ca89eb5a99: this pull request breaks it.`,
    'test steam::tests::real_world_clash_keeps_both_loadable_worlds_with_their_hashes ... FAILED',
    `${CLASH} failed again when it ran alone: a real break`,
  ]);
  assert.equal(verdictLines(REAL.binary).length, 3);
  assert.deepEqual(verdictLines(REAL.build).map((l) => l.slice(0, 12)), ['error[E0061]', 'error: could']);
  assert.equal(verdictLines(REAL.suite).length, 2);
  // What `gh run view --log-failed` puts before each line goes too, and colours; a line's own tabs stay.
  assert.deepEqual(verdictLines(`gate\tthe tests\t2026-12-27T08:00:00.0000000Z \x1b[31m##[error]a\tb\tc\x1b[0m`), ['a\tb\tc']);
  assert.deepEqual(verdictLines(stamped('all fine', 'test result: FAILED. 1 passed; 1 failed')), []);
  const many = capLines(Array.from({ length: 11 }, (_, i) => `l${i}`));
  assert.equal(many.length, VERDICT_LINES_MAX + 1);
  assert.match(many.at(-1)!, /3 more in the log/);
});

test("w11691 verdicts: only a log whose every failure the gate says is another's is not this pull request's", () => {
  for (const [k, log] of Object.entries(REAL)) assert.equal(notThisPrs(log), undefined, k);
  assert.deepEqual(notThisPrs(NOT_ITS_OWN), [DOCK]);
  assert.deepEqual(notThisPrs(stamped(checked(2), inherited(BANK), flake(DOCK), EXIT))?.sort(), [DOCK, BANK].sort());
  assert.equal(notThisPrs(stamped(checked(2), runner(DOCK), own(BANK), EXIT)), undefined, 'one of its own');
  assert.equal(notThisPrs(stamped(checked(2), runner(DOCK), EXIT)), undefined, 'one with no verdict');
  assert.equal(notThisPrs(stamped(checked(1), runner(DOCK), '##[error]clippy: unused import', EXIT)), undefined, 'another error beside it');
  assert.equal(notThisPrs(stamped(checked(1), runner(DOCK), 'inherited: stopping early after a break; 3 remaining tests not checked', EXIT)), undefined, 'not all checked');
  assert.equal(notThisPrs(''), undefined);
  // The gate passes a job whose failures are all main's: red all the same, something else failed.
  assert.equal(notThisPrs(stamped(checked(1), inherited(DOCK), EXIT)), undefined, "main's own failure is not why it is red");
  const leak = stamped(checked(1), runner(DOCK), 'temp leak check: the command left 3 entries in the temp folder', EXIT);
  assert.equal(notThisPrs(leak), undefined, 'a temp leak beside it');
  assert.match(verdictLines(leak).join(), /temp leak check: the command left 3/);
  assert.equal(notThisPrs(stamped(checked(1), runner(DOCK), EXIT, EXIT)), undefined, 'a second step failed');
});

async function setup(t: { after: (fn: () => void | Promise<void>) => void }, deps: Partial<BlockerWatchDeps> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11691-'));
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
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => [{ ...LOTH, role: 'owner' } as UserInfo]));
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
  const item = (id: string, more: Partial<WorkItem> = {}) =>
    store.putWork({ id, title: `Request ${id}`, brief: 'Do it.', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'active', createdAt: at(-120), updatedAt: at(-5), sessionIds: [], sandboxIds: [], log: [], repo: FFU, ...more } as unknown as WorkItem);
  const session = (id: string, more = {}) =>
    store.putSession({ id, kind: 'worker', title: `worker ${id}`, status: 'stopped', permissionMode: 'default', createdAt: at(-60), lastActivityAt: at(-5), turns: 3, costUsd: 0, pendingPermissions: [], ...more } as never);
  /** A request asleep on the CI of ffu#`pr`, to be merged on green. */
  const waiter = (id: string, pr: number, head = HEAD, more: Partial<WorkItem> = {}) => {
    session(`s-${id}`);
    item(id, { status: 'blocked', sessionIds: [`s-${id}`], blocked: { kind: 'ci', ref: `${FFU}#${pr}`, what: 'CI', at: at(-10), by: `worker s-${id}`, head, mergeOnGreen: { session: `s-${id}`, head, headRef: `${id}-branch`, at: at(-10) } } as never, ...more });
  };
  const runs: ActionsRun[] = [];
  const logs = new Map<number, string>();
  const heads = new Map<number, string>();
  const updated: number[] = [];
  const merged: string[] = [];
  const conflicts = new Set<number>();
  const world: { logReads: number; health?: object; logsFail?: boolean } = { logReads: 0 };
  const run = (id: number, head: string, conclusion: string | null, log?: string) => {
    runs.push({ id, event: 'pull_request', path: '.github/workflows/ci.yml', status: conclusion ? 'completed' : 'queued', conclusion, head_sha: head, created_at: at(-20), pull_requests: [] });
    if (log !== undefined) logs.set(id * 10, log);
  };
  const gh: Runner = async (_c, args) => {
    const ok = (x: unknown) => ({ code: 0, stdout: typeof x === 'string' ? x : JSON.stringify(x), stderr: '' });
    const line = args.join(' ');
    let m: RegExpExecArray | null;
    if ((m = /jobs\/(\d+)\/logs/.exec(line))) {
      world.logReads++;
      return world.logsFail ? { code: 1, stdout: '', stderr: 'HTTP 502' } : ok(logs.get(Number(m[1])) ?? '');
    }
    if ((m = /runs\/(\d+)\/jobs/.exec(line))) {
      const r = runs.find((x) => x.id === Number(m![1]))!;
      return ok({ jobs: [{ id: r.id * 10, name: 'gate', status: r.status, conclusion: r.conclusion, labels: ['ffu'] }] });
    }
    if ((m = /runs\?head_sha=(\w+)/.exec(line))) return ok({ workflow_runs: runs.filter((r) => r.head_sha === m![1]) });
    if ((m = /runs\?status=(\w+)/.exec(line))) return ok({ workflow_runs: runs.filter((r) => r.status === m![1]) });
    if ((m = /actions\/runs\/(\d+)$/.exec(line))) return ok(runs.find((x) => x.id === Number(m![1])));
    if ((m = /pulls\/(\d+)\/update-branch/.exec(line))) {
      const n = Number(m[1]);
      if (conflicts.has(n)) return { code: 1, stdout: '', stderr: 'gh: merge conflict between base and head (HTTP 422)' };
      updated.push(n);
      heads.set(n, `${n}`.padEnd(40, 'f'));
      run(900 + n, heads.get(n)!, null);
      return ok({});
    }
    if ((m = /pulls\/(\d+)/.exec(line))) return ok(args.includes('--jq') ? { head: heads.get(Number(m[1])) ?? HEAD, state: 'open' } : { state: 'open', head: { sha: heads.get(Number(m[1])) ?? HEAD } });
    if (/compare\/main\.\.\./.test(line)) return ok({ behind_by: 5 });
    if ((m = /commits\/(\d+f+)$/.exec(line))) return ok({ committer: { login: 'web-flow' }, commit: { message: "Merge branch 'main' into x" }, parents: [{ sha: HEAD }, { sha: 'trunk00' }] });
    return { code: 1, stdout: '', stderr: `no route: ${line}` };
  };
  const pool: ActionsRunner[] = [1, 2, 3].map((i) => ({ name: `r${i}`, status: 'online', busy: false, labels: ['ffu'] }));
  const lines: string[] = [];
  const queue = new CiQueueWatch({ ledger: o, gh: () => gh, now: () => now, repos: [repoCi(FFU)!], log: (l) => lines.push(l), runners: async () => pool, floor: 0 });
  const watch = new BlockerWatch({
    store, orchestrators: o, now: () => now,
    ci: async (ref: string, _p?: string, head?: string) => {
      const r = runs.filter((x) => x.head_sha === head).pop();
      if (!r) return { done: false, none: true, text: `no CI run on ${ref} yet` };
      if (r.status !== 'completed') return { done: false, text: `1 of 1 workflow runs on ${ref} still running (ci)`, head };
      return { done: true, ...(r.conclusion === 'success' ? { green: true as const } : { failed: 'ci: failure' }), text: `CI on ${ref} finished: 1 of 1 workflow runs ${r.conclusion === 'success' ? 'passed' : 'failed (ci: failure)'}`, head };
    },
    redLogs: (ref: string, head: string) => readRedLogs(gh, ref.split('#')[0], head),
    pr: async (ref: string) => ({ state: 'open', text: `PR ${ref} is open` }),
    prHealth: async (ref: string) => ({ state: 'open', head: heads.get(Number(ref.split('#')[1])) ?? HEAD, headRef: 'w1-branch', headRepo: FFU, ...world.health }),
    merge: async (ref: string) => void merged.push(ref),
    ciQueue: queue,
    ...deps,
  } as unknown as BlockerWatchDeps);
  return {
    store, o, pool, heads, wakes, runs, logs, updated, merged, conflicts, world, lines, item, session, waiter, run,
    look: async (from: number, to = from) => {
      for (let m = from; m <= to; m++) {
        now = T0 + m * MIN;
        await watch.tick();
      }
    },
    w: (id: string) => store.work.get(id)!,
    gate: (id: string) => gatesOf(store.work.get(id)!).find((g) => g.kind === 'ci'),
  };
}
/** The request that fixes DOCK, as ensureFlakyFix files it. */
const FIX: Partial<WorkItem> = { title: 'ffu: fix intermittent test near::tests::two_ships_dock_at_once', keys: [`test:${DOCK}`], prs: [{ repo: FFU, number: 50, state: 'open' }] as never };

test("w11691: the pull request's own failure wakes its worker, and the wake shows what the log says", async (t) => {
  const s = await setup(t);
  s.item('w50', FIX);
  s.waiter('w1', 101);
  s.run(1, HEAD, 'failure', REAL.own);
  await s.look(1);
  assert.deepEqual(s.wakes.map((x) => x.sid), ['s-w1']);
  assert.match(s.wakes[0].note, /runs failed \(ci: failure\)/);
  assert.match(s.wakes[0].note, /real_world_clash_\w+ passes at main's tip ca89eb5a99: this pull request breaks it/);
  assert.equal(s.world.logReads, 1);
  assert.equal(s.w('w1').status, 'active');
});

test('w11691: a log GitHub does not give delays no wake', async (t) => {
  const s = await setup(t);
  s.waiter('w1', 101);
  s.run(1, HEAD, 'failure', NOT_ITS_OWN);
  s.world.logsFail = true;
  await s.look(1);
  assert.equal(s.wakes.length, 1);
  assert.doesNotMatch(s.wakes[0].note, /Its log says/);
});

test("w11691: a failure that is not its own with nobody fixing it wakes the worker, and nothing runs it again", async (t) => {
  const s = await setup(t);
  s.item('w50', { ...FIX, status: 'done' });
  s.waiter('w1', 101);
  s.run(1, HEAD, 'failure', NOT_ITS_OWN);
  await s.look(1, 3);
  assert.equal(s.wakes.length, 1);
  assert.match(s.wakes[0].note, /two_ships_dock_at_once ran out of time here and passes at main's tip/);
  assert.deepEqual([s.updated, s.runs.length], [[], 1]);
});

test("w11691: every failure another's with its fix open: nobody is woken, and once the fix merges it runs again on today's trunk and merges on green", async (t) => {
  const s = await setup(t);
  s.item('w50', FIX);
  s.waiter('w1', 101);
  s.run(1, HEAD, 'failure', NOT_ITS_OWN);
  // Past the 6 h a run may take, too: nothing runs.
  for (const m of [1, 2, 60, 200, 400, 500]) await s.look(m);
  assert.equal(s.wakes.length, 0);
  assert.equal(s.world.logReads, 1, 'its log is read once');
  assert.deepEqual([s.updated, s.runs.length], [[], 1], 'not run again while the fix is open');
  assert.equal(s.gate('w1')!.waitsFix!.fixes[0].id, 'w50');
  assert.match(s.gate('w1')!.read!.text, /it waits for w50 to merge the fix/);
  s.item('w50', { ...FIX, status: 'done', prs: [{ repo: FFU, number: 50, state: 'merged' }] as never });
  await s.look(501, 504);
  assert.equal(s.wakes.length, 0);
  assert.deepEqual(s.updated, [101], 'main merged in once, one fresh run');
  assert.equal(s.gate('w1')!.waitsFix, undefined);
  Object.assign(s.runs.at(-1)!, { status: 'completed', conclusion: 'success' });
  await s.look(505, 508);
  assert.deepEqual(s.merged, [`${FFU}#101`]);
});

test('w11691: a test that fails again after its fix wakes the worker: one wait a test', async (t) => {
  const s = await setup(t);
  s.item('w50', FIX);
  s.waiter('w1', 101);
  s.run(1, HEAD, 'failure', NOT_ITS_OWN);
  await s.look(1);
  s.item('w50', { ...FIX, prs: [{ repo: FFU, number: 50, state: 'merged' }, { repo: FFU, number: 51, state: 'open' }] as never });
  await s.look(2, 5);
  assert.deepEqual([s.updated, s.wakes.length], [[101], 0]);
  s.logs.set(10010, NOT_ITS_OWN);
  Object.assign(s.runs.at(-1)!, { status: 'completed', conclusion: 'failure' });
  await s.look(6, 9);
  assert.equal(s.wakes.length, 1);
  assert.match(s.wakes[0].note, /failed again after the fix it waited for/);
  assert.deepEqual(s.updated, [101]);
});

test('w11691: a fix that closes unmerged, stalls or takes a day ends the wait and wakes the worker', async (t) => {
  for (const end of [{ status: 'dropped' }, { status: 'stalled' }, undefined] as (Partial<WorkItem> | undefined)[]) {
    const s = await setup(t);
    s.item('w50', FIX);
    s.waiter('w1', 101);
    s.run(1, HEAD, 'failure', NOT_ITS_OWN);
    await s.look(1);
    assert.equal(s.wakes.length, 0);
    if (end) s.item('w50', { ...FIX, ...end });
    await s.look(end ? 2 : 2 + FIX_WAIT_MAX_MS / MIN);
    assert.equal(s.wakes.length, 1, JSON.stringify(end));
    assert.match(s.wakes[0].note, /It waited for a fix of .*w50/);
    assert.deepEqual(s.updated, []);
  }
});

test('w11691: a conflict wakes the worker, while it waits for a fix and when the trunk does not merge in', async (t) => {
  const s = await setup(t);
  s.item('w50', FIX);
  s.waiter('w1', 101);
  s.run(1, HEAD, 'failure', NOT_ITS_OWN);
  await s.look(1);
  s.world.health = { conflict: { base: 'main' } };
  await s.look(4);
  assert.equal(s.wakes.length, 1);
  const c = await setup(t);
  c.item('w50', FIX);
  c.waiter('w1', 101);
  c.run(1, HEAD, 'failure', NOT_ITS_OWN);
  c.conflicts.add(101);
  await c.look(1);
  c.item('w50', { ...FIX, status: 'done', prs: [{ repo: FFU, number: 50, state: 'merged' }] as never });
  await c.look(2, 4);
  assert.equal(c.wakes.length, 1);
  assert.match(c.wakes[0].note, /merging main into it conflicts/);
});

test('w11691: a person who runs it again ends the wait for the fix: the new result is judged by itself', async (t) => {
  const s = await setup(t);
  s.item('w50', FIX);
  s.waiter('w1', 101);
  s.run(1, HEAD, 'failure', NOT_ITS_OWN);
  await s.look(1);
  Object.assign(s.runs[0], { status: 'in_progress', conclusion: null });
  await s.look(4);
  assert.equal(s.gate('w1')!.waitsFix, undefined);
  s.logs.set(10, REAL.own);
  Object.assign(s.runs[0], { status: 'completed', conclusion: 'failure' });
  await s.look(8);
  assert.equal(s.wakes.length, 1);
  assert.match(s.wakes[0].note, /this pull request breaks it/);
});

test('w11691 fixes: the fix itself, a request that waits on this one, a stalled one and a loose name are no fix to wait for', () => {
  const w = (id: string, more: Partial<WorkItem>) => ({ id, title: id, status: 'active', repo: FFU, prs: [], ...more }) as unknown as WorkItem;
  const me = w('w1', { status: 'blocked', blocked: { kind: 'ci', ref: `${FFU}#101`, what: '', at: at(0), by: 'worker s' } as never });
  const find = (fix: WorkItem, mine = me) => openFixes(new Map([mine, fix].map((x) => [x.id, x])), FFU, [DOCK], [mine])?.map((f) => f.id);
  assert.deepEqual(find(w('w50', FIX)), ['w50']);
  assert.deepEqual(find(w('w50', { title: 'ffu: near.rs timeouts', repo: FFU, brief: 'two_ships_dock_at_once runs out of time' })), ['w50'], 'named in its brief');
  assert.equal(find(w('w50', { title: 'Docking', brief: 'keep two_ships_dock_at_once passing' })), undefined, 'a brief that names it for another reason');
  assert.equal(find(w('w50', { title: 'Redesign the near jump gate', brief: 'keep two_ships_dock_at_once passing' })), undefined, 'not about a failure');
  assert.equal(find(w('w50', { title: 'Fix flaky far::tests::two_ships_dock_at_once' })), undefined, "another module's test");
  assert.deepEqual(find(w('w50', { title: 'Fix flaky near::tests::two_ships_dock_at_once' })), ['w50']);
  assert.equal(find(w('w50', { title: 'Fix two_ships_dock_at_once', repo: undefined })), undefined, 'no repo');
  const both = [me, w('w40', { title: 'Fix two_ships_dock_at_once' }), w('w50', FIX)];
  assert.deepEqual(openFixes(new Map(both.map((x) => [x.id, x])), FFU, [DOCK], [me])?.map((f) => f.id), ['w50'], 'the one filed for the test first');
  assert.equal(find(w('w50', { title: 'fix two_ships_dock_at_once_again' })), undefined, 'another test');
  assert.equal(find(w('w50', { ...FIX, status: 'stalled' })), undefined);
  assert.equal(find(w('w50', { ...FIX, prs: [{ repo: FFU, number: 50, state: 'merged' }] as never })), undefined, 'its fix is in already');
  assert.equal(find(w('w50', { ...FIX, status: 'blocked', blocked: { kind: 'request', ref: 'w1', what: '', at: at(0), by: 'worker s' } as never })), undefined, 'waits on this one');
  assert.equal(find(w('w50', { title: 'Port two_ships_dock_at_once to the new harness' })), undefined, 'a title that is not about a failure');
  for (const own of [{ title: 'Fix flaky near::two_ships_dock_at_once' }, { title: 'Fix two_ships_dock_at_once', repo: undefined }, { brief: 'two_ships_dock_at_once hangs' }])
    assert.equal(find(w('w60', FIX), w('w1', { ...own, status: 'blocked' })), undefined, `itself about the test: ${JSON.stringify(own)}`);
  assert.equal(find(w('w60', FIX), w('w1', { ...FIX, status: 'blocked' })), undefined, 'this one is a fix of it itself');
});

test('w11691 guard: a clean merge of the trunk wakes nobody, and waits while the worker is in a turn or has unpushed commits', async (t) => {
  const s = await setup(t);
  s.waiter('w1', 101);
  s.run(1, HEAD, 'failure', '');
  const held = () => s.o.recordCiCancel(FFU, { ref: `${FFU}#101`, head: HEAD, run: 1, since: at(-10), moot: true });
  held();
  s.session('s-w1', { status: 'running' });
  await s.look(1, 5);
  assert.deepEqual([s.updated, s.wakes.length], [[], 0], 'in a turn: its branch stays');
  assert.equal(s.lines.filter((l) => /is in a turn/.test(l)).length, 1, 'said once');
  // Its sandbox holds a commit GitHub has not: asked to push after an hour.
  const git = { branch: 'w1-branch', upstream: 'origin/w1-branch', ahead: 1, dirty: 3, untracked: 0, at: at(0) };
  s.store.machines.set('m3', { id: 'm3', sandboxes: [{ id: 'sb1', git }] } as never);
  s.session('s-w1', { machineId: 'm3', machineSandbox: 'sb1' });
  await s.look(6, 20);
  assert.deepEqual([s.updated, s.wakes.length], [[], 0], 'unpushed: its branch stays');
  // Pushed: files not committed do not hold it.
  git.ahead = 0;
  await s.look(21, 24);
  assert.deepEqual([s.updated, s.wakes.length], [[101], 0], 'a clean merge, its worker asleep');

  const u = await setup(t);
  u.waiter('w1', 101);
  u.run(1, HEAD, 'failure', '');
  u.o.recordCiCancel(FFU, { ref: `${FFU}#101`, head: HEAD, run: 1, since: at(-10), moot: true });
  u.store.machines.set('m3', { id: 'm3', sandboxes: [{ id: 'sb1', git: { ...git, ahead: 1 } }] } as never);
  u.session('s-w1', { machineId: 'm3', machineSandbox: 'sb1' });
  await u.look(1, 70);
  assert.equal(u.wakes.length, 1);
  assert.match(u.wakes[0].note, /not pushed.*ff-pr push/);
  assert.deepEqual(u.updated, []);
});

test('w11691 guard: a branch in use takes no other pull request\'s turn, and a worker in a turn for an hour is told', async (t) => {
  const s = await setup(t);
  for (const x of s.pool.slice(1)) x.busy = true;
  const other = 'b'.repeat(40);
  s.waiter('w1', 101);
  s.waiter('w2', 102, other);
  s.heads.set(102, other);
  s.run(1, HEAD, 'failure', '');
  s.run(2, other, 'failure', '');
  s.o.recordCiCancel(FFU, { ref: `${FFU}#101`, head: HEAD, run: 1, since: at(-20), moot: true });
  s.o.recordCiCancel(FFU, { ref: `${FFU}#102`, head: other, run: 2, since: at(-10), moot: true });
  s.session('s-w1', { status: 'waiting_permission' });
  await s.look(1, 4);
  assert.deepEqual([s.updated, s.wakes.length], [[102], 0]);
  await s.look(5, 70);
  assert.deepEqual(s.wakes.map((x) => x.sid), ['s-w1']);
  assert.match(s.wakes[0].note, /is in a turn, for an hour now/);
  assert.deepEqual(s.updated, [102]);
});

test('w11691 guard: the freshness check before a merge does not move the branch of a worker in a turn', async (t) => {
  let asked = 0;
  const s = await setup(t, { freshCheck: async () => (asked++, { action: 'merge' }) });
  s.waiter('w1', 101);
  s.run(1, HEAD, 'success');
  s.session('s-w1', { status: 'running' });
  await s.look(1, 5);
  assert.deepEqual([asked, s.merged, s.wakes.length], [0, [], 0]);
  s.session('s-w1');
  await s.look(6, 8);
  assert.deepEqual([asked, s.merged], [1, [`${FFU}#101`]]);
  // Not stale: nothing would move, so nothing waits.
  const f = await setup(t, { freshCheck: async () => assert.fail('it may move the branch'), freshAssess: async () => ({ action: 'merge' }) });
  f.waiter('w1', 101);
  f.run(1, HEAD, 'success');
  f.session('s-w1', { status: 'running' });
  await f.look(1);
  assert.deepEqual(f.merged, [`${FFU}#101`]);
});

test('w11691: a red run that cannot be looked into wakes its worker, and stops no other request', async (t) => {
  const s = await setup(t);
  const other = 'b'.repeat(40);
  s.item('w50', FIX);
  s.waiter('w1', 101);
  s.waiter('w2', 102, other);
  s.heads.set(102, other);
  s.run(1, HEAD, 'failure', NOT_ITS_OWN);
  s.run(2, other, 'failure', REAL.own);
  const note = s.o.noteOnWork.bind(s.o);
  s.o.noteOnWork = (w, line) => {
    if (w.id === 'w1') throw new Error('disk full');
    return note(w, line);
  };
  t.after(() => void (s.o.noteOnWork = note));
  await s.look(1, 2);
  assert.ok(s.wakes.some((x) => x.sid === 's-w2'));
});
