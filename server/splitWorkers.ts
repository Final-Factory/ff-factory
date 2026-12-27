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

/**
 * What the hub tells Final Factory's portal of the split, on each ledger exchange (server/peerLedger.ts): when it was, and the workers in
 * both; `ids` left out: it cannot say who, and every worker from before `at` counts. Null: its data was never split.
 */
export type SplitWord = { at?: number; ids?: string[] } | null;

/** More than this is not the few that served both sides but "could not be read": said as that. */
const WORD_IDS_MAX = 300;

/** The hub's word: the workers it still has that also had requests on the other side. */
export function splitWord(at: number | undefined, split: ((s: SplitWorker) => boolean) | undefined, sessions: Iterable<SplitWorker>): SplitWord {
  if (at === undefined || !split) return null;
  const ids = [...sessions].filter((s) => split(s)).map((s) => s.id);
  return { ...(Number.isFinite(at) ? { at } : {}), ...(ids.length <= WORD_IDS_MAX ? { ids } : {}) };
}

/** The hub's word as Final Factory's portal keeps it. */
const WORD = 'h4-shared-workers.json';

/**
 * w11545: the same knowledge in Final Factory's portal, which has neither the split's marker nor its backup. Until the hub has said,
 * every worker counts as one of both portals and every file as from before the split: nothing is judged finished on half the books.
 */
export class PeerSplit {
  private word: SplitWord | undefined;
  private ids = new Set<string>();
  private readonly file: string;
  private readonly log: (line: string) => void;

  constructor(dataDir: string, log: (line: string) => void = console.log) {
    this.file = path.join(dataDir, WORD);
    this.log = log;
    try {
      const w = checkWord(JSON.parse(fs.readFileSync(this.file, 'utf8')));
      if (w !== undefined) this.set(w);
    } catch {
      // not told yet, or not readable: everything counts until the hub's next word
    }
    if (!this.word) log('split workers: the hub has not said yet which workers are in both portals: every worker counts as one (w11545)');
  }

  /** The hub's word came. One id it named stays named: a worker gone from the hub's list still did what it did there. */
  take(v: unknown): void {
    const w = checkWord(v);
    if (w === undefined || (w === null && this.word)) return;
    const next: SplitWord = w && w.ids && this.word?.ids ? { ...w, ids: [...new Set([...this.word.ids, ...w.ids])].sort() } : w;
    if (this.word !== undefined && JSON.stringify(next) === JSON.stringify(this.word)) return;
    // Its list, once known, is not given up for "cannot say".
    if (this.word?.ids && next && !next.ids) return;
    this.set(next);
    this.log(`split workers: ${next === null ? 'the hub was never split' : next.ids ? `${next.ids.length} worker(s) are in both portals` : 'the hub cannot say which workers are in both portals: every one from before the split counts'} (w11545)`);
    try {
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch (e) {
      this.log(`split workers: ${this.file} could not be written: ${(e as Error).message}: asked again after a restart (w11545)`);
    }
  }

  private set(w: SplitWord): void {
    this.word = w && w.ids ? { ...w, ids: [...w.ids].sort() } : w;
    this.ids = new Set(w?.ids ?? []);
  }

  readonly part = (s: SplitWorker): boolean => {
    if (this.word === undefined) return true;
    if (this.word === null) return false;
    if (this.word.ids) return this.ids.has(s.id);
    return !(Date.parse(s.createdAt ?? '') > (this.word.at ?? Infinity));
  };

  /** As splitTime: files from before it may be named by a request of the other portal. */
  readonly at = (): number | undefined => (this.word === null ? undefined : (this.word?.at ?? Infinity));
}

/** A word as sent or kept; undefined: none (an older hub leaves it out). */
function checkWord(v: unknown): SplitWord | undefined {
  if (v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return undefined;
  const { at, ids } = v as { at?: unknown; ids?: unknown };
  if (ids !== undefined && !(Array.isArray(ids) && ids.every((x) => typeof x === 'string'))) return undefined;
  return { ...(typeof at === 'number' && Number.isFinite(at) ? { at } : {}), ...(ids ? { ids: ids as string[] } : {}) };
}
