import path from 'node:path';
import { hostSoftFreeGB, type Config, type HostGuardConfig } from './config.ts';
import { CleanupRunner, describeCleanupItems, type CleanupRun, type PassOptions, type VolumeStat } from './cleanup.ts';
import { staleOutputSettings } from './staleOutput.ts';
import type { HelperAction, HelperResult } from './privileged.ts';
import { diskCriticalNotice } from '../shared/blockers.ts';
import { DISK_CLEANUP_FLOOR_GB, type DiskLevel, type HostHealth, type Sandbox, type SessionInfo } from '../shared/types.ts';

/**
 * The host guard (docs/self-recovery.md): watches free disk space, the sandbox drive and memory, and acts so
 * that a full disk or a lost Dev Drive heals without anyone at the desk. The decisions are pure functions
 * (tested in hostHealth.test.ts); HostHealthMonitor runs them on a timer against injected effects. Two run it: the
 * portal, over its own data volume and its clean-up (no sandbox drive: it holds no sandboxes, w510), and a machine's
 * daemon, over that machine's sandbox drive (machine/hostGuard.ts; BEAST's Dev Drive, w466).
 */

const GB = 1024 ** 3;
const BUSY = new Set(['running', 'starting', 'waiting_permission']);
const EDITOR_UP = new Set(['running', 'starting', 'blocked']);

/** A volume's guard level, with hysteresis: a level clears only `hysteresisGB` above its threshold. */
export function diskLevel(freeGB: number | undefined, prev: DiskLevel, g: Pick<HostGuardConfig, 'warnFreeGB' | 'criticalFreeGB' | 'hysteresisGB'>): DiskLevel {
  if (freeGB === undefined) return prev;
  if (freeGB < g.criticalFreeGB || (prev === 'critical' && freeGB < g.criticalFreeGB + g.hysteresisGB)) return 'critical';
  if (freeGB < g.warnFreeGB || (prev !== 'ok' && freeGB < g.warnFreeGB + g.hysteresisGB)) return 'warn';
  return 'ok';
}

/**
 * The level of the volume that holds a Dev Drive's VHDX, when the guard knows the file and its maximum (w1070): what matters
 * there is whether the file can still grow to its maximum (a dynamic VHDX that cannot grow takes the drive away, BEAST
 * 2026-09-24), not a fixed number of GB, since the work's own space is the drive's. Warn while the free space is less than the
 * growth left (no new editors or agents); critical when it is also under criticalFreeGB. Hysteresis as diskLevel's.
 */
export function roomLevel(freeGB: number | undefined, growthGB: number, prev: DiskLevel, g: Pick<HostGuardConfig, 'criticalFreeGB' | 'hysteresisGB'>): DiskLevel {
  if (freeGB === undefined) return prev;
  const room = freeGB - growthGB;
  const short = room < 0 || (prev !== 'ok' && room < g.hysteresisGB);
  if (short && (freeGB < g.criticalFreeGB || (prev === 'critical' && freeGB < g.criticalFreeGB + g.hysteresisGB))) return 'critical';
  return short ? 'warn' : 'ok';
}

const diskWords = (d: { path: string; freeBytes?: number; growthBytes?: number }) =>
  `${d.path} ${d.freeBytes === undefined ? '?' : (d.freeBytes / GB).toFixed(0)} GB free${d.growthBytes !== undefined ? ` (the Dev Drive's file can still grow ${(d.growthBytes / GB).toFixed(0)} GB there)` : ''}`;

export const worstLevel = (levels: DiskLevel[]): DiskLevel => (levels.includes('critical') ? 'critical' : levels.includes('warn') ? 'warn' : 'ok');

/** The room a low volume still has for new files: its free space, or less when the Dev Drive's file can grow less than that. */
const roomOf = (d: { freeBytes?: number; growthBytes?: number }) => Math.min(d.freeBytes ?? 0, d.growthBytes ?? Infinity);

/**
 * Why a new editor or a new agent process is refused right now, or undefined. `o.diskCleanup` (w3328): the agent serves a disk
 * clean-up request for this machine, so low disk lets it start while every low volume keeps DISK_CLEANUP_FLOOR_GB; an offline
 * drive still refuses it, and editors never take it.
 */
export function blockReason(
  h: Pick<HostHealth, 'sandboxRoot' | 'level' | 'disks' | 'detail'>,
  kind: 'editor' | 'agent',
  mem: { freeGB: number; minFreeRamGB: number },
  /** `ram: false` (w10901): not the free RAM: the Unity slots check it, where a short start waits its turn instead of being refused. */
  o: { diskCleanup?: boolean; commit?: string; ram?: boolean } = {},
): string | undefined {
  if (h.sandboxRoot !== 'ok') return `the sandbox drive is offline (${h.sandboxRoot}${h.detail ? `: ${h.detail}` : ''}); the app is reattaching it and resumes the work afterwards`;
  if (h.level !== 'ok') {
    const lowDisks = h.disks.filter((d) => d.level !== 'ok');
    if (kind === 'agent' && o.diskCleanup) {
      const short = lowDisks.filter((d) => roomOf(d) < DISK_CLEANUP_FLOOR_GB * GB);
      if (!short.length) return undefined;
      return `disk space is below the clean-up floor (${short.map(diskWords).join(', ')}; a clean-up worker starts down to ${DISK_CLEANUP_FLOOR_GB} GB free); it waits until the machine's own clean-up pass frees space`;
    }
    const low = lowDisks.map(diskWords);
    return `disk space is ${h.level === 'critical' ? 'critically ' : ''}low (${low.join(', ')}); new ${kind === 'editor' ? 'editors' : 'agent processes'} wait until space is freed`;
  }
  if (kind === 'editor' && o.ram !== false && mem.minFreeRamGB > 0 && mem.freeGB < mem.minFreeRamGB) {
    // w6411: Windows' commit charge beside it ("commit 123.0 of 127.8 GB"), when the daemon read it
    return `only ${mem.freeGB.toFixed(1)} GB of RAM is free${o.commit ? ` (${o.commit})` : ''} and an editor needs about ${mem.minFreeRamGB} GB (limits.minFreeRamGB); stop an editor first`;
  }
  return undefined;
}

/** Wait before the n-th remount attempt (1-based): at once, then 2, 5, 10, 30 minutes. */
export function remountDelayMs(attempt: number): number {
  return [0, 0, 2, 5, 10, 30][Math.min(attempt, 5)] * 60_000;
}
export const MAX_REMOUNT_ATTEMPTS = 6;

/** The volume a path lives on ("C:\" or "/"), to watch each volume once. */
export const volumeOf = (p: string) => {
  const P = /^[a-zA-Z]:[\\/]|^\\\\/.test(p) ? path.win32 : path; // Windows paths on any OS (CI runs on Linux)
  return P.parse(P.resolve(p)).root.toUpperCase();
};

export interface HostDeps {
  cfg: Config;
  statfs(p: string): Promise<VolumeStat | undefined>;
  /** A file's size in bytes: the Dev Drive's VHDX, for roomLevel (w1070). */
  fileBytes?(p: string): number | undefined | Promise<number | undefined>;
  exists(p: string): boolean;
  /** `exists` off the event loop, for the regular look (w11816); left out: `exists`. */
  isThere?(p: string): Promise<boolean>;
  mem(): { free: number; total: number };
  sandboxes(): Sandbox[];
  sessions(): SessionInfo[];
  startEditor(id: string): Promise<void>;
  stopEditor(id: string): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  /** A system message to a session (resume, checkpoint request); starts its process if needed, past the gate. */
  tell(sessionId: string, text: string): void;
  /** A message to the orchestrator, and a push notification to the user. */
  report(title: string, body: string): void;
  runHelper(action: HelperAction): Promise<HelperResult>;
  /** The continuous clean-up (server/cleanup.ts): one pass, the biggest consumers, the log, the volumes it frees. */
  cleanup: {
    pass(low: boolean, opts: PassOptions): Promise<CleanupRun>;
    consumers(): Promise<{ path: string; bytes: number }[]>;
    stale?(): Promise<{ path: string; days: number }[]>;
    log(entry: object): void;
    /** The disk the clean-up keys off (home, data); hostDiskPaths are added. */
    diskPaths(): string[];
    /** Temp folders: reported apart, never counted as the disk (CleanupRunnerDeps.tempPaths, w566). */
    tempPaths?(): string[];
    /** When the stale-output rules last had their turn, kept on disk (server/cleanup.ts staleAtFile). */
    staleAt?: { load(): number | undefined; save(at: number): void };
  };
  /** Kill stale automation browsers (server/reaper.ts); one line per reaped tree. */
  reap?(maxAgeHours: number): Promise<string[]>;
  changed(h: HostHealth): void;
  /**
   * The free-space levels of the sandbox drive's own volume, when they are not hostGuard's (w1581): a machine's daemon
   * judges its sandbox volume by its pool's disk_warn_gb / disk_critical_gb (the portal's welcome), so one number per
   * machine gates new sandboxes, editors and agents there. Other volumes keep warnFreeGB / criticalFreeGB.
   * hysteresisGB (w5167): the margin a level lifts at there, the portal's disk gate's (DISK_RESUME_MARGIN_GB), so the gate
   * and this guard agree on when new agents may start again.
   */
  sandboxFloor?(): { warnFreeGB: number; criticalFreeGB: number; hysteresisGB?: number } | undefined;
  /**
   * Whether this guard owns a sandbox drive (cfg.sandboxRoot) to watch and reattach (default yes: a machine's daemon,
   * machine/hostGuard.ts). The portal's own guard says no (w510): it holds no sandboxes, and watches its data volume.
   */
  watchDrive?(): boolean;
  now?(): number;
  log?(line: string): void;
}

interface Recovery {
  since: number;
  editors: string[];
  sessions: string[];
  attempts: number;
  nextTryAt: number;
  waitingForSpace?: boolean;
}

export class HostHealthMonitor {
  private readonly d: HostDeps;
  private health: HostHealth;
  private levels = new Map<string, DiskLevel>();
  private snapshot: { editors: string[]; sessions: string[] } = { editors: [], sessions: [] };
  private recovery?: Recovery;
  private helperBusy = false;
  private lastCleanupAt = 0;
  readonly cleaner: CleanupRunner;
  private criticalSince = 0;
  private lastReapAt = 0;
  private ticking = false;
  /** A look still runs: what it reads of the drive must not be overtaken by a grow that takes it away (w11816). */
  get looking(): boolean {
    return this.ticking;
  }
  /** The drive was missing when this server started (a reboot or a power cut), not lost while it ran. */
  private bootMissing = false;

  constructor(deps: HostDeps) {
    this.d = deps;
    const m = deps.mem();
    // After a reboot the sandbox drive may not be attached yet: nothing may start on it before the guard has seen it.
    const drive = this.watchesDrive() && !deps.exists(deps.cfg.sandboxRoot) ? 'missing' : 'ok';
    this.health = { checkedAt: new Date(0).toISOString(), disks: [], level: 'ok', sandboxRoot: drive, memFreeBytes: m.free, memTotalBytes: m.total };
    this.bootMissing = drive === 'missing';
    this.cleaner = new CleanupRunner({
      settings: () => ({ everyMinutes: this.g().cleanup.everyMinutes, softFreeGB: hostSoftFreeGB(this.g()), staleOutput: staleOutputSettings(this.g().cleanup.staleOutput) }),
      diskPaths: () => [...deps.cleanup.diskPaths(), ...deps.cfg.hostDiskPaths],
      tempPaths: () => deps.cleanup.tempPaths?.() ?? [],
      statfs: (p) => deps.statfs(p),
      pass: (low, opts) => deps.cleanup.pass(low, opts),
      consumers: () => deps.cleanup.consumers(),
      stale: deps.cleanup.stale && (() => deps.cleanup.stale!()),
      log: (e) => deps.cleanup.log(e),
      staleAt: deps.cleanup.staleAt,
      done: (summary, notice) => {
        this.health.lastCleanup = summary;
        if (notice) this.d.report('Clean-up cannot free enough disk space', notice);
      },
      now: deps.now,
    });
  }

  private now() {
    return this.d.now ? this.d.now() : Date.now();
  }

  get status(): HostHealth {
    return this.health;
  }

  /** Why a new editor / agent process must wait, or undefined. */
  blockReason(kind: 'editor' | 'agent', o: { diskCleanup?: boolean; commit?: string; ram?: boolean } = {}): string | undefined {
    // Between two looks, a drive that is gone blocks at once (the next look starts the remount).
    return this.blockedWhen(this.health.sandboxRoot === 'ok' && this.watchesDrive() && !this.d.exists(this.d.cfg.sandboxRoot), kind, o);
  }

  private blockedWhen(gone: boolean, kind: 'editor' | 'agent', o: { diskCleanup?: boolean; commit?: string; ram?: boolean } = {}): string | undefined {
    const h = gone ? { ...this.health, sandboxRoot: 'missing' as const } : this.health;
    return blockReason(h, kind, { freeGB: this.d.mem().free / GB, minFreeRamGB: this.d.cfg.limits.minFreeRamGB }, o);
  }

  private async there(p: string): Promise<boolean> {
    return this.d.isThere ? this.d.isThere(p) : this.d.exists(p);
  }

  /** This guard has a sandbox drive (HostDeps.watchDrive): a machine's daemon's does, the portal's does not (w510). */
  private ownsDrive() {
    return this.d.watchDrive?.() ?? true;
  }

  /** The guard runs (hostGuard.pollSeconds > 0) and owns a drive: only then is a missing drive reattached, so only then does it block. */
  private watchesDrive() {
    return this.d.cfg.hostGuard.pollSeconds > 0 && this.ownsDrive();
  }

  private g() {
    return this.d.cfg.hostGuard;
  }

  /** The levels a volume is judged by: the sandbox drive's own floor on its volume (w1581), hostGuard's elsewhere. */
  private floorOf(p: string) {
    const f = this.ownsDrive() ? this.d.sandboxFloor?.() : undefined;
    return f && volumeOf(p) === volumeOf(this.d.cfg.sandboxRoot) ? { ...this.g(), ...f } : this.g();
  }

  /** One look: measure, decide, act. Never throws; overlapping calls are dropped. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.measure();
      await this.sandboxDrive();
      await this.diskGuard();
      await this.reapBrowsers();
      // The regular pass, and sooner below the soft threshold: before the warn level blocks new work. Not awaited:
      // a pass can walk big folders for minutes, and the guard must keep looking meanwhile.
      if (this.health.sandboxRoot === 'ok') void this.cleaner.tick().catch((e) => this.d.log?.(`clean-up failed: ${(e as Error).message}`));
      const gone = this.health.sandboxRoot === 'ok' && this.watchesDrive() && !(await this.there(this.d.cfg.sandboxRoot));
      this.health.blocked = this.blockedWhen(gone, 'agent');
      this.d.changed(this.health);
    } catch (e) {
      this.d.log?.(`host guard: ${(e as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  private async measure() {
    const cfg = this.d.cfg;
    // The portal holds no sandboxes (w510): its data volume (state, transcripts, attachments) is what fills up there.
    const paths = [...new Map([this.ownsDrive() ? cfg.sandboxRoot : cfg.dataDir, ...cfg.hostDiskPaths].map((p) => [volumeOf(p), p])).values()];
    const disks: HostHealth['disks'] = [];
    const vhdx = this.g().devDriveVhdx;
    const maxGB = this.g().devDriveMaxGB ?? 0;
    const size = vhdx && maxGB > 0 ? await this.d.fileBytes?.(vhdx) : undefined;
    for (const p of paths) {
      const st = (await this.there(p)) ? await this.d.statfs(p) : undefined;
      const hostOfVhdx = size !== undefined && volumeOf(p) === volumeOf(vhdx) && cfg.hostDiskPaths.some((h) => volumeOf(h) === volumeOf(p));
      const growth = hostOfVhdx ? Math.max(0, maxGB * GB - size!) : undefined;
      const prev = this.levels.get(p) ?? 'ok';
      const level = growth !== undefined ? roomLevel(st ? st.free / GB : undefined, growth / GB, prev, this.g()) : diskLevel(st ? st.free / GB : undefined, prev, this.floorOf(p));
      this.levels.set(p, level);
      disks.push({ path: p, freeBytes: st?.free, totalBytes: st?.total, level, ...(growth !== undefined ? { growthBytes: growth } : {}) });
    }
    const m = this.d.mem();
    this.health = {
      ...this.health,
      checkedAt: new Date(this.now()).toISOString(),
      disks,
      level: worstLevel(disks.map((x) => x.level)),
      memFreeBytes: m.free,
      memTotalBytes: m.total,
    };
  }

  /** Free space on the volumes that hold the sandbox drive's VHDX (config hostDiskPaths), in GB. */
  private hostFreeGB(): number | undefined {
    const host = this.health.disks.filter((x) => this.d.cfg.hostDiskPaths.some((p) => volumeOf(p) === volumeOf(x.path)));
    const free = host.map((x) => x.freeBytes).filter((b): b is number => b !== undefined);
    return free.length ? Math.min(...free) / GB : undefined;
  }

  // ------------------------------------------------------------ the sandbox drive

  private async sandboxDrive() {
    if (!this.watchesDrive()) {
      // No drive of its own (the portal), or the guard is off.
      this.recovery = undefined;
      this.health.sandboxRoot = 'ok';
      this.health.detail = undefined;
      return;
    }
    const root = this.d.cfg.sandboxRoot;
    const there = await this.there(root);
    if (there) {
      this.bootMissing = false;
      if (this.recovery) await this.recovered();
      this.health.sandboxRoot = 'ok';
      this.health.detail = undefined;
      // What to bring back if the drive goes: editors up, and agents mid-turn in sandboxes.
      this.snapshot = {
        editors: this.d.sandboxes().filter((s) => EDITOR_UP.has(s.unity.state)).map((s) => s.id),
        sessions: this.d.sessions().filter((s) => s.sandboxId && BUSY.has(s.status)).map((s) => s.id),
      };
      return;
    }
    if (!this.recovery) await this.lost();
    const r = this.recovery!;
    if (this.helperBusy || this.now() < r.nextTryAt || this.health.sandboxRoot === 'failed') return;
    const free = this.hostFreeGB();
    if (free !== undefined && free < this.g().remountMinFreeGB) {
      if (this.now() - this.lastCleanupAt > 10 * 60_000) void this.cleanup('critical');
      if (!r.waitingForSpace) this.d.report('Sandbox drive: waiting for disk space', `The host volume has ${free.toFixed(0)} GB free; reattaching the sandbox drive needs ${this.g().remountMinFreeGB} GB (hostGuard.remountMinFreeGB). Cleaning up what is safe; waiting for more.`);
      r.waitingForSpace = true;
      r.nextTryAt = this.now() + 5 * 60_000;
      this.health.detail = `waiting for ${this.g().remountMinFreeGB} GB free on the host volume (${free.toFixed(0)} GB now)`;
      return;
    }
    r.waitingForSpace = false;
    r.attempts++;
    this.health.sandboxRoot = 'remounting';
    this.health.detail = `attempt ${r.attempts} of ${MAX_REMOUNT_ATTEMPTS}`;
    this.helperBusy = true;
    const res = await this.d.runHelper('mount').finally(() => (this.helperBusy = false));
    if (res.ok && (await this.there(root))) return this.recovered();
    if (r.attempts >= MAX_REMOUNT_ATTEMPTS) {
      this.health.sandboxRoot = 'failed';
      this.health.detail = res.detail;
      this.d.report('Sandbox drive: could not reattach it', `${MAX_REMOUNT_ATTEMPTS} attempts failed (last: ${res.detail}). Restarting this machine's daemon (machine_daemon restart) tries again; a reboot is the last resort.`);
      return;
    }
    r.nextTryAt = this.now() + remountDelayMs(r.attempts + 1);
    this.health.sandboxRoot = 'missing';
    this.health.detail = `attempt ${r.attempts} failed (${res.detail}); next in ${Math.round(remountDelayMs(r.attempts + 1) / 60_000)} min`;
  }

  private async lost() {
    const busyNow = this.d.sessions().filter((s) => s.sandboxId && BUSY.has(s.status)).map((s) => s.id);
    this.recovery = {
      since: this.now(),
      editors: [...this.snapshot.editors],
      sessions: [...new Set([...this.snapshot.sessions, ...busyNow])],
      attempts: 0,
      nextTryAt: this.now(),
    };
    this.health.sandboxRoot = 'missing';
    if (this.bootMissing) {
      this.bootMissing = false;
      this.d.report('Sandbox drive not attached at startup', `${this.d.cfg.sandboxRoot} was not there when the app started (a reboot or a power cut). Nothing starts on it until it is back; reattaching it automatically.`);
      return;
    }
    // Agents in sandboxes cannot work without their folders: stop their turns now; they are resumed later.
    for (const id of busyNow) await this.d.interrupt(id).catch(() => undefined);
    this.d.report(
      'Sandbox drive is gone',
      `${this.d.cfg.sandboxRoot} disappeared. ${this.recovery.editors.length} editor(s) and ${this.recovery.sessions.length} agent(s) were working there; their turns were stopped. Reattaching it automatically, then restarting those editors and resuming those agents.`,
    );
  }

  private async recovered() {
    const r = this.recovery!;
    this.recovery = undefined;
    this.health.sandboxRoot = 'ok';
    this.health.detail = undefined;
    const mins = Math.round((this.now() - r.since) / 60_000);
    this.d.report('Sandbox drive is back', `${this.d.cfg.sandboxRoot} is back after ${mins} min. Restarting ${r.editors.length} editor(s) one at a time, then resuming ${r.sessions.length} agent(s).`);
    const failed: string[] = [];
    for (const id of r.editors) {
      try {
        await this.d.startEditor(id);
      } catch (e) {
        failed.push(`${id}: ${(e as Error).message}`);
      }
    }
    for (const id of r.sessions) {
      try {
        this.d.tell(
          id,
          `The sandbox drive went offline at ${new Date(r.since).toLocaleTimeString()} and was reattached ${mins} min later; your turn was stopped. Your worktree is back. Check git status for half-written edits (a write may have been lost at the moment it vanished), re-pin your Unity instance if you use it (the editor is being restarted; unity action "status" says when it is up), and continue where you left off.`,
        );
      } catch (e) {
        failed.push(`${id}: ${(e as Error).message}`);
      }
    }
    if (failed.length) this.d.report('Sandbox drive: some work did not come back', failed.join('; '));
  }

  // ------------------------------------------------------------ disk space

  private async diskGuard() {
    const lvl = this.health.level;
    const prev = this.criticalSince ? 'critical' : undefined;
    if (lvl !== 'ok' && this.lastReported !== lvl) {
      const lows = this.health.disks.filter((x) => x.level !== 'ok');
      const low = lows.map(diskWords).join(', ');
      // The floor of the volume that is low (w1581: the sandbox volume's is its pool's disk_warn_gb), not always hostGuard's.
      const floor = (k: 'warnFreeGB' | 'criticalFreeGB') => [...new Set(lows.map((x) => this.floorOf(x.path)[k]))].join(' / ');
      this.d.report(
        lvl === 'critical' ? 'Disk space critical' : 'Disk space low',
        `${low}. ${lvl === 'critical' ? `Below ${floor('criticalFreeGB')} GB: agents are asked to checkpoint, idle editors stop, known-safe junk is removed.` : `Below ${floor('warnFreeGB')} GB: no new editors or agent processes until space is freed.`}`,
      );
    }
    if (lvl === 'ok' && this.lastReported && this.lastReported !== 'ok') this.d.report('Disk space is fine again', this.health.disks.map((x) => `${x.path}: ${((x.freeBytes ?? 0) / GB).toFixed(0)} GB free`).join(', '));
    this.lastReported = lvl;
    if (lvl !== 'critical') {
      this.criticalSince = 0;
      return;
    }
    const first = !prev;
    if (first) this.criticalSince = this.now();
    if (this.now() - this.lastCleanupAt > 10 * 60_000) void this.cleanup('critical');
    if (first) {
      const notice = diskCriticalNotice(new Date(this.now()), this.health.disks.filter((x) => x.level === 'critical').map(diskWords).join(', '));
      for (const s of this.d.sessions().filter((x) => x.kind !== 'orchestrator' && !x.machineId && BUSY.has(x.status))) {
        try {
          this.d.tell(s.id, notice);
        } catch {
          // it will see the gate on its next action
        }
      }
    }
    const busySandboxes = new Set(this.d.sessions().filter((s) => s.sandboxId && BUSY.has(s.status)).map((s) => s.sandboxId));
    for (const sb of this.d.sandboxes().filter((s) => s.unity.state === 'running' && !busySandboxes.has(s.id))) {
      await this.d.stopEditor(sb.id).catch(() => undefined);
      this.d.report('Stopped an idle editor (disk critical)', `${sb.id}: no agent was mid-turn there.`);
    }
  }
  private lastReported?: DiskLevel;

  /** A pass now (critical disk, waiting to remount, asked for), at most every 10 minutes unless asked. */
  private async cleanup(trigger: 'critical' | 'asked') {
    this.lastCleanupAt = this.now();
    await this.cleaner.run(trigger).catch((e) => this.d.log?.(`clean-up failed: ${(e as Error).message}`));
    await this.measure();
  }

  /** The orphan headless-browser reaper: at the first look after startup, then every reapEveryMinutes. */
  private async reapBrowsers() {
    const g = this.g();
    if (!this.d.reap || g.reapBrowsersAfterHours <= 0) return;
    if (this.lastReapAt && this.now() - this.lastReapAt < g.reapEveryMinutes * 60_000) return;
    this.lastReapAt = this.now();
    const lines = await this.d.reap(g.reapBrowsersAfterHours).catch((e) => [`reaper failed: ${(e as Error).message}`]);
    if (!lines.length) return;
    for (const l of lines) this.d.log?.(`reaper: ${l}`);
    this.health.lastReap = { at: new Date(this.now()).toISOString(), killed: lines.filter((l) => l.startsWith('killed')).length, lines: lines.slice(0, 10) };
    this.d.report('Reaped leftover headless browsers', lines.join('; '));
  }

  /** host_recovery "cleanup": a pass now, stale output included; `dryRun`: what it would remove, nothing removed (w459). */
  async cleanupNow(opts: { dryRun?: boolean } = {}): Promise<string> {
    if (opts.dryRun) {
      const s = await this.cleaner.run('asked', { dryRun: true });
      return s ? describeCleanupItems(s) : 'A clean-up pass is already running; try again in a few minutes.';
    }
    await this.cleanup('asked');
    const c = this.health.lastCleanup;
    if (!c) return 'Nothing removed (a pass is already running).';
    const low = c.belowSoft ? `\nStill below the soft threshold of ${c.softFreeGB} GB${c.consumers?.length ? `; biggest remaining: ${c.consumers.map((x) => `${x.path} ${(x.bytes / GB).toFixed(1)} GB`).join(', ')}` : ''}.` : '';
    return `${describeCleanupItems(c)}${low}`;
  }
}
