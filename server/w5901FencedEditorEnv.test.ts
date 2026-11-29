import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOOT, MacUnity, fencedLaunchEnv, type EditorFence, type FencedLaunchOpts, type Proc, type UnityDeps } from '../machine/unity.ts';
import { fencedEditorEnv, fullEnvFallback } from '../machine/editorEnv.ts';
import { rootEnv } from '../machine/daemon.ts';
import { DAEMON_ONLY_ENV } from './vault.ts';
import { SECRET_ENV } from '../shared/secretShapes.ts';
import { releasedEditors, repos, pool, ready } from './machineSandboxesTestKit.ts';

const REPO = String.raw`F:\ffw\sandboxes\slot4`;
const BIN = String.raw`C:\Program Files\Unity\Hub\Editor\6000.3.19f1\Editor\Unity.exe`;
const JUNCTION_BIN = String.raw`F:\ffw\tools\unity-low\6000.3.19f1\Unity.exe`;
const FENCE: EditorFence = { launcher: String.raw`F:\ffw\tools\low\node.exe`, unityDir: String.raw`F:\ffw\tools\unity-low`, licensingIpc: 'LicenseClient-u-low', env: { APPDATA: String.raw`F:\ffw\home\AppData\Roaming`, UNITY_MCP_STATUS_DIR: String.raw`F:\ffw\home\.unity-mcp` } };
const LOG = String.raw`F:\ffw\sandboxes\slot4\Logs\Editor.log`;

const SECRETS = ['GH_TOKEN', 'GITHUB_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'FF_DAEMON_TOKEN', 'FFDISCORD_APP_TOKEN', 'STABILITY_API_KEY', ...DAEMON_ONLY_ENV];
const FAKE = 'fake-credential-value-0123456789';
const TOKEN_SHAPED = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
const daemonEnv = (): NodeJS.ProcessEnv => ({
  Path: String.raw`C:\Windows\system32`,
  SystemRoot: String.raw`C:\Windows`,
  ...rootEnv(String.raw`F:\ffw`, 'win32'),
  ...Object.fromEntries(SECRETS.map((k) => [k, FAKE])),
  // A credential under an innocent name: caught by its value.
  FF_PORTAL_URL: `https://x:${TOKEN_SHAPED}@portal.example`,
  UNITY_MCP_INNOCENT_NAME: TOKEN_SHAPED,
  STEAM_USER: 'someone',
});

test('w5901: the enforced launch env holds no daemon secret, by name or by value; the fallback is the whole env', () => {
  const temp = { TMP: String.raw`F:\ffw\tmp\unity`, TEMP: String.raw`F:\ffw\tmp\unity`, TMPDIR: String.raw`F:\ffw\tmp\unity` };
  let told: string[] = [];
  const l = fencedLaunchEnv(daemonEnv(), REPO, { onEnv: (r) => void (told = r.stripped) }, temp, FENCE.env, { FF_GAME_DATA_DIR: 'F:/g' });
  for (const k of SECRETS) assert.equal(l.env[k], undefined, `${k} reached the editor`);
  for (const [k, v] of Object.entries(l.env)) {
    assert.doesNotMatch(k, SECRET_ENV, `${k} is named like a credential`);
    assert.doesNotMatch(k, /TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL|AUTH/i, `${k} looks token-like`);
    assert.ok(v !== FAKE && !String(v).includes(TOKEN_SHAPED), `${k} carries a credential's value`);
  }
  assert.equal(l.env.SystemRoot, String.raw`C:\Windows`);
  assert.equal(l.env.TEMP, temp.TEMP);
  assert.equal(l.env.UNITY_MCP_STATUS_DIR, FENCE.env.UNITY_MCP_STATUS_DIR);
  assert.match(l.line, /with the minimal environment/);
  for (const k of [...SECRETS, 'STEAM_USER', 'FF_PORTAL_URL']) assert.ok(told.includes(k), `${k} not named as left out`);
  assert.ok(!l.line.includes(FAKE) && !l.line.includes(TOKEN_SHAPED), 'a value reached the log line');

  const full = fencedLaunchEnv(daemonEnv(), REPO, { fullEnv: true }, temp, FENCE.env);
  assert.equal(full.env.GH_TOKEN, FAKE, 'the fallback is the daemon\'s whole environment, as before w5901');
  assert.equal(full.env.TEMP, temp.TEMP);
  assert.match(full.line, /whole environment \(the full-env fallback/);
  assert.ok(!full.line.includes(FAKE) && !full.line.includes(TOKEN_SHAPED), 'a value reached the log line');
});

interface World {
  procs: Proc[];
  launches: { bin: string; args: string[]; opts?: FencedLaunchOpts }[];
  now: number;
  bridge: boolean;
  logAt?: number;
  lines: string[];
  /** Ends the editor this many looks after its start (undefined: it runs on). */
  exitAfter?: number;
  looks: number;
}

function fakeWin(o: Partial<World> = {}) {
  const w: World = { procs: [], launches: [], now: 1_000_000, bridge: false, lines: [], looks: 0, ...o };
  const deps: UnityDeps = {
    procs: async () => {
      if (w.exitAfter !== undefined && w.procs.length && ++w.looks > w.exitAfter) w.procs = [];
      return [...w.procs];
    },
    kill: (pid) => void (w.procs = w.procs.filter((p) => p.pid !== pid)),
    launch: () => {
      throw new Error('never the unfenced launch');
    },
    launchFenced: async (_f, bin, args, _cwd, env, opts) => {
      w.launches.push({ bin, args, opts });
      w.looks = 0;
      opts?.onEnv?.(fencedEditorEnv(daemonEnv(), env));
      const pid = 7000 + w.launches.length;
      w.procs.push({ pid, ppid: 1, cmd: `"${bin}" ${args.join(' ')}`, name: 'Unity.exe' });
      return pid;
    },
    bridgeUpSince: () => w.bridge,
    mtime: () => w.logAt,
    log: (line) => void w.lines.push(line),
    exists: (p) => p === JUNCTION_BIN,
    remove: () => undefined,
    sleep: async (ms) => void (w.now += ms),
    now: () => w.now,
  };
  return { w, u: new MacUnity(REPO, deps, () => BIN, 'win32', {}, { fence: () => FENCE, logFile: LOG }) };
}

const noValue = (lines: string[]) => assert.ok(lines.every((l) => !l.includes(FAKE) && !l.includes(TOKEN_SHAPED)), 'a value reached the log');

test('w5901: an editor that exits before its bridge comes up starts again once with the whole env, with a WARNING naming what was left out; the sandbox keeps it until the daemon restarts', async () => {
  fullEnvFallback.clear();
  const { w, u } = fakeWin({ exitAfter: 3 });
  const said = await u.start();
  assert.match(said, /with the minimal environment/);
  assert.equal(w.launches[0].opts?.fullEnv, false);
  assert.equal(await u.bootChecking, 'fell-back');
  assert.equal(w.launches.length, 2, 'restarted once');
  assert.equal(w.launches[1].opts?.fullEnv, true);
  assert.deepEqual(u.fenced, { on: true, fullEnv: true });
  const warning = w.lines.find((l) => /WARNING/.test(l));
  assert.ok(warning, 'no WARNING');
  assert.match(warning!, /it exited before its MCP bridge came up/);
  for (const k of ['GH_TOKEN', 'FF_DAEMON_TOKEN', 'STEAM_USER']) assert.match(warning!, new RegExp(k));
  noValue(w.lines);
  await u.stop({ force: true });
  await u.start();
  assert.equal(w.launches[2].opts?.fullEnv, true, 'kept for this sandbox until the daemon restarts');
  fullEnvFallback.clear(); // the daemon's restart
  await u.stop({ force: true });
  await u.start();
  assert.equal(w.launches[3].opts?.fullEnv, false, 'a new daemon tries the minimal environment again');
  w.bridge = true;
  assert.equal(await u.bootChecking, 'up');
  fullEnvFallback.clear();
});

test('w5901: no bridge within the start timeout (its log silent) falls back too; one that keeps logging gets up to the cap', async () => {
  fullEnvFallback.clear();
  const a = fakeWin();
  await a.u.start();
  assert.equal(await a.u.bootChecking, 'fell-back');
  assert.match(a.w.lines.find((l) => /WARNING/.test(l))!, /log silent for 10 min/);
  assert.equal(a.w.launches[1].opts?.fullEnv, true);
  fullEnvFallback.clear();

  const b = fakeWin();
  const start = b.w.now;
  const deps = (b.u as unknown as { d: UnityDeps }).d;
  deps.mtime = () => b.w.now; // a log that grows at every look
  await b.u.start();
  assert.equal(await b.u.bootChecking, 'fell-back');
  assert.match(b.w.lines.find((l) => /WARNING/.test(l))!, /within 90 min/);
  assert.ok(b.w.now - start >= BOOT.CAP_MS);
  fullEnvFallback.clear();
});

test('w5901: an editor whose bridge comes up, or that is stopped while it loads, never falls back', async () => {
  fullEnvFallback.clear();
  const a = fakeWin();
  await a.u.start();
  a.w.bridge = true;
  assert.equal(await a.u.bootChecking, 'up');
  assert.equal(a.w.launches.length, 1);
  assert.ok(!a.w.lines.some((l) => /WARNING/.test(l)));

  const b = fakeWin({ exitAfter: 3 });
  await b.u.start();
  const check = b.u.bootChecking;
  await b.u.stop({ force: true }); // a person's or a tool's stop: not a failed start
  assert.equal(await check, 'ended');
  assert.equal(b.w.launches.length, 1);
  assert.equal(fullEnvFallback.has(REPO), false);
});

test('w5901: a launch that fails with the minimal env is tried again at once with the whole one, with the WARNING', async () => {
  fullEnvFallback.clear();
  const { w, u } = fakeWin();
  const deps = (u as unknown as { d: UnityDeps }).d;
  const real = deps.launchFenced!;
  deps.launchFenced = async (f, bin, args, cwd, env, opts) => {
    if (!opts?.fullEnv) {
      opts?.onEnv?.(fencedEditorEnv(daemonEnv(), env));
      throw new Error('could not start the launcher');
    }
    return real(f, bin, args, cwd, env, opts);
  };
  assert.match(await u.start(), /whole environment/);
  assert.equal(w.launches.length, 1);
  assert.equal(w.launches[0].opts?.fullEnv, true);
  assert.match(w.lines.find((l) => /WARNING/.test(l))!, /its launch failed: could not start the launcher.*GH_TOKEN/);
  noValue(w.lines);
  assert.equal(fullEnvFallback.has(REPO), true);
  fullEnvFallback.clear();
});

test('w6991: only the UNITY_MCP_ names the bridge reads reach the editor; another one under the prefix is left out', () => {
  const base = { ...daemonEnv(), UNITY_MCP_AUTH: 'short', UNITY_MCP_ALLOW_BATCH: '1', UNITY_MCP_STDIO_COMMAND_TIMEOUT_MS: '60000', UNITY_MCP_DISABLE_TELEMETRY: '1' };
  const r = fencedEditorEnv(base, FENCE.env);
  assert.equal(r.env.UNITY_MCP_AUTH, undefined);
  assert.equal(r.env.UNITY_MCP_INNOCENT_NAME, undefined);
  assert.ok(r.stripped.includes('UNITY_MCP_AUTH'));
  assert.equal(r.env.UNITY_MCP_ALLOW_BATCH, '1');
  assert.equal(r.env.UNITY_MCP_STDIO_COMMAND_TIMEOUT_MS, '60000');
  assert.equal(r.env.UNITY_MCP_DISABLE_TELEMETRY, '1');
  assert.equal(r.env.UNITY_MCP_STATUS_DIR, FENCE.env.UNITY_MCP_STATUS_DIR);
});

test('w6991: an editor a person closed with its own quit while it loaded is not started again; a kill from outside still is, and the WARNING says it cannot tell', async () => {
  fullEnvFallback.clear();
  const a = fakeWin({ exitAfter: 3 });
  (a.u as unknown as { d: UnityDeps }).d.tail = () => 'Shut down.\nCleanup mono\n';
  await a.u.start();
  assert.equal(await a.u.bootChecking, 'closed');
  assert.equal(a.w.launches.length, 1);
  assert.equal(fullEnvFallback.has(REPO), false);
  assert.ok(!a.w.lines.some((l) => /WARNING/.test(l)));
  assert.match(a.w.lines.find((l) => /quit cleanly/.test(l))!, /not started again/);

  const b = fakeWin({ exitAfter: 3 });
  (b.u as unknown as { d: UnityDeps }).d.tail = () => '[Licensing::Client] ...\nCrash!!!\nCleanup mono\n';
  await b.u.start();
  assert.equal(await b.u.bootChecking, 'fell-back');
  assert.match(b.w.lines.find((l) => /WARNING/.test(l))!, /without a clean shutdown in its log .*cannot be told apart/);
  fullEnvFallback.clear();
});

test('w6991: a sandbox the pool releases mid-boot is never started again by its boot check', async () => {
  fullEnvFallback.clear();
  const { w, u } = fakeWin({ exitAfter: 3 });
  await u.start();
  const check = u.bootChecking;
  u.release();
  assert.equal(await check, 'ended');
  assert.equal(w.launches.length, 1);
  assert.equal(fullEnvFallback.has(REPO), false);
});

test('w6991: the pool tells the editor object it drops on a release, so its boot check ends', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r);
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  await p.unity('sb1', 'start');
  const where = p.list().find((x) => x.id === 'sb1')!.path;
  releasedEditors.clear();
  assert.match(p.release('sb1'), /^Released sandbox sb1/);
  assert.ok(releasedEditors.has(where), 'release() did not reach the editor object');
});

test('w6991: the pool tells the editor object it drops on a delete too', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r);
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  await p.unity('sb1', 'start');
  const where = p.list().find((x) => x.id === 'sb1')!.path;
  releasedEditors.clear();
  assert.match(await p.remove('sb1'), /^Deleted sandbox sb1/);
  assert.ok(releasedEditors.has(where), 'remove() did not reach the editor object');
});

test('w6991: a release that lands while the fallback stops the hung editor starts nothing after the stop', async () => {
  fullEnvFallback.clear();
  const { w, u } = fakeWin(); // alive, log silent: the fallback stops it first
  const d = (u as unknown as { d: UnityDeps }).d;
  const kill = d.kill;
  d.kill = (pid, sig) => {
    u.release();
    return kill(pid, sig);
  };
  await u.start();
  assert.equal(await u.bootChecking, 'ended');
  assert.equal(w.launches.length, 1);
  fullEnvFallback.clear();
});

test("w6991: the watch's restart during a boot check ends it and starts a new one; the fallback start sets no boot check of its own", async () => {
  fullEnvFallback.clear();
  const a = fakeWin();
  await a.u.start();
  const first = a.u.bootChecking;
  await a.u.restart({ force: true }); // MacUnityWatch's restart of a hung editor
  assert.equal(await first, 'ended');
  assert.notEqual(a.u.bootChecking, first);
  assert.equal(a.w.launches[1].opts?.fullEnv, false, 'the restart tries the minimal environment again');
  a.w.bridge = true;
  assert.equal(await a.u.bootChecking, 'up');
  assert.ok(!a.w.lines.some((l) => /WARNING/.test(l)));

  const b = fakeWin({ exitAfter: 3 });
  await b.u.start();
  const check = b.u.bootChecking;
  assert.equal(await check, 'fell-back');
  assert.equal(b.u.bootChecking, check, 'the full-env start set a boot check of its own');
  assert.equal(b.w.launches.length, 2);
  fullEnvFallback.clear();
});

test('w6991: a full-env launch that also throws after the minimal one threw fails the start, once, with the sandbox kept on the whole env', async () => {
  fullEnvFallback.clear();
  const { w, u } = fakeWin();
  const deps = (u as unknown as { d: UnityDeps }).d;
  let tries = 0;
  deps.launchFenced = async (_f, _bin, _args, _cwd, env, opts) => {
    tries++;
    opts?.onEnv?.(fencedEditorEnv(daemonEnv(), env));
    throw new Error(opts?.fullEnv ? 'the whole env failed too' : 'could not start the launcher');
  };
  await assert.rejects(u.start(), /the whole env failed too/);
  assert.equal(tries, 2, 'tried the minimal env, then the whole one, and no more');
  assert.equal(fullEnvFallback.has(REPO), true);
  assert.equal(w.lines.filter((l) => /WARNING/.test(l)).length, 1);
  noValue(w.lines);
  fullEnvFallback.clear();
});

test('w5901: the full-env memory is per sandbox, whatever the spelling of its path', () => {
  fullEnvFallback.clear();
  fullEnvFallback.add('F:\\ffw\\sandboxes\\slot4\\');
  assert.equal(fullEnvFallback.has('f:/FFW/sandboxes/slot4'), true);
  assert.equal(fullEnvFallback.has(String.raw`F:\ffw\sandboxes\slot5`), false);
  fullEnvFallback.clear();
});
