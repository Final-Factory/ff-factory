// w9813: the fleet's GitHub throttle (shared/ghThrottle.ts, server/ghThrottleHub.ts, machine/ghThrottleClient.ts), and the
// burst it is for: N workers fanning out run-history reads at once while the portal polls CI and merges, against a fake
// GitHub that refuses like the real one (900 points a minute, 100 at once), with and without the throttle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyGh, GhThrottle, outcomeOf, throttleLine, type GhLane } from '../shared/ghThrottle.ts';
import { ghRpc, resetGhThrottle, setThrottleWaitLog, throttledRun, runsOf, jobsOf, type ThrottleClock } from './ghThrottleHub.ts';
import { withGhThrottle, slowWatch, rateLimitOutcome, workerLane, type GhExecResult, type ThrottleDeps } from '../machine/ghThrottleClient.ts';
import type { RunResult } from './proc.ts';

// ---------------------------------------------------------------- what a command costs and which lane it takes

test('classifyGh: lanes and costs of the commands workers and the portal run', () => {
  assert.equal(classifyGh(['auth', 'status']).free, true);
  assert.equal(classifyGh(['api', 'rate_limit']).free, true);
  assert.deepEqual(pick(classifyGh(['pr', 'merge', '12', '--squash'])), { lane: 'merge', cost: 5, read: false });
  assert.deepEqual(pick(classifyGh(['run', 'list', '-L', '400'])), { lane: 'bulk', cost: 5, read: true });
  assert.deepEqual(pick(classifyGh(['run', 'list', '-L', '20'])), { lane: 'worker', cost: 2, read: true });
  assert.deepEqual(pick(classifyGh(['api', 'repos/o/r/actions/runs', '--paginate'])), { lane: 'bulk', cost: 10, read: true });
  assert.deepEqual(pick(classifyGh(['api', '-X', 'POST', 'repos/o/r/issues'])), { lane: 'worker', cost: 5, read: false });
  assert.deepEqual(pick(classifyGh(['api', 'repos/o/r/issues', '-f', 'title=x'])), { lane: 'worker', cost: 5, read: false });
  assert.equal(classifyGh(['api', 'search/code?q=x']).bucket, 'code_search');
  assert.equal(classifyGh(['run', 'watch', '1']).long, true);
  assert.equal(classifyGh(['pr', 'checks', '5', '--watch']).long, true);
});

const pick = (c: ReturnType<typeof classifyGh>) => ({ lane: c.lane, cost: c.cost, read: c.read });

test('outcomeOf: a refusal, its retry-after and its budget, from what gh printed', () => {
  assert.equal(outcomeOf(0, '').kind, 'ok');
  assert.equal(outcomeOf(1, 'HTTP 404: Not Found').kind, 'error');
  assert.deepEqual(outcomeOf(1, 'gh: API rate limit exceeded for user ID 10092359. (HTTP 403)'), { kind: 'limited' });
  const o = outcomeOf(1, 'HTTP 403: You have exceeded a secondary rate limit', 'HTTP/2.0 403 Forbidden\r\nRetry-After: 60\r\nX-Ratelimit-Remaining: 4400\r\nX-Ratelimit-Reset: 1797607527\r\nX-Ratelimit-Resource: core\r\n\r\n{}');
  assert.equal(o.kind, 'limited');
  assert.equal(o.retryAfterS, 60);
  assert.equal(o.remaining, 4400);
  assert.deepEqual(rateLimitOutcome({ resources: { core: { remaining: 0, reset: 100 }, graphql: { remaining: 5000, reset: 200 } } }), { kind: 'limited', remaining: 0, resetS: 100, resource: 'core' });
  assert.equal(rateLimitOutcome({ resources: { core: { remaining: 4000, reset: 100 } } }), undefined);
});

test('slowWatch and workerLane: watches poll every 30 s; a worker never takes the portal lane', () => {
  assert.deepEqual(slowWatch(['run', 'watch', '1'], classifyGh(['run', 'watch', '1'])), ['run', 'watch', '1', '--interval', '30']);
  assert.deepEqual(slowWatch(['run', 'watch', '1', '-i', '5'], classifyGh(['run', 'watch', '1'])), ['run', 'watch', '1', '-i', '5']);
  assert.equal(workerLane(classifyGh(['run', 'list']), { FF_GH_LANE: 'portal' }), 'worker');
  assert.equal(workerLane(classifyGh(['pr', 'view', '1']), { FF_GH_LANE: 'merge' }), 'merge');
});

// ---------------------------------------------------------------- the throttle's rules

test('a merge goes ahead while workers and bulk readers have the account full', () => {
  const t = new GhThrottle();
  let now = 1_000_000;
  // Workers take every slot and point their lanes may.
  let workers = 0;
  for (let i = 0; i < 1000; i++) if (t.acquire('a', 'worker', 1, now, `w${i}`).lease) workers++;
  let bulk = 0;
  for (let i = 0; i < 1000; i++) if (t.acquire('a', 'bulk', 5, now, `b${i}`).lease) bulk++;
  assert.equal(workers, 6, 'six worker commands at once');
  assert.equal(bulk, 0, 'bulk keeps five slots free: none while six workers run');
  const m = t.acquire('a', 'merge', 5, now, 'merge');
  assert.ok(m.lease, 'the merge goes at once');
  const p = t.acquire('a', 'portal', 1, now, 'ci');
  assert.ok(p.lease, 'the portal CI read goes at once');
  // A minute of worker points (300) is spent: workers wait, the portal and merges do not.
  now += 2000;
  const t2 = new GhThrottle();
  for (let i = 0; i < 300; i++) {
    const g = t2.acquire('a', 'worker', 1, now, 'w');
    assert.ok(g.lease);
    t2.release('a', g.lease!, { kind: 'ok' }, now);
  }
  const w = t2.acquire('a', 'worker', 1, now, 'w');
  assert.ok(w.waitMs && w.waitMs > 50_000, `worker waits for the minute (${w.waitMs} ms)`);
  assert.ok(t2.acquire('a', 'portal', 1, now, 'ci').lease);
  assert.ok(t2.acquire('a', 'merge', 5, now, 'm').lease);
});

test('a refusal from GitHub stops everyone but one merge until its wait is over, and backs off', () => {
  const t = new GhThrottle();
  const now = 5_000_000;
  const g = t.acquire('a', 'worker', 1, now, 'w')!;
  t.release('a', g.lease!, { kind: 'limited' }, now);
  assert.equal(t.load('a', now).coolMs, 60_000);
  assert.ok(t.acquire('a', 'portal', 1, now + 1000, 'p').waitMs);
  const m = t.acquire('a', 'merge', 5, now + 1000, 'm');
  assert.ok(m.lease, 'one merge may try');
  assert.ok(t.acquire('a', 'merge', 5, now + 1000, 'm2').waitMs, 'but only one at a time');
  t.release('a', m.lease!, { kind: 'limited' }, now + 2000);
  assert.equal(t.load('a', now + 2000).coolMs, 60_000, 'a refusal inside the wait starts the same wait again, not a doubled one');
  // After the wait, the next refusal doubles it; retry-after wins over the back-off; a spent hour waits for its reset.
  const later = now + 63_000;
  t.note('a', { kind: 'limited' }, later);
  assert.equal(t.load('a', later).coolMs, 120_000);
  t.note('b', { kind: 'limited', retryAfterS: 30 }, later);
  assert.equal(t.load('b', later).coolMs, 30_000);
  t.note('c', { kind: 'limited', remaining: 0, resetS: later / 1000 + 600 }, later);
  assert.equal(t.load('c', later).coolMs, 600_000);
});

test('the hourly reserve keeps the last calls for merges and the portal', () => {
  const t = new GhThrottle();
  const now = 9_000_000;
  t.note('a', { kind: 'ok', remaining: 700, resetS: now / 1000 + 900 }, now);
  assert.ok(t.acquire('a', 'worker', 1, now, 'w').waitMs, 'workers wait below 750');
  assert.ok(t.acquire('a', 'portal', 1, now, 'p').lease);
  assert.ok(t.acquire('a', 'merge', 5, now, 'm').lease);
});

test('code search keeps under GitHub\'s 10 a minute', () => {
  const t = new GhThrottle();
  const now = 1e7;
  let n = 0;
  for (let i = 0; i < 20; i++) {
    const g = t.acquire('a', 'worker', 1, now + i, 'w', 'code_search');
    if (g.lease) {
      n++;
      t.release('a', g.lease, { kind: 'ok' }, now + i);
    }
  }
  assert.equal(n, 8);
});

test('throttleLine names each account\'s lanes, waits and refusals', () => {
  const t = new GhThrottle();
  const g = t.acquire('lothsahn', 'merge', 5, 0, 'm');
  t.release('lothsahn', g.lease!, { kind: 'ok' }, 0);
  assert.match(throttleLine(t.takeStats()), /lothsahn: merge 1 \(5 pts\)/);
});

test('a download gives its bulk slot back as it starts; a portal call that waited a minute or more is logged with who it was', async (t) => {
  assert.equal(classifyGh(['run', 'download', '1', '-n', 'player']).long, true);
  const lines: string[] = [];
  setThrottleWaitLog((l) => lines.push(l));
  t.after(() => {
    setThrottleWaitLog((l) => console.log(l));
    resetGhThrottle();
  });
  resetGhThrottle();
  let now = 1_000_000;
  const clock: ThrottleClock = { now: () => now, sleep: async (ms) => void (now += ms) };
  // Two downloads of minutes at once: once started, neither holds a bulk slot, so a bulk read goes at once.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const slow = async (): Promise<RunResult> => (await held, { code: 0, stdout: '', stderr: '' });
  const d1 = throttledRun('a', ['run', 'download', '1'], 'w1 download', slow, { clock });
  const d2 = throttledRun('a', ['run', 'download', '2'], 'w2 download', slow, { clock });
  await new Promise((r) => setImmediate(r));
  const start = now;
  await throttledRun('a', ['run', 'list', '-L', '400'], 'portal: history', async () => ({ code: 0, stdout: '[]', stderr: '' }), { clock });
  assert.equal(now - start, 0, 'no wait behind the downloads');
  release();
  await Promise.all([d1, d2]);
  assert.deepEqual(lines, []);
  // The bulk lane's two slots held by two lists that never end: a third waits, and is logged once it has its turn.
  resetGhThrottle();
  const hub = new GhThrottle();
  resetGhThrottle(hub);
  hub.acquire('a', 'bulk', 5, now, 'x');
  hub.acquire('a', 'bulk', 5, now, 'y');
  await throttledRun('a', ['run', 'list', '-L', '400'], 'CI history', async () => ({ code: 0, stdout: '[]', stderr: '' }), { clock });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^github throttle \(w9813\): CI history waited \d+ s in the bulk lane of a/);
});

// ---------------------------------------------------------------- the hub's RPC and cached history

test('gh_permit: a worker asking for the portal lane gets the worker lane; gh_done gives the lease back', async () => {
  resetGhThrottle();
  const d = { accountOf: () => 'acct', runner: () => async () => ({ code: 0, stdout: '', stderr: '' }), now: () => 1000 };
  const g = JSON.parse(await ghRpc('gh_permit', 's1', { fp: 'abcdef123456', lane: 'portal', cost: 1 }, d));
  assert.equal(g.account, 'acct');
  assert.ok(g.lease);
  await ghRpc('gh_done', 's1', { account: 'acct', lease: g.lease, outcome: { kind: 'ok' } }, d);
  await assert.rejects(ghRpc('gh_permit', 's1', { fp: 'TOKEN-VALUE' }, d), /fingerprint/);
  await assert.rejects(ghRpc('gh_runs', 's1', { repo: 'someone/else' }, d), /Final-Factory/);
});

test('gh_runs reads a history once for many workers and serves smaller limits from it; gh_jobs keeps finished runs', async () => {
  resetGhThrottle();
  let calls = 0;
  const run = async (_c: string, args: string[]): Promise<RunResult> => {
    calls++;
    const page = Number(/[?&]page=(\d+)/.exec(args[1])![1]);
    if (args[1].includes('/jobs')) return { code: 0, stdout: JSON.stringify({ jobs: [{ id: 1, run_id: 7, name: 'build', status: 'completed', conclusion: 'success', steps: [] }] }), stderr: '' };
    const n = page <= 3 ? 100 : 40;
    return { code: 0, stdout: JSON.stringify({ workflow_runs: Array.from({ length: n }, (_, i) => ({ id: page * 1000 + i, status: 'completed' })) }), stderr: '' };
  };
  const q = { limit: 400 };
  const all = await Promise.all(Array.from({ length: 6 }, () => runsOf('Final-Factory/ffu', q, run, () => 0)));
  assert.equal(all[0].runs.length, 340);
  assert.equal(calls, 4, 'six readers, one read of four pages');
  const small = await runsOf('Final-Factory/ffu', { limit: 50 }, run, () => 1000);
  assert.equal(small.runs.length, 50);
  assert.equal(calls, 4, 'a smaller limit is served from the cache');
  const j1 = await jobsOf('Final-Factory/ffu', [7], run);
  const j2 = await jobsOf('Final-Factory/ffu', [7], run);
  assert.equal(j1.read, 1);
  assert.equal(j2.cached, 1);
});

// ---------------------------------------------------------------- the burst, simulated

/** Virtual time: sleeps resolve in time order once every pending promise has settled. */
class Sim implements ThrottleClock {
  t = 0;
  private q: { at: number; seq: number; fn: () => void }[] = [];
  private seq = 0;
  now = () => this.t;
  sleep = (ms: number) =>
    new Promise<void>((r) => {
      const e = { at: this.t + Math.max(0, ms), seq: this.seq++, fn: r };
      let i = this.q.length;
      while (i > 0 && (this.q[i - 1].at > e.at || (this.q[i - 1].at === e.at && this.q[i - 1].seq > e.seq))) i--;
      this.q.splice(i, 0, e);
    });
  async run(done: () => boolean, maxMs: number) {
    for (;;) {
      await new Promise((r) => setImmediate(r));
      if (done() || !this.q.length || this.t > maxMs) return;
      const e = this.q.shift()!;
      this.t = e.at;
      e.fn();
    }
  }
}

/** GitHub as it refused on 2026-12-18: 900 points in any minute and 100 at once per account; past that a 403 for every call until the minute clears. */
class FakeGithub {
  window: [number, number][] = [];
  inFlight = 0;
  maxInFlight = 0;
  maxPerMin = 0;
  calls = 0;
  refused = 0;
  refusedByLane: Record<string, number> = {};
  private readonly sim: Sim;
  constructor(sim: Sim) {
    this.sim = sim;
  }
  async call(cost: number, lane: string): Promise<RunResult> {
    const now = this.sim.t;
    while (this.window.length && now - this.window[0][0] >= 60_000) this.window.shift();
    const used = this.window.reduce((a, w) => a + w[1], 0);
    this.calls++;
    if (used + cost > 900 || this.inFlight >= 100) {
      this.refused++;
      this.refusedByLane[lane] = (this.refusedByLane[lane] ?? 0) + 1;
      await this.sim.sleep(100);
      return { code: 1, stdout: '', stderr: 'gh: API rate limit exceeded for user ID 10092359. (HTTP 403)\n' };
    }
    this.window.push([now, cost]);
    this.maxPerMin = Math.max(this.maxPerMin, used + cost);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await this.sim.sleep(400);
    this.inFlight--;
    return { code: 0, stdout: '{}', stderr: '' };
  }
}

interface Burst {
  github: FakeGithub;
  merges: { ok: boolean; waitedMs: number }[];
  ciReads: { ok: number; failed: number };
  workerCalls: { ok: number; held: number; refused: number };
  endMs: number;
}

/**
 * N workers each list 400 runs and then read every run's jobs with eight threads (w9805's worker did this over ~2,400 runs),
 * while the portal reads 20 PRs' CI every 2 minutes and its CI queue every minute, and four merges come at 10 s, 40 s, 90 s and
 * 200 s. `throttled`: every call goes through the throttle as the shim and the portal's runner send it.
 */
async function burst(workers: number, throttled: boolean): Promise<Burst> {
  const sim = new Sim();
  const gh = new FakeGithub(sim);
  resetGhThrottle(new GhThrottle());
  const account = 'github user 10092359';
  const out: Burst = { github: gh, merges: [], ciReads: { ok: 0, failed: 0 }, workerCalls: { ok: 0, held: 0, refused: 0 }, endMs: 0 };
  const env = { GH_TOKEN: 'not-a-real-token', FF_DAEMON_RPC: 'x', FF_DAEMON_TOKEN: 'y' } as NodeJS.ProcessEnv;
  const deps: ThrottleDeps = {
    permit: async (b) => JSON.parse(await ghRpc('gh_permit', 'worker', b, { accountOf: () => account, runner: () => async () => ({ code: 0, stdout: '', stderr: '' }), now: sim.now })),
    done: async (b) => JSON.parse(await ghRpc('gh_done', 'worker', b, { accountOf: () => account, runner: () => async () => ({ code: 0, stdout: '', stderr: '' }), now: sim.now })),
    rateLimit: () => undefined,
    sleep: sim.sleep,
    now: sim.now,
    say: () => {},
  };
  const workerGh = async (args: string[]): Promise<GhExecResult> => {
    const c = classifyGh(args);
    const exec = async (): Promise<GhExecResult> => gh.call(c.cost, c.lane);
    const r = throttled ? await withGhThrottle(args, env, exec, deps) : await exec();
    if (r.code === 0) out.workerCalls.ok++;
    else if (/held by FF Factory/.test(r.stderr)) out.workerCalls.held++;
    else out.workerCalls.refused++;
    return r;
  };
  const portalGh = (args: string[], who: string, lane?: GhLane) => {
    const c = classifyGh(args);
    const exec = () => gh.call(c.cost, lane ?? c.lane);
    return throttled ? throttledRun(account, args, who, exec, { clock: sim }) : exec();
  };
  let workersLeft = workers;
  const worker = async (w: number) => {
    await sim.sleep(w * 50);
    await workerGh(['run', 'list', '-R', 'Final-Factory/FinalFactory', '-L', '400']);
    let next = 0;
    const thread = async () => {
      // A worker's script stops a thread after three refusals in a row (w9805's backed off by hand).
      let strikes = 0;
      while (next < 400 && strikes < 3) {
        next++;
        const r = await workerGh(['api', `repos/Final-Factory/FinalFactory/actions/runs/${next}/jobs`]);
        strikes = r.code === 0 ? 0 : strikes + 1;
      }
    };
    await Promise.all(Array.from({ length: 8 }, thread));
    workersLeft--;
  };
  let mergesLeft = 4;
  const merge = async (at: number, pr: number) => {
    await sim.sleep(at);
    const start = sim.t;
    // As ff-pr merge does: read the PR's CI, then merge; a refusal is a refused merge (the worker tries again later).
    const ci = await portalGh(['run', 'list', '--commit', 'abc', '-R', 'Final-Factory/FinalFactory'], `merge ${pr}`, 'merge');
    const r = ci.code === 0 ? await portalGh(['pr', 'merge', String(pr), '--squash'], `merge ${pr}`) : ci;
    out.merges.push({ ok: r.code === 0, waitedMs: sim.t - start });
    mergesLeft--;
  };
  const portal = async () => {
    for (let tick = 0; tick < 12 && (workersLeft > 0 || mergesLeft > 0); tick++) {
      const reads: Promise<RunResult>[] = [];
      for (let pr = 0; pr < 20; pr++) if (tick % 2 === 0) reads.push(portalGh(['pr', 'view', String(pr), '--json', 'headRefOid,state'], `CI on ${pr}`));
      reads.push(portalGh(['run', 'list', '-R', 'Final-Factory/ffu', '-s', 'queued', '-L', '50'], 'w9702 queue'));
      for (const r of await Promise.all(reads)) r.code === 0 ? out.ciReads.ok++ : out.ciReads.failed++;
      await sim.sleep(60_000);
    }
  };
  const all = Promise.all([...Array.from({ length: workers }, (_, i) => worker(i)), merge(10_000, 1), merge(40_000, 2), merge(90_000, 3), merge(200_000, 4), portal()]);
  let finished = false;
  void all.then(() => (finished = true));
  await sim.run(() => finished, 3 * 3600_000);
  assert.ok(finished, 'the simulation ran to its end');
  out.endMs = sim.t;
  return out;
}

const summary = (b: Burst) =>
  `GitHub refused ${b.github.refused} of ${b.github.calls} calls; most points in a minute ${b.github.maxPerMin} (GitHub allows 900); most at once ${b.github.maxInFlight}; merges ${b.merges.filter((m) => m.ok).length} of ${b.merges.length} went through (longest ${Math.round(Math.max(...b.merges.map((m) => m.waitedMs)) / 1000)} s); portal CI reads ${b.ciReads.ok} ok, ${b.ciReads.failed} failed; worker calls ${b.workerCalls.ok} ok, ${b.workerCalls.held} held back by the throttle, ${b.workerCalls.refused} refused by GitHub; ran ${Math.round(b.endMs / 60_000)} min`;

test('burst: 12 workers fanning out run and job reads, without the throttle, trip GitHub and refuse merges (the 2026-12-18 shape)', async (t) => {
  const b = await burst(12, false);
  t.diagnostic(`before (no throttle): ${summary(b)}`);
  assert.ok(b.github.refused > 100, 'GitHub refuses hundreds of calls');
  assert.ok(b.merges.some((m) => !m.ok), 'a merge is refused');
});

for (const n of [1, 6, 12, 24]) {
  test(`burst: ${n} workers fanning out through the throttle stay under GitHub's limits and every merge goes through`, async (t) => {
    const b = await burst(n, true);
    t.diagnostic(`after (throttle, ${n} workers): ${summary(b)}`);
    assert.equal(b.github.refused, 0, 'GitHub refuses nothing');
    assert.ok(b.github.maxPerMin <= 900, 'under 900 points a minute');
    assert.ok(b.github.maxInFlight <= 100, 'under 100 at once');
    assert.deepEqual(
      b.merges.map((m) => m.ok),
      [true, true, true, true],
      'every merge goes through',
    );
    assert.ok(Math.max(...b.merges.map((m) => m.waitedMs)) < 10_000, 'and none waits 10 s');
    assert.equal(b.ciReads.failed, 0, 'the portal\'s CI reads all succeed');
  });
}
