// w11651: one deleter at a time for a portal's large files (chat pictures, attachments, review media). Whatever deletes them
// takes this lock of that portal's data folder first and deletes nothing when another holds it: the hourly media clean-up
// (mediaRetention.ts), the attachments' retention (attachments.ts), and `fffctl migrate-h4 free-originals`
// (h4FreeOriginals.ts), a process of its own, which takes both portals' so that neither side of a pair goes meanwhile, as do
// `undo-copy-files` (h4Files.ts) and a rollback's join (h4Join.ts). The portal's own passes, the data guard's too
// (dataGuard.ts: a chat's pictures go with it), take it on a thread (whileCleaning.ts).
// sync-ok-file: runs in helper processes and on the start-check thread, never on the daemon's loop
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MEDIA_LOCK = 'media-deletion.lock';
/** No holder works this long: a batch or a pass takes minutes. Asked only where the system does not say when a process began. */
const STALE_MS = 6 * 3_600_000;

interface Holder {
  who: string;
  pid: number;
  at: string;
  /** When the process began, as the system counts it: a later process with the same number is another. */
  began?: string;
  /** Tells this taking from every other. */
  id: string;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Linux only: the process's start, in ticks since the computer's. */
function beganAt(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return undefined;
  }
}

const readText = (file: string) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};

/** A lock appears whole (a link), so one that cannot be read is damaged: it goes once it is old. */
function stale(file: string, text: string, now: number): boolean {
  try {
    const h = JSON.parse(text) as Holder;
    if (!alive(h.pid)) return true;
    const began = h.began && beganAt(h.pid);
    return began ? began !== h.began : now - Date.parse(h.at) > STALE_MS;
  } catch {
    return now - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? now) > STALE_MS;
  }
}

/** Who holds the lock, for a message. */
export function mediaLockHolder(dataDir: string): string {
  try {
    const h = JSON.parse(readText(path.join(dataDir, MEDIA_LOCK)) ?? '') as Holder;
    return `${h.who} (process ${h.pid}, since ${h.at})`;
  } catch {
    return 'another clean-up';
  }
}

/** Makes `file` with `text`, whole or not at all; false when there is one. */
function create(file: string, text: string): boolean {
  const tmp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o644 });
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    return false;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Takes the lock and returns what gives it back; undefined while another holds it. */
export function takeMediaLock(dataDir: string, who: string, now = Date.now()): (() => void) | undefined {
  const file = path.join(dataDir, MEDIA_LOCK);
  const began = beganAt(process.pid);
  const mine = JSON.stringify({ who, pid: process.pid, at: new Date(now).toISOString(), ...(began ? { began } : {}), id: randomBytes(8).toString('hex') } satisfies Holder);
  const release = () => {
    if (readText(file) === mine) fs.rmSync(file, { force: true });
  };
  if (create(file, mine)) return release;
  const text = readText(file);
  if (text === undefined) return create(file, mine) ? release : undefined;
  if (!stale(file, text, now)) return undefined;
  // Several may find the same dead lock. Only the one that makes the file named after that very lock may remove it, and only
  // while it is still that lock: a live one is never removed by mistake.
  const turn = `${file}.${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
  if (!create(turn, mine)) {
    // One that died in between: its turn is given up once it is old.
    if (now - (fs.statSync(turn, { throwIfNoEntry: false })?.mtimeMs ?? now) > STALE_MS) fs.rmSync(turn, { force: true });
    return undefined;
  }
  try {
    if (readText(file) === text) fs.rmSync(file);
  } finally {
    fs.rmSync(turn, { force: true });
  }
  return create(file, mine) ? release : undefined;
}

/** What a clean-up of the portal got: the lock's text to give back (none on a full disk), or who holds it. */
export type CleanTurn = { lock: string } | { held: string };

/**
 * The lock for a clean-up of the running portal. A full disk has no room for a lock and needs the clean-up most: it goes on
 * without one while nobody alive holds it. A deletion of originals that begins beside it, on the space it frees, loses
 * nothing: it stops at a file that went, and it needs Final Factory's age clean-up off.
 */
export function takeToClean(dataDir: string, who: string): CleanTurn {
  const file = path.join(dataDir, MEDIA_LOCK);
  try {
    const lock = takeMediaLock(dataDir, who) ? readText(file) : undefined;
    return lock ? { lock } : { held: mediaLockHolder(dataDir) };
  } catch (e) {
    if (!['ENOSPC', 'EDQUOT'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
    const text = readText(file);
    return text === undefined || stale(file, text, Date.now()) ? { lock: '' } : { held: mediaLockHolder(dataDir) };
  }
}

export function giveBack(dataDir: string, lock: string): void {
  const file = path.join(dataDir, MEDIA_LOCK);
  if (lock && readText(file) === lock) fs.rmSync(file, { force: true });
}

/** Takes the locks of several data folders, each as the account that owns it, or throws and takes none. */
export function lockMedia(dirs: [dataDir: string, asOwner?: <T>(fn: () => T) => T][], who: string): () => void {
  const releases: (() => void)[] = [];
  const release = () => {
    for (const r of releases.splice(0).reverse()) r();
  };
  try {
    for (const [dir, as = <T>(fn: () => T) => fn()] of dirs) {
      const r = as(() => takeMediaLock(dir, who));
      if (!r) throw new Error(`${mediaLockHolder(dir)} is deleting files: run this again after it`);
      releases.push(() => as(r));
    }
    return release;
  } catch (e) {
    release();
    throw e;
  }
}
