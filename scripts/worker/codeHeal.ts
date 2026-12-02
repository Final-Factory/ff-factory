/**
 * w7121: a daemon folder whose `app` holds no code while `app.old` holds a good one is put right by the next updater, with
 * nobody at the machine. On 2026-11-29 two overlapping updates on LothDesktop left `app` without machine/, the supervisor
 * died on "Cannot find module ...\app\machine\daemon.ts", and the link job gave up ("the daemon's code on disk is unknown
 * ... nothing was put back") until a person renamed app.old to app.
 *
 * "Good code" is a folder with machine/daemon.ts and a non-empty machine/VERSION: what the supervisor starts and what every
 * updater reads to name the commit. The put-back is the one the link job's rollback already makes (app -> app.failed,
 * app.old -> app, restarted): Windows' rollbackScript (it brings the old supervisor back too, w6603), Linux and macOS
 * swapBackLinuxCode and the service's restart. Used by the link job's put-back (linkJob.ts) and the installer's update
 * (worker.ts), on every OS.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { macControlScript } from '../../server/machineDeploy.ts';
import { linuxControlScript } from '../../server/machineDeployLinux.ts';
import * as win from '../../server/machineDeployWin.ts';
import { linuxCodeFolder, swapBackLinuxCode } from './linuxCode.ts';

export type CodeFolder = 'app' | 'app.old';

export interface CodeState {
  /** machine/VERSION, trimmed; undefined when missing or empty. */
  version?: string;
  /** machine/daemon.ts and a VERSION both there. */
  good: boolean;
}

/** What a daemon code folder holds, on either Linux layout (the code link, w6434) and on Windows and macOS. */
export function codeState(appDir: string, which: CodeFolder): CodeState {
  const dir = linuxCodeFolder(appDir, which);
  let version: string | undefined;
  try {
    version = fs.readFileSync(path.join(dir, 'machine', 'VERSION'), 'utf8').trim() || undefined;
  } catch {
    version = undefined;
  }
  return { ...(version ? { version } : {}), good: !!version && fs.existsSync(path.join(dir, 'machine', 'daemon.ts')) };
}

/** app.old's commit when `app` holds no good code and app.old does: what a heal would put back; else undefined. */
export function healable(appDir: string, state: (which: CodeFolder) => CodeState = (w) => codeState(appDir, w)): string | undefined {
  const app = state('app');
  if (app.good) return undefined;
  const old = state('app.old');
  return old.good ? old.version : undefined;
}

export const shell = (cmd: string, args: string[], input?: string) =>
  new Promise<{ code: number; out: string }>((resolve) => {
    const p = spawn(cmd, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (b) => (out += b));
    p.stderr.on('data', (b) => (out += b));
    p.on('error', (e) => resolve({ code: -1, out: e.message }));
    p.on('close', (code) => resolve({ code: code ?? -1, out }));
    p.stdin.end(input ?? '');
  });

/** Run a PowerShell (Windows) or bash (elsewhere) script; throws with its tail when it fails. */
export async function script(what: string, platform: NodeJS.Platform, text: string): Promise<string> {
  const r = platform === 'win32' ? await shell('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(text, 'utf16le').toString('base64')]) : await shell('bash', ['-s'], text);
  if (r.code !== 0) throw new Error(`${what} failed (${r.code}): ${r.out.trim().slice(-400)}`);
  return r.out;
}

/** w7646: how recent a write to a daemon's log must be for it to count as alive and still starting (daemonLogWatch). */
export const DAEMON_BUSY_MS = 5 * 60_000;

/**
 * w7646: whether a daemon the portal does not see yet is alive and still starting: its log (<appDir>/logs/daemon.log) grew
 * or was written within DAEMON_BUSY_MS. Each call reads the file's size and time; a change seen between two calls counts
 * from when it was seen (a clock or a timestamp that lags). The update job (linkJob.ts) and the installer's update
 * (worker.ts) neither restart nor give up on such a daemon: on LothDesktop (2026-12-02) a daemon filling its slot homes
 * before it connected was restarted three times and began again each time.
 */
export function daemonLogWatch(logFile: string, now: () => number = Date.now): () => boolean {
  let last: string | undefined;
  let changedAt = 0;
  return () => {
    let st: fs.Stats;
    try {
      st = fs.statSync(logFile);
    } catch {
      return false;
    }
    const t = now();
    const sig = `${st.size}:${st.mtimeMs}`;
    if (last !== undefined && sig !== last) changedAt = t;
    last = sig;
    return t - Math.max(changedAt, st.mtimeMs) < DAEMON_BUSY_MS;
  };
}

/** Restart the daemon's service (its agents run on). */
export async function restartDaemon(appDir: string, service: string, platform: NodeJS.Platform = process.platform, run = script): Promise<void> {
  if (platform === 'win32') await run('restarting the daemon', platform, win.controlScript('restart', appDir, { task: service, only: true }));
  else await run('restarting the daemon', platform, platform === 'linux' ? linuxControlScript('restart', service) : macControlScript('restart', service));
}

/** app -> app.failed, app.old -> app, the daemon restarted: the link job's rollback, on every OS. Returns what it printed. */
export async function putOldCodeBack(appDir: string, service: string, platform: NodeJS.Platform = process.platform, run = script): Promise<string> {
  if (platform === 'win32') return (await run('putting the old code back', platform, win.rollbackScript(appDir, { task: service, only: true }))).trim();
  swapBackLinuxCode(appDir);
  await restartDaemon(appDir, service, platform, run);
  return '';
}

/**
 * The installer's heal (w7121): when `app` holds no good code and app.old does, put app.old back and restart the daemon,
 * saying so. 'none': nothing to heal (app is good, or app.old is not either); 'healed'; 'failed' (said, never thrown: the
 * update goes on and its own swap replaces app anyway).
 */
export async function healBrokenCode(appDir: string, service: string, say: (l: string) => void, o: { platform?: NodeJS.Platform; run?: typeof script; state?: (which: CodeFolder) => CodeState } = {}): Promise<'none' | 'healed' | 'failed'> {
  const old = healable(appDir, o.state ?? ((w) => codeState(appDir, w)));
  if (!old) return 'none';
  say(`The daemon's app folder holds no code (no machine/daemon.ts or VERSION), and app.old holds ff-factory ${old.slice(0, 12)}: putting it back (app -> app.failed) and restarting the daemon (w7121)...`);
  try {
    const out = await putOldCodeBack(appDir, service, o.platform ?? process.platform, o.run ?? script);
    if (out) say(out);
    say(`Put back: ff-factory ${old.slice(0, 12)} is in app again.`);
    return 'healed';
  } catch (e) {
    say(`WARNING: could not put app.old back: ${(e as Error).message.split(/\r?\n/)[0]}`);
    return 'failed';
  }
}
