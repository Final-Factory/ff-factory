// Whether a project's move to its own portal is still open for the data guard (w11603). On 2026-12-26 Final Factory's guard
// deleted 1,550 chats with their pictures a day after the split, while its files were still being copied and a rollback was
// still possible. So for dataGuard.movePauseDays after the last step of a move the guard deletes nothing, in both portals.
//
// Read from what the move itself leaves, so the first pass after a start knows without a setting:
//   the main portal   the split's marker (a rollback removes it), the older portal-ledger split's, and the move command's result;
//   the project's     the hub's word of the split, kept on disk (PeerSplit), and the record of the files copied since.
// No step says "the move is over": a rollback stays possible while the backup is there. So the pause ends by time, always. A move
// whose time nobody can say counts from when this portal first saw it, kept in data/data-guard.json with who was told.
import fs from 'node:fs';
import path from 'node:path';
import { COPIED_FILE } from './h4Files.ts';
import { splitTime } from './splitWorkers.ts';
import { W8945_REPORT } from './w8945PortalLedger.ts';

const DAY = 86_400_000;
export const GUARD_STATE = 'data-guard.json';

interface GuardState {
  /** When a move whose time is not known was first seen (ms). */
  unknownSince?: number;
  /** The pause (its last step, ms) the owners were told of. */
  told?: number;
}

export interface MoveHold {
  /** The move's last step (ms). */
  since: number;
  /** When the pause ends (ms). */
  until: number;
}

const readJson = (file: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

/** A file's time; undefined: not there; Infinity: there but unreadable. */
function fileTime(file: string): number | undefined {
  try {
    return fs.statSync(file).mtimeMs;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : Infinity;
  }
}

/** The move command's last split, under way or done. A dry run, a refusal or a rollback opens no pause. */
function commandTime(dataDir: string): number | undefined {
  const file = path.join(dataDir, 'migrate-h4.result.json');
  const r = readJson(file) as { action?: unknown; state?: unknown; ok?: unknown } | undefined;
  if (r?.action !== 'apply') return undefined;
  return r.state === 'running' || r.ok === true ? fileTime(file) : undefined;
}

export class MoveHolds {
  private state: GuardState;
  private readonly file: string;
  private readonly dataDir: string;
  private readonly peerAt?: () => number | undefined;
  private readonly log: (line: string) => void;

  /** `peerAt`: in a project's portal, when the hub was split (PeerSplit.at: Infinity while not known, undefined: never). */
  constructor(dataDir: string, peerAt?: () => number | undefined, log: (line: string) => void = console.warn) {
    this.dataDir = dataDir;
    this.peerAt = peerAt;
    this.log = log;
    this.file = path.join(dataDir, GUARD_STATE);
    const s = readJson(this.file) as GuardState | undefined;
    this.state = {
      ...(typeof s?.unknownSince === 'number' ? { unknownSince: s.unknownSince } : {}),
      ...(typeof s?.told === 'number' ? { told: s.told } : {}),
    };
  }

  /** The pause now, or undefined when no move is open. */
  now(days: number, now = Date.now()): MoveHold | undefined {
    if (days <= 0) return undefined;
    const times = [splitTime(this.dataDir), this.peerAt?.(), fileTime(path.join(this.dataDir, W8945_REPORT)), fileTime(path.join(this.dataDir, COPIED_FILE)), commandTime(this.dataDir)].filter((t) => t !== undefined);
    const known = times.filter((t) => Number.isFinite(t));
    if (known.length < times.length) {
      if (this.state.unknownSince === undefined) this.save({ ...this.state, unknownSince: now });
      known.push(this.state.unknownSince!);
    } else if (this.state.unknownSince !== undefined) this.save({ ...this.state, unknownSince: undefined });
    if (!known.length) return undefined;
    // A file dated ahead of the clock must not stretch the pause.
    const since = Math.min(Math.max(...known), now);
    const until = since + days * DAY;
    return until > now ? { since, until } : undefined;
  }

  /** Whether the owners have yet to be told of this pause: true once per move step, also across restarts. */
  tell(h: MoveHold): boolean {
    if (this.state.told !== undefined && h.since <= this.state.told) return false;
    this.save({ ...this.state, told: h.since });
    return true;
  }

  private save(s: GuardState) {
    this.state = s;
    try {
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(s), { mode: 0o600 });
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch (e) {
      this.log(`data guard: ${this.file} could not be written: ${(e as Error).message}: the owners may be told of the pause again after a restart`);
    }
  }
}
