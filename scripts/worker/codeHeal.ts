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
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handoverProblem } from '../../machine/handoverCode.ts';
import { macControlScript } from '../../server/machineDeploy.ts';
import { linuxControlScript } from '../../server/machineDeployLinux.ts';
import * as win from '../../server/machineDeployWin.ts';
import { DAEMON_BUSY_MS, DAEMON_LOOP_STARTS, DAEMON_START, DAEMON_STAMPED } from '../../server/daemonStartLog.ts';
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

/**
 * w7724: the longest -EncodedCommand this sends. Windows refuses a command line over 32,767 characters (spawn ENAMETOOLONG),
 * and the base64 of UTF-16 is 8/3 of the script's length: rollbackScript and the restart's controlScript had grown to about
 * 12,000 characters each (32,676 encoded on main, 2026-12-02), so the w7724 kill-set lines put them over, and a link job's
 * put-back failed on CI. A longer script runs from a file instead.
 */
export const MAX_ENCODED = 30_000;

/** The PowerShell arguments for a script: -EncodedCommand when short enough, else -File of the file `file()` writes it to. */
export function psArgs(text: string, file: () => string): string[] {
  const head = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
  const encoded = Buffer.from(text, 'utf16le').toString('base64');
  return encoded.length <= MAX_ENCODED ? [...head, '-EncodedCommand', encoded] : [...head, '-File', file()];
}

/** Run a PowerShell (Windows) or bash (elsewhere) script; throws with its tail when it fails. */
export async function script(what: string, platform: NodeJS.Platform, text: string): Promise<string> {
  let file: string | undefined;
  let r: { code: number; out: string };
  try {
    r =
      platform === 'win32'
        ? await shell(
            'powershell.exe',
            psArgs(text, () => {
              file = path.join(os.tmpdir(), `ff-script-${process.pid}-${crypto.randomBytes(6).toString('hex')}.ps1`);
              // with a BOM, as Windows PowerShell 5.1 reads a file without one in the ANSI code page
              fs.writeFileSync(file, '﻿' + text, 'utf8');
              return file;
            }),
          )
        : await shell('bash', ['-s'], text);
  } finally {
    if (file) fs.rmSync(file, { force: true });
  }
  if (r.code !== 0) throw new Error(`${what} failed (${r.code}): ${r.out.trim().slice(-400)}`);
  return r.out;
}

/** w7646: DAEMON_BUSY_MS, DAEMON_LOOP_STARTS and the line shapes are shared with the portal's backstop (w6806). */
export { DAEMON_BUSY_MS, DAEMON_LOOP_STARTS };
const STAMPED = DAEMON_STAMPED;
const START = DAEMON_START;
const WATCH_TAIL = 256 << 10;

function logTailText(file: string): string | undefined {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, WATCH_TAIL);
      const b = Buffer.alloc(len);
      fs.readSync(fd, b, 0, len, size - len);
      return b.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/**
 * w7646: whether a daemon the portal does not see yet is alive and still starting. Its log (<appDir>/logs/daemon.log) must
 * show a start of its own (the probe guard's line, the first a daemon writes, w6784) stamped at or after `since` (when the
 * update began), and a line of the daemon's own (stamped with its time) written within DAEMON_BUSY_MS or new since the last
 * look (counted from when it was seen, for a stamp that lags). Unstamped text (a crash's stack, a supervisor's note) is no
 * progress, a daemon that never got to its start is not busy, and more than DAEMON_LOOP_STARTS starts since `since` (counted
 * across looks: on Windows each start moves the last run's log aside) is a crash loop, not busy either, so the caller
 * restarts or rolls back. The update job (linkJob.ts) and the installer's update (worker.ts) neither restart nor give up on
 * a busy daemon: on LothDesktop (2026-12-02) a daemon filling its slot homes before it connected was restarted three times
 * and began again each time.
 */
export function daemonLogWatch(logFile: string, now: () => number = Date.now, since: number = now()): () => boolean {
  let lastStamp: string | undefined;
  let changedAt = 0;
  const seen = new Set<string>();
  return () => {
    const text = logTailText(logFile);
    if (text === undefined) return false;
    const t = now();
    let newest: string | undefined;
    for (const line of text.split(/\r?\n/)) {
      const m = STAMPED.exec(line);
      if (!m) continue;
      newest = m[1];
      if (START.test(m[2]) && Date.parse(m[1]) >= since) seen.add(line);
    }
    if (seen.size === 0 || seen.size > DAEMON_LOOP_STARTS || newest === undefined) return false;
    if (lastStamp !== undefined && newest !== lastStamp) changedAt = t;
    lastStamp = newest;
    return t - Math.max(changedAt, Date.parse(newest)) < DAEMON_BUSY_MS;
  };
}

/**
 * w9199: whether the daemon wrote a start of its own (the probe guard's line) stamped at or after `since`, and not more than
 * DAEMON_LOOP_STARTS of them (a crash loop): a daemon that started, whatever the portal sees, as a sleeping machine's wait
 * defers on (sleepAware.ts waitForDaemon) instead of putting the code before back.
 */
export function daemonStarted(logFile: string, since: number): boolean {
  const text = logTailText(logFile);
  if (text === undefined) return false;
  let starts = 0;
  for (const line of text.split(/\r?\n/)) {
    const m = STAMPED.exec(line);
    if (m && START.test(m[2]) && Date.parse(m[1]) >= since) starts++;
  }
  return starts > 0 && starts <= DAEMON_LOOP_STARTS;
}

/** Restart the daemon's service (its agents run on). */
export async function restartDaemon(appDir: string, service: string, platform: NodeJS.Platform = process.platform, run = script): Promise<void> {
  if (platform === 'win32') await run('restarting the daemon', platform, win.controlScript('restart', appDir, { task: service, only: true }));
  else await run('restarting the daemon', platform, platform === 'linux' ? linuxControlScript('restart', service) : macControlScript('restart', service));
}

/** w11567: why app.old must not run here again: a project's work has moved since to where that code would not look for it. */
export const oldCodeProblem = (appDir: string, version = codeState(appDir, 'app.old').version) =>
  handoverProblem(appDir, `the code from before (${version?.slice(0, 12) ?? 'unknown'})`, (file) => fs.existsSync(path.join(linuxCodeFolder(appDir, 'app.old'), file)), true);

/**
 * app -> app.failed, app.old -> app, the daemon restarted: the link job's rollback, on every OS. Returns what it printed.
 * Every put-back comes through here, so none goes past oldCodeProblem.
 */
export async function putOldCodeBack(appDir: string, service: string, platform: NodeJS.Platform = process.platform, run = script): Promise<string> {
  const no = await oldCodeProblem(appDir);
  if (no) throw new Error(no);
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
