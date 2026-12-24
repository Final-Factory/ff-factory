/**
 * w10985: every closed worker's folder a clean-up pass leaves is said in the daemon's log, with why, once for each reason. On
 * m3 one stayed for six days with no line about it, so nobody could tell which check kept it.
 */

/** How old a folder must be before "its worker is not judged closed" is worth a line: most finish within a day or two. */
export const NOT_CLOSED_AFTER_MS = 3 * 24 * 3_600_000;
/** Lines one pass may write; the rest are counted, and said by the passes after it. */
export const KEPT_LINES = 30;

export interface Kept {
  path: string;
  why: string;
}

/** A reason without its numbers: "process 41 names it" is the same line as "process 97 names it", and an age grows each pass. */
const sameWhy = (why: string) => why.replace(/\d+/g, '#');

export class ClosedKeptLog {
  private readonly said = new Map<string, string>();
  private readonly log: (line: string) => void;

  constructor(log: (line: string) => void) {
    this.log = log;
  }

  /** `kind` parts the lists of one pass (planned, failed, not closed), so one never clears what another said. */
  note(kind: string, kept: Kept[], what: string): void {
    const now = new Set(kept.map((k) => `${kind}\n${k.path}`));
    let lines = 0;
    let more = 0;
    for (const k of kept) {
      const key = `${kind}\n${k.path}`;
      const why = sameWhy(k.why);
      if (this.said.get(key) === why) continue;
      if (lines >= KEPT_LINES) {
        more++;
        continue;
      }
      lines++;
      this.said.set(key, why);
      this.log(`clean-up: ${what} ${k.path} stays: ${k.why} (w10985)`);
    }
    if (more) this.log(`clean-up: ${what}: ${more} more stay, said by the next passes (w10985)`);
    for (const key of [...this.said.keys()]) if (key.startsWith(`${kind}\n`) && !now.has(key)) this.said.delete(key);
  }
}

/** What the daemon knows of one session with a temp folder. */
export interface SessionFacts {
  /** An open request owns it, or its agent runs under this daemon: it is in use, no line. */
  used: boolean;
  /** Its agent host's folder: how it looks (machine/agentHost.ts hostLook) and the pid it names. */
  host?: { look: 'starting' | 'alive' | 'stale' | 'gone'; pid?: number };
  resumable: boolean;
}

/** Why a stopped worker's folder is not judged a closed worker's, or undefined when it is used or is judged. */
export function notClosedWhy(f: SessionFacts): string | undefined {
  if (f.used) return undefined;
  if (f.host && f.host.look !== 'gone') return `its worker is not judged closed: its agent host folder looks ${f.host.look}${f.host.pid ? ` (process ${f.host.pid} runs)` : ''}`;
  if (f.resumable) return 'its worker is not judged closed: the portal lists it as one that may come back, on no open request';
  return undefined;
}
