/**
 * w11592: whether a Windows worker may make things right in `<root>\ffu-sandboxes`, beside the ffu slots (daemon.json
 * `ffuSlotsLock`; docs/worker-fence.md "The ffu slots' folder"). The label and its check at Low are sandboxRootLock.ts's.
 *
 * It has its own setting because it rests on another one: only under `ffuSlotLease` does the daemon make, rename and record
 * the slots. With the lease off a worker's own `ffu-slot` does that at Low, so "on" then acts as "warn".
 */
import fs from 'node:fs';
import path from 'node:path';
import { startCheck } from '../server/startChecks.ts';
import { OneLook, type OwnRunsRead } from './auditLooks.ts';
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
  /** The reading, off the event loop (tests give their own). */
  reads?: { names(dir: string): Promise<string[] | 'gone' | 'failed'>; ownRuns(file: string, logAt: number | undefined, since: number): Promise<OwnRunsRead> };
}

const threadReads: NonNullable<SlotsAuditDeps['reads']> = {
  names: (dir) => startCheck('audit', 'auditNames', dir),
  ownRuns: (file, logAt, since) => startCheck('audit', 'readOwnRuns', file, logAt, since),
};

const watchNames = (dir: string, seen: (name: string) => void, failed: () => void): { close(): void } => {
  const w = fs.watch(dir, { persistent: false }, (event, name) => {
    if (event === 'rename' && name) seen(name.toString());
  });
  w.on('error', failed);
  return w;
};

const shown = (n: string): string => JSON.stringify(n.slice(0, 80));
/** The first look counts the runs this far back: those made while this daemon was away are the ones to see. */
export const OWN_RUNS_BACK_MS = 48 * 3_600_000;

/**
 * What "on" would refuse in the slots' folder: names no daemon makes, and runs of ffu-slot in a worker's own process (their
 * names look like the daemon's; OWN_RUNS_LOG counts them). The daemon's own lock changes the folder's time all day, so unlike
 * the sandboxes root's audit a watch, not that time, shows a name made and gone between two looks. Deletes nothing.
 * A check thread reads (w11816), one look at a time: a timer that fires while one waits for the disk starts nothing.
 */
export class FfuSlotsAudit {
  private had?: Set<string>;
  private readonly fresh = new Set<string>();
  private watcher?: { close(): void };
  private closed = false;
  private logAt?: number;
  private own = 0;
  private away = 0;
  private looks = 0;
  private failed = 0;
  private started = 0;
  private sent = 0;
  /** Names the watch told while a look waits for the disk: judged after it, as when a look was one step. */
  private held?: Set<string>;
  private readonly one = new OneLook((w) => this.d.log(`ffu slots audit (w11592, ${this.d.mode()}): ${w}`));
  private readonly d: SlotsAuditDeps;
  constructor(d: SlotsAuditDeps) {
    this.d = d;
  }

  async look(): Promise<void> {
    if (!this.one.begin((this.d.now ?? Date.now)())) return;
    const held = (this.held = new Set<string>());
    try {
      await this.lookOnce();
    } finally {
      this.one.end();
      this.held = undefined;
      for (const n of held) this.seen(n);
    }
  }

  private async lookOnce(): Promise<void> {
    const reads = this.d.reads ?? threadReads;
    const dir = slotsBase(this.d.root);
    const now = (this.d.now ?? Date.now)();
    const read = await reads.names(dir).catch(() => 'lost' as const);
    if (read === 'gone') return;
    if (typeof read === 'string') this.failed++;
    if (read === 'lost' && !this.had) return void this.looks++; // never the first look: what stands would be told as new
    // The thread ended before it read: what stood stands, so the next look tells none of it as new.
    const names = read === 'lost' ? [...(this.had ?? [])] : read === 'failed' ? [] : read;
    this.looks++;
    const strays = names.filter((n) => !knownSlotsName(n));
    // At once, before the runs are waited for: a name made again meanwhile is held against this look, not the last one.
    const first = !this.had;
    if (!first) for (const n of strays) if (!this.had!.has(n)) this.fresh.add(n);
    this.had = new Set(strays);
    this.watchFor(dir);
    const runs = await reads.ownRuns(path.join(dir, OWN_RUNS_LOG), this.logAt, now - OWN_RUNS_BACK_MS).catch((): OwnRunsRead => ({ logAt: this.logAt, own: 0, away: 0, failed: true }));
    this.logAt = runs.logAt;
    this.own += runs.own;
    this.away += runs.away;
    if (runs.failed) this.failed++;
    if (first) {
      this.started = now;
      this.say(now, `first look at ${dir}: ${strays.length} name(s) there that no daemon makes${strays.length ? ` (${strays.slice(0, 8).map(shown).join(', ')})` : ''}, ${this.runs()} in the last 48 h`);
      this.own = this.away = 0;
      return;
    }
    const news = this.fresh.size + this.own + this.away + this.failed;
    if (now - this.sent < (news ? ROOT_AUDIT_SEND_MS : ROOT_AUDIT_QUIET_MS)) return;
    const list = [...this.fresh];
    this.say(now, `${this.looks} looks since ${new Date(this.started).toISOString()}: ${list.length} new name(s) no daemon makes${list.length ? ` (${list.slice(0, 8).map(shown).join(', ')}${list.length > 8 ? `, ${list.length - 8} more` : ''})` : ''}, ${this.runs()}, ${this.failed} looks failed${this.one.passedOver()}`);
    this.fresh.clear();
    this.own = this.away = this.failed = this.looks = 0;
    this.started = now;
  }

  private runs(): string {
    return `${this.own} ffu-slot run(s) that never asked the daemon, ${this.away} while it was away`;
  }

  close(): void {
    this.closed = true;
    this.watcher?.close();
    this.watcher = undefined;
  }

  private seen(n: string): void {
    if (knownSlotsName(n)) return;
    const to = this.held ?? this.fresh;
    // A name of the last look is one that goes, not a new one.
    if (to.size < 1000 && !this.had?.has(n)) to.add(n);
  }

  private watchFor(dir: string): void {
    if (this.closed || this.watcher) return;
    try {
      this.watcher = (this.d.watch ?? watchNames)(
        dir,
        (n) => this.seen(n),
        () => {
          this.failed++;
          this.watcher?.close();
          this.watcher = undefined;
        },
      );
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
