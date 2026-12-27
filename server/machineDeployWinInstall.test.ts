// The two longest real runs of machineDeployWin.test.ts, on a Windows CI runner only: the whole install in a throwaway home,
// and the tray app. In a file of their own (w11306), so they run beside the rest: that file took 75-123 s on Windows, and
// these two are nearly half of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import * as win from './machineDeployWin.ts';
import { bundle, daemonConfig, parseWinProbe } from './machineDeploy.ts';
import { ROOT } from './config.ts';
import { powershell } from './testPowershell.ts';
import { onWindowsCi, runPs, withoutCoverage } from './test/machineDeployWin.fixtures.ts';
import { tmpDir } from './testTmp.ts';

test('windows (real PowerShell): probe, unpack, npm ci, install into an app_dir, the daemon says hello as win32, stop, uninstall', { skip: !onWindowsCi && 'Windows CI only', timeout: 12 * 60_000 }, async (t) => {
  // A user folder with a non-ASCII name, as a Björn would have.
  // w7197: each step's time, said in the log, so a slow run shows which step it was.
  let mark = Date.now();
  const took = (step: string) => {
    t.diagnostic(`${step}: ${((Date.now() - mark) / 1000).toFixed(1)} s`);
    mark = Date.now();
  };
  // w7197: on the runner's work drive (RUNNER_TEMP, D:), not the tests' temp folder on C:. npm ci writes about 6,200 files
  // here, and on C: unpacking them took 45 of its 46 s (run 46366875041; zod alone 41 s), most of a 167 s run that put this
  // file over its 180 s limit. On D: the same npm ci takes 8 s and the test 26-27 s (runs 46368514684, 46370036297). Off the
  // system drive the install folder also gets the read fence's label, as on our machines' F: and V:. t.after removes it.
  const home = process.env.RUNNER_TEMP ? fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'ffwin-hömé-')) : tmpDir('ffwin-hömé-');
  const env = { USERPROFILE: home };
  // The daemon's folder elsewhere than %USERPROFILE%\.ff-factory (add_machine app_dir, e.g. D:\work\.ff-factory).
  const appDir = path.join(home, 'work drive', '.ff-factory');
  t.after(async () => {
    await runPs(win.uninstallScript(appDir), { env });
    fs.rmSync(home, { recursive: true, force: true });
  });
  // A clone of the game repo in the throwaway home, found by its origin.
  const clone = path.join(home, 'nevergames', 'FinalFactory');
  fs.mkdirSync(clone, { recursive: true });
  execFileSync('git', ['init', '-q', clone]);
  execFileSync('git', ['-C', clone, 'remote', 'add', 'origin', 'https://github.com/Some-Org/SomeGame.git']);

  // Under PowerShell as sshd's default shell, the harder of the two.
  const probed = await runPs(win.probeScript('Some-Org/SomeGame'), { env, timeoutMs: 5 * 60_000, shell: 'powershell' });
  assert.equal(probed.code, 0, probed.stderr);
  const p = parseWinProbe(probed.stdout);
  const real = (x: string) => fs.realpathSync.native(x).toLowerCase();
  assert.equal(real(p.home), real(home));
  assert.match(p.sid, /^S-1-5-/);
  assert.ok(p.node && p.nodeVersion, `no node found: ${probed.stdout}`);
  assert.ok(p.git, 'git found');
  assert.equal(p.tar, true);
  assert.deepEqual(p.repos.map(real), [real(clone)]);
  took('probe');

  // The bundle as scp leaves it (a file), unpacked and then deleted.
  const tgz = path.join(home, '.ff-factory-upload-1.tgz');
  fs.writeFileSync(tgz, Buffer.from(await bundle(ROOT), 'base64'));
  const up = await runPs(win.uploadScript(appDir, tgz), { env, timeoutMs: 5 * 60_000, shell: 'powershell' });
  assert.equal(up.code, 0, up.stderr);
  assert.ok(fs.existsSync(path.join(appDir, 'app.new', 'machine', 'daemon.ts')));
  assert.ok(!fs.existsSync(tgz), 'the uploaded bundle is deleted after unpacking');
  // w5980: app.new carries the read fence's give-back label of its own (inherited by what tar made), so the rename to app
  // keeps it readable to Low workers under a No-Read-Up daemon folder.
  // On the system drive (the runner's temp folder) it is skipped and said: the fence labels nothing there.
  const lab = execFileSync('icacls', [path.join(appDir, 'app.new')], { encoding: 'utf8' });
  if (path.parse(appDir).root.slice(0, 2).toLowerCase() === (process.env.SystemDrive || 'C:').slice(0, 2).toLowerCase()) {
    assert.match(up.stdout, /read-back label on .* skipped: on the system drive/, up.stdout);
    assert.doesNotMatch(lab, /Mandatory Label/, lab);
  } else {
    assert.match(lab, /Mandatory Label\\Medium Mandatory Level:\(OI\)\(CI\)\(NW\)/, lab);
  }
  assert.doesNotMatch(up.stdout, /read-back label .* not set/, up.stdout);
  took('bundle and unpack');

  // w7197: npm's own timing log, so a slow step says which of npm's phases it was (the cache is warm: C:\\npm\\cache under
  // the test's home too, run 46364033483).
  const npmLogs = path.join(home, 'npm-logs');
  const npm = await runPs(win.npmScript(p.node!, 'abc1234', appDir), { env: { ...env, npm_config_timing: 'true', npm_config_logs_dir: npmLogs }, timeoutMs: 8 * 60_000 });
  npmTimes(t, npmLogs, path.join(appDir, 'app.new', 'node_modules'));
  assert.equal(npm.code, 0, npm.stderr || npm.stdout);
  assert.equal(fs.readFileSync(path.join(appDir, 'app.new', 'machine', 'VERSION'), 'utf8').trim(), 'abc1234');
  took('npm ci');

  // A stand-in portal: the daemon must connect and say hello as a Windows machine.
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/machine' });
  t.after(() => wss.close());
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const hello = new Promise<Record<string, unknown>>((resolve) => wss.on('connection', (ws) => ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.type === 'hello') resolve(m);
  })));
  const portalUrl = `http://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  const config = daemonConfig({ portalUrl, id: 'lothdesktop', token: 'ffm_lothdesktop_' + 'x'.repeat(43), repoPath: clone, claude: p.claude, appDir });
  const inst = await runPs(win.installScript({ sid: p.sid, home, config, node: p.node!, flag: false, appDir }), { env, timeoutMs: 3 * 60_000 });
  assert.equal(inst.code, 0, inst.stderr);
  assert.match(inst.stdout, /started=(True|False)/);
  assert.ok(fs.existsSync(path.join(appDir, 'app', 'machine', 'daemon.ts')), 'app.new became app');
  assert.ok(!fs.existsSync(path.join(home, '.ff-factory')), 'nothing went to the default folder');
  took('install');
  assert.equal(execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-ScheduledTask -TaskName '${win.TASK_NAME}').Principal.LogonType`], { encoding: 'utf8' }).trim(), 'Interactive');
  // The runner may have no desktop session (started=False), or one the task does not start in: then run the
  // supervisor as the task would.
  const within = <T,>(pr: Promise<T>, ms: number) => Promise.race([pr, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
  took('task check');
  let h = /started=True/.test(inst.stdout) ? await within(hello, 30_000) : undefined;
  took(`hello from the task (${/started=\w+/.exec(inst.stdout)?.[0]}, ${h ? 'came' : 'none'})`);
  if (!h) {
    const sup = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(appDir, 'run-daemon.ps1')], { detached: true, stdio: 'ignore', windowsHide: true, env: withoutCoverage() });
    sup.unref();
    h = await within(hello, 90_000);
  }
  took('hello from the supervisor run by hand');
  assert.ok(h, `no hello from the daemon; logs:\n${logs(appDir)}`);
  const info = h.info as { platform?: string; os?: string };
  assert.equal(info.platform, 'win32');
  assert.match(info.os ?? '', /^Windows/);

  const stop = await runPs(win.controlScript('stop', appDir), { env });
  assert.equal(stop.code, 0, stop.stderr);
  const n = Number(/stopped=(\d+)/.exec(stop.stdout)?.[1]);
  assert.ok(n >= 2, `the supervisor and the daemon were stopped (${stop.stdout.trim()})`);
  took('stop');
});

/** w7197: npm's slowest phases from its debug log, and how many files it wrote, as diagnostics. */
function npmTimes(t: { diagnostic: (m: string) => void }, logsDir: string, modules: string) {
  try {
    const log = fs.readdirSync(logsDir).filter((f) => f.endsWith('-debug-0.log')).map((f) => fs.readFileSync(path.join(logsDir, f), 'utf8')).join('\n');
    const phases = [...log.matchAll(/timing (\S+) Completed in (\d+)ms/g)].map((m) => [m[1], Number(m[2])] as const).sort((a, b) => b[1] - a[1]);
    t.diagnostic(`npm phases: ${phases.slice(0, 8).map(([n, ms]) => `${n} ${(ms / 1000).toFixed(1)} s`).join(', ') || '(none logged)'}`);
  } catch (e) {
    t.diagnostic(`npm phases: no log (${(e as Error).message})`);
  }
  let files = 0;
  let bytes = 0;
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else {
        files++;
        bytes += fs.statSync(path.join(d, e.name)).size;
      }
    }
  };
  try {
    walk(modules);
  } catch {}
  t.diagnostic(`npm wrote ${files} files, ${Math.round(bytes / 1e6)} MB, into ${modules}`);
}

function logs(appDir: string) {
  const dir = path.join(appDir, 'logs');
  try {
    return fs.readdirSync(dir).map((f) => `${f}: ${fs.readFileSync(path.join(dir, f), 'utf8').slice(-800)}`).join('\n');
  } catch {
    return '(none)';
  }
}

// w1532: the tray app the daemon builds and starts on a Windows PC (machine/tray.ts, machine/tray/FFFactoryTray.cs). Built
// with the C# compiler every Windows PC has, it says hello with its low-level input hooks, counts a key that SendInput
// injected (an agent driving the game, a test) as injected and never as a person's, sends no `input` for it, and ends on quit.
test('windows (real tray app): built with the in-box csc, it starts, counts a SendInput key as injected (never a person), keeps the foreground lock timeout at 0 (w6350), and quits (w1532)', { skip: process.platform !== 'win32' && 'Windows only', timeout: 3 * 60_000 }, async (t) => {
  const { buildTray, traySourceDir, trayInstance } = await import('../machine/tray.ts');
  const dir = tmpDir('ff-tray-');
  // One hook, the tray ended before its folder goes (w1758): Windows refuses to delete the exe of a running process, and a
  // throwing after hook skips the ones after it, so a failed test left the tray running with its pipes holding the file's
  // process open until the run's deadline.
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((r) => child!.once('exit', r));
      child.kill();
      await gone;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const first = await buildTray(traySourceDir(), dir);
  assert.equal(first.built, true);
  assert.ok(fs.existsSync(first.exe) && fs.existsSync(path.join(dir, 'fff.ico')) && fs.existsSync(path.join(dir, 'fff-paused.ico')));
  assert.equal((await buildTray(traySourceDir(), dir)).built, false, 'the same sources: not built again');
  const tray = spawn(first.exe, ['--instance', trayInstance(dir)], { stdio: ['pipe', 'pipe', 'pipe'] });
  child = tray;
  const lines: Record<string, unknown>[] = [];
  let buf = '';
  tray.stdout.on('data', (d: Buffer) => {
    buf += d.toString();
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });
  const waitFor = async (type: string, ms = 30_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const hit = lines.find((l) => l.type === type);
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`no ${type} from the tray; it said: ${JSON.stringify(lines)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const hello = await waitFor('hello');
  t.diagnostic(`tray hello: ${JSON.stringify(hello)}`);
  tray.stdin.write(`${JSON.stringify({ type: 'state', paused: false, why: 'No schedule: work runs any time', schedule: 'none', work: 'No agents working here', settings: { schedule: { enabled: false, start: '22:00', end: '08:00', days: [0, 1, 2, 3, 4, 5, 6] }, activity: { enabled: true, idleMinutes: 90 } }, machine: 'test' })}\n`);
  if (hello.hooks === 'keyboard and mouse') {
    let counts: Record<string, unknown>;
    // Injected input only on a CI runner (w5754's review): on a person's own Windows PC a plain `npm test` must not press keys
    // or buttons into the window they have focused (an X2 press is "Forward" in a browser). The selftest leg below runs anywhere.
    if (onWindowsCi) {
    // An injector started and compiled before the key is due (Add-Type takes seconds on a cold runner), then sending on cue:
    // F24 down and up (a key no program acts on) and an X2 ("forward") button press, injected the way agents' tools inject
    // input. An X press that names no button never reaches a hook (CI run 45644678696: the key counted, that click not).
    const ps1 = path.join(dir, 'inject.ps1');
    fs.writeFileSync(ps1, `Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class Inj {
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit, Size = 40)] public struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public KEYBDINPUT ki; [FieldOffset(8)] public MOUSEINPUT mi; }
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  public static uint Key(ushort vk) {
    var a = new INPUT[2];
    a[0].type = 1; a[0].ki.wVk = vk;
    a[1].type = 1; a[1].ki.wVk = vk; a[1].ki.dwFlags = 2;
    return SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
  }
  public static uint XClick() {
    var a = new INPUT[2];
    a[0].type = 0; a[0].mi.mouseData = 2; a[0].mi.dwFlags = 0x80;
    a[1].type = 0; a[1].mi.mouseData = 2; a[1].mi.dwFlags = 0x100;
    return SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
  }
}
'@
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
$null = [Console]::In.ReadLine()
[Console]::Out.WriteLine(([string][Inj]::Key(0x87)) + ' ' + ([string][Inj]::XClick()))
`);
    const inj = spawn(powershell ?? 'powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let injOut = '';
    t.after(() => { if (inj.exitCode === null && inj.signalCode === null) inj.kill(); });
    inj.stdout.on('data', (d: Buffer) => { injOut += d.toString(); });
    const injSaid = async (re: RegExp) => {
      const end = Date.now() + 60_000;
      for (let m = re.exec(injOut); !m; m = re.exec(injOut)) {
        if (Date.now() > end || inj.exitCode !== null) throw new Error(`the injector said: ${injOut}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      return re.exec(injOut)!;
    };
    await injSaid(/ready/);
    // w5743: the tray's window thread busy for longer than Windows waits for a low-level hook (LowLevelHooksTimeout, at most
    // 1 s since Windows 10 1709) while the key and the click arrive, as a slow paint or a registry scan makes it. The hooks
    // run on a thread of their own, so they still see both. Before w5743 they ran on that thread: Windows skipped them.
    tray.stdin.write(`${JSON.stringify({ type: 'busy', ms: 1200 })}\n`);
    await waitFor('busy');
    inj.stdin.write('go\n');
    const sent = (await injSaid(/(\d+) (\d+)/)).slice(1);
    assert.deepEqual(sent, ['2', '2'], 'SendInput took the key and the click down and up');
    await new Promise((r) => setTimeout(r, 1500));
    tray.stdin.write(`${JSON.stringify({ type: 'counts' })}\n`);
    counts = await waitFor('counts');
    t.diagnostic(`tray counts: ${JSON.stringify(counts)}`);
    assert.ok(Number(counts.injectedKeys) >= 1, 'the hook saw the injected key as injected, its window thread busy');
    assert.ok(Number(counts.injectedClicks) >= 1, 'the hook saw the injected click as injected, its window thread busy');
    if (Number(counts.personKeys) === 0 && Number(counts.personClicks) === 0) assert.equal(lines.filter((l) => l.type === 'input').length, 0, "injected input is never a person's input");
    else t.diagnostic('someone used this computer during the test: the no-input check is skipped');
    } else {
      t.diagnostic('not a CI runner: no input is injected here (Windows CI only); the selftest leg still runs');
      tray.stdin.write(`${JSON.stringify({ type: 'counts' })}\n`);
      counts = await waitFor('counts');
    }
    // w5743: a person's key and click (the hook data a keyboard and a mouse make: no injected flag) through the same hook
    // procedures count as a person's, and the tray tells the daemon (input). No program can make that input itself.
    const from = lines.length;
    const next = async (type: string) => {
      const end = Date.now() + 10_000;
      for (;;) {
        const hit = lines.slice(from).find((l) => l.type === type);
        if (hit) return hit;
        if (Date.now() > end) throw new Error(`no ${type} from the tray; it said: ${JSON.stringify(lines.slice(from))}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    tray.stdin.write(`${JSON.stringify({ type: 'selftest' })}\n`);
    await next('selftest');
    tray.stdin.write(`${JSON.stringify({ type: 'counts' })}\n`);
    const after = await next('counts');
    t.diagnostic(`tray counts after a person's key and click: ${JSON.stringify(after)}`);
    assert.ok(Number(after.personKeys) >= Number(counts.personKeys) + 1, "a person's key counts as a person's");
    assert.ok(Number(after.personClicks) >= Number(counts.personClicks) + 1, "a person's click counts as a person's");
    assert.equal(Number(after.injectedKeys), Number(counts.injectedKeys), "a person's key is never injected");
    assert.equal(Number(after.injectedClicks), Number(counts.injectedClicks), "a person's click is never injected");
    const input = await next('input');
    assert.ok(input.kind === 'key' || input.kind === 'click', `the tray sent the person's input (${JSON.stringify(input)})`);
  } else t.diagnostic(`the tray's input hooks did not install here (${String(hello.hooks)}): the injected-key check is skipped`);
  // w6350: the foreground lock guard. The live ForegroundLockTimeout is set to Windows' logon value (2147483647) the way a
  // logon does, the state turns the guard on, and the tray must put 0 back by itself, then what the computer had is put back.
  // On a CI runner the guard must win; elsewhere a refused set (error 5 from a Low process, as an agent's) is a diagnostic.
  {
    const since = (from: number, type: string, ok: (l: Record<string, unknown>) => boolean = () => true, ms = 15_000) => async () => {
      const end = Date.now() + ms;
      for (;;) {
        const hit = lines.slice(from).find((l) => l.type === type && ok(l));
        if (hit) return hit;
        if (Date.now() > end) throw new Error(`no ${type} from the tray; it said: ${JSON.stringify(lines.slice(from))}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    const flt = async (set?: number) => {
      const from = lines.length;
      tray.stdin.write(`${JSON.stringify(set === undefined ? { type: 'flt' } : { type: 'flt', set })}\n`);
      return since(from, 'flt')();
    };
    const state = (fltGuard: boolean) => tray.stdin.write(`${JSON.stringify({ type: 'state', paused: false, why: 'x', schedule: 'none', work: 'x', settings: { schedule: { enabled: false, start: '22:00', end: '08:00', days: [0] }, activity: { enabled: false, idleMinutes: 90 } }, machine: 'test', fltGuard })}\n`);
    const had = Number((await flt()).live);
    t.diagnostic(`the live ForegroundLockTimeout here: ${had} ms`);
    // Only a caller that may force the foreground can set the value (SystemParametersInfo, SPI_SETFOREGROUNDLOCKTIMEOUT:
    // "The calling thread must be able to change the foreground window, otherwise the call fails"), and the tray in the
    // background may only once the lock has expired (SetForegroundWindow's rules), which at 0 it always has. So the test
    // arms it only from 0; a value Windows already armed (a hosted runner that logged on just before, w6366) is used as it
    // is: a direct set of it is refused with error 87, and the guard must still repair it.
    const armed = had === 0 ? await flt(2147483647) : { type: 'flt', live: had, set: true, error: 0 };
    t.diagnostic(had === 0 ? `set to 2147483647: ${JSON.stringify(armed)}` : `already armed at ${had} ms: the guard leg starts from it`);
    if (armed.set !== true || armed.live !== (had === 0 ? 2147483647 : had)) {
      assert.ok(!process.env.CI, `a CI runner must let the tray set the live ForegroundLockTimeout: ${JSON.stringify(armed)}`);
      t.diagnostic('the live value could not be set here (an agent at Low integrity): the guard leg is skipped');
    } else {
      const from = lines.length;
      state(true);
      const on = await since(from, 'flt_guard', (l) => l.on === true)();
      t.diagnostic(`guard on: ${JSON.stringify(on)}`);
      // A failing line is one attempt, not the verdict: the guard tries again every 2 s, and its momentary window waits for
      // 3 s without input, so an attempt right after the test's own injected key and click reports failing: 1 (w6366).
      const fixed = await since(from, 'flt_guard', (l) => l.live === 0, 60_000)();
      t.diagnostic(`guard: ${JSON.stringify(fixed)}; its log: ${JSON.stringify(lines.slice(from).filter((l) => l.type === 'log').map((l) => l.text))}`);
      assert.equal(fixed.live, 0, `the guard put 0 back: ${JSON.stringify(fixed)}`);
      assert.equal((await flt()).live, 0, 'the live value read afterwards is 0');
      const off = lines.length;
      state(false);
      await since(off, 'flt_guard', (l) => l.on === false)();
      // Off, it no longer repairs: Windows' value set again stays.
      if ((await flt(2147483647)).live === 2147483647) {
        await new Promise((r) => setTimeout(r, 4_000));
        assert.equal((await flt()).live, 2147483647, 'off, the guard leaves the live value alone');
      }
    }
    const back = await flt(had);
    t.diagnostic(`put back ${had}: ${JSON.stringify(back)}`);
  }
  tray.stdin.write(`${JSON.stringify({ type: 'quit' })}\n`);
  const code = await new Promise<number | null>((r) => tray.on('exit', (c) => r(c)));
  assert.equal(code, 0);
});
