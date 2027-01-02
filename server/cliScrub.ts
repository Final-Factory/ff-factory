// Claude Code's own transcripts, scrubbed of secret values as they are written (w1688). The CLI writes every tool call and
// tool result to <home>/.claude/projects/<cwd>/<session id>.jsonl (with large results beside it in tool-results files, and
// subagents' transcripts below), and FF Factory never gets to redact them before they are on disk: a worker on beast printed
// its environment and the vault's FFSTEAM_PASSWORD value sat in clear in that file. Every daemon, and the portal for its own
// orchestrators, runs one CliScrubber over the projects folder: it watches for writes, and overwrites each known value (and
// its encodings, server/secrets.ts secretBytesMatcher) in place with a mask of the same length, so the line stays valid JSON,
// nothing moves, and the CLI appending to the file at that moment loses nothing (no rewrite, no rename). When a value is
// learnt that was not known, it looks back through every file for it once. It reports file paths and counts, never a value.
import fs from 'node:fs';
import path from 'node:path';
import { isDeadWatchName } from './fsLink.ts';
import { fileId, scrubInPlace } from './scrubInPlace.ts';
import { ScrubThread } from './scrubInPlaceClient.ts';
import { ScrubRecord, trustedUpTo, type Scanned } from './scrubRecord.ts';
import { knownSecretValues, secretBytesMatcher, secretValuesSince, secretValuesVersion } from './secrets.ts';

export { inPlaceMask, scrubInPlace } from './scrubInPlace.ts';

/** Files the CLI writes that hold text: transcripts, tool results, notes. Images and PDFs are left alone. */
const TEXT = /\.(?:jsonl|json|txt|md|log)$/i;

/** Every text file below `root`, with its size, never following a link. */
function textFiles(root: string, ids?: Map<string, string>): Map<string, number> {
  const out = new Map<string, number>();
  // w5702: the root itself may be a link (a locked Linux worker's `projects` links to `<root>/transcripts`); links below it are skipped.
  const walk = (p: string) => {
    let st: fs.Stats;
    try {
      st = p === root ? fs.statSync(p) : fs.lstatSync(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(p);
      } catch {
        return;
      }
      for (const n of names) walk(path.join(p, n));
    } else if (st.isFile() && TEXT.test(p)) {
      out.set(p, st.size);
      ids?.set(p, fileId(st));
    }
  };
  walk(root);
  return out;
}

/**
 * The same, by the thread pool (w6479): the 2-minute sweep's walk (beast's 2,000 transcript files, lstat and readdir) ran
 * on the daemon's loop. One folder's entries at a time, so the loop only takes each answer.
 */
async function textFilesAsync(root: string): Promise<Map<string, Scanned>> {
  const out = new Map<string, Scanned>();
  const walk = async (p: string): Promise<void> => {
    let st: fs.Stats;
    try {
      st = p === root ? await fs.promises.stat(p) : await fs.promises.lstat(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      let names: string[] = [];
      try {
        names = await fs.promises.readdir(p);
      } catch {
        return;
      }
      for (const n of names) await walk(path.join(p, n));
    } else if (st.isFile() && TEXT.test(p)) {
      out.set(p, { id: fileId(st), size: st.size, mtimeMs: st.mtimeMs });
    }
  };
  await walk(root);
  return out;
}

/** One pass's findings: paths and counts only. */
export interface CliScrubReport {
  kind: 'secret-scrub';
  at: string;
  root: string;
  /** "watch" (new writes), "back-scan" (a value learnt just now, looked for in every file), "sweep" (the periodic check). */
  trigger: 'watch' | 'back-scan' | 'sweep';
  scanned: number;
  files: { file: string; count: number }[];
  total: number;
  errors: { file: string; error: string }[];
}

export interface CliScrubOptions {
  /** The projects folder (server/cliTranscript.ts cliProjectsDir). */
  root: string;
  /** A line for the log: paths and counts. */
  log: (line: string) => void;
  /** Each pass that masked something or failed (the daemon sends it to the portal's clean-up log). */
  report?: (r: CliScrubReport) => void;
  /** How long after a write it scans (the CLI writes a line in several appends). Default 500 ms. */
  debounceMs?: number;
  /** How often it checks every file's size for writes the watcher missed, and for newly learnt values. Default 2 min (a walk of beast's 2,000 transcript files takes about 170 ms, measured). */
  sweepMs?: number;
  /**
   * More folders the CLI writes into, swept but not watched: each agent's temp folder's `claude` folder (its background
   * tasks' output files).
   */
  extraRoots?: () => string[];
  /** w9235: skip periodic sweeps while the machine is paused and idle (keeps any pending back-scan for unpause). */
  paused?: () => boolean;
  /**
   * Run the back-scans (every file, for a value learnt or at start) on a thread of their own (w10825). On the portal's loop
   * they took 10-19 s of each minute for the first 6-8 minutes after a restart. The daemons do too (w9235). Off by default.
   */
  thread?: boolean;
  /**
   * w11779: where to keep which bytes were already searched for which values (server/scrubRecord.ts), and the secret its MACs are
   * made with: a restart, and a value learnt again after it, then read only what was written since. None: every file, each time.
   */
  record?: { file: string; key: string };
}

/** How often the record is written while nothing but new writes were scanned: a restart reads at most that much again. */
const RECORD_EVERY_MS = 30 * 60_000;

/**
 * Keeps a Claude Code projects folder free of known secret values (server/secrets.ts), in place. start() watches it; each
 * write is scanned from where the last scan ended; a value learnt that was not known is looked for in every file once
 * (except values minted just now, which no older file can hold).
 */
export class CliScrubber {
  /** Bytes of each file already scanned with the values of `version`. */
  private read = new Map<string, number>();
  /** w6479: each scanned file's identity (scrubInPlace's id), so a file made again under its name is scanned whole. */
  private ids = new Map<string, string>();
  /** w11779: each file's time of change at its last scan, for the record. */
  private times = new Map<string, number>();
  private record: ScrubRecord | undefined;
  private recordLoaded = false;
  /** A pass over every file has ended, so `read` holds only bytes this process (or the record) vouches for. */
  private complete = false;
  private recordSavedAt = 0;
  private recordStale = false;
  private version = secretValuesVersion();
  private dirty = new Set<string>();
  private watcher: fs.FSWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private sweeper: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  private sweeping: Promise<void> | undefined;
  private again = false;
  private o: CliScrubOptions;
  constructor(o: CliScrubOptions) {
    this.o = o;
    if (o.record) this.record = new ScrubRecord(o.record);
  }

  /**
   * Watch and sweep from now on. The first full pass reads every file with the values known now, so what was written before
   * this process is found too; with `backScanAfter` (w5888, the portal's start) that pass waits for it, and meanwhile what
   * is written from now on is scanned as it comes, from each file's size at start.
   */
  start(o: { backScanAfter?: Promise<unknown> } = {}): this {
    // Claude Code makes it at its first session; made here so the watch holds from the start
    try {
      fs.mkdirSync(this.o.root, { recursive: true });
    } catch {
      // no right to: the sweep looks for it
    }
    const backScan = () => {
      this.version = -1;
      void this.sweep();
    };
    if (o.backScanAfter) {
      // w5888: after a portal restart the full pass (every Claude Code transcript, 52 s of the main thread measured on
      // 2026-11-26) ran beside the resumed coordinators' first turns; the bytes already there were scanned by the process
      // before, so they wait for the resumes, the new bytes do not
      this.version = secretValuesVersion();
      // w6479: with each file's identity, so one made again under its name before its first scan is scanned whole
      for (const [f, size] of this.files(this.ids)) this.read.set(f, size);
      void o.backScanAfter.then(backScan, backScan);
    }
    this.watch();
    this.sweeper = setInterval(() => void this.sweep(), this.o.sweepMs ?? 120_000);
    this.sweeper.unref();
    if (!o.backScanAfter) backScan();
    return this;
  }

  stop() {
    this.watcher?.close();
    this.watcher = undefined;
    if (this.timer) clearTimeout(this.timer);
    if (this.sweeper) clearInterval(this.sweeper);
  }

  /** Every text file below the projects folder and the extra folders, with its size. */
  private files(ids?: Map<string, string>): Map<string, number> {
    const out = textFiles(this.o.root, ids);
    for (const r of this.o.extraRoots?.() ?? []) for (const [f, size] of textFiles(r, ids)) out.set(f, size);
    return out;
  }

  private watch() {
    if (this.watcher) return;
    try {
      this.watcher = fs.watch(this.o.root, { recursive: true, persistent: false }, (_e, name) => {
        if (isDeadWatchName(name)) {
          this.watcher?.close();
          this.watcher = undefined;
          return;
        }
        if (!name) return;
        const f = path.join(this.o.root, String(name));
        if (!TEXT.test(f)) return;
        this.dirty.add(f);
        if (!this.timer) {
          this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.pass('watch');
          }, this.o.debounceMs ?? 500);
          this.timer.unref();
        }
      });
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      // no folder yet (no agent ran here), or no recursive watch: the sweep finds the writes, and watches once it can
      this.watcher = undefined;
    }
  }

  /** The same by the thread pool (w6479), for the sweep and the back-scan, which run while the daemon serves. */
  private async filesAsync(): Promise<Map<string, Scanned>> {
    const out = await textFilesAsync(this.o.root);
    for (const r of this.o.extraRoots?.() ?? []) for (const [f, st] of await textFilesAsync(r)) out.set(f, st);
    return out;
  }

  /**
   * The periodic check: watch again if the watcher was lost, scan what grew or what a new value must be looked for in, and
   * forget the files that are gone. w6479: the forgetting ran at the end of every pass, an existsSync of every file ever
   * read (7 of the 11 stalls of 5-12.9 s on LothDesktop's daemon, 2026-11-27 18:06-18:59 UTC); a deletion the watcher sees
   * is forgotten by its own pass (ENOENT), so only the files the walk no longer lists are looked at here, by the pool.
   */
  async sweep(): Promise<void> {
    if (this.o.paused?.()) return;
    while (this.sweeping || this.running) await (this.sweeping ?? this.running);
    if (this.o.paused?.()) return;
    const run = (async () => {
      this.watch();
      // w6494: a file made again under its name at the same size is a new file too (its identity differs), scanned whole
      const now = await this.filesAsync();
      for (const [f, { size, id }] of now) {
        const was = this.ids.get(f);
        if ((this.read.get(f) ?? -1) !== size || (was !== undefined && id !== was)) this.dirty.add(f);
      }
      for (const f of [...this.read.keys()]) {
        if (now.has(f)) continue;
        try {
          await fs.promises.access(f);
        } catch {
          this.forget(f);
        }
      }
      await this.pass('sweep');
    })();
    this.sweeping = run;
    try {
      await run;
    } finally {
      if (this.sweeping === run) this.sweeping = undefined;
    }
  }

  private forget(f: string) {
    this.read.delete(f);
    this.ids.delete(f);
    this.times.delete(f);
    this.record?.forget(f);
    this.recordStale = true;
  }

  /** Scan what changed (and, after a new value, every file for it); one pass at a time. */
  async pass(trigger: 'watch' | 'sweep'): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.once(trigger);
        } while (this.again);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  private async once(trigger: 'watch' | 'sweep') {
    const all = secretBytesMatcher();
    const now = secretValuesVersion();
    /** The values to look for in the bytes already read too; with `backAll`, every known one. */
    let back: readonly string[] = [];
    let backAll = false;
    const known = knownSecretValues();
    if (now !== this.version) {
      const since = this.version < 0 ? undefined : secretValuesSince(this.version);
      if (!since) backAll = true;
      else back = since.values;
      this.version = now;
    }
    if (backAll) back = known;
    const wide = back.length > 0;
    if (!all) {
      this.dirty.clear();
      return;
    }
    const report: CliScrubReport = { kind: 'secret-scrub', at: new Date().toISOString(), root: this.o.root, trigger: wide ? 'back-scan' : trigger, scanned: 0, files: [], total: 0, errors: [] };
    if (wide && this.record && !this.recordLoaded) {
      this.recordLoaded = true;
      const why = await this.record.load();
      if (why) this.o.log(`secrets: the record of the transcripts already searched ${why}: every one is searched again`);
    }
    const files: Map<string, Scanned | undefined> = wide ? await this.filesAsync() : new Map([...this.dirty].map((f) => [f, undefined]));
    this.dirty.clear();
    const thread = this.o.thread && wide ? new ScrubThread((why) => this.o.log(`secrets: the scan's thread ${why}; the scan goes on without it`)) : undefined;
    const scan = (f: string, m: { re: RegExp; maxLen: number }, from: number) => (thread ? thread.scrub(f, m, from) : scrubInPlace(f, m, from));
    const parts = wide ? this.parts(back, known, backAll) : [];
    // one matcher for each set of parts met: most files need the same one
    const matchers = new Map<string, { re: RegExp; maxLen: number }>();
    const matcherOf = (which: number[]) => {
      if (which.length === parts.length) return all;
      const key = which.join();
      let m = matchers.get(key);
      if (!m) matchers.set(key, (m = secretBytesMatcher(which.flatMap((i) => parts[i].values))!));
      return m;
    };
    for (const [f, st] of files) {
      try {
        const prev = backAll ? 0 : (this.read.get(f) ?? 0);
        let count = 0;
        let r: Awaited<ReturnType<typeof scan>> | undefined;
        if (!wide) {
          r = await scan(f, all, prev);
          count += r.count;
        } else {
          // what each part of the values still needs of this file, the parts that start at the same byte in one read
          const from = new Map<number, number[]>();
          for (const [i, p] of parts.entries()) {
            const at = p.live ? prev : trustedUpTo(f, p.seen?.get(f), st);
            // searched to its end, and untouched since: not even opened
            const whole = p.live ? at === st!.size && this.ids.get(f) === st!.id && this.times.get(f) === st!.mtimeMs : at === st!.size && p.seen?.get(f)?.mtimeMs === st!.mtimeMs;
            if (!whole) from.set(at, [...(from.get(at) ?? []), i]);
          }
          for (const [at, which] of from) {
            const x = await scan(f, matcherOf(which), at);
            count += x.count;
            // not the file the walk saw (made again, or cut, in between): nothing searched before counts
            if (x.id !== st!.id || x.size < st!.size || (r && x.id !== r.id)) {
              r = await scan(f, all, 0);
              count += r.count;
              this.record?.forget(f);
              break;
            }
            // searched for every value only as far as the first of the reads went
            if (!r || x.size < r.size) r = x;
          }
          r ??= { count: 0, ...st! };
        }
        // w6479: shorter than what was read, or not the file read (made again under its name, which is forgotten only at the
        // next sweep now, or never seen gone in an unwatched folder): all of it
        const was = this.ids.get(f);
        if (prev > 0 && (r.size < prev || (was !== undefined && r.id !== was))) {
          r = await scan(f, all, 0);
          count += r.count;
          this.record?.forget(f);
        }
        this.read.set(f, r.size);
        this.ids.set(f, r.id);
        this.times.set(f, r.mtimeMs);
        this.recordStale = true;
        report.scanned++;
        if (count) {
          report.files.push({ file: f, count });
          report.total += count;
        }
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        // w11779: one a value could not be looked for in is read whole the next time, never recorded as searched
        if (code === 'ENOENT' || wide) this.forget(f);
        if (code !== 'ENOENT') report.errors.push({ file: f, error: code ?? (e as Error).name });
      }
    }
    thread?.end();
    if (report.total || report.errors.length) {
      for (const x of report.files) this.o.log(`secrets: ${x.file}: masked ${x.count} secret value(s) in place (${report.trigger})`);
      for (const x of report.errors) this.o.log(`secrets: ${x.file}: not scrubbed (${x.error})`);
      this.o.report?.(report);
    }
    if (backAll) this.complete = true;
    await this.keep(known, wide);
  }

  /** The values to look for, by what was already searched for them: none of it, a group of the record, or `read` (`live`). */
  private parts(back: readonly string[], known: readonly string[], backAll: boolean): { values: string[]; seen?: Map<string, Scanned>; live?: boolean }[] {
    const groups = this.record?.groups ?? [];
    const by = new Map<Map<string, Scanned> | undefined, string[]>();
    for (const v of back) {
      const mac = groups.length ? this.record!.mac(v) : '';
      const seen = groups.find((g) => g.macs.has(mac))?.files;
      by.set(seen, [...(by.get(seen) ?? []), v]);
    }
    const looked = new Set(back);
    const live = backAll ? [] : known.filter((v) => !looked.has(v));
    return [...[...by].map(([seen, values]) => ({ values, seen })), ...(live.length ? [{ values: live, live: true }] : [])];
  }

  /** Write the record after a look back through every file, and now and then for what was written since. */
  private async keep(known: readonly string[], wide: boolean) {
    if (!this.record || !this.complete || !this.recordStale) return;
    if (!wide && Date.now() - this.recordSavedAt < RECORD_EVERY_MS) return;
    this.recordSavedAt = Date.now();
    this.recordStale = false;
    const files = new Map<string, Scanned>();
    for (const [f, size] of this.read) {
      const [id, mtimeMs] = [this.ids.get(f), this.times.get(f)];
      if (id !== undefined && mtimeMs !== undefined) files.set(f, { id, size, mtimeMs });
    }
    this.record.note(known, files);
    try {
      await this.record.save();
    } catch (e) {
      this.recordStale = true;
      this.o.log(`secrets: the record of the transcripts already searched could not be written (${(e as NodeJS.ErrnoException).code ?? (e as Error).name}): a restart searches every one again`);
    }
  }
}
