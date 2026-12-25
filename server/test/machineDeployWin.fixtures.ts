/** Shared by the test files that run the portal's Windows scripts for real: machineDeployWin.test.ts and machineDeployWinInstall.test.ts (w11306). */
import os from 'node:os';
import { spawn } from 'node:child_process';
import * as win from '../machineDeployWin.ts';

// Only on a Windows CI runner: these register (and remove) a scheduled task and start a daemon, which a developer's own
// Windows box (the portal host) must not get from a plain `npm test`.
export const onWindowsCi = process.platform === 'win32' && process.env.CI === 'true';

/**
 * The environment for a process that starts a node of its own and later ends it (a daemon stand-in, the real daemon a
 * script starts). `node --test --experimental-test-coverage` sets NODE_V8_COVERAGE for the test file and every node below
 * it inherits it; one ended abruptly leaves its coverage file empty, and the runner then fails the whole run with
 * "coverage file is empty" though every test passed (w858: 2 of 20 shard runs on a Windows runner).
 *
 * Empty, not deleted: node's spawn copies NODE_V8_COVERAGE into any env that has no such key (lib/child_process.js,
 * copyProcessEnvToEnv), so a deleted one came straight back, and an empty one turns coverage off (w906: the probe's
 * `node -p`, ended by `Select-Object -First 1` as it wrote its coverage, was the empty file in every failed run).
 */
export function withoutCoverage(env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...env, NODE_V8_COVERAGE: '' };
}

/**
 * Run a script the way psScript does over ssh, but locally: the same encoded bootstrap, fed on stdin. `shell`
 * stands in for sshd's default shell: sshd runs the command line through `cmd.exe /c` or `powershell.exe -c`.
 */
export function runPs(script: string, opts: { data?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; shell?: 'cmd' | 'powershell'; raw?: boolean } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const line = win.psCommand().join(' ');
    const [exe, ...args] = opts.shell === 'cmd' ? ['cmd.exe', '/c', line] : opts.shell === 'powershell' ? ['powershell.exe', '-c', line] : win.psCommand();
    // w6864: a temp USERPROFILE without AppData\Local made PowerShell write its module cache into the working directory
    // (the repo); testEnv.ts pins PSModuleAnalysisCachePath to the real cache file (not 'nul', w6895: minutes per test on
    // a runner), and the temp folder is the working directory.
    const child = spawn(exe, args, { env: withoutCoverage(opts.env), cwd: os.tmpdir(), windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill(), opts.timeoutMs ?? 120_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: stdout.replace(/\r\n/g, '\n'), stderr });
    });
    child.stdin.end(opts.raw ? script : win.stdinOf(script, opts.data));
  });
}
