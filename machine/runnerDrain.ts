// w9235: what the load gate (machine/loadRunners.ts) needs to stop a runner between two jobs. With jobs queued a runner
// takes its next one 1-2 s after the last ended (LothLaptop, BEAST and biscuit, GitHub's job times, 2026-12-24), so a look
// every 5 s that also waits for 10 s of idle never finds it between them: ffu-lothlaptop-3 took three more jobs after a
// person paused LothLaptop at 04:53:40Z. So while a runner that is to stop still runs a job, its listener's log is watched
// (one fstat per look) and the listener is suspended as soon as it says the job is done, before it can take the next.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LOG_TAIL } from './benchRunners.ts';
import { WIN_SUSPEND_TYPE } from './loadRunners.ts';

/** A listener's log held open while its job drains. */
export interface LogFollow {
  /** The log's tail when it grew since the last call, else undefined. */
  grown(): string | undefined;
  /** The tail as it is now. */
  tail(): string | undefined;
  close(): void;
}

/** How often the follower looks for a newer Runner_*.log (the runner starts another one past its size limit). */
export const FOLLOW_REOPEN_MS = 5_000;

const newestLog = (dir: string): string | undefined =>
  fs
    .readdirSync(dir)
    .filter((f) => /^Runner_.*\.log$/.test(f))
    .map((f) => ({ f, at: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => a.at - b.at || a.f.localeCompare(b.f))
    .at(-1)?.f;

/** Follow the running listener's log of the runner at `root`; undefined when it has none to read. */
export function followListenerLog(root: string, now: () => number = Date.now): LogFollow | undefined {
  const dir = path.join(root, '_diag');
  let name: string | undefined;
  let fd: number | undefined;
  let size = -1;
  let openedAt = 0;
  const close = () => {
    if (fd !== undefined) fs.closeSync(fd);
    fd = undefined;
  };
  const open = () => {
    openedAt = now();
    const next = newestLog(dir);
    if (!next || (next === name && fd !== undefined)) return;
    close();
    fd = fs.openSync(path.join(dir, next), 'r');
    name = next;
    size = -1;
  };
  const read = (): string | undefined => {
    if (fd === undefined) return undefined;
    size = fs.fstatSync(fd).size;
    const len = Math.min(size, LOG_TAIL);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  };
  const quiet = <T>(f: () => T): T | undefined => {
    try {
      return f();
    } catch {
      return undefined;
    }
  };
  quiet(open);
  if (fd === undefined) return undefined;
  return {
    grown: () =>
      quiet(() => {
        if (now() - openedAt >= FOLLOW_REOPEN_MS) open();
        return fd !== undefined && fs.fstatSync(fd).size !== size ? read() : undefined;
      }),
    tail: () => quiet(read),
    close: () => void quiet(close),
  };
}

/** Reads "<id> <pid> suspend|resume" lines and answers "<id> <error or nothing>"; ends when its input closes (the daemon ended). */
export const WIN_SUSPENDER_PS = [
  WIN_SUSPEND_TYPE,
  `[Console]::Out.WriteLine('ready')`,
  `while ($null -ne ($l = [Console]::In.ReadLine())) {`,
  `  $p = $l.Split(' ')`,
  `  if ($p.Length -ne 3) { continue }`,
  `  [Console]::Out.WriteLine($p[0] + ' ' + [FFSuspend]::Run([int]$p[1], $p[2] -eq 'resume'))`,
  `}`,
].join('\n');

/** How long the kept helper may take over one call before the caller falls back to a process of its own. */
export const SUSPENDER_CALL_MS = 5_000;

/**
 * Windows: one PowerShell kept ready to suspend a process at once. A PowerShell per call compiles its type first, which
 * takes longer than a runner takes to pick up its next job. Runs only while a drain waits on a busy runner.
 */
export class WinSuspender {
  private child?: ChildProcessWithoutNullStreams;
  private ready = false;
  private n = 0;
  private readonly waiting = new Map<string, (answer: string | null) => void>();
  private readonly log: (t: string) => void;
  private readonly start: () => ChildProcessWithoutNullStreams;

  constructor(
    log: (t: string) => void,
    start = () =>
      spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WIN_SUSPENDER_PS, 'utf16le').toString('base64')], { windowsHide: true, stdio: 'pipe' }),
  ) {
    this.log = log;
    this.start = start;
  }

  keep(on: boolean): void {
    if (!on) return this.drop();
    if (this.child) return;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.start();
    } catch (e) {
      this.log(`ci drain: the suspend helper did not start: ${(e as Error).message}`);
      return;
    }
    this.child = child;
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).trimEnd();
        buf = buf.slice(i + 1);
        if (line === 'ready') this.ready = true;
        const at = line.indexOf(' ');
        const id = at < 0 ? line : line.slice(0, at);
        this.waiting.get(id)?.(at < 0 ? '' : line.slice(at + 1).trim());
      }
    });
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    const gone = (why: string) => {
      if (this.child !== child) return;
      this.log(`ci drain: the suspend helper ended (${why})`);
      this.drop();
    };
    child.on('error', (e) => gone(e.message));
    child.on('exit', (code) => gone(`exit ${code}`));
  }

  /** Suspend or resume through the kept helper: '' when done, an error's text, or null when no helper answered. */
  call(pid: number, resume: boolean): Promise<string | null> {
    const child = this.child;
    if (!child || !this.ready) return Promise.resolve(null);
    const id = String(++this.n);
    return new Promise((resolve) => {
      const done = (answer: string | null) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(answer);
      };
      const timer = setTimeout(() => {
        done(null);
        if (this.child === child) this.drop();
      }, SUSPENDER_CALL_MS);
      this.waiting.set(id, done);
      child.stdin.write(`${id} ${pid} ${resume ? 'resume' : 'suspend'}\n`);
    });
  }

  private drop(): void {
    const child = this.child;
    this.child = undefined;
    this.ready = false;
    for (const done of [...this.waiting.values()]) done(null);
    if (!child) return;
    // Its stdin's end ends it; killed at once it left Add-Type's compile folder in the temp folder.
    child.stdin.end();
    const late = setTimeout(() => child.kill(), SUSPENDER_CALL_MS);
    late.unref();
    child.once('exit', () => clearTimeout(late));
  }
}
