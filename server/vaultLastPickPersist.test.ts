import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vault, VAULT_PICKS_FILE, fingerprintOf, newKeyText, type KeySource } from './vault.ts';
import { UsageTracker, tokenKey } from './usage.ts';
import { TokenSwitch, orchestratorOut } from './tokenSwitch.ts';
import { poolLimits } from './tokenPool.ts';
import type { Config } from './config.ts';
import type { PlanUsage, SessionInfo } from '../shared/types.ts';

const NOW = Date.parse('2026-12-22T07:00:00Z');
const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const claudeTok = (c: string) => `sk-ant-oat01-${c.repeat(48)}`;
const B1 = claudeTok('a');
const B2 = claudeTok('b');
const L1 = claudeTok('l');
const fp = (v: string) => fingerprintOf(v);

const usage = (session: number, weekly: number, o: { weeklyDays?: number; sessionHours?: number } = {}): PlanUsage => ({
  available: true,
  asOf: iso(NOW),
  models: [],
  session: { label: '5-hour', percent: session, ...(o.sessionHours !== undefined ? { resetsAt: iso(NOW + o.sessionHours * HOUR) } : {}) },
  weekly: { label: 'weekly', percent: weekly, ...(o.weeklyDays !== undefined ? { resetsAt: iso(NOW + o.weeklyDays * DAY) } : {}) },
});

function setup(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w10138-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  const file = path.join(data, 'vault.json');
  const picksFile = path.join(data, VAULT_PICKS_FILE);
  const make = (key: () => KeySource = () => ({ file: keyFile })) => new Vault({ file, key });
  const v = make();
  v.add({ name: 'ben-a', kind: 'claude', value: B1, owner: 'ben', share: 'owner' });
  v.add({ name: 'ben-b', kind: 'claude', value: B2, owner: 'ben', share: 'owner' });
  v.add({ name: 'loth-a', kind: 'claude', value: L1, owner: 'lothsahn', share: 'owner' });
  return { dir, data, keyFile, file, picksFile, make, v };
}

const run = (userId: string, role: 'workers' | 'standing' | 'ops' | 'orchestrator', sessionId: string) => ({
  machineId: role === 'ops' || role === 'orchestrator' ? 'portal' : 'm3',
  role,
  userId,
  sessionId,
});

function world(meters: Record<string, PlanUsage | undefined>, extra: { limits?: () => ReturnType<typeof poolLimits>; now?: () => number } = {}) {
  return {
    claude: true,
    usageOf: (f: string) => meters[f],
    liveOn: () => 0,
    now: extra.now ?? (() => NOW),
    ...(extra.limits ? { limits: extra.limits } : {}),
  };
}

test('w10138: a portal restart preserves each session Claude account pick and stores no secrets', (t) => {
  const { make, picksFile, v } = setup(t);
  // ben-b resets sooner, so s1 picks ben-b initially.
  const m = {
    [fp(B1)]: usage(10, 30, { weeklyDays: 5, sessionHours: 3 }),
    [fp(B2)]: usage(10, 30, { weeklyDays: 2, sessionHours: 3 }),
  };
  const first = v.forRun(run('ben', 'workers', 's1'), world(m));
  assert.equal(first.claude?.entry.name, 'ben-b');
  assert.equal(v.lastPickOf('s1'), fp(B2));
  assert.ok(fs.existsSync(picksFile), 'vault-picks.json was written');
  const raw = fs.readFileSync(picksFile, 'utf8');
  assert.ok(!raw.includes(B1.slice(13, 30)) && !raw.includes(B2.slice(13, 30)), 'no token values in vault-picks.json');

  // Now ben-a ranks higher (resets sooner), and the portal restarts (brand-new Vault instance).
  const mAfter = {
    [fp(B1)]: usage(10, 30, { weeklyDays: 1, sessionHours: 3 }),
    [fp(B2)]: usage(10, 30, { weeklyDays: 5, sessionHours: 3 }),
  };
  const restarted = make();
  assert.equal(restarted.lastPickOf('s1'), fp(B2), 'lastPickOf survives portal restart');
  const resumed = restarted.forRun(run('ben', 'workers', 's1'), world(mAfter));
  assert.equal(resumed.claude?.entry.name, 'ben-b', 'resumed session stays on ben-b across restart even though ben-a ranks higher');
});

test('w10138: exhausted (100%) or retired (>=99% or per-token cap) switches to a working account in the same pool and persists the switch', (t) => {
  const { make, v } = setup(t);
  const initialMeters = {
    [fp(B1)]: usage(10, 30, { weeklyDays: 5, sessionHours: 3 }),
    [fp(B2)]: usage(10, 30, { weeklyDays: 2, sessionHours: 3 }),
    [fp(L1)]: usage(0, 0, { weeklyDays: 1, sessionHours: 3 }),
  };
  assert.equal(v.forRun(run('ben', 'workers', 's-exh'), world(initialMeters)).claude?.entry.name, 'ben-b');
  assert.equal(v.forRun(run('ben', 'workers', 's-ret'), world(initialMeters)).claude?.entry.name, 'ben-b');
  assert.equal(v.forRun(run('ben', 'workers', 's-cap'), world(initialMeters)).claude?.entry.name, 'ben-b');
  assert.equal(v.forRun(run('ben', 'orchestrator', 'o-ret'), world(initialMeters)).claude?.entry.name, 'ben-b');

  // Restart #1: ben-b is exhausted (100% weekly) -> s-exh switches to ben-a (same pool, never loth-a).
  const r1 = make();
  const exhausted = {
    [fp(B1)]: usage(10, 30, { weeklyDays: 5, sessionHours: 3 }),
    [fp(B2)]: usage(10, 100, { weeklyDays: 2, sessionHours: 3 }),
    [fp(L1)]: usage(0, 0, { weeklyDays: 1, sessionHours: 3 }),
  };
  assert.equal(r1.forRun(run('ben', 'workers', 's-exh'), world(exhausted)).claude?.entry.name, 'ben-a');

  // ben-b is retired (99% weekly) -> worker s-ret switches to ben-a, and orchestrator o-ret switches to held ben-a.
  const retired = {
    [fp(B1)]: usage(10, 30, { weeklyDays: 5, sessionHours: 3 }),
    [fp(B2)]: usage(10, 99, { weeklyDays: 2, sessionHours: 3 }),
    [fp(L1)]: usage(0, 0, { weeklyDays: 1, sessionHours: 3 }),
  };
  assert.equal(r1.forRun(run('ben', 'workers', 's-ret'), world(retired)).claude?.entry.name, 'ben-a');
  const retiredWithHeldOther = {
    [fp(B1)]: usage(85, 30, { weeklyDays: 5, sessionHours: 3 }),
    [fp(B2)]: usage(10, 99, { weeklyDays: 2, sessionHours: 3 }),
    [fp(L1)]: usage(0, 0, { weeklyDays: 1, sessionHours: 3 }),
  };
  assert.equal(r1.forRun(run('ben', 'orchestrator', 'o-ret'), world(retiredWithHeldOther)).claude?.entry.name, 'ben-a', 'orchestrator moves off retired sticky onto non-retired held token');

  // ben-b hits its per-token weekly cap (90%) -> s-cap switches to ben-a.
  const cappedMeters = {
    [fp(B1)]: usage(10, 30, { weeklyDays: 5, sessionHours: 3 }),
    [fp(B2)]: usage(10, 91, { weeklyDays: 2, sessionHours: 3 }),
    [fp(L1)]: usage(0, 0, { weeklyDays: 1, sessionHours: 3 }),
  };
  const capLimits = () => poolLimits({ vault: { pool: { weeklyCapPercent: { 'ben-b': 90 } } } });
  assert.equal(r1.forRun(run('ben', 'workers', 's-cap'), world(cappedMeters, { limits: capLimits })).claude?.entry.name, 'ben-a');

  // Restart #2: even when ben-b recovers and ranks higher again, all switched sessions stay on their persisted ben-a pick.
  const r2 = make();
  for (const sid of ['s-exh', 's-ret', 's-cap']) {
    assert.equal(r2.lastPickOf(sid), fp(B1));
    assert.equal(r2.forRun(run('ben', 'workers', sid), world(initialMeters)).claude?.entry.name, 'ben-a', `${sid} stays on switched pick ben-a after restart`);
  }
  assert.equal(r2.forRun(run('ben', 'orchestrator', 'o-ret'), world(initialMeters)).claude?.entry.name, 'ben-a', 'o-ret stays on switched pick ben-a after restart');
});

test('w10138: mid-turn rate_limit_event and turn-blocking usage limit switch to a working account in the same pool and persist across restarts', (t) => {
  const { data, make, v } = setup(t);
  const tracker = new UsageTracker({ dataDir: data } as Config, () => {}, { log: () => {} });
  const resumed: string[] = [];
  const labelOf = (account: string) => {
    const e = v.list().find((x) => x.kind === 'claude' && `token:${x.fingerprint}` === account);
    return e ? `${e.name} …${e.last4}` : undefined;
  };
  const sw = new TokenSwitch({
    now: () => NOW,
    label: labelOf,
    meters: (account) => tracker.usageOf(account, NOW),
    markOut: (account, mark, label) => tracker.markOut(account, mark, label),
    out: (account) => {
      const u = tracker.usageOf(account, NOW);
      return (u?.session?.percent ?? 0) >= 100 || (u?.weekly?.percent ?? 0) >= 100;
    },
    serves: () => true,
    resume: (s) => resumed.push(s.id),
    hold: () => [],
    note: () => [],
    log: () => {},
  });

  // Base readings: ben-b resets sooner, so s-mid and s-line both start on ben-b.
  const baseMeters = {
    [fp(B1)]: usage(10, 30, { weeklyDays: 5, sessionHours: 3 }),
    [fp(B2)]: usage(10, 30, { weeklyDays: 2, sessionHours: 3 }),
    [fp(L1)]: usage(0, 0, { weeklyDays: 1, sessionHours: 3 }),
  };
  const usageOf = (tr: UsageTracker) => (f: string) => tr.usageOf(`token:${f}`, NOW) ?? baseMeters[f];

  assert.equal(v.forRun(run('ben', 'workers', 's-mid'), { claude: true, usageOf: usageOf(tracker), liveOn: () => 0, now: () => NOW }).claude?.entry.name, 'ben-b');
  assert.equal(v.forRun(run('ben', 'workers', 's-line'), { claude: true, usageOf: usageOf(tracker), liveOn: () => 0, now: () => NOW }).claude?.entry.name, 'ben-b');

  // 1) Mid-turn rejected rate_limit_event on s-mid -> marks ben-b out; turn ends -> resumed and switches to ben-a.
  const sMid = { id: 's-mid', kind: 'worker', title: 'w10138', status: 'running', account: tokenKey(B2), lastResult: '' } as SessionInfo;
  sw.rateLimit(sMid, { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor((NOW + 2 * HOUR) / 1000) });
  sw.turnEnded({ ...sMid, status: 'idle', lastResult: 'API Error: 429' });
  assert.deepEqual(resumed, ['s-mid']);

  // Simulate portal restart (new Vault + new UsageTracker reading persisted usage.json & vault-picks.json).
  const vAfter = make();
  const trackerAfter = new UsageTracker({ dataDir: data } as Config, () => {}, { log: () => {} });
  const switchedMid = vAfter.forRun(run('ben', 'workers', 's-mid'), { claude: true, usageOf: usageOf(trackerAfter), liveOn: () => 0, now: () => NOW });
  assert.equal(switchedMid.claude?.entry.name, 'ben-a', 'mid-turn rejected rate limit switches s-mid to ben-a');

  // 2) Turn ending on Claude usage-limit line on s-line -> also switches to ben-a on resume.
  const sLine = { id: 's-line', kind: 'worker', title: 'w10138', status: 'idle', account: tokenKey(B2), lastResult: "You've hit your session limit · resets 7pm" } as SessionInfo;
  sw.turnEnded(sLine);
  assert.deepEqual(resumed, ['s-mid', 's-line']);
  const switchedLine = vAfter.forRun(run('ben', 'workers', 's-line'), { claude: true, usageOf: usageOf(trackerAfter), liveOn: () => 0, now: () => NOW });
  assert.equal(switchedLine.claude?.entry.name, 'ben-a', 'turn-blocking limit line switches s-line to ben-a');

  // Restart #2 after the limit window resets: both sessions keep their persisted switched pick (ben-a).
  const later = NOW + 3 * HOUR;
  const vLater = make();
  const trackerLater = new UsageTracker({ dataDir: data } as Config, () => {}, { log: () => {} });
  const usageLater = (f: string) => trackerLater.usageOf(`token:${f}`, later) ?? baseMeters[f];
  assert.equal(vLater.forRun(run('ben', 'workers', 's-mid'), { claude: true, usageOf: usageLater, liveOn: () => 0, now: () => later }).claude?.entry.name, 'ben-a');
  assert.equal(vLater.forRun(run('ben', 'workers', 's-line'), { claude: true, usageOf: usageLater, liveOn: () => 0, now: () => later }).claude?.entry.name, 'ben-a');
});

test('w10138: removed, disabled, unopenable, or auth-refused token switches to a working account in the same pool and persists', (t) => {
  // 1) Removed token
  {
    const { make, v } = setup(t);
    const m = {
      [fp(B1)]: usage(10, 30, { weeklyDays: 5, sessionHours: 3 }),
      [fp(B2)]: usage(10, 30, { weeklyDays: 2, sessionHours: 3 }),
      [fp(L1)]: usage(0, 0, { weeklyDays: 1, sessionHours: 3 }),
    };
    assert.equal(v.forRun(run('ben', 'workers', 's-rem'), world(m)).claude?.entry.name, 'ben-b');
    v.remove('ben-b');
    const r = make();
    assert.equal(r.lastPickOf('s-rem'), undefined, 'removed token pick is cleared on disk');
    assert.equal(r.forRun(run('ben', 'workers', 's-rem'), world(m)).claude?.entry.name, 'ben-a', 'switches to working account in ben pool');
    assert.equal(make().lastPickOf('s-rem'), fp(B1), 'switched pick ben-a is persisted');

    // orchestratorOut also flags a removed/disabled token when the pool has a working one.
    assert.match(
      orchestratorOut([['ben', [{ key: tokenKey(B1), label: 'ben-a …aaaa', state: 'ok', why: 'ok' }]]], tokenKey(B2), 'ben') ?? '',
      /removed or disabled/,
    );
  }

  // 2) Disabled token
  {
    const { make, v } = setup(t);
    const m = {
      [fp(B1)]: usage(10, 30, { weeklyDays: 5, sessionHours: 3 }),
      [fp(B2)]: usage(10, 30, { weeklyDays: 2, sessionHours: 3 }),
    };
    assert.equal(v.forRun(run('ben', 'workers', 's-dis'), world(m)).claude?.entry.name, 'ben-b');
    v.update('ben-b', { disabled: true });
    const r = make();
    assert.equal(r.forRun(run('ben', 'workers', 's-dis'), world(m)).claude?.entry.name, 'ben-a', 'disabled token switches to ben-a');
    v.update('ben-b', { disabled: false });
    assert.equal(make().forRun(run('ben', 'workers', 's-dis'), world(m)).claude?.entry.name, 'ben-a', 're-enabling ben-b keeps persisted switch to ben-a');
  }

  // 3) Invalid / unopenable token (sealed with a different key)
  {
    const { dir, file, keyFile, make, v } = setup(t);
    const m = {
      [fp(B1)]: usage(10, 30, { weeklyDays: 5, sessionHours: 3 }),
      [fp(B2)]: usage(10, 30, { weeklyDays: 2, sessionHours: 3 }),
    };
    assert.equal(v.forRun(run('ben', 'workers', 's-bad'), world(m)).claude?.entry.name, 'ben-b');
    // Re-seal ben-b with a different key so the portal's key cannot open it.
    const otherKeyFile = path.join(dir, 'other.key');
    fs.writeFileSync(otherKeyFile, newKeyText(), { mode: 0o600 });
    fs.chmodSync(otherKeyFile, 0o600);
    const otherVault = new Vault({ file, key: () => ({ file: otherKeyFile }) });
    otherVault.rotate('ben-b', claudeTok('z'));

    const r = make(() => ({ file: keyFile }));
    const res = r.forRun(run('ben', 'workers', 's-bad'), world(m));
    assert.equal(res.claude?.entry.name, 'ben-a', 'unopenable pinned token switches to working ben-a');
    assert.ok(res.problems.some((p) => p.includes('ben-b')), 'problem is reported for unopenable ben-b');
    assert.equal(make().lastPickOf('s-bad'), fp(B1), 'switched pick ben-a is persisted');
  }

  // 4) Invalid token at runtime (Claude auth/entitlement refusal -> UsageTracker.markRefused)
  {
    const { data, make, v } = setup(t);
    const tracker = new UsageTracker({ dataDir: data } as Config, () => {}, { log: () => {} });
    const baseMeters = {
      [fp(B1)]: usage(10, 30, { weeklyDays: 5, sessionHours: 3 }),
      [fp(B2)]: usage(10, 30, { weeklyDays: 2, sessionHours: 3 }),
    };
    const usageOf = (tr: UsageTracker) => (f: string) => tr.usageOf(`token:${f}`, NOW) ?? baseMeters[f];
    assert.equal(v.forRun(run('ben', 'workers', 's-auth'), { claude: true, usageOf: usageOf(tracker), liveOn: () => 0, now: () => NOW }).claude?.entry.name, 'ben-b');

    const sw = new TokenSwitch({
      now: () => NOW,
      label: (account) => {
        const e = v.list().find((x) => x.kind === 'claude' && `token:${x.fingerprint}` === account);
        return e ? `${e.name} …${e.last4}` : undefined;
      },
      meters: (account) => tracker.usageOf(account, NOW),
      markOut: (account, mark, label) => tracker.markOut(account, mark, label),
      markRefused: (account, r, label) => tracker.markRefused(account, r, label),
      out: (account) => !!tracker.refusedOf(account),
      serves: () => true,
      resume: () => {},
      hold: () => [],
      note: () => [],
      log: () => {},
    });
    sw.turnEnded({ id: 's-auth', kind: 'worker', title: 'w10138', status: 'idle', account: tokenKey(B2), lastResult: 'OAuth token has been revoked' } as SessionInfo);

    // After restart, refused mark and picks are reloaded -> switches to ben-a and persists.
    const r = make();
    const trackerAfter = new UsageTracker({ dataDir: data } as Config, () => {}, { log: () => {} });
    assert.equal(r.forRun(run('ben', 'workers', 's-auth'), { claude: true, usageOf: usageOf(trackerAfter), liveOn: () => 0, now: () => NOW }).claude?.entry.name, 'ben-a', 'revoked token switches to ben-a across restart');
    assert.equal(make().lastPickOf('s-auth'), fp(B1), 'switched pick ben-a is persisted');
  }
});
