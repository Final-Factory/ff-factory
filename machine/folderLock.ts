/**
 * w11567 step 1c: one worker program per daemon folder, said by a lock of the operating system, so it goes by itself with the
 * process that held it, however that ends, and no program it started holds it on. A daemon that finds the lock held waits for it
 * before it touches anything, WAIT_MS at most, and then starts all the same: a start this lock stopped for good would stop all work on
 * the computer. A computer that gives no lock never waits.
 *
 * Node has no call for such a lock, but its open passes the flags that take one: O_EXLOCK on macOS, share mode 0 on Windows. On
 * Linux `flock` (util-linux) takes it on the open file it is handed, which stays locked while this process has it open.
 *
 * A release before this one takes no lock, so a free lock proves nothing while such a release can come back: the checks by pid
 * (childRunning.ts) stay.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const open = promisify(fs.open);
const close = promisify(fs.close);
const fstat = promisify(fs.fstat);

/** Beside `app`, never in it: Windows renames no folder with an open file in it, and an update renames `app`. */
export const lockFolder = (appDir: string) => path.join(appDir, 'daemon-lock');
export const LOCK_FILE = 'lock';
/** Who took it last, in a file of its own: on Windows nobody else can read the locked one. Only for the log. */
export const HOLDER_FILE = 'holder.json';

export const FOLDER_LOCK = {
  /** The longest wait of a start: past the 3 minutes after which a hung daemon ends itself (freezeWatch.ts). */
  WAIT_MS: 5 * 60_000,
  /** While a start waits: how often the lock is tried, and how often the log says so (an update takes a daemon whose log is
   * still for minutes for one that failed: scripts/worker/codeHeal.ts daemonLogWatch). */
  WAIT_RETRY_MS: 1_000,
  WAIT_SAY_MS: 15_000,
  /** How often a held lock is tried again after that, for the first SOON_MS and after. */
  RETRY_MS: 5_000,
  LATER_MS: 60_000,
  SOON_MS: 5 * 60_000,
  /** How often the locked file is checked to be the one still at its path. */
  CHECK_MS: 10 * 60_000,
  FLOCK_MS: 10_000,
};

/** The open file that holds the lock, 'held' by another process, or why this computer gives none. */
export type Take = { fd: number } | 'held' | { failed: string };

const MAC_O_EXLOCK = 0x20;
/** libuv's UV_FS_O_EXLOCK. */
const WIN_O_EXLOCK = 0x10000000;

/** `flock -n` on the open file: exit 1 is "held". */
function flock(fd: number): Promise<number | string> {
  return new Promise((resolve) => {
    const p = spawn('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: FOLDER_LOCK.FLOCK_MS });
    p.once('error', (e) => resolve(e.message));
    p.once('exit', (code, signal) => resolve(code ?? `flock ended by ${signal}`));
  });
}

export async function takeLock(file: string, platform: NodeJS.Platform = process.platform): Promise<Take> {
  const { O_RDWR, O_CREAT, O_NONBLOCK } = fs.constants;
  const extra = platform === 'darwin' ? MAC_O_EXLOCK | O_NONBLOCK : platform === 'win32' ? WIN_O_EXLOCK : 0;
  let fd: number;
  try {
    fd = await open(file, O_RDWR | O_CREAT | extra, 0o600);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === (platform === 'win32' ? 'EBUSY' : 'EAGAIN') ? 'held' : { failed: (e as Error).message };
  }
  if (platform !== 'linux') return { fd };
  const got = await flock(fd);
  if (got === 0) return { fd };
  await close(fd).catch(() => undefined);
  return got === 1 ? 'held' : { failed: typeof got === 'string' ? got : `flock exited ${got}` };
}

export interface FolderLockOptions {
  appDir: string;
  log(line: string): void;
  take?: (file: string) => Promise<Take>;
  /** The longest wait() (FOLDER_LOCK.WAIT_MS). Infinity: a project's daemon in the main program, of which no other sign tells the next main daemon. */
  waitMs?: number;
}

/** FF_FOLDER_LOCK (daemon.json "env"): 'off' takes no lock, 'log' only says that it is held, anything else waits for it. */
export const folderLockMode = (v: string | undefined): 'off' | 'log' | 'wait' => (v === 'off' || v === 'log' ? v : 'wait');

export class FolderLock {
  private readonly o: FolderLockOptions;
  private readonly dir: string;
  private readonly file: string;
  private fd?: number;
  private heldSince?: number;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private waiting = false;

  constructor(o: FolderLockOptions) {
    this.o = o;
    this.dir = lockFolder(o.appDir);
    this.file = path.join(this.dir, LOCK_FILE);
  }

  private get waitMs(): number {
    return this.o.waitMs ?? FOLDER_LOCK.WAIT_MS;
  }

  get taken(): boolean {
    return this.fd !== undefined;
  }

  /** Takes it, waiting while another process has it, waitMs at most; goes on by itself from there. Never throws. */
  async wait(): Promise<void> {
    // Not the clock on the wall: a computer's sleep is no waiting.
    const began = performance.now();
    const waited = () => performance.now() - began;
    this.waiting = true;
    await this.start();
    let said = 0;
    while (this.heldSince !== undefined && !this.stopped && waited() < this.waitMs) {
      if (waited() - said >= FOLDER_LOCK.WAIT_SAY_MS) {
        said = waited();
        this.say(`still waiting for the other process, ${Math.round(said / 1000)} s so far`);
      }
      // A timer that keeps the process alive: nothing else does yet.
      await new Promise((r) => setTimeout(r, FOLDER_LOCK.WAIT_RETRY_MS / 4));
    }
    this.waiting = false;
    if (this.heldSince !== undefined && !this.stopped) this.say(`waited ${Math.round(waited() / 1000)} s and another process still has it: starting without it`);
  }

  /** One try; it goes on by itself from there. Never throws. */
  async start(): Promise<void> {
    try {
      await fs.promises.mkdir(this.dir, { recursive: true });
      const got = await (this.o.take ?? takeLock)(this.file);
      if (got === 'held') return await this.held();
      if ('failed' in got) return this.without(got.failed);
      if (this.stopped) return await close(got.fd);
      this.fd = got.fd;
      const me = { pid: process.pid, startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() };
      await fs.promises.writeFile(path.join(this.dir, HOLDER_FILE), JSON.stringify(me)).catch((e: Error) => this.say(`its holder could not be written down: ${e.message}`));
      this.say(this.heldSince === undefined ? 'taken' : `taken, after another process had it for ${Math.round((Date.now() - this.heldSince) / 1000)} s of this daemon's run`);
      this.heldSince = undefined;
      this.next(() => this.check(), FOLDER_LOCK.CHECK_MS);
    } catch (e) {
      this.without((e as Error).message);
    }
  }

  private without(why: string): void {
    this.heldSince = undefined;
    this.say(`not taken, going on without it: ${why}`);
  }

  /** Lets go of it. A daemon needs no call: its end does the same. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.drop();
  }

  private async held(): Promise<void> {
    if (this.heldSince === undefined) {
      this.heldSince = Date.now();
      const who = await fs.promises.readFile(path.join(this.dir, HOLDER_FILE), 'utf8').catch(() => 'not written down');
      this.say(`another process has it (${this.waiting ? `waiting for it, ${this.waitMs === Infinity ? 'however long it takes' : `${Math.round(this.waitMs / 1000)} s at most`}` : 'this daemon goes on'}). Last taken by: ${who.slice(0, 200)}`);
    }
    this.next(() => this.start(), this.waiting ? FOLDER_LOCK.WAIT_RETRY_MS : Date.now() - this.heldSince < FOLDER_LOCK.SOON_MS ? FOLDER_LOCK.RETRY_MS : FOLDER_LOCK.LATER_MS);
  }

  /** A lock on a file that was deleted or replaced keeps nobody out: said, and taken again on the file that is there. */
  private async check(): Promise<void> {
    const mine = await fstat(this.fd!, { bigint: true });
    const there = await fs.promises.stat(this.file, { bigint: true }).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : mine));
    if (this.stopped) return;
    if (there && there.ino === mine.ino && there.dev === mine.dev) return this.next(() => this.check(), FOLDER_LOCK.CHECK_MS);
    this.say(`lost: its file was ${there ? 'replaced' : 'deleted'}; taking it again`);
    await this.drop();
    await this.start();
  }

  private async drop(): Promise<void> {
    const fd = this.fd;
    this.fd = undefined;
    if (fd !== undefined) await close(fd).catch(() => undefined);
  }

  private next(f: () => Promise<void>, ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void f().catch((e: Error) => this.say(`its check failed: ${e.message}`)), ms).unref();
  }

  private say(line: string): void {
    this.o.log(`folder lock: ${line} (w11567)`);
  }
}
