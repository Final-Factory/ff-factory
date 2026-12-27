// w11651: one deleter at a time for a portal's large files (chat pictures, attachments, review media). Whatever deletes them
// takes this lock of that portal's data folder first and deletes nothing when another holds it: the hourly media clean-up
// (mediaRetention.ts), the attachments' retention (attachments.ts), and `fffctl migrate-h4 free-originals`
// (h4FreeOriginals.ts), a process of its own, which takes both portals' so that neither side of a pair goes meanwhile.
import fs from 'node:fs';
import path from 'node:path';

export const MEDIA_LOCK = 'media-deletion.lock';
/** No holder works this long: a batch or a pass takes minutes. */
const STALE_MS = 6 * 3_600_000;

interface Holder {
  who: string;
  pid: number;
  at: string;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

const readText = (file: string) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};

/** A lock being written has no whole text yet: it counts as held until it is old. */
function stale(file: string, text: string, now: number): boolean {
  try {
    const h = JSON.parse(text) as Holder;
    return !alive(h.pid) || now - Date.parse(h.at) > STALE_MS;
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

/** Takes the lock and returns what gives it back; undefined while another holds it. */
export function takeMediaLock(dataDir: string, who: string, now = Date.now()): (() => void) | undefined {
  const file = path.join(dataDir, MEDIA_LOCK);
  const mine = JSON.stringify({ who, pid: process.pid, at: new Date(now).toISOString() } satisfies Holder);
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o644 });
      return () => {
        if (readText(file) === mine) fs.rmSync(file, { force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const text = readText(file);
    if (text === undefined) continue;
    if (!stale(file, text, now)) return undefined;
    // Two may find the same dead one: only the one that moves it away goes on, and a live one moved by mistake goes back.
    const aside = `${file}.${process.pid}.old`;
    try {
      fs.renameSync(file, aside);
    } catch {
      continue;
    }
    const moved = readText(aside);
    if (moved !== text) {
      try {
        fs.linkSync(aside, file);
      } catch {
        // A third took it.
      }
    }
    fs.rmSync(aside, { force: true });
    if (moved !== text) return undefined;
  }
  return undefined;
}
