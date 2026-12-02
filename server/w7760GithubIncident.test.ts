// w7760: during a GitHub Actions or Webhooks incident (githubstatus.com), a ci gate whose head has no run does not wake its
// worker every 10 minutes: it keeps waiting with backoff and says so once in the ledger naming the incident; a run that
// appears is waited on as ever, and with still none the worker is woken 10 minutes after the incident ends. With no
// incident, or the status page unreachable, as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLOCKER_STUCK_MS, blockerVerdict, CI_NO_RUN_MS, type BlockerFacts } from '../shared/blockers.ts';
import type { WorkBlocker } from '../shared/types.ts';
import { ciIncidentsIn, GithubStatus, GITHUB_STATUS_URL, STATUS_STALE_MS, type GithubStatusRead } from './githubStatus.ts';
import { BlockerWatch, ghChecks, INCIDENT_READ_MAX_MS } from './blockerWatch.ts';
import type { RunResult } from './proc.ts';
import { agentsRoom, mergeOnGreenArm, ownPrs, putRequests, setupOnMachine, startedFor } from './orchestratorsTestKit.ts';

// The shape githubstatus.com answered on 2026-12-02 at 17:20Z (cut to the fields read), plus an unrelated Copilot incident.
const ACTIONS = {
  id: '121bhnw0ptrb',
  name: 'Incident with Webhooks and Actions',
  status: 'investigating',
  shortlink: 'https://stspg.io/1vhl5mtky7g3',
  components: [{ name: 'Webhooks' }, { name: 'Issues' }, { name: 'Actions' }],
  incident_updates: [{ affected_components: [{ name: 'Actions' }] }],
};
const COPILOT = { id: '4vb3myg6142y', name: 'Disruption with some GitHub services', status: 'investigating', shortlink: 'https://stspg.io/pf9wn8kj0jh1', components: [{ name: 'Copilot AI Model Providers' }] };
const INCIDENT = { id: ACTIONS.id, name: ACTIONS.name, url: ACTIONS.shortlink };

test('w7760: ciIncidentsIn keeps only Actions or Webhooks incidents and refuses another shape', () => {
  assert.deepEqual(ciIncidentsIn({ incidents: [COPILOT, ACTIONS] }), [INCIDENT]);
  assert.deepEqual(ciIncidentsIn({ incidents: [] }), []);
  // Named only in an update's affected components, or (no component at all) by its name.
  assert.equal(ciIncidentsIn({ incidents: [{ ...ACTIONS, components: [] }] })!.length, 1);
  assert.deepEqual(ciIncidentsIn({ incidents: [{ id: 'x1', name: 'Delays in Actions runs', status: 'identified' }] }), [{ id: 'x1', name: 'Delays in Actions runs', url: 'https://www.githubstatus.com/incidents/x1' }]);
  assert.deepEqual(ciIncidentsIn({ incidents: [{ ...ACTIONS, status: 'resolved' }] }), []);
  assert.equal(ciIncidentsIn({ page: {} }), undefined);
  assert.equal(ciIncidentsIn(null), undefined);
});

test('w7760: GithubStatus reads the unresolved incidents once a minute, fails open quickly, and notes when an incident ends', async () => {
  let now = Date.parse('2026-12-02T17:00:00Z');
  let body: unknown = { incidents: [ACTIONS] };
  let fail: Error | undefined;
  const urls: string[] = [];
  const signals: AbortSignal[] = [];
  const s = new GithubStatus({
    now: () => now,
    fetch: async (url, init) => {
      urls.push(url);
      signals.push(init.signal);
      if (fail) throw fail;
      return { ok: true, status: 200, json: async () => body };
    },
  });
  const [a, b] = await Promise.all([s.read(), s.read()]);
  assert.deepEqual(a, { open: [INCIDENT], at: now });
  assert.equal(b, a, 'two waits at once: one read');
  assert.deepEqual(urls, [GITHUB_STATUS_URL]);
  assert.ok(signals[0] instanceof AbortSignal, 'every read carries a timeout signal');
  now += 30_000;
  await s.read();
  assert.equal(urls.length, 1, 'cached for a minute');
  // The incident ends: the next read after the cache notes when.
  now += 31_000;
  body = { incidents: [COPILOT] };
  assert.deepEqual(await s.read(), { open: [], resolvedAt: now, at: now });
  // A failed read within 5 min of the last good one serves that answer (one blip does not wake every held worker).
  const good = await s.read();
  now += 61_000;
  fail = new Error('The operation was aborted due to timeout');
  assert.equal(await s.read(), good, 'a blip: the last good answer, 61 s old');
  // Unreachable past STATUS_STALE_MS, or another shape: undefined (fail open), and not tried again within the minute.
  now += STATUS_STALE_MS;
  assert.equal(await s.read(), undefined);
  now += 10_000;
  assert.equal(await s.read(), undefined);
  assert.equal(urls.length, 4, 'a failed read is not repeated within the minute');
  now += 61_000;
  fail = undefined;
  body = '<html>maintenance</html>';
  assert.equal(await s.read(), undefined);
  // An incident seen open hours ago and gone now is no fresh end: no resolvedAt from a stale memory.
  let t2 = 0;
  let b2: unknown = { incidents: [ACTIONS] };
  const s2 = new GithubStatus({ now: () => t2, fetch: async () => ({ ok: true, status: 200, json: async () => b2 }) });
  await s2.read();
  t2 += 3 * 3_600_000;
  b2 = { incidents: [] };
  assert.equal((await s2.read())!.resolvedAt, undefined);
  const http = new GithubStatus({ fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }) });
  assert.equal(await http.read(), undefined);
});

test('w7760: the no-run verdict holds while an incident is open and for 10 minutes after it ends; with no status known, as before', () => {
  const NOW = Date.parse('2026-12-02T17:30:00Z');
  const ref = 'Final-Factory/ff-factory#1864';
  const gate: WorkBlocker = { kind: 'ci', ref, what: 'CI on #1864', at: new Date(NOW - 40 * 60_000).toISOString(), by: 'worker abc12345' };
  const f = (github?: BlockerFacts['github']): BlockerFacts => ({
    now: NOW,
    work: () => undefined,
    ci: () => ({ done: false, text: `${ref} has no workflow runs yet`, none: true }),
    prHealth: () => ({ state: 'open', head: 'c0ffee1234', headSeenAt: NOW - 30 * 60_000 }),
    ...(github ? { github } : {}),
  });
  const held = blockerVerdict(gate, f({ open: [INCIDENT] }));
  assert.equal(held.state, 'open');
  assert.deepEqual(held.incident, INCIDENT);
  assert.ok(held.why.includes('"Incident with Webhooks and Actions" (https://stspg.io/1vhl5mtky7g3)'), held.why);
  // Ended 4 minutes ago: still waiting; ended 10 minutes ago: the worker is woken with today's words.
  assert.equal(blockerVerdict(gate, f({ open: [], resolvedAt: NOW - 4 * 60_000 })).state, 'open');
  assert.match(blockerVerdict(gate, f({ open: [], resolvedAt: NOW - CI_NO_RUN_MS })).why, /^no CI run exists for PR #1864's head c0ffee1 30 min after it was pushed/);
  assert.equal(blockerVerdict(gate, f({ open: [], resolvedAt: NOW - 4 * 60_000 })).ended, true);
  // The hold never outlasts the ci gate's own limit from the push (6 h): then the worker is woken as before.
  const old: BlockerFacts = { ...f({ open: [INCIDENT] }), prHealth: () => ({ state: 'open', head: 'c0ffee1234', headSeenAt: NOW - BLOCKER_STUCK_MS.ci! }) };
  assert.equal(blockerVerdict(gate, old).state, 'clear');
  // A restart that saw the head only recently does not reset the cap: the gate's own time (in the ledger) counts too.
  const restartedLate: BlockerFacts = { ...f({ open: [INCIDENT] }), prHealth: () => ({ state: 'open', head: 'c0ffee1234', headSeenAt: NOW - 20 * 60_000 }) };
  assert.equal(blockerVerdict({ ...gate, at: new Date(NOW - BLOCKER_STUCK_MS.ci!).toISOString() }, restartedLate).state, 'clear');
  // An incident that ended before the push changes nothing.
  assert.equal(blockerVerdict(gate, f({ open: [], resolvedAt: NOW - 50 * 60_000 })).state, 'clear');
  // No incident, or the status unknown (unreachable): exactly as before.
  assert.equal(blockerVerdict(gate, f({ open: [] })).state, 'clear');
  assert.equal(blockerVerdict(gate, f()).state, 'clear');
  // A run that exists is never held by an incident: done clears, running waits as ever.
  assert.equal(blockerVerdict(gate, { ...f({ open: [INCIDENT] }), ci: () => ({ done: true, text: 'all passed' }) }).why, 'all passed');
});

/** A ci-gated request w1 on #1864 with its worker started, and a watch whose CI never has a run until `run` is set. */
async function gated(t: Parameters<typeof setupOnMachine>[0], status: () => Promise<GithubStatusRead | undefined>) {
  const env = await setupOnMachine(t);
  const { store, agents, o } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1' }]);
  const pr = 'Final-Factory/ff-factory#1864';
  const a = await startedFor(env, 'w1');
  await a.h.blocked_on!({ prs: [`ci:${pr}`], what: 'CI on #1864' });
  const s = { clock: Date.now(), reads: 0, run: false };
  const watch = new BlockerWatch({
    store,
    orchestrators: o,
    now: () => s.clock,
    githubStatus: status,
    ci: async (ref) => {
      s.reads++;
      return s.run ? { done: false, text: `1 of 1 workflow runs on ${ref} still running` } : { done: false, text: `${ref} has no workflow runs yet`, none: true };
    },
    prHealth: async () => ({ state: 'open', head: 'c0ffee1234' }),
  });
  t.after(() => void agents.waker.cancel(a.id));
  return { ...env, s, watch, a };
}

test('w7760: an open GitHub Actions incident holds the no-run wake, logs it once with its name and link, backs off, and wakes 10 min after it ends', async (t) => {
  let open = true;
  const { store, s, watch } = await gated(t, async () => ({ open: open ? [INCIDENT] : [], ...(open ? {} : { resolvedAt: endedAt }), at: s.clock }));
  let endedAt = 0;
  await watch.tick();
  s.clock += 11 * 60_000;
  assert.equal((await watch.tick()).has('w1'), false, 'incident open: no wake at 11 min');
  const logged = () => store.work.get('w1')!.log.filter((l) => l.includes('waiting on GitHub'));
  assert.equal(logged().length, 1);
  assert.ok(logged()[0].includes('"Incident with Webhooks and Actions" (https://stspg.io/1vhl5mtky7g3)'), logged()[0]);
  // An hour of 1-minute looks: still Blocked, the ledger line still once, and the CI reads back off to every 10 min.
  const before = s.reads;
  for (let i = 0; i < 60; i++) {
    s.clock += 60_000;
    assert.equal((await watch.tick()).has('w1'), false);
  }
  assert.equal(store.work.get('w1')!.status, 'blocked');
  assert.equal(logged().length, 1, 'one ledger line per incident');
  assert.ok(s.reads - before <= 9, `backoff: ${s.reads - before} reads in an hour (30 at the plain 2-min pace)`);
  assert.equal(INCIDENT_READ_MAX_MS, 10 * 60_000);
  // It ends: the log says so, 9 min later still nothing, past 10 min (and the next read) the worker is woken as today.
  open = false;
  endedAt = s.clock;
  s.clock += 60_000;
  await watch.tick();
  assert.equal(store.work.get('w1')!.log.filter((l) => l.includes("GitHub's Actions/Webhooks incident ended at")).length, 1);
  let woke: string | undefined;
  for (let i = 0; i < 20 && !woke; i++) {
    s.clock += 60_000;
    woke = (await watch.tick()).get('w1');
    if (s.clock - endedAt < CI_NO_RUN_MS) assert.equal(woke, undefined, `${(s.clock - endedAt) / 60_000} min after it ended`);
  }
  assert.match(woke ?? '', /^clear: no CI run exists for PR #1864's head c0ffee1/);
  assert.ok(s.clock - endedAt <= CI_NO_RUN_MS + INCIDENT_READ_MAX_MS, 'woken within one backed-off read after the 10 min');
  assert.equal(store.work.get('w1')!.status, 'active');
});

test('w7760: during an incident, a run that appears ends the no-run wait (the gate then waits on that run as ever)', async (t) => {
  const { store, s, watch } = await gated(t, async () => ({ open: [INCIDENT], at: s.clock }));
  await watch.tick();
  s.clock += 15 * 60_000;
  assert.equal((await watch.tick()).has('w1'), false);
  s.run = true;
  for (let i = 0; i < 12; i++) {
    s.clock += 60_000;
    await watch.tick();
  }
  const w = store.work.get('w1')!;
  assert.match(w.blocked!.read?.text ?? '', /still running/, 'the run is read within the backed-off interval');
  assert.equal(w.status, 'blocked', 'it waits on the run, not woken');
  assert.equal(w.log.filter((l) => l.includes('(w7760)')).length, 1, 'only the incident line: no "ended" line while it is open');
});

test('w7760: end to end with GithubStatus: the incident ends on the status page, the worker is woken 10 min later; a portal restart does not log it twice', async (t) => {
  let body: unknown = { incidents: [ACTIONS] };
  let clock = 0;
  const gh = new GithubStatus({ now: () => clock, fetch: async () => ({ ok: true, status: 200, json: async () => body }) });
  const { store, s, watch, o } = await gated(t, () => gh.read());
  clock = s.clock;
  const step = async (ms: number) => {
    s.clock += ms;
    clock = s.clock;
    return (await watch.tick()).get('w1');
  };
  await step(0);
  assert.equal(await step(11 * 60_000), undefined);
  // A restart: a new watch over the same ledger sees the head afresh; once it holds (past 10 min) it writes no second line
  // for the same incident. Negative control: with that line gone from the log, a third new watch writes it again.
  const restarted = () => new BlockerWatch({ store, orchestrators: o, now: () => s.clock, githubStatus: () => gh.read(), ci: async (ref) => ({ done: false, text: `${ref} has no workflow runs yet`, none: true }), prHealth: async () => ({ state: 'open', head: 'c0ffee1234' }) });
  const lines = () => store.work.get('w1')!.log.filter((l) => l.includes('waiting on GitHub'));
  const again = restarted();
  await again.tick();
  for (let i = 0; i < 12; i++) {
    s.clock += 60_000;
    clock = s.clock;
    assert.equal((await again.tick()).has('w1'), false);
  }
  assert.equal(lines().length, 1, 'no second line after the restart');
  const w = store.work.get('w1')!;
  w.log = w.log.filter((l) => !l.includes('waiting on GitHub'));
  const third = restarted();
  await third.tick();
  s.clock += 11 * 60_000;
  clock = s.clock;
  await third.tick();
  assert.equal(lines().length, 1, 'control: the line is written when the log lacks it');
  body = { incidents: [] };
  let woke: string | undefined;
  const endedBy = s.clock + 2 * 60_000;
  for (let i = 0; i < 25 && !woke; i++) woke = await step(60_000);
  assert.match(woke ?? '', /^clear: no CI run exists for PR #1864/);
  assert.ok(s.clock - endedBy >= CI_NO_RUN_MS - 60_000, `woken ${(s.clock - endedBy) / 60_000} min after the end`);
});

test('w7760: a status read that hangs past its timeout gives up (fail open) instead of holding the watch', async () => {
  const s = new GithubStatus({ timeoutMs: 50, fetch: () => new Promise(() => undefined) });
  const t0 = Date.now();
  assert.equal(await s.read(), undefined);
  assert.ok(Date.now() - t0 < 2_000, `${Date.now() - t0} ms`);
});

test('w7760: with no incident open, or the status page unreachable, the no-run wake comes at 10 min exactly as before', async (t) => {
  for (const status of [async () => ({ open: [], at: Date.now() }), async () => undefined, async () => Promise.reject(new Error('ECONNREFUSED'))] as (() => Promise<GithubStatusRead | undefined>)[]) {
    const { store, s, watch } = await gated(t, status);
    await watch.tick();
    s.clock += 9 * 60_000;
    assert.equal((await watch.tick()).has('w1'), false);
    s.clock += 2 * 60_000;
    assert.match((await watch.tick()).get('w1')!, /^clear: no CI run exists for PR #1864's head c0ffee1 11 min after it was pushed/);
    assert.equal(store.work.get('w1')!.log.filter((l) => l.includes('waiting on GitHub')).length, 0);
  }
});

test("w7760: a hand-started run at the head ends the wait, and merge on green does not merge on it (the PR's own workflows may not have run)", async (t) => {
  const head = 'abc1234def5678';
  const pr = 'Final-Factory/ff-factory#1859';
  const runs: { id: number; name: string; event: string; status: string; conclusion: string | null; head_sha: string }[] = [];
  const run = async (cmd: string, args: string[]): Promise<RunResult> => {
    const line = [cmd, ...args.filter((a) => a !== '-i')].join(' ');
    const out = /statusCheckRollup/.test(line) ? { state: 'OPEN', statusCheckRollup: [], headRefOid: head }
      : /actions\/runs\?head_sha=/.test(line) ? { total_count: 0, workflow_runs: [] }
      : /actions\/runs\?per_page=100$/.test(line) ? { workflow_runs: runs }
      : /check-suites/.test(line) ? { check_suites: [] } : undefined;
    return out ? { code: 0, stdout: JSON.stringify(out), stderr: '' } : { code: 1, stdout: '', stderr: `unexpected: ${line}` };
  };
  const own = ownPrs(head);
  const env = await setupOnMachine(t);
  const { store, agents, o } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1' }]);
  mergeOnGreenArm(o, (id) => id === 'w1');
  const merges: string[] = [];
  const watch = new BlockerWatch({ store, orchestrators: o, prHealth: own, ci: (ref) => ghChecks(ref, run), merge: async (ref) => void merges.push(ref) });
  env.agents.prHealth = own;
  const a = await startedFor(env, 'w1');
  await a.h.blocked_on!({ request: 'w1', prs: [`ci:${pr}`], head, what: 'CI on PR #1859' });
  await a.h.blocked_on!({ request: 'w1', prs: [`ci:${pr}`], head, what: 'CI on PR #1859', merge_on_green: 'DONE: w1\nLearned: nothing new' });
  assert.ok(store.work.get('w1')!.blocked!.mergeOnGreen, 'armed');
  runs.push({ id: 46934279952, name: 'CI', event: 'workflow_dispatch', status: 'completed', conclusion: 'success', head_sha: head });
  await watch.tick();
  assert.deepEqual(merges, [], 'not merged by FF Factory');
  const w = store.work.get('w1')!;
  assert.notEqual(w.status, 'blocked', "the wait ended on the run's finish");
  assert.notEqual(w.status, 'done');
  assert.ok(w.log.some((l) => /unblocked .*all 1 workflow runs passed .*started by hand; FF Factory does not/.test(l)), w.log.slice(-3).join(' | '));
  void agents.waker.cancel(a.id);
});
