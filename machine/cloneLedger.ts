import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { JUDGED_BY, localRemotePath, repoStamp } from '../server/cleanup.ts';
import { reason } from './pausedClones.ts';

/**
 * w11194: what the closed workers' clones step (closedCloneRescue.ts) said of each clone, and when each had its turn, kept in a
 * file in the daemon's folder. LothDesktop's daemon started nine times in six hours on 2026-12-24, and each start judged the list
 * from its first clone again, so the last ones were never reached.
 *
 * A verdict kept here only lets a clone be passed over for a while. Nothing is deleted on it: the step judges a clone from the
 * start, and checks it again right before its delete, whatever is in this file.
 */

const VERSION = 1;
/** A verdict on an unchanged clone counts this long: what a network remote holds can change with nothing here to see it by. */
export const VERDICT_MS = 6 * 3600_000;
/** One that rests on an answer GitHub did not give counts this long: it may come, or the origin is not on GitHub at all. */
export const SOON_MS = 3 * 3600_000;

/** The rules a verdict was made by: the text of the files that make it, as they were when the daemon started. */
const RULES = (() => {
  try {
    const h = createHash('sha256').update(JUDGED_BY);
    for (const f of ['./closedCloneRescue.ts', './pausedClones.ts', './cloneLedger.ts', '../server/borrowers.ts']) h.update(fs.readFileSync(new URL(f, import.meta.url)));
    return h.digest('hex').slice(0, 12);
  } catch {
    return `start-${process.pid}-${Date.now()}`;
  }
})();

const stat = async (p: string) => {
  const s = await fs.promises.lstat(p).catch(() => undefined);
  return s ? `${s.size}:${s.mtimeMs}:${s.ctimeMs}` : '-';
};

const MAX_REFS = 5000;
/** Every loose ref of the git folder `g`, its packed ones and its stashes, by size and times; undefined when there are too many, or they cannot be read. */
async function refsOf(g: string): Promise<string | undefined> {
  const out = [await stat(path.join(g, 'HEAD')), await stat(path.join(g, 'packed-refs')), await stat(path.join(g, 'reftable', 'tables.list')), await stat(path.join(g, 'logs', 'refs', 'stash'))];
  const dirs = [path.join(g, 'refs')];
  for (let d; (d = dirs.pop()); ) {
    const names = await fs.promises.readdir(d, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? [] : undefined));
    if (!names || out.length + names.length > MAX_REFS) return undefined;
    for (const n of names) {
      const p = path.join(d, n.name);
      if (n.isDirectory()) dirs.push(p);
      else out.push(`${p} ${await stat(p)}`);
    }
  }
  return out.sort().join('\n');
}

/**
 * What a verdict on the clone at `dir` rests on, in a form that changes when it does: its own refs, stashes, index, config, excludes
 * and top-level entries, and the refs of each remote that is a folder on this computer. Undefined when it cannot be told: no
 * verdict is kept then. It does not see an edit below the clone's top level that touches no git file, what a network remote holds,
 * a remote named by git's `insteadOf` or an included config, nor what a local remote's own remotes hold: those are seen once the
 * verdict is VERDICT_MS old, and by the checks before a delete.
 */
export async function cloneStamp(dir: string): Promise<string | undefined> {
  const own = await repoStamp(dir);
  if (!own) return undefined;
  // A worktree's own git folder, and the one of the repository it belongs to, which has the branches and the config.
  const dot = path.join(dir, '.git');
  const to = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.promises.readFile(dot, 'utf8').catch(() => ''))?.[1];
  const g = to ? path.resolve(dir, to) : dot;
  const up = to && (await fs.promises.readFile(path.join(g, 'commondir'), 'utf8').catch(() => '')).trim();
  const common = up ? path.resolve(g, up) : g;
  const refs = [await refsOf(g), common === g ? '' : await refsOf(common)];
  const names = await fs.promises.readdir(dir).catch(() => undefined);
  if (refs.includes(undefined) || !names) return undefined;
  const parts = [own, ...refs];
  for (const f of ['config', 'index', 'FETCH_HEAD', 'ORIG_HEAD', 'logs/HEAD', 'info/exclude', 'info/attributes', 'objects/info/alternates', 'shallow', 'worktrees']) parts.push(await stat(path.join(g, f)), await stat(path.join(common, f)));
  for (const n of names.sort()) if (n !== '.git') parts.push(`${n} ${await stat(path.join(dir, n))}`);
  const config = await fs.promises.readFile(path.join(common, 'config'), 'utf8').catch(() => undefined);
  if (config === undefined) return undefined;
  for (const m of config.matchAll(/^\s*(?:push)?url\s*=\s*"?([^"\n]+)/gim)) {
    const p = localRemotePath(m[1]!.trim().replace(/\\\\/g, '\\'), dir);
    if (!p) continue; // a network remote
    const at = (await stat(path.join(p, '.git'))) === '-' ? p : path.join(p, '.git');
    const proof = await refsOf(at);
    if (proof === undefined) return undefined;
    parts.push(p, await stat(p), proof);
  }
  return createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 24);
}

/** What another clone's need of this one rests on: its own git folder, config and list of lenders. */
async function needStamp(p: string): Promise<string> {
  const out: string[] = [];
  for (const f of ['.git', '.git/config', 'config', '.git/objects/info/alternates', 'objects/info/alternates']) out.push(await stat(path.join(p, f)));
  return out.join(' ');
}

interface Entry {
  /** When its last turn began. */
  turn: number;
  /** The verdict: what the clone was then and by which rules, when, and what was said. No stamp: it is judged at its next turn. */
  stamp?: string;
  at?: number;
  said?: string;
  /** Another clone the verdict rests on. */
  by?: { dir: string; stamp: string };
  /** Only a folder that could not be looked at keeps it. */
  held?: true;
}

const text = (v: unknown): v is string => typeof v === 'string';
/** An entry as written by `save`, or undefined for anything else. */
function entryOf(v: unknown): Entry | undefined {
  const e = v as Entry | null;
  if (!e || typeof e !== 'object' || !Number.isFinite(e.turn)) return undefined;
  if (e.stamp === undefined) return { turn: e.turn, ...(text(e.said) ? { said: e.said } : {}) };
  if (!text(e.stamp) || !Number.isFinite(e.at) || !text(e.said) || (e.by !== undefined && !(e.by && text(e.by.dir) && text(e.by.stamp)))) return undefined;
  return { turn: e.turn, stamp: e.stamp, at: e.at!, said: e.said, ...(e.by ? { by: { dir: e.by.dir, stamp: e.by.stamp } } : {}), ...(e.held ? { held: true } : {}) };
}

export class CloneLedger {
  private entries?: Map<string, Entry>;
  private readonly file?: string;
  private readonly log: (line: string) => void;
  private readonly rules: string;
  private told = false;

  /** `file`: where it is kept; without one it lives as long as the object. */
  constructor(file?: string, log: (line: string) => void = () => {}, rules = RULES) {
    this.file = file;
    this.log = log;
    this.rules = rules;
  }

  /** A file that is missing, damaged, half written or of another version counts as empty. */
  private all(): Map<string, Entry> {
    if (this.entries) return this.entries;
    const m = (this.entries = new Map<string, Entry>());
    if (!this.file) return m;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: unknown; clones?: unknown } | null;
      if (raw?.version !== VERSION || !raw.clones || typeof raw.clones !== 'object') return m;
      for (const [k, v] of Object.entries(raw.clones)) {
        const e = entryOf(v);
        if (e) m.set(k, e);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`what was kept of the closed workers' clones could not be read, so each is judged again (${reason(e)})`);
    }
    return m;
  }

  /** When the clone last had its turn; undefined when it had none. A time to come (the clock was put back) is none. */
  turn(dir: string, now: number): number | undefined {
    const t = this.all().get(dir)?.turn;
    return t !== undefined && t <= now ? t : undefined;
  }

  /** What was last said of the clone. */
  said(dir: string): string | undefined {
    return this.all().get(dir)?.said;
  }

  /** Whether only a folder that could not be looked at kept the clone: its verdict is over once all can be. */
  held(dir: string): boolean {
    return !!this.all().get(dir)?.held;
  }

  /** Whether the clone was judged lately, by the same rules and in the same mode (`how`), and neither it nor what its verdict rests on changed since. */
  async fresh(dir: string, now: number, how: string): Promise<boolean> {
    const e = this.all().get(dir);
    if (!e?.stamp || e.at! > now || now - e.at! >= VERDICT_MS) return false;
    if (e.by && (await needStamp(e.by.dir)) !== e.by.stamp) return false;
    const is = await cloneStamp(dir);
    return is !== undefined && e.stamp === `${this.rules}:${how}:${is}`;
  }

  /** Its turn begins. Written at once: a daemon that stops in the middle goes on with the next clone. */
  async begin(dir: string, now: number): Promise<void> {
    const said = this.said(dir);
    this.all().set(dir, { turn: now, ...(said !== undefined ? { said } : {}) });
    await this.save();
  }

  /** Keeps what was said of it. `was`: its stamp from before it was judged; none, or one that no longer holds, keeps no verdict. */
  async keep(dir: string, said: string, was: string | undefined, now: number, how: string, { by, held }: { by?: string; held?: boolean } = {}): Promise<void> {
    const turn = this.all().get(dir)?.turn ?? now;
    const needs = by && { dir: by, stamp: await needStamp(by) };
    const same = was !== undefined && (await cloneStamp(dir)) === was;
    this.all().set(dir, { turn, said, ...(same ? { stamp: `${this.rules}:${how}:${was}`, at: now, ...(needs ? { by: needs } : {}), ...(held ? { held: true as const } : {}) } : {}) });
  }

  /** Forgets the clones that are gone. */
  async prune(): Promise<void> {
    for (const dir of [...this.all().keys()]) {
      const code = await fs.promises.lstat(path.join(dir, '.git')).then(() => '', (e: NodeJS.ErrnoException) => e.code);
      if (code === 'ENOENT' || code === 'ENOTDIR') this.all().delete(dir);
    }
  }

  /** Off the event loop (w11778). One pass saves at a time. */
  async save(): Promise<void> {
    if (!this.file) return;
    const tmp = `${this.file}.tmp-${process.pid}`;
    try {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      await fs.promises.writeFile(tmp, JSON.stringify({ version: VERSION, clones: Object.fromEntries(this.all()) }), { flush: true });
      await fs.promises.rename(tmp, this.file);
    } catch (e) {
      try {
        await fs.promises.rm(tmp, { force: true });
      } catch {
        // the next save writes over it
      }
      if (!this.told) this.log(`what was said of the closed workers' clones could not be kept (${reason(e)}); after a restart each is judged again`);
      this.told = true;
    }
  }
}
