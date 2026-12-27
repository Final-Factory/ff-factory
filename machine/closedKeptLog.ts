/**
 * w10985: every closed worker's folder a clean-up pass leaves is said in the daemon's log, with why, once for each reason. On
 * m3 one stayed for six days with no line about it, so nobody could tell which check kept it.
 */
import path from 'node:path';

/** How old a folder must be before "its worker is not judged closed" is worth a line: most finish within a day or two. */
export const NOT_CLOSED_AFTER_MS = 3 * 24 * 3_600_000;
/** Lines one pass may write; the rest are counted, and said by the passes after it. */
export const KEPT_LINES = 30;

export interface Kept {
  path: string;
  why: string;
}

/** Reasons said of one worker's folder in its line; the rest are counted. */
const REASONS = 3;
/** Written within the last minutes: normal for a worker that just finished, and over by itself. */
const RECENT = 'changed recently';
/** A worker's folder in a temp folder: `ffa-<id>`, also while its removal is under way or stuck (`ffa-<id>.ffclean-<ms>`, server/renameAway.ts). */
const WORKER_FOLDER = /^(ffa-([\w-]+))(?:\.ffclean-\d+)*$/i;

/** The worker's folder `p` is or lies in, directly in one of the temp folders, under the name it had before a removal renamed it. */
export function workerFolderOf(p: string, temps: string[]): { dir: string; id: string; rest: string } | undefined {
  for (const t of temps) {
    const [first = '', ...rest] = path.relative(t, p).split(path.sep);
    const m = WORKER_FOLDER.exec(first);
    if (m) return { dir: path.join(t, m[1]!), id: m[2]!, rest: rest.join(path.sep) };
  }
  return undefined;
}

/**
 * One entry for each worker's folder: its first reasons with where in it they are, the rest counted. What only changed recently
 * is one short reason, and those folders come last, so a worker that just finished cannot use up the lines of a stuck one.
 */
export function perWorkerFolder(kept: Kept[], temps: string[]): Kept[] {
  const by = new Map<string, { said: string[]; more: number; recent: boolean }>();
  for (const k of kept) {
    const w = workerFolderOf(k.path, temps);
    const dir = w?.dir ?? k.path;
    let g = by.get(dir);
    if (!g) by.set(dir, (g = { said: [], more: 0, recent: false }));
    if (k.why.startsWith(RECENT)) g.recent = true;
    else if (g.said.length < REASONS) g.said.push(w?.rest ? `${w.rest}: ${k.why}` : k.why);
    else g.more++;
  }
  const all = [...by].map(([path, g]) => ({ path, stuck: g.said.length > 0, why: g.said.length ? g.said.join('; ') + (g.more ? `; and ${g.more} more in it` : '') : `something in it ${RECENT}` }));
  return [...all.filter((x) => x.stuck), ...all.filter((x) => !x.stuck)].map(({ path, why }) => ({ path, why }));
}

/** A reason without its numbers: "process 41 names it" is the same line as "process 97 names it", and an age grows each pass. */
const sameWhy = (why: string) => why.replace(/\d+/g, '#');
/** Folders remembered of one list that is told in parts; the oldest go first. */
const REMEMBERED = 2000;

export class ClosedKeptLog {
  private readonly said = new Map<string, Set<string>>();
  private readonly log: (line: string) => void;

  constructor(log: (line: string) => void) {
    this.log = log;
  }

  /**
   * `kind` parts the lists of one pass (planned, failed, not closed), so one never clears what another said. `whole`: this is all
   * of the list, so a folder no longer on it is forgotten; false for the failures, which come one removal step at a time.
   */
  note(kind: string, kept: Kept[], what: string, whole = true): void {
    const now = new Set(kept.map((k) => `${kind}\n${k.path}`));
    let lines = 0;
    let more = 0;
    for (const k of kept) {
      const key = `${kind}\n${k.path}`;
      const why = sameWhy(k.why);
      if (this.said.get(key)?.has(why)) continue;
      if (lines >= KEPT_LINES) {
        more++;
        continue;
      }
      lines++;
      const whys = this.said.get(key) ?? new Set<string>();
      this.said.set(key, whys.add(why));
      this.log(`clean-up: ${what} ${k.path} stays: ${k.why} (w10985)`);
    }
    if (more) this.log(`clean-up: ${what}: ${more} more stay, said by the next passes (w10985)`);
    const mine = [...this.said.keys()].filter((key) => key.startsWith(`${kind}\n`));
    const drop = whole ? mine.filter((key) => !now.has(key)) : mine.slice(0, Math.max(0, mine.length - REMEMBERED));
    for (const key of drop) this.said.delete(key);
  }
}

/** What the daemon knows of one session with a temp folder. */
export interface SessionFacts {
  /** An open request owns it, or its agent runs under this daemon: it is in use, no line. */
  used: boolean;
  /** Its agent host's folder: how it looks (machine/agentHost.ts hostLook) and the pid it names. */
  host?: { look: 'starting' | 'alive' | 'stale' | 'gone'; pid?: number };
  resumable: boolean;
  /** Why it stays, when the portal does not know its worker (w11545, server/knownWorker.ts). */
  unknown?: string;
}

/** Why a stopped worker's folder is not judged a closed worker's, or undefined when it is used or is judged. */
export function notClosedWhy(f: SessionFacts): string | undefined {
  if (f.used) return undefined;
  if (f.unknown) return f.unknown;
  if (f.host && f.host.look !== 'gone') return `its worker is not judged closed: its agent host folder looks ${f.host.look}${f.host.pid ? ` (process ${f.host.pid} runs)` : ''}`;
  if (f.resumable) return 'its worker is not judged closed: the portal lists it as one that may come back, on no open request';
  return undefined;
}
