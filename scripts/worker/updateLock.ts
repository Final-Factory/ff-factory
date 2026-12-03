/**
 * w7121: the daemon folder's update lock, so two daemon updates on one machine never overlap. On 2026-11-29 LothDesktop's
 * link update job (da8039bd, 22:09:45Z) and a hand-run `install.ps1 -Update` 15 s later both built `<daemon>/app.new` and
 * swapped it into `app` with nothing between them: the installer's tar failed ("could not chdir to app.new"), the job's
 * swap left `app` without its machine/ code, the supervisor died on "Cannot find module ...\app\machine\daemon.ts" and the
 * daemon was offline for about 10 minutes until a person renamed app.old back.
 *
 * Every updater takes it: the installer's update, reinstall and an install over an existing daemon (scripts/worker/worker.ts,
 * which install.ps1 and install.sh run on every OS), and the link update job around its update and put-back
 * (scripts/worker/linkJob.ts, which runs that same update in its own process, so a nested take there is the holder's own).
 *
 * The lock is a file, `<daemon>/update.lock`, made with an exclusive create (`wx`: one creator wins on NTFS, ReFS, APFS and
 * ext4 alike), holding its holder's pid, that process's start time, what it is and a nonce. A holder whose pid is gone, or
 * whose pid now names a process that started at another time (pid reuse), is stale: one breaker at a time (`.break`, an
 * exclusive create) reads it again and removes it only while it is still the one judged stale (its nonce).
 *
 * Modes. warn (lothsahn's lockout rule): a live holder is waited for, up to `waitMs`, and past that the update says it
 * would refuse and goes on without the lock, as every update did before. enforce: past `waitMs` the update is refused with
 * who holds the lock, and nothing is changed. A lock that no live updater is known to hold (one that cannot be read, or a
 * stale one that this user cannot remove) is waited for the same way, and past `waitMs` it is gone past with a warning in
 * both modes (w7192). Neither mode can keep an update out for longer than `waitMs`. Which mode a
 * taker uses comes from the machine's daemon.json `updateLock` (w7121), warn when unset (updateLockModeOf).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// w7143: node builtins and processStart.ts only, so the portal's ssh deploy can ship this file to a machine on its own.
import { processStartTimes } from '../../machine/processStart.ts';

export type UpdateLockMode = 'warn' | 'enforce';

export const UPDATE_LOCK_FILE = 'update.lock';

export const UPDATE_LOCK = {
  /**
   * How long a second updater waits for the first: one installer run over ssh (server/machineRollout.ts ROLLOUT_LIMITS
   * installMs, 15 min, npm ci on a slow machine included). The longest link update job seen, beast's 977d56f7 on
   * 2026-11-26, ran 15.5 min (machine/selfUpdate.ts JOB_LIMIT): one that long is waited for, then warn goes on.
   */
  waitMs: 15 * 60_000,
  pollMs: 2_000,
  /** How often the wait says it still waits. */
  sayEveryMs: 60_000,
  /** How far a pid's start time may differ from the one its lock wrote and still be the same process (ps lstart is whole seconds). */
  startSlackMs: 5_000,
  /** A lock file that does not parse is a creator between its create and its write; older than this, a crashed one's. */
  unreadableStaleMs: 30_000,
};

export interface LockHolder {
  pid: number;
  /** The holder process's start time (ms since the epoch), when it could be read: with the pid it names the process. */
  startedAt?: number;
  /** Linux: its start in clock ticks since boot (/proc/<pid>/stat), which a wall-clock step does not move. */
  ticks?: number;
  what: string;
  at: string;
  host: string;
  nonce: string;
}

export interface LockDeps {
  say: (line: string) => void;
  mode: UpdateLockMode;
  pid?: number;
  alive?: (pid: number) => boolean;
  startTimes?: (pids: number[]) => Promise<Map<number, number>>;
  /** Linux's tick start (linuxStartTicks); with `alive` stubbed (tests) it defaults to none. */
  ticks?: (pid: number) => number | undefined;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How a stale lock is removed (fs.rmSync); tests make it fail as a file this user may not remove does (w7192). */
  remove?: (file: string) => void;
  waitMs?: number;
  pollMs?: number;
}

/** The lock taken (or the wait that gave up in warn): release() is safe to call once or more, and only removes our own. */
export interface UpdateLock {
  file: string;
  held: boolean;
  /** took: free at once; reentrant: this process holds it already; waited: after a live holder ended; broke: after a stale one; warned: warn went on without it. */
  how: 'took' | 'reentrant' | 'waited' | 'broke' | 'warned';
  waitedMs: number;
  release: () => void;
}

/** Refused in enforce: who holds the lock, and that nothing was changed. */
export class UpdateLockRefused extends Error {
  readonly holder: LockHolder | undefined;
  constructor(message: string, holder: LockHolder | undefined) {
    super(message);
    this.name = 'UpdateLockRefused';
    this.holder = holder;
  }
}

export const updateLockFile = (daemonDir: string) => path.join(daemonDir, UPDATE_LOCK_FILE);

/** The machine's mode: enforce only when daemon.json's `updateLock` is exactly "enforce"; warn otherwise, a missing or unreadable file included. */
export function updateLockModeOf(daemonDir: string): UpdateLockMode {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(daemonDir, 'daemon.json'), 'utf8')) as { updateLock?: unknown } | null;
    return c?.updateLock === 'enforce' ? 'enforce' : 'warn';
  } catch {
    return 'warn';
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** One line naming a holder, for the wait, the warning and the refusal. Exported for tests. */
export function holderLine(h: LockHolder | undefined): string {
  if (!h) return 'an updater whose lock file cannot be read';
  return `${h.what} (pid ${h.pid} on ${h.host}, since ${h.at})`;
}

/** gone: the file is not there (ENOENT); error: it is there but cannot be read (EACCES, EISDIR, a delete pending on Windows). */
function readHolder(file: string): { holder?: LockHolder; raw?: string; mtimeMs?: number; gone?: true; error?: string } {
  let raw: string;
  let mtimeMs: number | undefined;
  try {
    raw = fs.readFileSync(file, 'utf8');
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { gone: true } : { error: (e as Error).message };
  }
  try {
    const h = JSON.parse(raw) as LockHolder;
    if (Number.isInteger(h.pid) && h.pid > 0 && typeof h.nonce === 'string') return { holder: h, raw, mtimeMs };
  } catch {
    // a creator between its create and its write, or a torn file
  }
  return { raw, mtimeMs };
}

/** Processes in this one that hold a lock, by its file: a nested take (the link job's update) is the holder's own. */
const heldHere = new Map<string, { nonce: string; depth: number; file: string }>();

/**
 * w7331: an updater that ends without reaching its `finally` left its lock behind (LothDesktop, 2026-11-30: an elevated ssh
 * update whose ssh client was ended mid-run; the next update broke the lock as stale). While this process holds a lock, its
 * own ends release it: 'exit' (a normal end, process.exit, or a crash on an unhandled error such as EPIPE on a closed
 * session), and SIGINT (Ctrl-C) or SIGHUP (its console or terminal closed) when nothing else in this process handles that
 * signal (it is then raised again, so the process still ends as it would have; the reinstall's own handlers, review r401,
 * keep their say). The same on every OS. Review w7333 (P2) feared that on macOS and Linux the SIGHUP listener would undo
 * `nohup`; measured on CI (node 24, Linux), node itself resets a SIGHUP its parent ignored to the default at startup, so a
 * nohup'd node updater dies on SIGHUP with or without this listener, and the listener only takes its lock with it (the
 * test "a SIGHUP its parent ignored"). SIGTERM is not hooked. A kill no process sees (TerminateProcess, SIGKILL) still
 * leaves the file, and the next take breaks it as stale (staleReason).
 */
export const LOCK_EXIT_SIGNALS: readonly NodeJS.Signals[] = ['SIGHUP', 'SIGINT'];

/** Remove every lock file this process holds that is still its own; how many it removed. */
export function releaseHeldLocks(): number {
  let n = 0;
  for (const [k, v] of heldHere) {
    heldHere.delete(k);
    try {
      if (readHolder(v.file).holder?.nonce === v.nonce) {
        fs.rmSync(v.file, { force: true });
        n++;
      }
    } catch {
      // an end of the process: nothing more to do
    }
  }
  unhookExit();
  return n;
}

let hooked = false;
const onExit = () => void releaseHeldLocks();
const onSignal = new Map(
  LOCK_EXIT_SIGNALS.map((sig) => [
    sig,
    () => {
      if (process.listenerCount(sig) > 1) return;
      releaseHeldLocks();
      try {
        process.kill(process.pid, sig);
      } catch {
        process.exit(128 + (os.constants.signals[sig] ?? 1));
      }
    },
  ]),
);

function hookExit() {
  if (hooked) return;
  hooked = true;
  process.on('exit', onExit);
  for (const [sig, f] of onSignal) process.on(sig, f);
}

function unhookExit() {
  if (!hooked) return;
  hooked = false;
  process.off('exit', onExit);
  for (const [sig, f] of onSignal) process.off(sig, f);
}

/**
 * Locks this process waited on and went on past (warn), by their file, with the open takes that did: while one is open, a
 * nested take of the same lock goes on at once whoever holds it now (w7143: a holder that changed during the outer wait
 * must not make the job wait a second 15 min; the portal waits 25 min for a job's report).
 */
const warnedHere = new Map<string, number>();
/** The holders those waits went on past, by lock file: a nested take says so when it meets another one. */
const warnedHolders = new Map<string, string[]>();
function unwarn(id: string) {
  const n = (warnedHere.get(id) ?? 1) - 1;
  if (n > 0) warnedHere.set(id, n);
  else {
    warnedHere.delete(id);
    warnedHolders.delete(id);
  }
}

/** Linux: a process's start in clock ticks since boot, field 22 of /proc/<pid>/stat; undefined elsewhere or when unreadable. Exported for tests. */
export function linuxStartTicks(pid: number): number | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const v = Number(s.slice(s.lastIndexOf(')') + 2).split(' ')[19]);
    return Number.isFinite(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

const key = (file: string) => (process.platform === 'win32' || process.platform === 'darwin' ? path.resolve(file).toLowerCase() : path.resolve(file));

/**
 * Why a holder no longer holds the lock, or undefined while it still does. Exported for tests.
 * - its pid is gone;
 * - its pid lives but started at another time than the lock says (the pid was reused);
 * - the lock does not parse and is older than unreadableStaleMs.
 * A live pid whose start time cannot be read counts as the holder (the wait is bounded anyway).
 */
export async function staleReason(read: { holder?: LockHolder; mtimeMs?: number }, d: Required<Pick<LockDeps, 'alive' | 'startTimes' | 'now'>> & Pick<LockDeps, 'ticks'>): Promise<string | undefined> {
  const h = read.holder;
  if (!h) return read.mtimeMs !== undefined && d.now() - read.mtimeMs > UPDATE_LOCK.unreadableStaleMs ? 'its lock file does not parse and is older than 30 s' : undefined;
  if (!d.alive(h.pid)) return `its process (pid ${h.pid}) is gone`;
  // Linux: the start in clock ticks since boot (/proc/<pid>/stat), which a wall-clock step (NTP, a VM resumed) leaves
  // alone, where ps lstart moves with it. When both sides have it, it alone decides.
  if (h.ticks !== undefined) {
    const t = d.ticks?.(h.pid);
    if (t !== undefined) return t !== h.ticks ? `pid ${h.pid} is another process now (it started at tick ${t}, the holder at tick ${h.ticks})` : undefined;
  }
  if (h.startedAt === undefined) return undefined;
  const t = (await d.startTimes([h.pid]).catch(() => new Map<number, number>())).get(h.pid);
  if (t !== undefined && Math.abs(t - h.startedAt) > UPDATE_LOCK.startSlackMs) return `pid ${h.pid} is another process now (it started ${new Date(t).toISOString()}, the holder at ${new Date(h.startedAt).toISOString()})`;
  return undefined;
}

/**
 * Remove a stale lock without ever removing a live one. Breakers go one at a time, through `<lock>.break` (an exclusive
 * create, held for milliseconds): inside it the lock is read again and removed only when it is still the one judged stale
 * (its nonce; for an unparsable one the same text and time). Nothing else can replace it meanwhile: its holder is gone, a
 * creator cannot create over it, and every other breaker waits outside. A guard left by a breaker that crashed inside is
 * removed once older than unreadableStaleMs. gone: the lock is gone or changed (take or judge again); busy: another
 * breaker is in, so the wait goes on; cannot: this user may not remove it (EPERM, EACCES), so the wait goes on and, past
 * it, the take goes on without the lock (w7192), since no live updater holds it. A crashed breaker's guard that cannot be
 * removed (w7198) is a cannot too, naming the guard: else the stale lock behind it would read as busy at every look and,
 * past the wait, be refused under enforce as if it were live.
 */
type BreakResult = 'gone' | 'busy' | { cannot: string; file: string };
function breakStale(file: string, judged: { holder?: LockHolder; raw?: string; mtimeMs?: number }, say: (l: string) => void, now: () => number, remove: (file: string) => void = (f) => fs.rmSync(f)): BreakResult {
  const guard = `${file}.break`;
  try {
    fs.writeFileSync(guard, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
      say(`(could not break the stale update lock: ${(e as Error).message})`);
      return { cannot: `could not be removed (its breaker's guard ${guard} cannot be made: ${(e as Error).message})`, file };
    }
    try {
      if (now() - fs.statSync(guard).mtimeMs > UPDATE_LOCK.unreadableStaleMs) fs.rmSync(guard, { force: true });
    } catch (e) {
      // Gone already (another breaker finished): busy, look again. Anything else: the guard stays, so nobody can break it.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { cannot: `could not be removed, since a crashed breaker's guard ${guard} cannot be removed (${(e as Error).message})`, file: guard };
    }
    return 'busy';
  }
  try {
    const got = readHolder(file);
    if (got.raw === undefined) return 'gone';
    const same = judged.holder ? got.holder?.nonce === judged.holder.nonce : !got.holder && got.raw === judged.raw && got.mtimeMs === judged.mtimeMs;
    if (!same) return 'gone';
    remove(file);
    return 'gone';
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'gone';
    say(`(could not remove the stale update lock: ${(e as Error).message})`);
    return { cannot: 'could not be removed', file };
  } finally {
    try {
      fs.rmSync(guard, { force: true });
    } catch {
      // Left behind: older than unreadableStaleMs, the next look removes it, or names it as the cannot above.
    }
  }
}

/**
 * Take the update lock of the daemon folder `daemonDir` for `what` (a line naming this updater). Waits for a live holder
 * up to waitMs; breaks a stale one. warn: past waitMs, goes on without it (held: false). enforce: throws UpdateLockRefused.
 */
export async function takeUpdateLock(daemonDir: string, what: string, deps: LockDeps): Promise<UpdateLock> {
  const file = updateLockFile(daemonDir);
  const d = {
    alive: deps.alive ?? pidAlive,
    startTimes: deps.startTimes ?? ((pids: number[]) => processStartTimes(pids)),
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
    ticks: deps.ticks ?? (deps.alive ? () => undefined : linuxStartTicks),
  };
  const pid = deps.pid ?? process.pid;
  const waitMs = deps.waitMs ?? UPDATE_LOCK.waitMs;
  const pollMs = deps.pollMs ?? UPDATE_LOCK.pollMs;
  const k = key(file);
  // Ours by the lock file's own nonce, not only by its path: the link job names the daemon folder by job.appDir, the
  // installer's update by its layout, and a junction, a moved root or a short name must not make the job wait for itself.
  const first = readHolder(file);
  const there = first.holder;
  const ours = there && there.pid === process.pid ? [...heldHere].find(([, v]) => v.nonce === there.nonce) : undefined;
  if (ours) {
    const [ok, mine] = ours;
    mine.depth++;
    return { file, held: true, how: 'reentrant', waitedMs: 0, release: once(() => release(file, ok, mine.nonce)) };
  }
  // This process already waited on this lock and went on without it (warn): so does its nested take, whoever holds it now.
  // A lock that is gone by now is taken as usual.
  if (first.raw !== undefined && warnedHere.has(k)) {
    if (!first.holder || first.holder.nonce !== [...warnedHolders.get(k) ?? []].at(-1)) deps.say(`Update lock (w7121): ${holderLine(first.holder)} holds it now; this update already waited its ${Math.round(waitMs / 60_000)} min and goes on without it (warn).`);
    warnedHere.set(k, (warnedHere.get(k) ?? 0) + 1);
    return { file, held: false, how: 'warned', waitedMs: 0, release: once(() => unwarn(k)) };
  }
  // A live holder's start time is read once per 30 s, not per poll (on Windows each read is a PowerShell CIM query).
  const seen = new Map<number, { at: number; t?: number }>();
  const startOf = async (pids: number[]) => {
    const p = pids[0]!;
    const c = seen.get(p);
    if (c && d.now() - c.at < 30_000) return new Map<number, number>(c.t === undefined ? [] : [[p, c.t]]);
    const got = await d.startTimes([p]).catch(() => new Map<number, number>());
    seen.set(p, { at: d.now(), ...(got.has(p) ? { t: got.get(p)! } : {}) });
    return got;
  };
  const startedAt = (await d.startTimes([pid]).catch(() => new Map<number, number>())).get(pid);
  const ticks = d.ticks(pid);
  const me: LockHolder = { pid, ...(startedAt !== undefined ? { startedAt } : {}), ...(ticks !== undefined ? { ticks } : {}), what, at: new Date(d.now()).toISOString(), host: os.hostname(), nonce: crypto.randomBytes(8).toString('hex') };
  fs.mkdirSync(daemonDir, { recursive: true });
  const start = d.now();
  let broke = false;
  let saidAt: number | undefined;
  let last: LockHolder | undefined;
  let staleSaid: string | undefined;
  // The last read that named a holder (w7198): a read that fails now (an antivirus scan, a delete pending on Windows) is
  // judged by it, so a lock whose holder still runs is never gone past under enforce on one failed read.
  let lastGood: { holder?: LockHolder; mtimeMs?: number } | undefined;
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify(me), { flag: 'wx' });
      heldHere.set(k, { nonce: me.nonce, depth: 1, file });
      hookExit();
      const waitedMs = d.now() - start;
      if (saidAt !== undefined) deps.say(`Update lock (w7121): ${holderLine(last)} ended; this update goes on after ${Math.round(waitedMs / 1000)} s.`);
      return { file, held: true, how: broke ? 'broke' : saidAt !== undefined ? 'waited' : 'took', waitedMs, release: once(() => release(file, k, me.nonce)) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const read = readHolder(file);
    // Removed between the create and the read: take it now. An empty file is a lock, not a gap: a creator between its
    // create and its write, or one that crashed there (power, ENOSPC), judged below like any unparsable one.
    if (read.gone) continue;
    // Why the lock stays though no live updater is known to hold it (w7192): it cannot be read, or it was judged stale
    // and cannot be removed. Either is waited out like a live holder (a delete pending on Windows, an antivirus scan),
    // never spun on; past the wait the take goes on without the lock in either mode, since refusing would keep every
    // update out until a person came to the machine.
    let stuck: string | undefined;
    let shown = read.holder;
    let toRemove = file;
    if (read.error !== undefined) {
      if (lastGood && !(await staleReason(lastGood, { ...d, startTimes: startOf }))) shown = lastGood.holder;
      else stuck = `its lock file cannot be read (${read.error})`;
    } else {
      last = read.holder;
      if (read.holder) lastGood = read;
      const stale = await staleReason(read, { ...d, startTimes: startOf });
      if (stale) {
        if (staleSaid !== stale) deps.say(`Update lock (w7121): ${holderLine(read.holder)} no longer holds it: ${stale}. Breaking it.`);
        staleSaid = stale;
        const b = breakStale(file, read, deps.say, d.now, deps.remove);
        if (b === 'gone') {
          broke = true;
          staleSaid = undefined;
          continue;
        }
        if (typeof b === 'object') {
          stuck = `it was judged stale (${stale}) and ${b.cannot}`;
          toRemove = b.file;
        }
      }
    }
    const waited = d.now() - start;
    if (waited >= waitMs && stuck) {
      deps.say(`WARNING: update lock (w7192, ${deps.mode}): ${holderLine(read.holder)} is in ${file}, but ${stuck}, for ${Math.round(waitMs / 60_000)} min. No live updater is known to hold it, so this update goes on without the lock; remove ${toRemove} by hand to end this.`);
      warnedHere.set(k, (warnedHere.get(k) ?? 0) + 1);
      warnedHolders.set(k, [...(warnedHolders.get(k) ?? []), read.holder?.nonce ?? '']);
      return { file, held: false, how: 'warned', waitedMs: waited, release: once(() => unwarn(k)) };
    }
    if (waited >= waitMs) {
      const unread = read.error !== undefined ? ` (its lock file cannot be read now: ${read.error}; judged by its last read, and its process still runs)` : '';
      const line = `another update holds this daemon's update lock (${file}): ${holderLine(shown)}${unread}, and it did not end within ${Math.round(waitMs / 60_000)} min`;
      if (deps.mode === 'enforce') throw new UpdateLockRefused(`Not updating: ${line}. Nothing was changed; run it again once that one ends (its log: logs/update-job.log, or the installer's own window).`, shown);
      deps.say(`WARNING: update lock (w7121, warn): this update would be refused under enforce: ${line}. It goes on without the lock, as updates did before.`);
      // A nested take in this process (the link job's installer update) goes on at once too: one wait, never two.
      warnedHere.set(k, (warnedHere.get(k) ?? 0) + 1);
      warnedHolders.set(k, [...(warnedHolders.get(k) ?? []), shown?.nonce ?? '']);
      return { file, held: false, how: 'warned', waitedMs: waited, release: once(() => unwarn(k)) };
    }
    if (saidAt === undefined || d.now() - saidAt >= UPDATE_LOCK.sayEveryMs) {
      deps.say(
        stuck
          ? `Update lock (w7192): ${holderLine(read.holder)} is in ${file}, but ${stuck}; waiting for it to go (${Math.round(waited / 1000)} s of at most ${Math.round(waitMs / 60_000)} min).`
          : `Update lock (w7121): ${holderLine(shown)} is updating this daemon; waiting for it to end (${Math.round(waited / 1000)} s of at most ${Math.round(waitMs / 60_000)} min).`,
      );
      saidAt = d.now();
    }
    await d.sleep(pollMs);
  }
}

function once(f: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    f();
  };
}

/** Release a take: a nested one only counts down; the last removes the file when it is still ours. */
function release(file: string, k: string, nonce: string) {
  const mine = heldHere.get(k);
  if (mine && mine.nonce === nonce && --mine.depth > 0) return;
  if (mine?.nonce === nonce) heldHere.delete(k);
  if (heldHere.size === 0) unhookExit();
  if (readHolder(file).holder?.nonce === nonce) fs.rmSync(file, { force: true });
}

/** Run `fn` holding the update lock (warn or enforce as `deps.mode`), and release it however `fn` ends. */
export async function withUpdateLock<T>(daemonDir: string, what: string, deps: LockDeps, fn: (lock: UpdateLock) => Promise<T>): Promise<T> {
  const lock = await takeUpdateLock(daemonDir, what, deps);
  try {
    return await fn(lock);
  } finally {
    lock.release();
  }
}
