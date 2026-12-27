/**
 * w11592: whether a Windows worker may make things right in `<root>\ffu-sandboxes`, beside the ffu slots (daemon.json
 * `ffuSlotsLock`; docs/worker-fence.md "The ffu slots' folder"). The label and its check at Low are sandboxRootLock.ts's.
 *
 * It has its own setting because it rests on another one: only under `ffuSlotLease` does the daemon make, rename and record
 * the slots. With the lease off a worker's own `ffu-slot` does that at Low, so "on" then acts as "warn".
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeFresh } from '../server/fsLink.ts';
import { BUILD_GATE_CHILD, ensureBuildGateFiles } from './buildGate.ts';
import { FFU_SLOT_RPC_OWNED, OWN_RUNS_LOG, SLOTS_PROBE, slotsBase } from './ffuSlots.ts';
import { SET_ASIDE_DIR } from './ffuSlotPlaces.ts';
import { DAEMON_NAME, PROBE_NAME, ROOT_AUDIT_QUIET_MS, ROOT_AUDIT_SEND_MS, applySandboxRootLock, sandboxRootMode, type RootLockDeps, type SandboxRootMode } from './sandboxRootLock.ts';

/** `ffuSlotsLock` as it can run here, and why it is less than what was set. */
export function ffuSlotsLockMode(set: unknown, o: { lease: boolean; fencesAll: boolean }): { mode: SandboxRootMode; why?: string } {
  const mode = sandboxRootMode(set);
  if (mode !== 'on') return { mode };
  if (!o.lease) return { mode: 'warn', why: "ffuSlotLease is off, so a worker's own ffu-slot makes the slots" };
  if (o.fencesAll) return { mode: 'warn', why: "this project's own git makes its folders at Low" };
  return { mode };
}

/** Brings the label of `<root>\ffu-sandboxes` in line with the mode; under "on" the build gate's folder, which workers' builds make, is made first. */
export const applyFfuSlotsLock = (d: Omit<RootLockDeps, 'sandboxRoot' | 'name' | 'places' | 'make'> & { root: string }): Promise<boolean> => {
  const base = slotsBase(d.root);
  return applySandboxRootLock({ ...d, sandboxRoot: base, name: 'ffu slots lock', places: [base], make: () => void ensureBuildGateFiles(d.root, []) });
};

const KNOWN = new Set<string>([...FFU_SLOT_RPC_OWNED, 'runs.json', SET_ASIDE_DIR, BUILD_GATE_CHILD, OWN_RUNS_LOG].map((n) => n.toLowerCase()));
/** A name the daemon, or the build gate it makes first, answers for in the slots' folder. */
export function knownSlotsName(name: string): boolean {
  const n = name.toLowerCase();
  return KNOWN.has(n) || /^slot\d+$/.test(n) || /^(runs\.json|slots\.json|own-runs\.log)\.([0-9a-f]+\.)?tmp$/.test(n) || n.startsWith(SLOTS_PROBE) || n.startsWith(PROBE_NAME) || DAEMON_NAME.test(n);
}

export interface SlotsAuditDeps {
  mode: () => string;
  lease: () => boolean;
  root: string;
  log: (line: string) => void;
  /** One line for the portal's clean-up log (portal_logs source cleanup). */
  send: (text: string) => void;
  now?: () => number;
  watch?: (dir: string, seen: (name: string) => void, failed: () => void) => { close(): void };
}

const watchNames = (dir: string, seen: (name: string) => void, failed: () => void): { close(): void } => {
  const w = fs.watch(dir, { persistent: false }, (event, name) => {
    if (event === 'rename' && name) seen(name.toString());
  });
  w.on('error', failed);
  return w;
};

const shown = (n: string): string => JSON.stringify(n.slice(0, 80));
/** At most this many bytes of the own-runs log are read at a look: a worker can write it. */
const OWN_RUNS_READ = 256 * 1024;
/** The first look counts the runs this far back: those made while this daemon was away are the ones to see. */
export const OWN_RUNS_BACK_MS = 48 * 3_600_000;

/**
 * What "on" would refuse in the slots' folder: names no daemon makes, and runs of ffu-slot in a worker's own process (their
 * names look like the daemon's; OWN_RUNS_LOG counts them). The daemon's own lock changes the folder's time all day, so unlike
 * the sandboxes root's audit a watch, not that time, shows a name made and gone between two looks. Deletes nothing.
 */
export class FfuSlotsAudit {
  private had?: Set<string>;
  private readonly fresh = new Set<string>();
  private watcher?: { close(): void };
  private logAt?: number;
  private own = 0;
  private away = 0;
  private looks = 0;
  private failed = 0;
  private started = 0;
  private sent = 0;
  private readonly d: SlotsAuditDeps;
  constructor(d: SlotsAuditDeps) {
    this.d = d;
  }

  look(): void {
    const dir = slotsBase(this.d.root);
    const now = (this.d.now ?? Date.now)();
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      names = [];
      this.failed++;
    }
    this.looks++;
    const strays = names.filter((n) => !knownSlotsName(n));
    this.watchFor(dir);
    this.readOwnRuns(path.join(dir, OWN_RUNS_LOG), now);
    if (!this.had) {
      this.had = new Set(strays);
      this.started = now;
      this.say(now, `first look at ${dir}: ${strays.length} name(s) there that no daemon makes${strays.length ? ` (${strays.slice(0, 8).map(shown).join(', ')})` : ''}, ${this.runs()} in the last 48 h`);
      this.own = this.away = 0;
      return;
    }
    for (const n of strays) if (!this.had.has(n)) this.fresh.add(n);
    this.had = new Set(strays);
    const news = this.fresh.size + this.own + this.away + this.failed;
    if (now - this.sent < (news ? ROOT_AUDIT_SEND_MS : ROOT_AUDIT_QUIET_MS)) return;
    const list = [...this.fresh];
    this.say(now, `${this.looks} looks since ${new Date(this.started).toISOString()}: ${list.length} new name(s) no daemon makes${list.length ? ` (${list.slice(0, 8).map(shown).join(', ')}${list.length > 8 ? `, ${list.length - 8} more` : ''})` : ''}, ${this.runs()}, ${this.failed} looks failed`);
    this.fresh.clear();
    this.own = this.away = this.failed = this.looks = 0;
    this.started = now;
  }

  private runs(): string {
    return `${this.own} ffu-slot run(s) that never asked the daemon, ${this.away} while it was away`;
  }

  close(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  private watchFor(dir: string): void {
    if (this.watcher) return;
    try {
      this.watcher = (this.d.watch ?? watchNames)(
        dir,
        // A name of the last look is one that goes, not a new one.
        (n) => void (this.fresh.size < 1000 && !knownSlotsName(n) && !this.had?.has(n) && this.fresh.add(n)),
        () => {
          this.failed++;
          this.close();
        },
      );
    } catch {
      this.failed++;
    }
  }

  /** Counts the lines added since the last look; makes the file, new, when it is not there. Never writes one that is. */
  private readOwnRuns(file: string, now: number): void {
    try {
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st) {
        writeFresh(file, '');
        this.logAt = 0;
        return;
      }
      if (!st.isFile()) throw new Error('not a file');
      const back = this.logAt === undefined ? now - OWN_RUNS_BACK_MS : -Infinity;
      const from = Math.max(this.logAt === undefined || this.logAt > st.size ? 0 : this.logAt, st.size - OWN_RUNS_READ);
      this.logAt = st.size;
      if (st.size === from) return;
      const buf = Buffer.alloc(st.size - from);
      const fd = fs.openSync(file, 'r');
      try {
        const n = fs.readSync(fd, buf, 0, buf.length, from);
        for (const l of buf.toString('latin1', 0, n).split('\n')) {
          const m = /^(\S+) \w+ \S+ (away|direct)$/.exec(l);
          if (!m || !(Date.parse(m[1]!) >= back)) continue;
          if (m[2] === 'away') this.away++;
          else this.own++;
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      this.failed++;
    }
  }

  private say(now: number, what: string): void {
    this.sent = now;
    const text = `ffu slots audit (w11592, ${this.d.mode()}, lease ${this.d.lease() ? 'on' : 'off'}): ${what}`;
    this.d.log(text);
    this.d.send(text);
  }
}
