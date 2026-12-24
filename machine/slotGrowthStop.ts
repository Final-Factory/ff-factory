/**
 * w10337: a build that fills the disk from one ffu slot is ended. m3, 2026-12-24: slot1's cargo target grew from 15.6 to 34.6 GB
 * in 12 minutes, and the drive went from 45 to 3 GB free. The stale-unit sweep (server/installLeftovers.ts) could not help: it waits for a moment
 * when nothing runs in the slot, and one command of the worker built, tested and built again for ten minutes. The takes'
 * admission (machine/ffuSlotAdmission.ts) had counted 14 GB for it. Nothing is ever removed under a running build (lothsahn, w9544),
 * so the growth itself has to stop: while the drive is under its critical line, the cargo that compiles into the largest slot
 * target over the cap is ended, one per GROWTH_STOP_EVERY_MS. Its finished units stay, and cargo goes on from them.
 *
 * Only while cargo compiles: a test run or a program started from the slot writes little and is left alone. Nothing is deleted
 * here: the slot is handed to the busy-slot re-check (machine/ffuBusyRetry.ts), which sweeps its stale units by its own checks
 * once nothing runs in it. The worker reads the [disk critical] notice (shared/blockers.ts) at its next tool round.
 * daemon.json `slotGrowthStopMode`: "warn" (the default) says what it would end; "on" ends it; "off": not looked at.
 */
import path from 'node:path';

export type SlotGrowthStopMode = 'off' | 'warn' | 'on';
export const slotGrowthStopMode = (v: unknown): SlotGrowthStopMode => (v === 'off' || v === 'on' ? v : 'warn');
export function slotGrowthStopLine(v: unknown): string {
  const mode = slotGrowthStopMode(v);
  const said = v === undefined ? ' (the default)' : v === mode ? ' (daemon.json slotGrowthStopMode)' : ` (daemon.json slotGrowthStopMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `a build that takes the disk under its critical line from an ffu slot over the cap: ${mode}${said} (w10337)`;
}

/** Between two ends: the free space must show what the first one did. */
export const GROWTH_STOP_EVERY_MS = 60_000;
/** Between two tries of the busy-slot re-check: a worker's gap between two commands lasts seconds. */
export const GAP_TRY_EVERY_MS = 30_000;

/** A slot over the cap is tried this long after its last build was seen; then the passes have it. */
export const GAP_WATCH_MS = 15 * 60_000;

export interface Proc {
  pid: number;
  ppid: number;
  cmd: string;
}

const norm = (s: string) => s.replace(/\\/g, '/').toLowerCase();
/** The program a command line runs, by its file name without .exe ("C:/a b/cargo.exe" build -> cargo). */
export function programOf(cmd: string): string {
  const c = cmd.trim();
  const quoted = /^"([^"]+)"/.exec(c)?.[1];
  // Unquoted: up to .exe when there is one (a Windows path may hold spaces), else the first word.
  const exe = quoted ?? /^(.+?\.exe)(?=\s|$)/i.exec(c)?.[1] ?? c.split(/\s/)[0]!;
  return norm(exe).split('/').pop()!.replace(/\.exe$/, '');
}

const COMPILERS = new Set(['rustc', 'rustdoc', 'clippy-driver', 'sccache']);

/**
 * The cargo processes compiling into slot targets now, by slot id: a compiler (or sccache's client before it) with an
 * `--out-dir` inside `<slots>/<id>/target`, and the nearest cargo above it. The rustc that sccache's server starts has no cargo
 * above it and names none; its client does. A cargo that only runs tests has no compiler under it.
 */
export function compilingCargos(procs: Proc[], slotsDir: string): Map<string, number[]> {
  const base = `${norm(path.resolve(slotsDir)).replace(/\/+$/, '')}/`;
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const out = new Map<string, number[]>();
  for (const p of procs) {
    if (!COMPILERS.has(programOf(p.cmd))) continue;
    const dir = /--out-dir[= ]"?(.+)/i.exec(norm(p.cmd))?.[1];
    if (!dir?.startsWith(base)) continue;
    const id = /^(slot\d+)\/target\//.exec(dir.slice(base.length))?.[1];
    if (!id) continue;
    const seen = new Set<number>();
    for (let up = byPid.get(p.ppid); up && !seen.has(up.pid); up = byPid.get(up.ppid)) {
      seen.add(up.pid);
      if (programOf(up.cmd) !== 'cargo') continue;
      const list = out.get(id) ?? [];
      if (!list.includes(up.pid)) list.push(up.pid);
      out.set(id, list);
      break;
    }
  }
  return out;
}

export interface SlotGrowthStopDeps {
  mode: () => SlotGrowthStopMode;
  /** The sandbox drive's free bytes, read now. */
  free: () => Promise<number | undefined>;
  criticalBytes: () => number;
  /** Under this the busy-slot re-check is tried again and again (the FFU floor). */
  floorBytes: () => number;
  /** `<install folder>/ffu-sandboxes`. */
  slotsDir: () => string | undefined;
  /** A slot target may hold this much. 0: no cap, so nothing is over it. */
  capBytes: () => number;
  /** A process list read now. */
  procs: () => Promise<Proc[] | undefined>;
  targetBytes: (target: string) => Promise<number>;
  /** Asks this one process to end, then forces it; whether it is gone. */
  end: (pid: number) => Promise<boolean>;
  /** Hands slots to the busy-slot re-check and tries it once. */
  sweep: (slots: string[]) => Promise<unknown>;
  log: (line: string) => void;
  record: (entry: Record<string, unknown>) => void;
  now?: () => number;
}

export class SlotGrowthStop {
  private ticking = false;
  private lastEnd = -Infinity;
  private lastTry = -Infinity;
  /** The slots seen over the cap with a build while the drive was under the floor, and when last: swept at the first gap. */
  private watch = new Map<string, number>();
  private d: SlotGrowthStopDeps;
  constructor(d: SlotGrowthStopDeps) {
    this.d = d;
  }

  /** Called every 15 s. Answers the slot whose build it ended (or would end), undefined when there was none. */
  async tick(): Promise<string | undefined> {
    const mode = this.d.mode();
    const slots = this.d.slotsDir();
    const cap = this.d.capBytes();
    if (mode === 'off' || !slots || cap <= 0 || this.ticking) return undefined;
    this.ticking = true;
    try {
      const now = this.d.now?.() ?? Date.now();
      const free = await this.d.free();
      const critical = free !== undefined && free < this.d.criticalBytes();
      if (free === undefined || (!critical && free >= this.d.floorBytes())) {
        this.watch.clear();
        return undefined;
      }
      const tryDue = now - this.lastTry >= GAP_TRY_EVERY_MS;
      const endDue = critical && now - this.lastEnd >= GROWTH_STOP_EVERY_MS;
      if (!tryDue && !endDue) return undefined;
      const building = compilingCargos((await this.d.procs()) ?? [], slots);
      const over: { id: string; bytes: number }[] = [];
      for (const id of building.keys()) {
        const bytes = await this.d.targetBytes(path.join(slots, id, 'target'));
        if (bytes > cap) over.push({ id, bytes });
      }
      over.sort((a, b) => b.bytes - a.bytes);
      for (const o of over) this.watch.set(o.id, now);
      const top = endDue ? over[0] : undefined;
      if (top) {
        this.lastEnd = now;
        const gb = (n: number) => (n / 1024 ** 3).toFixed(1);
        const why = `the disk is critically low (${gb(free)} GB free) and ffu ${top.id}'s cargo target holds ${gb(top.bytes)} GB, over the ${gb(cap)} GB cap`;
        // The pids of a list read again: the walk above takes seconds, and a pid may be another program's by now.
        const pids = compilingCargos((await this.d.procs()) ?? [], slots).get(top.id) ?? [];
        if (!pids.length) return undefined;
        const ended: number[] = [];
        if (mode === 'on') for (const pid of pids) if (await this.d.end(pid)) ended.push(pid);
        this.d.log(`slot growth (w10337${mode === 'on' ? '' : ', warn-only'}): ${mode === 'on' ? `ended ${ended.length} of ${pids.length}` : `would end ${pids.length}`} cargo build(s) (pid ${pids.join(', ')}): ${why}`);
        this.d.record({ at: new Date(now).toISOString(), trigger: 'slot-growth-stop', slotGrowthStop: mode, slot: top.id, targetBytes: top.bytes, freeBytes: free, pids, ended, removed: 0, freedBytes: 0 });
      }
      if (tryDue && this.watch.size) {
        this.lastTry = now;
        for (const [id, seen] of this.watch) if (now - seen > GAP_WATCH_MS || (await this.d.targetBytes(path.join(slots, id, 'target'))) <= cap) this.watch.delete(id);
        if (this.watch.size) await this.d.sweep([...this.watch.keys()].sort());
      }
      return top?.id;
    } finally {
      this.ticking = false;
    }
  }
}
