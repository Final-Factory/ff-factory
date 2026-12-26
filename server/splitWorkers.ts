/**
 * w11545: the workers whose requests are partly in Final Factory's own portal. The split (server/h4FinalFactoryCell.ts) left a worker
 * that had served requests of both sides in both, each with its own side's requests only. So this portal knows such a worker, but not
 * all it did: on 2026-12-26 it judged five of them finished and asked for their light folders (beast/agent11, lothdesktop/agent9),
 * which held Final Factory's work. They are never judged finished. The split's own backup says who they are.
 */
import fs from 'node:fs';
import path from 'node:path';
import { H4_REPORT } from './h4FinalFactoryCell.ts';

/** What was read of the backup, kept beside it: the backup may go one day, and is large to read. */
const CACHE = 'h4-moved-workers.json';

export interface SplitWorker {
  id: string;
  createdAt?: string;
}

/**
 * Whether a worker had requests that went to the other portal; undefined when `dataDir` was never split. `has`: the requests this portal
 * has. When the backup cannot be read, every worker from before the split counts: nobody can say which they were.
 */
export function splitWorkers(dataDir: string, has: (workId: string) => boolean, log: (line: string) => void = console.warn): ((s: SplitWorker) => boolean) | undefined {
  const marker = path.join(dataDir, H4_REPORT);
  let at: number;
  let text: string;
  try {
    at = fs.statSync(marker).mtimeMs;
    text = fs.readFileSync(marker, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    log(`split workers: ${marker} could not be read: ${(e as Error).message}: every worker counts as one of both portals (w11545)`);
    return () => true;
  }
  const backup = /^- Backup: `(.+)`$/m.exec(text)?.[1] ?? '';
  const cache = path.join(dataDir, CACHE);
  try {
    const c = JSON.parse(fs.readFileSync(cache, 'utf8')) as { backup?: string; ids?: string[] };
    if (backup && c.backup === backup && Array.isArray(c.ids)) return isIn(c.ids);
  } catch {
    // not made yet
  }
  try {
    const work = JSON.parse(fs.readFileSync(path.join(backup, 'data', 'work.json'), 'utf8')) as { items?: { id: string; sessionIds?: string[]; movedOff?: Record<string, string> }[] };
    if (!Array.isArray(work.items) || !work.items.length) throw new Error('it holds no requests');
    const ids = [...new Set(work.items.filter((w) => !has(w.id)).flatMap((w) => [...(w.sessionIds ?? []), ...Object.keys(w.movedOff ?? {})]))].sort();
    try {
      fs.writeFileSync(`${cache}.tmp`, JSON.stringify({ backup, ids }), { mode: 0o600 });
      fs.renameSync(`${cache}.tmp`, cache);
    } catch (e) {
      log(`split workers: ${cache} could not be written: ${(e as Error).message}: the backup is read again at the next start (w11545)`);
    }
    return isIn(ids);
  } catch (e) {
    log(`split workers: the split's backup could not be read (${(e as Error).message}): every worker from before ${new Date(at).toISOString()} counts as one of both portals (w11545)`);
    return (s) => !(Date.parse(s.createdAt ?? '') > at);
  }
}

/**
 * When this portal's data was split (ms), or undefined when it never was. The split left every attachment, upload and review picture
 * here, also those of what moved, so this portal's age rules must not judge what is from before it. Unreadable: everything is.
 */
export function splitTime(dataDir: string): number | undefined {
  try {
    return fs.statSync(path.join(dataDir, H4_REPORT)).mtimeMs;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : Infinity;
  }
}

function isIn(ids: string[]) {
  const set = new Set(ids);
  return (s: SplitWorker) => set.has(s.id);
}
