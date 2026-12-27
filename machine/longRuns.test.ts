// w6367: the long-run route (machine/longRuns.ts): only the sanctioned nightly, warn starts nothing, on joins the job
// before go, and the env file is only a fixed name directly in the caller's own sandbox (review w6376).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DROPPED_ENV, KEEPER_MARK, KEEPER_RUNS_TAG, KEEPER_SCRIPT, adoptSurvivors, exitFileOf, keeperArgs, readExitCode, keeperScript, startKeeperReal, MAX_RUN_S, RUN_ENV, SANCTIONED, liveRuns, longRunsRpcHandlers, longRunsSetting, planOf, readEnvFile, runEnv, type LongRunsDeps, type LongRunPlan } from './longRuns.ts';
import { RpcRefused } from './daemonRpc.ts';
import { tmpDir } from '../server/testTmp.ts';

function world() {
  const root = tmpDir('longruns-');
  const sandbox = path.join(root, 'sandboxes', 'sb1');
  fs.mkdirSync(path.join(sandbox, path.dirname(SANCTIONED.nightly.script)), { recursive: true });
  fs.writeFileSync(path.join(sandbox, SANCTIONED.nightly.script), '#!/bin/bash\n');
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  const bash = path.join(root, 'tools', 'git', 'bin', 'bash.exe');
  fs.mkdirSync(path.dirname(bash), { recursive: true });
  fs.writeFileSync(bash, '');
  const lines: string[] = [];
  const calls: string[] = [];
  const plans: LongRunPlan[] = [];
  const sent: Record<string, string>[] = [];
  const exits: ((code: number | null) => void)[] = [];
  const d: LongRunsDeps = {
    platform: 'win32',
    root,
    dir: path.join(root, 'app', 'long-runs'),
    mode: () => 'warn',
    capsMode: () => 'warn',
    sandboxPath: (id) => (id === 'sb1' ? sandbox : undefined),
    isNightly: (s) => s === 'night',
    lowNode: () => 'C:/low/node.exe',
    bash: () => bash,
    jobHelper: () => 'C:/app/bin/ffjob.exe',
    base: { PATH: 'C:/Windows', SystemRoot: 'C:/Windows', FF_SESSION_ID: 'leak', NODE_OPTIONS: '--require x', SECRET_TOKEN: 'x' },
    alive: () => true,
    startKeeper: async (_node: string, plan: LongRunPlan) => {
      calls.push(`keeper ${plan.name}`);
      plans.push(plan);
      return {
        pid: 4242,
        go: (env) => {
          calls.push('go');
          sent.push(env);
        },
        kill: () => calls.push('kill'),
        stop: () => {
          calls.push('stop');
          return true;
        },
        onExit: (cb) => exits.push(cb),
      };
    },
    joinJob: async (_h, pid, mode) => {
      calls.push(`job ${pid} ${mode}`);
      return true;
    },
    log: (l) => lines.push(l),
  };
  let n = 0;
  const envFile = (o: unknown, dir = sandbox) => {
    const f = path.join(dir, `long-run-env-${process.pid}${n++}.json`);
    fs.writeFileSync(f, JSON.stringify(o));
    return f;
  };
  return { root, sandbox, bash, d, lines, calls, plans, sent, exits, envFile };
}

const night = { session: 'night', sandbox: 'sb1' };
const ENV_REFUSAL = /envFile must be a plain long-run-env-<digits>\.json file directly in your sandbox/;

async function refused(p: Promise<unknown> | (() => unknown), status: number, re?: RegExp) {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    assert.ok(e instanceof RpcRefused, String(e));
    assert.equal(e.status, status, e.message);
    if (re) assert.match(e.message, re);
    return;
  }
  assert.fail('not refused');
}

test('longRunsSetting: warn unless exactly off or on', () => {
  assert.equal(longRunsSetting(undefined), 'warn');
  assert.equal(longRunsSetting('ON'), 'warn');
  assert.equal(longRunsSetting('enforce'), 'warn');
  assert.equal(longRunsSetting('on'), 'on');
  assert.equal(longRunsSetting('off'), 'off');
});

test('only the nightly is sanctioned (no probe or any other route)', () => {
  assert.deepEqual(Object.keys(SANCTIONED), ['nightly']);
});

test('runEnv drops what ties a run to its worker and names it', () => {
  const e = runEnv({ FF_SESSION_ID: 's', ff_for_person: 'p', FF_TIMED_RUN: '1', FF_UNITY_MCP: 'u', KEEP: 'k' }, 'lr-1');
  for (const k of DROPPED_ENV) assert.equal(e[k], undefined);
  assert.equal(e.ff_for_person, undefined);
  assert.equal(e.KEEP, 'k');
  assert.equal(e[RUN_ENV], 'lr-1');
});

test('readEnvFile: the fixed name directly in the sandbox, removed after reading, odd keys dropped', () => {
  const w = world();
  const f = w.envFile({ A: '1', 'bad key': '2', N: 3, B: 'x' });
  assert.deepEqual(readEnvFile(w.sandbox, f), { A: '1', B: 'x' });
  assert.equal(fs.existsSync(f), false);
});

test('readEnvFile: every other file is refused the same way and left alone (review w6376 blocker)', async () => {
  const w = world();
  // The daemon's own files, files elsewhere under root, another name in the sandbox, a deeper folder, a missing file.
  const secret = path.join(w.root, 'secrets', 'daemon-rpc.key');
  fs.mkdirSync(path.dirname(secret), { recursive: true });
  fs.writeFileSync(secret, '{"k":"v"}');
  const inTmp = w.envFile({}, path.join(w.root, 'tmp'));
  const other = path.join(w.sandbox, 'daemon.json');
  fs.writeFileSync(other, '{}');
  const deeper = w.envFile({}, path.join(w.sandbox, 'scripts'));
  const kept = [secret, inTmp, other, deeper];
  for (const f of [...kept, path.join(w.sandbox, 'long-run-env-1.json'), 'long-run-env-1.json', `${w.sandbox}/../sb1/x/../long-run-env-9.json`, 7, undefined]) {
    await refused(() => readEnvFile(w.sandbox, f), 403, ENV_REFUSAL);
  }
  for (const f of kept) assert.equal(fs.existsSync(f), true, `${f} is never touched`);
  // Not a JSON object of strings: the same answer (after the file passed the checks, so it is gone).
  await refused(() => readEnvFile(w.sandbox, w.envFile([1])), 403, ENV_REFUSAL);
});

test('readEnvFile: a hard link or a symbolic link of the fixed name is refused, and its target kept', async (t) => {
  const w = world();
  const target = path.join(w.root, 'secrets', 'k.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '{"A":"1"}');
  const hard = path.join(w.sandbox, 'long-run-env-11.json');
  fs.linkSync(target, hard);
  await refused(() => readEnvFile(w.sandbox, hard), 403, ENV_REFUSAL);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"A":"1"}');
  const sym = path.join(w.sandbox, 'long-run-env-12.json');
  try {
    fs.symlinkSync(target, sym, 'file');
  } catch {
    t.skip('this machine makes no file links for this user');
    return;
  }
  await refused(() => readEnvFile(w.sandbox, sym), 403, ENV_REFUSAL);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"A":"1"}');
});

test('planOf: only sanctioned names, a sandbox worker, nightly only for a nightly session, nothing read before', async () => {
  const w = world();
  const f = w.envFile({});
  await refused(() => planOf(w.d, night, { name: 'probe', envFile: f }, 'id'), 400);
  await refused(() => planOf(w.d, { session: 'night' }, { name: 'nightly', envFile: f }, 'id'), 403, /sandbox worker/);
  await refused(() => planOf(w.d, { session: 'night', sandbox: 'zz' }, { name: 'nightly', envFile: f }, 'id'), 404);
  await refused(() => planOf(w.d, { session: 'other', sandbox: 'sb1' }, { name: 'nightly', envFile: f }, 'id'), 403, /nightly/);
  await refused(() => planOf(w.d, night, { name: 'nightly', args: [1], envFile: f }, 'id'), 400);
  await refused(() => planOf(w.d, night, { name: 'nightly', args: Array(21).fill('a'), envFile: f }, 'id'), 400);
  assert.equal(fs.existsSync(f), true, 'a refused call reads and removes nothing');
  const p = planOf(w.d, night, { name: 'nightly', args: ['start'], envFile: w.envFile({ FF_SESSION_ID: 'x', FF_NIGHTLY_DATE: 'd', NODE_OPTIONS: '--require evil' }) }, 'lr-9');
  assert.equal(p.exe, w.bash);
  assert.equal(p.cwd, w.sandbox);
  assert.deepEqual(p.argv, [fs.realpathSync(path.join(w.sandbox, SANCTIONED.nightly.script)), 'start']);
  assert.equal(p.env.FF_SESSION_ID, undefined);
  assert.equal(p.env.FF_NIGHTLY_DATE, 'd');
  assert.equal(p.env[RUN_ENV], 'lr-9');
  assert.equal(p.limitS, MAX_RUN_S);
  // The keeper starts with the daemon's basics only: nothing the worker chose (NODE_OPTIONS), nothing of the daemon's own.
  assert.deepEqual(p.keeperEnv, { SystemRoot: 'C:/Windows', PATH: 'C:/Windows' });
  // The keeper names this daemon's long-runs folder, so a stop knows it as this install's (w7724, review w7784): without it
  // enforce would end none of this install's unlisted keepers.
  assert.equal(p.runsDir, w.d.dir);
  const args = keeperArgs(p);
  assert.equal(args[0], '-e');
  assert.ok(args[1].startsWith(`/*${KEEPER_MARK}*//*${KEEPER_RUNS_TAG}${w.d.dir}*/`), args[1].slice(0, 200));
  // w8185: and writes its exit code to fd 3, the exit file beside its record
  assert.deepEqual(args.slice(2), [p.exe, p.cwd, JSON.stringify(p.argv), String(MAX_RUN_S), '3']);
});

test('the daemon\'s real keeper start passes keeperArgs, so the keeper it starts names its long-runs folder (w7724, review w7784)', async () => {
  const runsDir = path.join(os.tmpdir(), 'ff daemon', 'long-runs');
  const plan: LongRunPlan = { name: 'nightly', exe: 'bash.exe', argv: ['night.sh'], cwd: os.tmpdir(), env: {}, keeperEnv: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)), limitS: MAX_RUN_S, runsDir };
  let seen: { cmd: string; args: readonly string[] } | undefined;
  // Record what startKeeperReal spawns, then start a stand-in that idles instead of the keeper itself.
  const fake = ((cmd: string, args: readonly string[], opts: Parameters<typeof spawn>[2]) => {
    seen = { cmd, args };
    return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], opts);
  }) as unknown as typeof spawn;
  const k = await startKeeperReal('node-here', plan, fake);
  try {
    assert.equal(seen?.cmd, 'node-here');
    assert.deepEqual(seen?.args, keeperArgs(plan));
    assert.ok(seen!.args[1].startsWith(`/*${KEEPER_MARK}*//*${KEEPER_RUNS_TAG}${runsDir}*/`), seen!.args[1].slice(0, 200));
  } finally {
    process.kill(k.pid);
  }
});

test('planOf nightly: the script must be a file of the sandbox itself (no link out)', async (t) => {
  const w = world();
  const script = path.join(w.sandbox, SANCTIONED.nightly.script);
  fs.rmSync(script);
  await refused(() => planOf(w.d, night, { name: 'nightly', envFile: w.envFile({}) }, 'id'), 403, /plain file of your sandbox/);
  const elsewhere = path.join(w.root, 'elsewhere.sh');
  fs.writeFileSync(elsewhere, 'echo hi\n');
  try {
    fs.symlinkSync(elsewhere, script, 'file');
  } catch {
    t.skip('this machine makes no file links for this user');
    return;
  }
  await refused(() => planOf(w.d, night, { name: 'nightly', envFile: w.envFile({}) }, 'id'), 403, /plain file of your sandbox/);
});

test('runs/start off: refused at once, nothing read', async () => {
  const w = world();
  w.d.mode = () => 'off';
  const f = w.envFile({});
  await refused(longRunsRpcHandlers(w.d)['runs/start'](night, { name: 'nightly', envFile: f }) as Promise<unknown>, 409);
  assert.equal(fs.existsSync(f), true);
  assert.deepEqual(w.calls, []);
});

test('runs/start warn: logs what it would start and starts nothing, naming no environment', async () => {
  const w = world();
  const f = w.envFile({ FF_NIGHTLY_DATE: 'd', FF_SESSION_ID: 'x' });
  const r = (await longRunsRpcHandlers(w.d)['runs/start'](night, { name: 'nightly', args: ['start'], envFile: f })) as Record<string, unknown>;
  assert.deepEqual(r, { mode: 'warn', started: false, ready: true });
  assert.deepEqual(w.calls, []);
  assert.equal(fs.existsSync(f), false, 'the checked env file is removed (it holds a token)');
  assert.equal(w.lines.length, 1);
  assert.match(w.lines[0], /^long runs \(warn\): would start nightly for night in sb1: .* ready; not started/);
  assert.doesNotMatch(w.lines[0], /FF_NIGHTLY_DATE|=d\b|\benv\b/, 'the log names no environment, nor how much');
});

test('runs/start warn: says why it could not, off Windows, with no Low node or no job helper', async () => {
  const w = world();
  const h = () => longRunsRpcHandlers(w.d)['runs/start'](night, { name: 'nightly', envFile: w.envFile({}) }) as Promise<Record<string, unknown>>;
  w.d.platform = 'linux';
  assert.match(String((await h()).why), /linux/);
  w.d.platform = 'win32';
  w.d.lowNode = () => undefined;
  assert.match(String((await h()).why), /Low node/);
  // w9796: the daemon makes the copy off its event loop, so the answer may come later
  w.d.lowNode = async () => undefined;
  assert.match(String((await h()).why), /Low node/);
  w.d.lowNode = async () => 'C:/low/node.exe';
  assert.match(String((await h()).why ?? ''), /^(?!.*Low node)/);
  w.d.lowNode = () => 'C:/low/node.exe';
  w.d.jobHelper = () => undefined;
  assert.match(String((await h()).why), /job helper/);
  assert.deepEqual(w.calls, []);
});

test('runs/start on: the keeper joins its job before go, the env goes over stdin, and the record is written', async () => {
  const w = world();
  w.d.mode = () => 'on';
  w.d.capsMode = () => 'enforce';
  const h = longRunsRpcHandlers(w.d);
  const r = (await h['runs/start'](night, { name: 'nightly', envFile: w.envFile({ FF_NIGHTLY_DATE: 'd' }) })) as Record<string, unknown>;
  assert.equal(r.started, true);
  assert.equal(r.job, true);
  assert.deepEqual(w.calls, ['keeper nightly', 'job 4242 enforce', 'go']);
  assert.equal(w.sent[0].FF_NIGHTLY_DATE, 'd');
  assert.equal(w.sent[0][RUN_ENV], r.id);
  assert.equal(w.plans[0].keeperEnv.FF_NIGHTLY_DATE, undefined, 'the run env is not the keeper\'s');
  const runs = (h['runs/status'](night, {}) as { runs: { id: string; pid: number }[] }).runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, r.id);
  assert.match(w.lines.at(-1)!, /^long runs: started lr-/);
});

test('runs/start on: workerCaps off still gives the run a warn job; no job, no run', async () => {
  const w = world();
  w.d.mode = () => 'on';
  w.d.capsMode = () => 'off';
  await longRunsRpcHandlers(w.d)['runs/start'](night, { name: 'nightly', envFile: w.envFile({}) });
  assert.deepEqual(w.calls, ['keeper nightly', 'job 4242 warn', 'go']);
  w.calls.length = 0;
  w.d.joinJob = async () => {
    w.calls.push('job failed');
    return false;
  };
  fs.rmSync(w.d.dir, { recursive: true, force: true });
  await refused(longRunsRpcHandlers(w.d)['runs/start'](night, { name: 'nightly', envFile: w.envFile({}) }) as Promise<unknown>, 503, /job/);
  assert.deepEqual(w.calls, ['keeper nightly', 'job failed', 'kill']);
  assert.deepEqual(liveRuns(w.d), []);
});

test('runs/start on: refused off Windows, with no job helper, and past the live limit', async () => {
  const w = world();
  w.d.mode = () => 'on';
  const body = () => ({ name: 'nightly', envFile: w.envFile({}) });
  w.d.platform = 'darwin';
  await refused(longRunsRpcHandlers(w.d)['runs/start'](night, body()) as Promise<unknown>, 503);
  w.d.platform = 'win32';
  w.d.jobHelper = () => undefined;
  await refused(longRunsRpcHandlers(w.d)['runs/start'](night, body()) as Promise<unknown>, 503, /job helper/);
  w.d.jobHelper = () => 'C:/app/bin/ffjob.exe';
  const h = longRunsRpcHandlers(w.d);
  await h['runs/start'](night, body());
  await h['runs/start'](night, body());
  await refused(h['runs/start'](night, body()) as Promise<unknown>, 409, /live/);
  assert.equal(w.calls.filter((c) => c === 'go').length, 2);
});

test('runs/stop reaches only a keeper this daemon started for the caller\'s sandbox, through its stdin (finding 7)', async () => {
  const w = world();
  w.d.mode = () => 'on';
  const h = longRunsRpcHandlers(w.d);
  const r = (await h['runs/start'](night, { name: 'nightly', envFile: w.envFile({}) })) as { id: string };
  await refused(() => h['runs/stop']({ session: 'x', sandbox: 'sb2' }, { id: r.id }), 404);
  await refused(() => h['runs/stop'](night, { id: 'lr-none' }), 404);
  assert.deepEqual(await h['runs/stop'](night, { id: r.id }), { stopping: r.id });
  assert.equal(w.calls.at(-1), 'stop');
  // The keeper's exit drops the run and its record, and says why.
  w.exits[0](143);
  assert.deepEqual(liveRuns(w.d), []);
  assert.ok(w.lines.at(-1)!.startsWith(`long runs: ${r.id} (nightly) of sb1 ended: keeper pid 4242 exit 143 (runs/stop)`), String(w.lines.at(-1)));
  await refused(() => h['runs/stop'](night, { id: r.id }), 404);
  // A record left by an earlier daemon (or a pid reused since) is never a target: only the keepers in this process are.
  // Review w7429 finding 4: it is refused as out of reach, with the time its limit ends it; another sandbox's is not named.
  fs.writeFileSync(path.join(w.d.dir, 'lr-old.json'), JSON.stringify({ id: 'lr-old', pid: 4242, sandbox: 'sb1', startedAt: new Date(Date.now() - 3600_000).toISOString() }));
  const fresh = longRunsRpcHandlers(w.d);
  await refused(() => fresh['runs/stop'](night, { id: 'lr-old' }), 409, /started by an earlier daemon.*20 h limit \(\d{4}-\d\d-\d\dT[\d:.]+Z\)/);
  await refused(() => fresh['runs/stop']({ session: 'x', sandbox: 'sb2' }, { id: 'lr-old' }), 404);
  assert.equal(w.calls.filter((c) => c === 'stop').length, 1);
});

test('a junction is followed: the script or the sandbox through one is refused (review w6379 finding 6)', async () => {
  const w = world();
  const elsewhere = path.join(w.root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'nightly_run.sh'), 'echo out\n');
  const nightly = path.join(w.sandbox, path.dirname(SANCTIONED.nightly.script));
  fs.rmSync(nightly, { recursive: true });
  fs.symlinkSync(elsewhere, nightly, 'junction');
  await refused(() => planOf(w.d, night, { name: 'nightly', envFile: w.envFile({}) }, 'id'), 403, /plain file of your sandbox/);
  // A sandbox path that is itself a junction to a folder holding a file of the fixed name.
  const secrets = path.join(w.root, 'secrets');
  fs.mkdirSync(secrets);
  const target = path.join(secrets, 'long-run-env-5.json');
  fs.writeFileSync(target, '{"A":"1"}');
  const fake = path.join(w.root, 'sandboxes', 'sbj');
  fs.symlinkSync(secrets, fake, 'junction');
  await refused(() => readEnvFile(fake, path.join(fake, 'long-run-env-5.json')), 403, ENV_REFUSAL);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"A":"1"}', 'the file behind the junction is kept');
});

test('liveRuns forgets the records of runs that ended', () => {
  const w = world();
  fs.mkdirSync(w.d.dir, { recursive: true });
  fs.writeFileSync(path.join(w.d.dir, 'a.json'), JSON.stringify({ id: 'a', pid: 1, sandbox: 'sb1' }));
  fs.writeFileSync(path.join(w.d.dir, 'b.json'), JSON.stringify({ id: 'b', pid: 2, sandbox: 'sb1', startedAt: new Date().toISOString() }));
  fs.writeFileSync(path.join(w.d.dir, 'c.json'), JSON.stringify({ id: 'c', pid: 2, sandbox: 'sb1' })); // no readable start (review w7430 minor 2)
  const live = liveRuns({ dir: w.d.dir, alive: (pid) => pid === 2 });
  assert.deepEqual(live.map((r) => r.id), ['b']);
  assert.equal(fs.existsSync(path.join(w.d.dir, 'a.json')), false);
  assert.equal(fs.existsSync(path.join(w.d.dir, 'c.json')), false);
});

test('adoptSurvivors: a run an earlier daemon started is named at start, watched, and its end logged once (w6367)', async () => {
  const w = world();
  fs.mkdirSync(w.d.dir, { recursive: true });
  fs.writeFileSync(path.join(w.d.dir, 'lr-a.json'), JSON.stringify({ id: 'lr-a', name: 'nightly', pid: 7, sandbox: 'sb1', startedAt: new Date().toISOString() }));
  let up = true;
  const lines: string[] = [];
  const stop = adoptSurvivors({ dir: w.d.dir, alive: (pid) => pid === 7 && up, log: (l) => lines.push(l) }, 5);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /lr-a \(nightly\) of sb1 survived the daemon's start: keeper pid 7 still runs/);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(lines.length, 1, 'nothing more while it runs');
  up = false;
  await new Promise((r) => setTimeout(r, 30));
  stop();
  assert.equal(lines.length, 2, 'its end once');
  assert.match(lines[1], /lr-a \(nightly\) of sb1 ended: keeper pid 7 gone, exit code unknown/);
  assert.equal(fs.existsSync(path.join(w.d.dir, 'lr-a.json')), false);
  assert.deepEqual(adoptSurvivors({ dir: path.join(w.d.dir, 'none'), log: (l) => lines.push(l) })(), undefined, 'no records: nothing logged or watched');
  assert.equal(lines.length, 2);
});

test('adoptSurvivors: a record from before the boot, or past its limit, is no survivor though its pid lives (review w7429 findings 3, 5)', async () => {
  const w = world();
  fs.mkdirSync(w.d.dir, { recursive: true });
  const boot = Date.now() - 3600_000;
  const rec = (id: string, startedAt: number) => fs.writeFileSync(path.join(w.d.dir, `${id}.json`), JSON.stringify({ id, name: 'nightly', pid: 7, sandbox: 'sb1', startedAt: new Date(startedAt).toISOString() }));
  rec('lr-preboot', boot - 2 * 3600_000); // written before the PC booted: pid 7 now is someone else's
  rec('lr-stale', Date.now() - (MAX_RUN_S + 2 * 3600) * 1000); // past its limit and the hour's slack
  rec('lr-now', Date.now() - 60_000);
  const lines: string[] = [];
  let clock = Date.now();
  const stop = adoptSurvivors({ dir: w.d.dir, alive: () => true, log: (l) => lines.push(l) }, 5, { boot, now: () => clock });
  assert.deepEqual(lines.map((l) => l.split(' ')[2]), ['lr-now'], 'only the run of this boot and within its limit is named');
  assert.deepEqual(fs.readdirSync(w.d.dir).sort(), ['lr-now.json'], 'the other records go');
  // Its pid stays alive past the limit (reused within the same boot): the watch ends it once, saying why.
  clock += (MAX_RUN_S + 3601) * 1000;
  await new Promise((r) => setTimeout(r, 30));
  stop();
  assert.equal(lines.length, 2);
  assert.match(lines[1], /lr-now \(nightly\) of sb1 ended: past its 20 h limit, so pid 7 is no longer its keeper/);
  assert.deepEqual(fs.readdirSync(w.d.dir), []);
});

test('the keeper\'s command line carries KEEPER_MARK, which Stop-FFDaemon spares (w6367)', () => {
  assert.ok(KEEPER_SCRIPT.startsWith(`/*${KEEPER_MARK}*/`));
});

test('the keeper names its long-runs folder right after the mark, so a stop enforces only on its own install\'s keepers (w7724, review w7775)', () => {
  const lr = 'D:\\work\\ffw daemon\\long-runs';
  assert.equal(keeperScript(lr), `/*${KEEPER_MARK}*//*${KEEPER_RUNS_TAG}${lr}*/${KEEPER_SCRIPT.slice(`/*${KEEPER_MARK}*/`.length)}`);
  for (const bad of [undefined, '', 'D:\\a*/x', 'D:\\a"b', 'D:\\a\nb']) assert.equal(keeperScript(bad), KEEPER_SCRIPT, `no folder named for ${JSON.stringify(bad)}`);
});

/** The real keeper: `input` is written to its stdin, then stdin closes. */
function keeper(args: string[], input?: string, limitS = 60, cwd = os.tmpdir()): Promise<number | null> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', keeperScript(path.join(os.tmpdir(), 'ff daemon', 'long-runs')), process.execPath, cwd, JSON.stringify(args), String(limitS)], { stdio: ['pipe', 'ignore', 'ignore'] });
    c.on('exit', (code) => resolve(code));
    if (input !== undefined) c.stdin.end(input);
  });
}
const go = (env: Record<string, string> = { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' }) => `go ${JSON.stringify(env)}\n`;

test('the keeper starts nothing before go, then exits with the run\'s code', async () => {
  assert.equal(await keeper(['-e', 'process.exit(7)'], go()), 7);
  assert.equal(await keeper(['-e', 'process.exit(7)'], ''), 2, 'stdin closed before go: nothing started');
  assert.equal(await keeper(['-e', 'process.exit(7)'], 'go\n'), 2, 'no environment with go: nothing started');
  assert.equal(await keeper(['-e', 'process.exit(7)'], 'run {}\n'), 2);
});

test('the keeper keeps the run going after its stdin closes, and the run has the env it was sent', async (t) => {
  const dir = tmpDir('keeper-', t);
  const out = path.join(dir, 'done.txt');
  // The run outlives the closed stdin by 1.5 s, writes what it was given, and exits 9.
  const run = `setTimeout(()=>{require('fs').writeFileSync(${JSON.stringify(out)},process.env.LR_MARK||'none');process.exit(9)},1500)`;
  assert.equal(await keeper(['-e', run], go({ PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', LR_MARK: 'sent' })), 9);
  assert.equal(fs.readFileSync(out, 'utf8'), 'sent');
});

test('the keeper ends the run at its time limit (exit 124)', async () => {
  const t0 = Date.now();
  assert.equal(await keeper(['-e', 'setTimeout(()=>{},60000)'], go(), 1), 124);
  assert.ok(Date.now() - t0 < 20_000);
});

test('the keeper ends its run on stop, and ignores stop before go and stdin closing after go', async (t) => {
  const dir = tmpDir('keeper-', t);
  const out = path.join(dir, 'done.txt');
  assert.equal(await keeper(['-e', 'process.exit(7)'], 'stop\n'), 2, 'stop before go: nothing started');
  // stop after go: the run (which would write the file after 5 s) is ended at once.
  const run = `setTimeout(()=>{require('fs').writeFileSync(${JSON.stringify(out)},'ran');process.exit(9)},5000)`;
  const t0 = Date.now();
  assert.equal(await keeper(['-e', run], `${go()}stop\n`), 143);
  assert.ok(Date.now() - t0 < 4500, 'ended before the run would have');
  assert.equal(fs.existsSync(out), false);
});

test('readEnvFile: a delete that fails is the same refusal, not a throw of its own (review w6387 nit; w7687)', (t) => {
  const w = world();
  const f = w.envFile({ A: '1' });
  t.mock.method(fs, 'rmSync', () => {
    throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
  });
  try {
    readEnvFile(w.sandbox, f);
    assert.fail('not refused');
  } catch (e) {
    assert.ok(e instanceof RpcRefused, String(e));
    assert.equal(e.status, 403);
    assert.match(e.message, ENV_REFUSAL);
  }
});

test('runs/start on: a retry with the same args gets the live run back and starts nothing; other args start one (w7687)', async () => {
  const w = world();
  w.d.mode = () => 'on';
  const h = longRunsRpcHandlers(w.d);
  const launch = path.join(w.root, 'logs', 'nightly-2026-12-02.launch.log');
  const first = (await h['runs/start'](night, { name: 'nightly', args: [launch], envFile: w.envFile({}) })) as Record<string, unknown>;
  assert.equal(first.started, true);
  // The lost answer's retry: its env file was the first call's, removed by then (a missing file is no reason to refuse).
  const gone = path.join(w.sandbox, 'long-run-env-999.json');
  const again = (await h['runs/start'](night, { name: 'nightly', args: [launch], envFile: gone })) as Record<string, unknown>;
  assert.deepEqual(again, { mode: 'on', started: true, id: first.id, pid: first.pid, job: true, again: true });
  assert.equal(w.calls.filter((c) => c === 'go').length, 1, 'no second night');
  assert.match(w.lines.at(-1)!, /asked for again .* the same args: answered the live run/);
  // A daemon that started again still knows it from the record.
  const again2 = (await longRunsRpcHandlers(w.d)['runs/start'](night, { name: 'nightly', args: [launch], envFile: gone })) as Record<string, unknown>;
  assert.equal(again2.id, first.id);
  // Another session, other args, or a run that ended: a start of its own.
  await refused(h['runs/start']({ session: 'day', sandbox: 'sb1' }, { name: 'nightly', args: [launch], envFile: gone }) as Promise<unknown>, 403, /no nightly-run/);
  const other = (await h['runs/start'](night, { name: 'nightly', args: [launch + '.2'], envFile: w.envFile({}) })) as Record<string, unknown>;
  assert.notEqual(other.id, first.id);
  assert.equal(w.calls.filter((c) => c === 'go').length, 2);
  w.d.alive = (pid) => pid !== 4242;
  await refused(h['runs/start'](night, { name: 'nightly', args: [launch], envFile: gone }) as Promise<unknown>, 403, ENV_REFUSAL);
});

test('runs/start warn: a repeated start is answered as warn, never as a live run (w7687)', async () => {
  const w = world();
  const h = longRunsRpcHandlers(w.d);
  const body = () => ({ name: 'nightly', args: ['x.log'], envFile: w.envFile({}) });
  assert.equal(((await h['runs/start'](night, body())) as Record<string, unknown>).mode, 'warn');
  assert.equal(((await h['runs/start'](night, body())) as Record<string, unknown>).again, undefined);
});

test('machine_update long_runs: its text says on needs a person\'s go and warn and off none (review w6387 nit; w7687)', () => {
  const agents = fs.readFileSync(new URL('../server/agents.ts', import.meta.url), 'utf8');
  const line = agents.split('\n').find((l) => /^\s*long_runs: z\.enum\(\['off', 'warn', 'on'\]\)/.test(l));
  assert.ok(line, 'machine_update has its long_runs switch');
  assert.match(line, /warn \(the default\)/);
  assert.match(line, /Send on only with a person's go \(lothsahn's lockout rule; docs\/worker-fence\.md 'Long runs'\); warn and off need none\./);
  const doc = fs.readFileSync(new URL('../docs/worker-fence.md', import.meta.url), 'utf8');
  assert.match(doc, /`on` starts the run\. Send it only with a person's go \(lothsahn's lockout rule\)\./);
});

/** The real keeper with an exit file on fd 3 (w8185), as startKeeperReal hands it one. */
function keeperWithExitFile(file: string, args: string[], input: string, limitS = 60, plant = ''): Promise<number | null> {
  return new Promise((resolve) => {
    const fd = fs.openSync(file, 'w');
    // review w8198: a process holding a duplicate of the handle may have written into it first
    if (plant) fs.writeSync(fd, plant, 0);
    const c = spawn(process.execPath, ['-e', KEEPER_SCRIPT, process.execPath, os.tmpdir(), JSON.stringify(args), String(limitS), '3'], { stdio: ['pipe', 'ignore', 'ignore', fd] });
    fs.closeSync(fd);
    c.on('exit', (code) => resolve(code));
    c.stdin!.end(input);
  });
}

test('the keeper writes the code it exits with to its exit file, its limit and stop included, and nothing before go (w8185)', async (t) => {
  const dir = tmpDir('keeper-exit-', t);
  const f = (n: string) => path.join(dir, `${n}.exit`);
  assert.equal(await keeperWithExitFile(f('run'), ['-e', 'process.exit(7)'], go()), 7);
  assert.equal(readExitCode(f('run')), 7);
  assert.equal(await keeperWithExitFile(f('limit'), ['-e', 'setTimeout(()=>{},60000)'], go(), 1), 124);
  assert.equal(readExitCode(f('limit')), 124);
  assert.equal(await keeperWithExitFile(f('stop'), ['-e', 'setTimeout(()=>{},60000)'], `${go()}stop\n`), 143);
  assert.equal(readExitCode(f('stop')), 143);
  assert.equal(await keeperWithExitFile(f('nogo'), ['-e', 'process.exit(7)'], ''), 2);
  assert.equal(fs.readFileSync(f('nogo'), 'utf8'), '', 'no run started: nothing written');
  assert.equal(readExitCode(f('nogo')), undefined);
  // review w8198: what another holder of the handle wrote first is replaced whole, not left behind the code
  assert.equal(await keeperWithExitFile(f('plant'), ['-e', 'process.exit(0)'], go(), 60, '777777'), 0);
  assert.equal(fs.readFileSync(f('plant'), 'utf8'), '0');
});

test('keeperArgs and planOf: the exit file sits beside the record and the keeper is told to write fd 3 (w8185)', async () => {
  const w = world();
  const plan = planOf(w.d, night, { name: 'nightly', args: ['a'], envFile: w.envFile({ A: '1' }) }, 'lr-x');
  assert.equal(plan.exitFile, exitFileOf(w.d.dir, 'lr-x'));
  assert.equal(path.basename(plan.exitFile!), 'lr-x.exit');
  assert.deepEqual(keeperArgs(plan).slice(-1), ['3']);
  assert.equal(keeperArgs({ ...plan, exitFile: undefined }).length, 6, 'no exit file: no sixth argument');
});

test('a run that outlives a daemon restart: the next daemon logs its real exit code from the file its keeper wrote (w8185)', async (t) => {
  const dir = tmpDir('longrun-restart-', t);
  const runs = path.join(dir, 'long-runs');
  const out = path.join(dir, 'first.json');
  // The first daemon: a process of its own that starts a real keeper (startKeeperReal, the daemon's own start), sends go,
  // writes the run's record as runs/start does, and exits while the run still runs: the daemon restart.
  const first = path.join(dir, 'first.mts');
  const mod = new URL('./longRuns.ts', import.meta.url).href;
  fs.writeFileSync(
    first,
    [
      `import fs from 'node:fs'; import path from 'node:path';`,
      `import { startKeeperReal, exitFileOf, MAX_RUN_S } from ${JSON.stringify(mod)};`,
      `const runs = ${JSON.stringify(runs)}; const id = 'lr-restart';`,
      `const env = Object.fromEntries(Object.entries(process.env).filter((e) => e[1] !== undefined));`,
      `const plan = { name: 'nightly', exe: process.execPath, argv: ['-e', 'setTimeout(()=>process.exit(7),3000)'], cwd: runs, env, keeperEnv: env, limitS: MAX_RUN_S, runsDir: runs, exitFile: exitFileOf(runs, id) };`,
      `const k = await startKeeperReal(process.execPath, plan);`,
      `k.go(env);`,
      `fs.writeFileSync(path.join(runs, id + '.json'), JSON.stringify({ id, name: 'nightly', session: 's', sandbox: 'sb1', pid: k.pid, startedAt: new Date().toISOString(), job: true }));`,
      `fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ pid: k.pid }));`,
      `process.exit(0);`,
    ].join('\n'),
  );
  fs.mkdirSync(runs, { recursive: true });
  const code = await new Promise<number | null>((resolve) => spawn(process.execPath, [first], { stdio: 'ignore' }).on('exit', resolve));
  assert.equal(code, 0, 'the first daemon exited');
  const { pid } = JSON.parse(fs.readFileSync(out, 'utf8')) as { pid: number };
  const alive = (p: number) => {
    try {
      process.kill(p, 0);
      return true;
    } catch {
      return false;
    }
  };
  assert.ok(alive(pid), 'the keeper outlived the daemon that started it');
  // The next daemon adopts it and watches it to its end.
  const lines: string[] = [];
  const stop = adoptSurvivors({ dir: runs, alive, log: (l) => lines.push(l) }, 100);
  t.after(stop);
  assert.match(lines[0] ?? '', /lr-restart \(nightly\) of sb1 survived the daemon's start/);
  const t0 = Date.now();
  while (lines.length < 2 && Date.now() - t0 < 20_000) await new Promise((r) => setTimeout(r, 100));
  assert.match(lines[1] ?? '', /lr-restart \(nightly\) of sb1 ended: keeper pid \d+ gone, exit 7, as its exit file says \(its keeper writes it/);
  assert.deepEqual(fs.readdirSync(runs), [], 'record and exit file removed');
});

test('adoptSurvivors: an empty exit file says the keeper was ended from outside; a run that ended with no daemon is logged at start (w8185)', async () => {
  const w = world();
  fs.mkdirSync(w.d.dir, { recursive: true });
  const rec = (id: string, pid: number) => fs.writeFileSync(path.join(w.d.dir, `${id}.json`), JSON.stringify({ id, name: 'nightly', pid, sandbox: 'sb1', startedAt: new Date().toISOString() }));
  rec('lr-killed', 7);
  fs.writeFileSync(exitFileOf(w.d.dir, 'lr-killed'), '');
  rec('lr-down', 8); // ended while no daemon ran: its keeper wrote 0
  fs.writeFileSync(exitFileOf(w.d.dir, 'lr-down'), '0');
  let up = true;
  const lines: string[] = [];
  const stop = adoptSurvivors({ dir: w.d.dir, alive: (pid) => pid === 7 && up, log: (l) => lines.push(l) }, 5);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /lr-killed \(nightly\) of sb1 survived/);
  assert.match(lines[1], /lr-down \(nightly\) of sb1 ended while no daemon watched it: exit 0, as its exit file says \(its keeper writes it/);
  up = false;
  await new Promise((r) => setTimeout(r, 30));
  stop();
  assert.match(lines[2], /lr-killed \(nightly\) of sb1 ended: keeper pid 7 gone, exit code unknown: its exit file holds no code, so its keeper most likely was ended from outside/);
  assert.deepEqual(fs.readdirSync(w.d.dir), []);
});
