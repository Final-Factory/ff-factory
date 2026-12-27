import fs from 'node:fs';
import path from 'node:path';

/**
 * w11687: the workers this daemon's own portal removed that left a temp folder here. The portal does not know a removed worker any
 * more, and a folder of an unknown worker is never judged (w11545: it may be another portal's), so a folder kept at the removal for
 * its unsaved files stayed for good. This record tells the two apart, over a restart too: machine/closedTempPack.ts archives the
 * folder of a worker on it. Nothing else reads it, so every other rule still keeps such a folder.
 *
 * `<app folder>/removed-workers.json`: id (lower case) to when it was removed (ms). A worker leaves it once nothing of it is here,
 * or once it is known again. A file that cannot be read counts as empty: the folders stay, as before.
 */
export class RemovedWorkers {
  private readonly file: string;
  private readonly log: (line: string) => void;
  private at?: Map<string, number>;
  private writing: Promise<void> = Promise.resolve();

  constructor(file: string, log: (line: string) => void) {
    this.file = file;
    this.log = log;
  }

  private all(): Map<string, number> {
    if (this.at) return this.at;
    this.at = new Map();
    try {
      // sync-ok: one small file, once per daemon run; its callers decide in the same step
      const o = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { removed?: Record<string, unknown> };
      for (const [id, ms] of Object.entries(o.removed ?? {})) if (typeof ms === 'number' && Number.isFinite(ms)) this.at.set(id, ms);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`the record of removed workers could not be read, so their folders stay (${(e as Error).message})`);
    }
    return this.at;
  }

  /** When worker `id` was removed, or undefined when it is not on the record. */
  when(id: string): number | undefined {
    return this.all().get(id.toLowerCase());
  }

  /** The first removal counts: the portal names its removed workers at every welcome. */
  add(ids: Iterable<string>, now = Date.now()): void {
    const fresh = [...ids].map((id) => id.toLowerCase()).filter((id) => !this.all().has(id));
    for (const id of fresh) this.all().set(id, now);
    if (fresh.length) this.save();
  }

  forget(ids: Iterable<string>): void {
    let n = 0;
    for (const id of ids) if (this.all().delete(id.toLowerCase())) n++;
    if (n) this.save();
  }

  /** Forgets those with no folder here. `here`: the workers (lower case) that have one. */
  prune(here: ReadonlySet<string>): void {
    this.forget([...this.all().keys()].filter((id) => !here.has(id)));
  }

  /** Resolves once every change so far is on the disk (or its failure is logged). */
  saved(): Promise<void> {
    return this.writing;
  }

  /** Off the loop, one after the other, each with the record as it is then. A write lost to a crash only keeps a folder. */
  private save(): void {
    this.writing = this.writing.then(async () => {
      const tmp = `${this.file}.tmp-${process.pid}`;
      try {
        await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, removed: Object.fromEntries(this.all()) }), { flush: true });
        await fs.promises.rename(tmp, this.file);
      } catch (e) {
        await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
        this.log(`the record of removed workers could not be written (${(e as Error).message})`);
      }
    });
  }
}
