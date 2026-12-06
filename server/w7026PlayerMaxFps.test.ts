// w8420: the small timed computer here was lothlaptop, which takes no timed runs (its noGpuWork and noLoadTests settings, w8509); lunalaptop stands in (it sorts where lothlaptop did).
// w7026: two per-machine settings for a computer that powers off under its timed legs (LunaLaptop, an ASUS ROG laptop):
// playerMaxFps caps the frame rate of every player its legs start, and playerRefusedArgs lists launch flags no player
// there is started with (every leg of its three hard power-offs was started with -force-device-index 1, its Radeon iGPU).
// The daemon's side of both is machine/w7026PlayerMaxFps.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager, playerMaxFpsOption, playerRefusedArgsOption, poolSettingsOf } from './machines.ts';
import { TimedRuns, refusedVariantText } from './timedRuns.ts';
import type { AttachmentStore } from './attachments.ts';
import type { Config } from './config.ts';
import type { Machine } from '../shared/types.ts';
import { TIMED_DEFAULTS, askedFps, legArgs, legFpsCap, refusedArgIn, summaryTable, type LegSummary } from '../shared/timedRun.ts';
import { PLAYER_MAX_FPS_BOUNDS, PORTAL_CONFIG_KEYS, PORTAL_KEY_HOMES, playerMaxFpsOf, playerRefusedArgsIn, portalConfigPlan, portalValueProblem } from '../shared/machineConfig.ts';
import { tmpDir } from './testTmp.ts';

const base = { sandboxRoot: 'C:/ffw/sandboxes' };

test('w7026: legArgs ends with -ffFeelFps <cap> when the cap is set, keeps a variant\'s lower fps, and is unchanged when unset', () => {
  const plain = legArgs(TIMED_DEFAULTS, { name: 'fix', args: ['-ffX'] }, 1, 's', 'l');
  assert.deepEqual(legArgs(TIMED_DEFAULTS, { name: 'fix', args: ['-ffX'] }, 1, 's', 'l', undefined), plain);
  assert.deepEqual(plain.slice(-1), ['-ffX']);
  const capped = legArgs(TIMED_DEFAULTS, { name: 'fix', args: ['-ffX'] }, 1, 's', 'l', 120);
  assert.deepEqual(capped, [...plain, '-ffFeelFps', '120']);
  // the game takes the last -ffFeelFps: the leg's own -1 and the variant's come before the cap
  for (const asked of ['-1', '0', '999', '120']) assert.deepEqual(legArgs(TIMED_DEFAULTS, { name: 'v', args: ['-ffFeelFps', asked] }, 1, 's', 'l', 120).slice(-2), ['-ffFeelFps', '120'], asked);
  for (const asked of ['30', '119']) assert.deepEqual(legArgs(TIMED_DEFAULTS, { name: 'v', args: ['-ffFeelFps', asked] }, 1, 's', 'l', 120).slice(-2), ['-ffFeelFps', asked], asked);
  assert.equal(askedFps(['-ffFeelFps', '60', '-ffX', '-ffFeelFps', '-1']), undefined, 'the last one counts');
  assert.equal(legFpsCap(['-ffFeelFps', '45', '-ffFeelFps', '90'], 60), 60);
});

test("w7026: a leg's summary says what capped its frame rate", () => {
  const leg = (fpsCap?: number): LegSummary => ({ variant: 'base', round: 1, ok: true, seconds: 10, frameAvgMs: 16, ...(fpsCap ? { fpsCap } : {}) });
  assert.equal(summaryTable([leg()]).includes('playerMaxFps'), false);
  assert.equal(summaryTable([leg(60), leg(60)]).split('\n').pop(), "frame rate capped at 60 by this machine's playerMaxFps (w7026)");
  assert.match(summaryTable([leg(30), leg(60)]), /capped at 30 by.*; frame rate capped at 60 by/);
});

test("w7026: the pool settings carry playerMaxFps and playerRefusedArgs from the machine's record", () => {
  assert.equal('playerMaxFps' in poolSettingsOf(base)!, false, 'unset: no key');
  assert.equal('playerRefusedArgs' in poolSettingsOf({ ...base, playerRefusedArgs: [] })!, false);
  const pool = poolSettingsOf({ ...base, playerMaxFps: 120, playerRefusedArgs: ['-force-device-index'] })!;
  assert.equal(pool.playerMaxFps, 120);
  assert.deepEqual(pool.playerRefusedArgs, ['-force-device-index']);
});

test('w7026: add_machine and machine_update take a playerMaxFps of 30 to 1000 (0 clears it) and refuse the rest', () => {
  assert.deepEqual(PLAYER_MAX_FPS_BOUNDS, [30, 1000]);
  assert.equal(playerMaxFpsOption(120, undefined), 120);
  for (const n of [30, 1000]) assert.equal(playerMaxFpsOption(n, 60), n);
  for (const n of [5, 29, 1001, 5000, 59.5, Number.NaN]) assert.throws(() => playerMaxFpsOption(n, 60), /player_max_fps must be a whole number from 30 to 1000/, String(n));
  assert.equal(playerMaxFpsOption(undefined, 60), 60, 'omitted: kept');
  assert.equal(playerMaxFpsOption(0, 60), undefined, '0 clears it');
  // the machine.json portal section meets the same bounds, and the daemon applies no other value
  assert.equal(portalValueProblem('playerMaxFps', 120), undefined);
  for (const n of [5, 5000, 59.5, '120']) assert.ok(portalValueProblem('playerMaxFps', n), String(n));
  assert.equal(playerMaxFpsOf(120), 120);
  for (const n of [5, 5000, 59.5, '120', undefined]) assert.equal(playerMaxFpsOf(n), undefined, String(n));
});

test('w7026: machine_update sets, keeps and clears both settings on a record; the portal section holds them as record keys', (t) => {
  const dir = tmpDir('w7026-', t);
  const store = new Store(dir);
  t.after(() => store.flush());
  const cfg = { dataDir: dir, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const mm = new MachineManager(cfg, store, new SessionManager(cfg, store));
  const portalUrl = 'https://portal.example';
  const m = mm.deployMachine({ id: 'laptop', portalUrl, workerInstall: true, playerMaxFps: 120, playerRefusedArgs: [' -force-device-index ', '-force-device-index', '-Other'] });
  assert.equal(m.playerMaxFps, 120);
  assert.deepEqual(m.playerRefusedArgs, ['-force-device-index', '-Other'], 'trimmed, each once');
  assert.equal(mm.configValuesOf(m).playerMaxFps, 120);
  assert.deepEqual(mm.configValuesOf(m).playerRefusedArgs, ['-force-device-index', '-Other']);
  // refused values change nothing
  for (const n of [5, 5000]) assert.throws(() => mm.deployMachine({ id: 'laptop', playerMaxFps: n }), /player_max_fps must be a whole number from 30 to 1000/);
  assert.throws(() => mm.deployMachine({ id: 'laptop', playerRefusedArgs: ['force-device-index'] }), /player_refused_args: .*is not a flag/);
  assert.throws(() => mm.deployMachine({ id: 'laptop', playerRefusedArgs: Array.from({ length: 17 }, (_, i) => `-f${i}`) }), /player_refused_args: not a list of at most 16 flags/);
  assert.throws(() => mm.deployMachine({ id: 'laptop', playerRefusedArgs: [`-${'x'.repeat(64)}`] }), /is not a flag/);
  assert.equal(store.machines.get('laptop')!.playerMaxFps, 120);
  assert.equal(mm.deployMachine({ id: 'laptop', maxUnity: 1 }).playerMaxFps, 120, 'omitted: kept');
  assert.equal(mm.deployMachine({ id: 'laptop', playerMaxFps: 60 }).playerMaxFps, 60);
  const cleared = mm.deployMachine({ id: 'laptop', playerMaxFps: 0, playerRefusedArgs: [] });
  assert.equal(cleared.playerMaxFps, undefined);
  assert.equal(cleared.playerRefusedArgs, undefined);
  // machine.json's portal section: record keys, refused out of bounds
  for (const k of ['playerMaxFps', 'playerRefusedArgs'] as const) {
    assert.ok(PORTAL_CONFIG_KEYS.includes(k));
    assert.equal(PORTAL_KEY_HOMES[k], 'record');
  }
  assert.equal(portalValueProblem('playerRefusedArgs', ['-force-device-index']), undefined);
  assert.equal(portalValueProblem('playerRefusedArgs', []), undefined, 'an empty list clears it');
  for (const v of [['force-device-index'], ['-a b'], ['-'], [`-${'x'.repeat(64)}`], Array.from({ length: 17 }, (_, i) => `-f${i}`), '-force-device-index', [1]]) assert.ok(portalValueProblem('playerRefusedArgs', v), JSON.stringify(v));
  const plan = portalConfigPlan({ playerMaxFps: 120, playerRefusedArgs: ['-force-device-index'] }, {});
  assert.deepEqual(plan.take.map((x) => x.key).sort(), ['playerMaxFps', 'playerRefusedArgs']);
  assert.deepEqual(portalConfigPlan({ playerMaxFps: 5 }, {}).refused.map((x) => x.key), ['playerMaxFps']);
  assert.deepEqual(playerRefusedArgsIn([' -a ', 'b', '-c d', 3]), ['-a']);
  assert.equal(playerRefusedArgsOption(undefined, ['-x'])?.[0], '-x');
});

test('w7026: refusedArgIn matches a refused flag as a whole token, case-insensitively', () => {
  const refused = ['-force-device-index'];
  assert.equal(refusedArgIn(refused, ['-ffX', '-force-device-index', '1']), '-force-device-index');
  assert.equal(refusedArgIn(refused, ['-FORCE-Device-Index', '1']), '-force-device-index');
  assert.equal(refusedArgIn(refused, ['-force-device-index=1']), undefined);
  assert.equal(refusedArgIn(refused, ['-force-device-indexes']), undefined);
  assert.equal(refusedArgIn(refused, ['1']), undefined);
  assert.equal(refusedArgIn(undefined, ['-force-device-index']), undefined);
  assert.equal(refusedArgIn([], ['-force-device-index']), undefined);
  assert.equal(refusedArgIn(refused, undefined), undefined);
});

/** A portal with the laptop (a small worker that takes timed runs) and a play-only desk; `refuse` is the laptop's playerRefusedArgs. */
function portal(t: { after(fn: () => void): void }, refuse?: string[]) {
  const machines = [
    { id: 'lunalaptop', platform: 'win32', sandboxRoot: 'C:/ffw/sandboxes', ...(refuse ? { playerRefusedArgs: refuse } : {}) },
    { id: 'desk', platform: 'win32', playOnly: 'play only' },
  ] as unknown as Machine[];
  const online = new Set(['lunalaptop']);
  const tr = new TimedRuns({
    dataDir: tmpDir('w7026tr-', t),
    store: { get: () => undefined, begin: () => ({ uploadId: 'up1', chunkBytes: 1024 }) } as unknown as AttachmentStore,
    machines: () => machines,
    isOnline: (id) => online.has(id),
    offers: () => true,
    post: () => true,
    deliver: async () => {},
    smallWorker: (m) => (m.id === 'lunalaptop' ? { agents: 1 } : undefined),
  });
  const plan = (args: string[], machine?: string) =>
    JSON.parse(
      tr.plan(
        'beast',
        { session: 'sess-1', requests: ['w7026'], what: 'w7026 timing' },
        {
          variants: [{ name: 'base', args, files: [{ path: 'finalfactory.exe', size: 3 }], pieces: [{ sha256: 'a'.repeat(64), size: 3, parts: [{ path: 'finalfactory.exe', offset: 0, length: 3 }] }] }],
          save: { name: 'bench.zip', size: 5, sha256: 'b'.repeat(64) },
          ...(machine ? { machine } : {}),
        },
      ),
    ) as { machine: string };
  return { tr, plan, online };
}

test('w7026: the portal refuses a timed run whose variant holds a flag the named computer refuses, and takes the same run elsewhere', (t) => {
  const { plan } = portal(t, ['-force-device-index']);
  for (const args of [['-force-device-index', '1'], ['-ffX', '-force-device-index', '2']]) {
    assert.throws(() => plan(args, 'lunalaptop'), (e: Error) => /^w7026: lunalaptop never starts a player with -force-device-index \(variant base\)/.test(e.message) && /place the run on another computer/.test(e.message), args.join(' '));
  }
  // the same order on a computer without the key
  assert.equal(plan(['-force-device-index', '1'], 'desk').machine, 'desk');
  // a flag it does not list passes (the order's own check takes only -ff switches and -force-device-index N, so case and glued-value matching are refusedArgIn's test above)
  assert.equal(plan(['-ffX'], 'lunalaptop').machine, 'lunalaptop');
});

test('w7026: without the key the same order is accepted for the laptop; with it, no default pick lands there', (t) => {
  const none = portal(t);
  assert.equal(none.plan(['-force-device-index', '1'], 'lunalaptop').machine, 'lunalaptop');
  assert.equal(none.plan(['-force-device-index', '1']).machine, 'lunalaptop', 'online and ahead of the offline desk');
  const refusing = portal(t, ['-force-device-index']);
  assert.equal(refusing.plan(['-ffX']).machine, 'lunalaptop');
  assert.equal(refusing.plan(['-force-device-index', '1']).machine, 'desk', 'skipped in the default pick, although the desk is offline');
  const only = portal(t, ['-force-device-index']);
  (only.tr as unknown as { d: { machines: () => Machine[] } }).d.machines = () => [{ id: 'lunalaptop', platform: 'win32', sandboxRoot: 'C:/x', playerRefusedArgs: ['-force-device-index'] } as unknown as Machine];
  assert.throws(() => only.plan(['-force-device-index', '1']), /no computer that takes a timed run takes this one: w7026: lunalaptop never starts a player with -force-device-index/);
  assert.equal(refusedVariantText({ id: 'x', refusedArgs: ['-a'] }, [{ name: 'v', args: ['-A'] }])?.startsWith('w7026: x never starts a player with -a'), true);
});
