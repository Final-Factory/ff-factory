// What a clean-up pass deletes, written down as it goes (w11635): a pass a restart cut off could say how much it had removed,
// never what (BEAST, 2026-12-25: 62 items, 28.8 GB, and no way to tell whether a worker's temp folder was among them).
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';

/** One delete of a pass, as a cut-off pass's log entry names it. */
export interface JournalItem {
  path: string;
  bytes: number;
  rule: string;
  why: string;
  /** When its delete began (ISO). */
  at: string;
  /** Its delete never ended (the cut came in it), or ended half way: some of it may still be there. */
  part?: true;
  /** Counted in another item already: a folder that went as one of that item's entries. */
  inside?: true;
}

export type Deleting = Pick<JournalItem, 'path' | 'bytes' | 'rule' | 'why' | 'inside'>;

/** A delete waits at most this long for its line: a disk that answers no write must not hold the pass. */
export const JOURNAL_WAIT_MS = 2_000;
const WHY_MAX = 300;

const current = new AsyncLocalStorage<DeleteJournal>();

/**
 * Deletes `it` by `remove`, named in the journal of the pass this runs in (none: only deletes). The line is in the file, handed to
 * the system, before `remove` starts: the daemon's end or crash does not lose it. No fsync, so a power cut can. `whole`: `remove`
 * takes all or nothing, so when it throws nothing went. `remove` may answer the bytes that went, when only it knows.
 */
export async function journaled(it: Deleting, remove: () => Promise<number | void>, whole = false): Promise<void> {
  const j = current.getStore();
  if (!j) return void (await remove());
  const n = await j.begins(it);
  try {
    const bytes = await remove();
    j.ends(n, 'gone', typeof bytes === 'number' ? bytes : undefined);
  } catch (e) {
    j.ends(n, whole ? 'stayed' : 'part');
    throw e;
  }
}

/** The journal of the pass this runs in, for a delete that is no single `journaled` one. */
export const passJournal = (): DeleteJournal | undefined => current.getStore();

/** `<dir>/cleanup-pass-removed.jsonl`, beside the pass marker (cleanup.ts passMarkerFile): one line as a delete begins, one as it ends. */
export class DeleteJournal {
  private readonly file: string;
  private handle?: fs.promises.FileHandle;
  private pending = '';
  private flushing?: Promise<void>;
  private n = 0;
  private readonly log: (line: string) => void;
  /** Said once a pass: on a full disk every line may fail. */
  private failedSaid = false;

  constructor(dir: string, log: (line: string) => void = () => undefined) {
    this.log = log;
    this.file = path.join(dir, 'cleanup-pass-removed.jsonl');
  }

  /** What the pass that began at `startedAt` deleted, and the passes it resumed; nothing when the file is of another pass. */
  load(startedAt: number): JournalItem[] {
    let text: string;
    try {
      // sync-ok: once, as the daemon starts (the CleanupRunner's constructor), beside the marker's own read
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      return [];
    }
    const items = new Set<JournalItem>();
    let open = new Map<number, JournalItem>();
    let pass: number | undefined;
    for (const line of text.split('\n')) {
      let l: { pass?: number; n?: number; path?: string; bytes?: number; rule?: string; why?: string; at?: string; inside?: true; end?: string };
      try {
        l = JSON.parse(line);
      } catch {
        continue; // empty, or cut by the crash
      }
      if (typeof l?.pass === 'number') {
        pass = l.pass;
        open = new Map();
      } else if (typeof l?.n !== 'number') continue;
      else if (typeof l.path === 'string') {
        const it: JournalItem = { path: l.path, bytes: Number(l.bytes) || 0, rule: String(l.rule ?? ''), why: String(l.why ?? ''), at: String(l.at ?? ''), part: true, ...(l.inside ? { inside: true as const } : {}) };
        items.add(it);
        open.set(l.n, it);
      } else {
        const it = open.get(l.n);
        if (!it) continue;
        if (typeof l.bytes === 'number') it.bytes = l.bytes;
        if (l.end === 'gone') delete it.part;
        if (l.end === 'stayed') items.delete(it);
      }
    }
    return pass === startedAt ? [...items] : [];
  }

  /** A pass begins: a new list, or (`keep`) the list of the pass it resumes goes on. Never makes the folder, never throws. */
  async begin(startedAt: number, keep: boolean): Promise<void> {
    await this.close();
    try {
      this.handle = await fs.promises.open(this.file, keep ? 'a' : 'w');
      this.n = 0;
      this.failedSaid = false;
      await this.write({ pass: startedAt });
    } catch (e) {
      this.log(`clean-up: what this pass deletes cannot be kept in ${this.file}: ${(e as Error).message} (w11635)`);
    }
  }

  /** The pass ended, and its own log entry names what it removed. */
  async end(): Promise<void> {
    await this.close();
    await fs.promises.rm(this.file, { force: true }).catch(() => undefined);
  }

  /** Runs `f` with each `journaled` delete in it, however deep, named here. */
  run<T>(f: () => Promise<T>): Promise<T> {
    return current.run(this, f);
  }

  async begins(it: Deleting): Promise<number> {
    const n = ++this.n;
    await this.write({ n, at: new Date().toISOString(), path: it.path, bytes: it.bytes, rule: it.rule, why: it.why.slice(0, WHY_MAX), ...(it.inside ? { inside: true } : {}) });
    return n;
  }

  /** Not waited for: lost, the item reads as not ended. 'part' with `bytes` says how much went so far. */
  ends(n: number, end: 'gone' | 'part' | 'stayed', bytes?: number): void {
    void this.write({ n, end, ...(bytes !== undefined ? { bytes } : {}) });
  }

  private async close(): Promise<void> {
    await this.settled(this.flushing);
    const h = this.handle;
    this.handle = undefined;
    this.pending = '';
    await this.settled(h?.close().catch(() => undefined));
  }

  private async settled(p: Promise<void> | undefined): Promise<void> {
    if (!p) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(r, JOURNAL_WAIT_MS)))]);
    clearTimeout(timer);
  }

  /** Each line starts with its newline, so one a crash cut short spoils only itself. Lines that come during a write go in one next write. */
  private write(line: object): Promise<void> {
    if (!this.handle) return Promise.resolve();
    this.pending += `\n${JSON.stringify(line)}`;
    this.flushing ??= this.flush();
    return this.settled(this.flushing);
  }

  private async flush(): Promise<void> {
    while (this.pending && this.handle) {
      const text = this.pending;
      this.pending = '';
      try {
        await this.handle.appendFile(text);
      } catch (e) {
        if (!this.failedSaid) this.log(`clean-up: a delete could not be written to ${this.file}: ${(e as Error).message} (w11635)`);
        this.failedSaid = true;
      }
    }
    // In the same turn as the last look at `pending`: a line that comes after it starts a write of its own.
    this.flushing = undefined;
  }
}

/** The biggest `max` of a pass's deletes, any that did not end first, and how many more there were. */
export function boundedDeletes(items: readonly JournalItem[], max: number): { items: JournalItem[]; more: number } {
  const first = [...items].sort((a, b) => Number(!!b.part) - Number(!!a.part) || b.bytes - a.bytes).slice(0, max);
  return { items: first.map((x) => (x.part ? { ...x, why: `${x.why}; its delete had not ended` } : x)), more: items.length - first.length };
}
