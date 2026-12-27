// w11484: a job cancelled by GitHub's runner lost its hidden console, and every program it started then opened a window.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOOK_RETRY_MS, HOOK_VAR, RUNNER_CONSOLE_HOOK_CS, RunnerConsoleHook, hookFile, hookLoads, type HookRun } from './runnerConsoleHook.ts';
import { defaultCsc } from './csHelper.ts';
const RETRY_CS = RUNNER_CONSOLE_HOOK_CS.replace('&& NoConsole()) AttachConsole(0xFFFFFFFF);', ') for (int i = 0; i < 200 && NoConsole() && !AttachConsole(0xFFFFFFFF); i++) System.Threading.Thread.Sleep(10);');

const OK = 'Unhandled exception. System.ArgumentOutOfRangeException: at GitHub.Runner.Sdk.ArgUtil.Equal[T]';
const BAD = "Unhandled exception. System.ArgumentException: Startup hook assembly 'x' failed to load.";

function setup(t: { after(f: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w11484-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runner = path.join(root, 'ffu-runners', 'r1');
  fs.mkdirSync(path.join(runner, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tools'));
  fs.writeFileSync(path.join(runner, 'bin', 'Runner.PluginHost.exe'), 'x');
  const s = { now: 1, out: OK, builds: 0, checks: 0, buildOk: true };
  const lines: string[] = [];
  const run: HookRun = async (cmd, args, env) => {
    const out = args.find((a) => a.startsWith('/out:'));
    if (out) {
      s.builds++;
      if (s.buildOk) fs.writeFileSync(out.slice(5), 'dll');
      return { code: s.buildOk ? 0 : 1, out: s.buildOk ? '' : 'error CS1' };
    }
    s.checks++;
    assert.equal(env?.[HOOK_VAR], hookFile(root));
    return { code: 1, out: s.out };
  };
  return { root, runner, s, lines, hook: new RunnerConsoleHook({ root, log: (l) => lines.push(l), now: () => s.now, run, csc: 'csc' }) };
}

test('w11484: a runner is given the library only once it is built and a program of that runner started with it', async (t) => {
  const h = setup(t);
  const want = [[HOOK_VAR, hookFile(h.root)]];
  assert.deepEqual(await h.hook.env(h.runner, new Map()), want);
  assert.deepEqual(await h.hook.env(h.runner, new Map([[HOOK_VAR, hookFile(h.root)]])), want);
  assert.deepEqual([h.s.builds, h.s.checks], [1, 1], 'not built or checked again');
  assert.deepEqual(fs.readdirSync(path.dirname(hookFile(h.root))), [path.basename(hookFile(h.root))], 'no part file left');
  // the runner updated itself: checked again
  fs.writeFileSync(path.join(h.runner, 'bin', 'Runner.PluginHost.exe'), 'newer');
  await h.hook.env(h.runner, new Map());
  assert.equal(h.s.checks, 2);
});

test('w11484: a library that is gone is built again, and one that cannot be is taken out of the .env (a missing file fails every job)', async (t) => {
  const h = setup(t);
  await h.hook.env(h.runner, new Map());
  const set = new Map([[HOOK_VAR, hookFile(h.root)]]);
  fs.rmSync(hookFile(h.root));
  assert.deepEqual(await h.hook.env(h.runner, set), [[HOOK_VAR, hookFile(h.root)]]);
  assert.equal(h.s.builds, 2);
  fs.rmSync(hookFile(h.root));
  h.s.buildOk = false;
  assert.deepEqual(await h.hook.env(h.runner, set), [[HOOK_VAR, '']]);
  assert.deepEqual(await h.hook.env(h.runner, new Map([[HOOK_VAR, '']])), [[HOOK_VAR, '']]);
  assert.equal(h.s.builds, 3, 'a failure is left alone for a while');
  h.s.buildOk = true;
  h.s.now += HOOK_RETRY_MS;
  assert.deepEqual(await h.hook.env(h.runner, new Map([[HOOK_VAR, '']])), [[HOOK_VAR, hookFile(h.root)]]);
});

test('w11484: a runner whose .NET does not start with the library never gets it, and another hook in its .env stays', async (t) => {
  const h = setup(t);
  h.s.out = BAD;
  assert.deepEqual(await h.hook.env(h.runner, new Map()), []);
  assert.match(h.lines.join('\n'), /not used/);
  assert.deepEqual(await h.hook.env(h.runner, new Map([[HOOK_VAR, 'C:\\other\\hook.dll']])), []);
  assert.equal(hookLoads({ code: 1, out: OK }), true);
  assert.equal(hookLoads({ code: 0, out: '' }), false);
});

// The library itself, compiled into a program that loses its console the way the runner does. `parent` has a hidden console
// and starts `child` in it, as the listener starts the Worker. No program is started without a console: that opens a window.
const DRIVER = `using System; using System.Diagnostics; using System.Runtime.InteropServices;
static class Driver {
  [DllImport("kernel32.dll")] static extern bool FreeConsole();
  [DllImport("kernel32.dll")] static extern uint GetConsoleProcessList(uint[] pids, uint count);
  static bool Has() { return GetConsoleProcessList(new uint[1], 1) != 0; }
  static int Main(string[] a) {
    if (a[0] == "parent") {
      var i = new ProcessStartInfo(typeof(Driver).Assembly.Location, "child " + a[1]) { UseShellExecute = false };
      i.EnvironmentVariables["${HOOK_VAR}"] = "x";
      using (var p = Process.Start(i)) { p.WaitForExit(); return p.ExitCode; }
    }
    if (!Has()) return 90;
    if (a[1] == "hook") {
      StartupHook.Initialize();
      if (Environment.GetEnvironmentVariable("${HOOK_VAR}") != null) return 91;
    }
    FreeConsole();
    try { throw new InvalidOperationException(); } catch (InvalidOperationException) { }
    if (Has()) return 92;
    try { throw new OperationCanceledException(); } catch (OperationCanceledException) { }
    return Has() ? 1 : 2;
  }
}`;

test('w11484: after a cancel the process has its hidden console again, and without the library it has none', { skip: process.platform === 'win32' ? false : 'Windows only' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11484-cs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));
  fs.writeFileSync(path.join(dir, 'hook.cs'), RUNNER_CONSOLE_HOOK_CS);
  fs.writeFileSync(path.join(dir, 'driver.cs'), DRIVER);
  const run = (cmd: string, args: string[]) =>
    new Promise<{ code: unknown; out: string }>((done) => execFile(cmd, args, { cwd: dir, windowsHide: true, timeout: 60_000 }, (e, so, se) => done({ code: e ? e.code : 0, out: so + se })));
  const built = await run(defaultCsc(), ['/nologo', '/noconfig', '/target:exe', '/r:System.dll', '/out:driver.exe', 'driver.cs', 'hook.cs']);
  assert.equal(built.code, 0, built.out);
  const exe = path.join(dir, 'driver.exe');
  const none = await run(exe, ['parent', 'none']);
  assert.equal(none.code, 2, `without it: no console, so the next program would open a window (${none.code}) ${none.out}`);
  const hook = await run(exe, ['parent', 'hook']);
  assert.equal(hook.code, 1, `with it: the hidden console is back (${hook.code}) ${hook.out}`);
});

const PROBE = `using System; using System.Diagnostics; using System.Runtime.InteropServices; using System.Threading;
static class Probe {
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetConsoleProcessList(uint[] pids, uint count);
  static string Count() { uint n = GetConsoleProcessList(new uint[1], 1); int e = Marshal.GetLastWin32Error(); return n + (n == 0 ? "/e" + e : ""); }
  static int Main(string[] a) {
    if (a[0] == "parent") {
      var i = new ProcessStartInfo(typeof(Probe).Assembly.Location, "child " + a[1]) { UseShellExecute = false };
      using (var p = Process.Start(i)) { p.WaitForExit(); return p.ExitCode; }
    }
    string s = "start=" + Count();
    s += " free=" + FreeConsole() + " after=" + Count();
    var w = Stopwatch.StartNew(); int tries = 0; string errs = "";
    while (true) {
      tries++;
      bool ok = AttachConsole(0xFFFFFFFF); int e = Marshal.GetLastWin32Error();
      string c = Count();
      if (ok && c[0] != '0') break;
      if (tries < 6) errs += " [ok=" + ok + " e=" + e + " count=" + c + "]";
      if (w.ElapsedMilliseconds > 5000) { errs += " GAVE UP"; break; }
      Thread.Sleep(1);
    }
    System.IO.File.WriteAllText(a[1], "PROBE tries=" + tries + " ms=" + w.ElapsedMilliseconds + " " + s + errs);
    return tries == 1 ? 0 : 3;
  }
}`;

test('w11709 probe: what AttachConsole says when the hidden console does not come back', { skip: process.platform === 'win32' ? false : 'Windows only' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11709-cs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }));
  fs.writeFileSync(path.join(dir, 'probe.cs'), PROBE);
  fs.writeFileSync(path.join(dir, 'hook.cs'), RUNNER_CONSOLE_HOOK_CS);
  fs.writeFileSync(path.join(dir, 'driver.cs'), DRIVER);
  const run = (cmd: string, args: string[]) =>
    new Promise<{ code: unknown; out: string }>((done) => execFile(cmd, args, { cwd: dir, windowsHide: true, timeout: 60_000 }, (e, so, se) => done({ code: e ? e.code : 0, out: so + se })));
  assert.notEqual(RETRY_CS, RUNNER_CONSOLE_HOOK_CS);
  fs.writeFileSync(path.join(dir, 'retry.cs'), RETRY_CS);
  let n = 0;
  for (const [out, ...src] of [['retry.exe', 'driver.cs', 'retry.cs'], ['probe.exe', 'probe.cs'], ['driver.exe', 'driver.cs', 'hook.cs']]) {
    const b = await run(defaultCsc(), ['/nologo', '/noconfig', '/target:exe', '/r:System.dll', `/out:${out}`, ...src]);
    assert.equal(b.code, 0, b.out);
  }
  for (const wide of [4, 16]) {
    for (const [name, exe, args, good] of [['probe', 'probe.exe', ['parent'], 0], ['retry', 'retry.exe', ['parent', 'hook'], 1], ['driver', 'driver.exe', ['parent', 'hook'], 1]] as const) {
      const codes = new Map<string, number>();
      const until = Date.now() + 10_000;
      let shown = 0;
      await Promise.all(Array.from({ length: wide }, async () => {
        while (Date.now() < until) {
          const file = path.join(dir, `r${n++}.txt`);
          const r = await run(path.join(dir, exe), name === 'probe' ? [...args, file] : [...args]);
          if (fs.existsSync(file)) r.out = fs.readFileSync(file, 'utf8');
          codes.set(String(r.code), (codes.get(String(r.code)) ?? 0) + 1);
          if (r.code !== good && shown++ < 12) console.log(`W11709 ${name} x${wide} code=${r.code} ${r.out.trim().slice(0, 600)}`);
        }
      }));
      console.log(`W11709 SUM ${name} x${wide} ${JSON.stringify([...codes])}`);
    }
  }
});
