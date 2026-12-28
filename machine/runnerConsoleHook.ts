import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { offLoop } from '../server/fsChecks.ts';
import { defaultCsc } from './csHelper.ts';

/**
 * w11484: a cancelled CI job opened a visible terminal window for each program it started afterwards (measured 2026-12-25: 11
 * a cancelled FFU gate job, 204 windows on lothlaptop from 19 of them).
 *
 * To cancel a step GitHub's runner sends Ctrl+C: FreeConsole, AttachConsole(the step), GenerateConsoleCtrlEvent, and at the
 * end FreeConsole again (actions/runner, ProcessInvoker.SendCtrlSignal). It never takes its own hidden console back, so the
 * Runner.Worker has none for the rest of the job, and Windows gives each console program its clean-up steps start a new,
 * visible one. The runner is GitHub's and updates itself, so it is not patched: .NET loads the small library below into the
 * Worker at its start (DOTNET_STARTUP_HOOKS, set in the runner's .env). ProcessInvoker ends a cancelled step by throwing an
 * OperationCanceledException, on every path and before the next step starts; the library sees that throw and, when the
 * process has no console, attaches the listener's hidden one again.
 *
 * w11709: on a busy computer AttachConsole fails for a moment with error 1 (ERROR_INVALID_FUNCTION) right after a
 * FreeConsole, and works on the 2nd to 4th try (measured 2026-12-27 on GitHub's Windows runner: one try failed 17 of 222
 * with 4 at once and 47 of 265 with 16 at once; tried again, 0 of 458). So that error is tried again for a few seconds; any
 * other (6: the parent has no console, 87: it is gone) is final.
 *
 * .NET ends a program whose startup hook file is missing or does not load, which would fail every job. So the variable is
 * set only once the library was built here and a program of that very runner has started with it, both looked at again on
 * every pass; and it is emptied (which .NET takes as no hook) when that no longer holds.
 */
export const HOOK_VAR = 'DOTNET_STARTUP_HOOKS';

/** In C# 5, for the .NET Framework's csc. The first thing it does is drop the variable, so no step's own .NET program loads it. */
export const RUNNER_CONSOLE_HOOK_CS = `using System;
using System.Runtime.ExceptionServices;
using System.Runtime.InteropServices;
internal class StartupHook
{
    [DllImport("kernel32.dll")] static extern uint GetConsoleProcessList(uint[] pids, uint count);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint pid);
    static bool NoConsole() { return GetConsoleProcessList(new uint[1], 1) == 0; }
    public static void Initialize()
    {
        try
        {
            Environment.SetEnvironmentVariable("${HOOK_VAR}", null);
            if (NoConsole()) return;
            AppDomain.CurrentDomain.FirstChanceException += OnException;
        }
        catch (Exception) { }
    }
    static void OnException(object sender, FirstChanceExceptionEventArgs e)
    {
        if (!(e.Exception is OperationCanceledException)) return;
        for (int i = 0; i < 200 && NoConsole(); i++)
        {
            if (AttachConsole(0xFFFFFFFF) || Marshal.GetLastWin32Error() != 1) return;
            System.Threading.Thread.Sleep(10);
        }
    }
}
`;

/** The runner's own .NET libraries the hook is compiled against. */
export const REFS = ['System.Private.CoreLib', 'System.Runtime', 'System.Runtime.Extensions', 'System.Runtime.InteropServices', 'System.Threading.Thread'];
/** How long a build or a check that failed is left alone. */
export const HOOK_RETRY_MS = 30 * 60_000;

export interface HookRan {
  code: number | null;
  out: string;
}
export type HookRun = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<HookRan>;

const runHidden: HookRun = (cmd, args, env) =>
  new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 1 << 20, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
      resolve({ code, out: `${stdout}\n${stderr}${code === null && err ? `\n${err.message}` : ''}` });
    });
  });

/** The library's file: in <root>/tools, which no worker writes, named by its source. */
export function hookFile(root: string): string {
  return path.join(root, 'tools', 'runner-console', `hook-${createHash('sha256').update(RUNNER_CONSOLE_HOOK_CS).digest('hex').slice(0, 12)}.dll`);
}

/** Whether a value of the variable is one this module wrote (an earlier version's file too). */
const ours = (value: string, root: string) => path.resolve(path.dirname(value)).toLowerCase() === path.resolve(root, 'tools', 'runner-console').toLowerCase();

/** What Runner.PluginHost.exe says with no arguments once .NET has started it: it got past the hook into its own code. */
export function hookLoads(r: HookRan): boolean {
  return /ArgUtil/.test(r.out) && !/startup hook/i.test(r.out);
}

export class RunnerConsoleHook {
  private d: { root: string; log: (line: string) => void; now?: () => number; run?: HookRun; csc?: string };
  /** Runners whose own program started with the library, by the program file it was checked with (a runner updates itself). */
  private good = new Map<string, string>();
  private failed = new Map<string, number>();
  constructor(d: RunnerConsoleHook['d']) {
    this.d = d;
  }

  /** The variable for one runner's .env, given what the file has now: the library, empty (no hook), or nothing to write. */
  async env(runnerRoot: string, have: Map<string, string>): Promise<[string, string][]> {
    const cur = [...have].find(([k]) => k.toUpperCase() === HOOK_VAR)?.[1];
    // somebody else's hook in that runner stays as it is
    if (cur && !ours(cur, this.d.root)) return [];
    const file = hookFile(this.d.root);
    if (await this.ready(runnerRoot, file)) return [[HOOK_VAR, file]];
    return cur === undefined ? [] : [[HOOK_VAR, '']];
  }

  private async ready(runnerRoot: string, file: string): Promise<boolean> {
    const now = (this.d.now ?? Date.now)();
    const host = path.join(runnerRoot, 'bin', 'Runner.PluginHost.exe');
    try {
      const st = fs.statSync(host);
      const key = `${st.size}/${st.mtimeMs}`;
      const there = fs.existsSync(file);
      if (there && this.good.get(runnerRoot) === key) return true;
      const t = this.failed.get(runnerRoot);
      if (t !== undefined && now - t < HOOK_RETRY_MS) return false;
      if (!there) await this.build(runnerRoot, file);
      const r = await (this.d.run ?? runHidden)(host, [], { ...process.env, [HOOK_VAR]: file, DOTNET_EnableDiagnostics: '0' });
      if (!hookLoads(r)) throw new Error(`its .NET does not start with it: ${r.out.trim().slice(0, 300)}`);
      this.good.set(runnerRoot, key);
      this.failed.delete(runnerRoot);
      this.d.log(`runner console hook (w11484): ${runnerRoot}: checked, its cancelled jobs keep their hidden console`);
      return true;
    } catch (e) {
      this.good.delete(runnerRoot);
      this.failed.set(runnerRoot, now);
      this.d.log(`runner console hook (w11484): ${runnerRoot}: not used (${(e as Error).message}); looked at again in ${HOOK_RETRY_MS / 60_000} minutes`);
      return false;
    }
  }

  /** Built under a random name and renamed in, so no runner ever loads half a file. */
  private async build(runnerRoot: string, file: string): Promise<void> {
    const dir = path.dirname(file);
    await offLoop('ownFolder', this.d.root, dir, { make: true }); // off the event loop (w11748)
    const part = path.join(dir, `part-${randomBytes(12).toString('hex')}`);
    try {
      fs.writeFileSync(`${part}.cs`, RUNNER_CONSOLE_HOOK_CS, { flag: 'wx' });
      const refs = REFS.map((x) => `/r:${path.join(runnerRoot, 'bin', `${x}.dll`)}`);
      const r = await (this.d.run ?? runHidden)(this.d.csc ?? defaultCsc(), ['/nologo', '/noconfig', '/nostdlib', '/target:library', '/optimize+', `/out:${part}.dll`, ...refs, `${part}.cs`]);
      if (r.code !== 0 || !fs.existsSync(`${part}.dll`)) throw new Error(`could not build it: ${r.out.trim().slice(0, 300)}`);
      fs.renameSync(`${part}.dll`, file);
    } finally {
      for (const x of ['.cs', '.dll']) fs.rmSync(`${part}${x}`, { force: true });
    }
  }
}
