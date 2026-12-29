/**
 * w10337: a build that fills the disk from one ffu slot is ended. m3, 2026-12-24: slot1's cargo target grew from 15.6 to 34.6 GB
 * in 12 minutes, and the drive went from 45 to 3 GB free. The stale-unit sweep (server/installLeftovers.ts) could not help: it waits for a moment
 * when nothing runs in the slot, and one command of the worker built, tested and built again for ten minutes. The takes'
 * admission (machine/ffuSlotAdmission.ts) had counted 14 GB for it. Nothing is ever removed under a running build (lothsahn, w9544),
 * so the growth itself has to stop: while the drive is under its critical line, the cargo that compiles into the largest slot
 * target over the cap is ended, one per GROWTH_STOP_EVERY_MS. Its finished units stay, and cargo goes on from them.
 *
 * Only a worker's cargo while it compiles: the process carries a worker's session, it is no younger than its compiler, and it is
 * the same process (start time) at each signal. A person's cargo, a test run or a program started from the slot is left alone.
 * Nothing is deleted here: in "on" the slot is also handed to the busy-slot re-check (machine/ffuBusyRetry.ts), which sweeps its
 * stale units by its own checks once nothing runs in it. The worker reads the [disk critical] notice (shared/blockers.ts) at its
 * next tool round. daemon.json `slotGrowthStopMode`: "on" (the default) ends and
 * sweeps; "warn" only logs what it would end, once per build; "off": not looked at. A child daemon measures nothing
 * (machine/childDaemons.ts): the main daemon looks at every project's slots, and hands the build of another portal's worker to
 * that project's daemon (machine/slotGrowthHand.ts).
 */
import path from 'node:path';

export type SlotGrowthStopMode = 'off' | 'warn' | 'on';
export const slotGrowthStopMode = (v: unknown): SlotGrowthStopMode => (v === undefined || v === 'on' ? 'on' : v === 'off' ? 'off' : 'warn'); // a typo ends nothing
export function slotGrowthStopLine(v: unknown): string {
  const mode = slotGrowthStopMode(v);
  const said = v === undefined ? ' (the default)' : v === mode ? ' (daemon.json slotGrowthStopMode)' : ` (daemon.json slotGrowthStopMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `a build that takes the disk under its critical line from an ffu slot over the cap: ${mode}${said} (w10337)`;
}

/** Between two ends: the free space must show what the first one did. */
export const GROWTH_STOP_EVERY_MS = 60_000;
/** Between two looks at the process list and the targets' sizes, each found or not. */
export const LOOK_EVERY_MS = 30_000;
/** Between two tries of the busy-slot re-check (a worker's gap between two commands lasts seconds), or this many times what the last one took. */
export const GAP_TRY_EVERY_MS = 30_000;
export const GAP_TRY_REST = 5;
/** Start times are read with this much slack (macOS answers whole seconds). */
export const BORN_SLACK_MS = 2_000;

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

/** A cargo at work in a slot target, and the compilers it runs there. */
export interface CompilingCargo {
  pid: number;
  compilers: number[];
}

/**
 * The cargo processes compiling into slot targets now, by slot id: a compiler (or sccache's client before it) with an
 * `--out-dir` inside `<slots>/<id>/target`, and the cargo that runs it, with nothing between them but such compilers. The rustc
 * that sccache's server starts has the server above it and names none; its client does. Neither does a compiler that a test
 * binary started: that cargo runs tests.
 */
export function compilingCargos(procs: Proc[], slotsDir: string): Map<string, CompilingCargo[]> {
  const base = `${norm(path.resolve(slotsDir)).replace(/\/+$/, '')}/`;
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const slotOf = (p: Proc): string | undefined => {
    if (!COMPILERS.has(programOf(p.cmd))) return undefined;
    const dir = /--out-dir[= ]"?(.+)/i.exec(norm(p.cmd))?.[1];
    return dir?.startsWith(base) ? /^(slot\d+)\/target\//.exec(dir.slice(base.length))?.[1] : undefined;
  };
  const out = new Map<string, CompilingCargo[]>();
  for (const p of procs) {
    const id = slotOf(p);
    if (!id) continue;
    const seen = new Set([p.pid]);
    let up = byPid.get(p.ppid);
    while (up && !seen.has(up.pid) && slotOf(up) === id) {
      seen.add(up.pid);
      up = byPid.get(up.ppid);
    }
    if (!up || seen.has(up.pid) || programOf(up.cmd) !== 'cargo') continue;
    const list = out.get(id) ?? [];
    const cargo = list.find((c) => c.pid === up.pid);
    if (cargo) cargo.compilers.push(p.pid);
    else list.push({ pid: up.pid, compilers: [p.pid] });
    out.set(id, list);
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
  /** Of these, the processes a worker of this install folder started (FF_SESSION_ID in their environment). Not readable: not one. */
  workers: (pids: number[]) => Promise<Set<number>>;
  /** Start times read now (ms); a process that is gone or cannot be read is missing. */
  born: (pids: number[]) => Promise<Map<number, number>>;
  /** Asks this one process to end, then forces it, `same` asked right before each signal; whether it is gone. */
  end: (pid: number, same: () => Promise<boolean>) => Promise<boolean>;
  /** While a timed run is in flight: the free space it is left alone above. */
  holdFloorBytes: () => number | undefined;
  /** A pass, the floor step or a re-check runs or is due: the sweep leaves it the turn. */
  sweepWaits: () => boolean;
  /** w11819: the slots folders of projects with an install folder of their own. */
  otherSlots?: () => { project: string; dir: string }[];
  /** w11819: what is done with another portal's worker's build ("off" or absent: nothing). */
  handMode?: () => SlotGrowthStopMode;
  /** w11819: of these, the processes that some worker started, with its session, in the install folder these slots are in. */
  sessions?: (pids: number[], slots: string) => Promise<Map<number, string>>;
  /** w11819: gives the build to the daemons that may own it. Answers whose it is (words for the log), and why nobody could be asked. */
  hand?: (h: Handed) => { whose: string; projects: string[]; not?: string };
  /** Hands slots to the busy-slot re-check and tries it once. Asked in "on" only. */
  sweep: (slots: string[]) => Promise<unknown>;
  log: (line: string) => void;
  record: (entry: Record<string, unknown>) => void;
  now?: () => number;
}

/** A slot whose build is over the cap. */
interface Over {
  /** Its name in this daemon's maps: the slot's id, with the project's before it in a folder of the project's own. */
  key: string;
  id: string;
  slots: string;
  /** The project whose install folder it is in; absent: the main daemon's own. */
  project?: string;
  bytes: number;
}

/** What the main daemon found of builds that are not its own workers'. */
export interface Handed {
  mode: 'warn' | 'on';
  slot: string;
  project?: string;
  builds: { pid: number; born: number; session: string }[];
  targetBytes: number;
  capBytes: number;
  criticalBytes: number;
  at: number;
}

/** A slot handed over goes after the others this long: its daemon may be away, and another build may be one that can be ended. */
export const HANDED_LAST_MS = 5 * 60_000;

export const gb = (n: number) => (n / 1024 ** 3).toFixed(1);

/** The cargo processes compiling into this slot, read now, each with its start time. A parent younger than its child is another program under a used pid. */
export async function buildsNow(d: Pick<SlotGrowthStopDeps, 'procs' | 'born'>, slots: string, id: string): Promise<{ pid: number; born: number }[]> {
  const builds = compilingCargos((await d.procs()) ?? [], slots).get(id) ?? [];
  if (!builds.length) return [];
  const born = await d.born(builds.flatMap((b) => [b.pid, ...b.compilers]));
  return builds.filter((b) => born.has(b.pid) && b.compilers.some((k) => born.has(k) && born.get(k)! + BORN_SLACK_MS >= born.get(b.pid)!)).map((b) => ({ pid: b.pid, born: born.get(b.pid)! }));
}

/** Ends these builds. Before each signal: the same process, and still compiling (a `cargo test` may have gone on to its tests). */
export async function endBuilds(d: Pick<SlotGrowthStopDeps, 'procs' | 'born' | 'end'>, slots: string, id: string, builds: { pid: number; born: number }[]): Promise<number[]> {
  const ended: number[] = [];
  for (const b of builds) {
    const same = async () => !!compilingCargos((await d.procs()) ?? [], slots).get(id)?.some((c) => c.pid === b.pid) && Math.abs(((await d.born([b.pid])).get(b.pid) ?? NaN) - b.born) <= BORN_SLACK_MS;
    if (await d.end(b.pid, same)) ended.push(b.pid);
  }
  return ended;
}

export class SlotGrowthStop {
  private ticking = false;
  private lastLook = -Infinity;
  private lastEnd = -Infinity;
  private nextTry = -Infinity;
  /** The slots seen over the cap with a build while the drive was under the floor, and when last: swept at the first gap. */
  private watch = new Map<string, number>();
  /** The builds already named in the log, `slot:pids`: each once while the drive is short. */
  private said = new Set<string>();
  /** When a build really ended, and when one was handed over to be ended: a hand-over keeps none of this portal's builds waiting. */
  private lastFreed = -Infinity;
  private lastHand = -Infinity;
  /** Since when own ends keep the hand-overs waiting. */
  private handWaits?: number;
  /** The hand-over going on now, and the slot it handed. */
  handing?: Promise<string | undefined>;
  /** When each slot's build was last handed to another daemon. */
  private handedAt = new Map<string, number>();
  private d: SlotGrowthStopDeps;
  constructor(d: SlotGrowthStopDeps) {
    this.d = d;
  }

  /** Called every 15 s. Answers the slot whose build it ended (or would end), undefined when there was none. */
  async tick(): Promise<string | undefined> {
    const mode = this.d.mode();
    const slots = this.d.slotsDir();
    const cap = this.d.capBytes();
    const clock = () => this.d.now?.() ?? Date.now();
    const now = clock();
    if (mode === 'off' || !slots || cap <= 0 || this.ticking || now - this.lastLook < LOOK_EVERY_MS) return undefined;
    this.ticking = true;
    try {
      const free = await this.d.free();
      if (free === undefined) return undefined;
      if (free >= Math.max(this.d.floorBytes(), this.d.criticalBytes())) {
        this.watch.clear();
        this.said.clear();
        this.handedAt.clear();
        this.handWaits = undefined;
        return undefined;
      }
      const hold = this.d.holdFloorBytes();
      if (hold !== undefined && free >= hold) return undefined;
      const critical = free < this.d.criticalBytes();
      if (mode !== 'on' && !critical) return undefined; // warn has nothing to say before the critical line
      this.lastLook = now;
      const sizes = new Map<string, number>();
      const size = async (id: string) => {
        if (!sizes.has(id)) sizes.set(id, await this.d.targetBytes(path.join(slots, id, 'target')));
        return sizes.get(id)!;
      };
      const over: Over[] = [];
      const procs = (await this.d.procs()) ?? [];
      for (const id of compilingCargos(procs, slots).keys()) if ((await size(id)) > cap) over.push({ key: id, id, slots, bytes: await size(id) });
      over.sort((a, b) => b.bytes - a.bytes);
      let acted: string | undefined;
      if (critical && now - this.lastEnd >= GROWTH_STOP_EVERY_MS) for (const o of over) if ((acted = await this.stop(o, { mode, cap, now }))) break;
      // Its own come first, and wait for nobody: the walk of other folders and the hand-over go on beside the next looks. After an own
      // end they wait a minute for the space to show, but not for ever: a worker may start its build again after each end.
      if (critical && this.handMode() !== 'off' && !this.handing) {
        if (now - this.lastFreed < GROWTH_STOP_EVERY_MS) this.handWaits ??= now;
        if (now - this.lastHand >= GROWTH_STOP_EVERY_MS && (now - this.lastFreed >= GROWTH_STOP_EVERY_MS || now - this.handWaits! >= HANDED_LAST_MS)) {
          this.handWaits = undefined;
          this.handing = this.handAll([...over], procs, { cap, now })
            .catch((e) => void this.d.log(`slot growth: the hand-over failed (w11819): ${(e as Error).message}`))
            .then((key) => ((this.handing = undefined), key ?? undefined));
        }
      }
      if (mode === 'on') {
        for (const o of over) this.watch.set(o.id, now);
        await this.sweepGap(now, cap, size, clock);
      }
      return acted;
    } finally {
      // From its end: a look that takes long (a slow process list, a big target) rests as long as a quick one.
      if (this.lastLook === now) this.lastLook = clock();
      this.ticking = false;
    }
  }

  private handMode(): SlotGrowthStopMode {
    return this.d.hand && this.d.sessions ? (this.d.handMode?.() ?? 'off') : 'off';
  }

  /** w11819: hands over the builds of other portals' workers, the largest first; in "on" one a minute. */
  private async handAll(over: Over[], procs: Proc[], c: { cap: number; now: number }): Promise<string | undefined> {
    for (const { project, dir } of this.d.otherSlots?.() ?? [])
      for (const id of compilingCargos(procs, dir).keys()) {
        const bytes = await this.d.targetBytes(path.join(dir, id, 'target'));
        if (bytes > c.cap) over.push({ key: `${project}/${id}`, id, slots: dir, project, bytes });
      }
    const late = (o: Over) => Number(c.now - (this.handedAt.get(o.key) ?? -Infinity) < HANDED_LAST_MS);
    over.sort((a, b) => late(a) - late(b) || b.bytes - a.bytes);
    for (const o of over) {
      const handed = await this.handOver(o, c);
      if (handed) return handed;
    }
    return undefined;
  }

  /** Ends (or names) this portal's workers' builds in this slot. Answers its key when there was one. */
  private async stop(o: Over, c: { mode: SlotGrowthStopMode; cap: number; now: number }): Promise<string | undefined> {
    // A list read again: the walk before this takes seconds, and a pid may be another program's by now.
    const found = await buildsNow(this.d, o.slots, o.id);
    if (!found.length) return undefined;
    const workers = await this.d.workers(found.map((b) => b.pid));
    const builds = found.filter((b) => workers.has(b.pid));
    // The lists and the walk took seconds: a pass may have made room meanwhile.
    const free = await this.d.free();
    if (free === undefined || free >= this.d.criticalBytes()) return undefined;
    if (!builds.length) return undefined;
    const pids = builds.map((b) => b.pid);
    this.lastEnd = c.now;
    const ended = c.mode === 'on' ? await endBuilds(this.d, o.slots, o.id, builds) : [];
    if (ended.length) this.lastFreed = c.now;
    // An end is always said; what was named, or could not be ended, once.
    const key = `${c.mode}:${o.key}:${builds.map((b) => `${b.pid}@${b.born}`).join()}`;
    if (!ended.length && this.said.has(key)) return o.key;
    this.said.add(key);
    const what = c.mode === 'on' ? `ended ${ended.length} of ${pids.length}` : `would end ${pids.length}`;
    this.d.log(`slot growth (w10337${c.mode === 'on' ? '' : ', warn-only'}): ${what} cargo build(s) (pid ${pids.join(', ')}): the disk is critically low (${gb(free)} GB free) and ffu ${o.id}'s cargo target holds ${gb(o.bytes)} GB, over the ${gb(c.cap)} GB cap`);
    this.d.record({ at: new Date(c.now).toISOString(), trigger: 'slot-growth-stop', slotGrowthStop: c.mode, slot: o.id, targetBytes: o.bytes, freeBytes: free, pids, ended, removed: 0, freedBytes: 0 });
    return o.key;
  }

  /**
   * w11819: no worker of this portal started these, so this daemon never ends them. Answers the key only when a daemon was asked to
   * end them: the next one then waits a minute for the space. Else the next slot's turn is now.
   */
  private async handOver(o: Over, c: { cap: number; now: number }): Promise<string | undefined> {
    const mode = this.handMode();
    if (mode === 'off') return undefined;
    const found = await buildsNow(this.d, o.slots, o.id);
    if (!found.length) return undefined;
    const own = o.project ? new Set<number>() : await this.d.workers(found.map((b) => b.pid));
    // A person's cargo and a CI runner's carry no worker's session: nobody is asked about those.
    const sessions = await this.d.sessions!(found.map((b) => b.pid), o.slots);
    const builds = found.flatMap((b) => (sessions.has(b.pid) && !own.has(b.pid) ? [{ ...b, session: sessions.get(b.pid)! }] : []));
    const free = await this.d.free();
    if (!builds.length || free === undefined || free >= this.d.criticalBytes()) return undefined;
    // In "warn" too it is given at every look: the first one may have been lost, and the other daemon says it once.
    const to = this.d.hand!({ mode, slot: o.id, ...(o.project ? { project: o.project } : {}), builds, targetBytes: o.bytes, capBytes: c.cap, criticalBytes: this.d.criticalBytes(), at: this.d.now?.() ?? Date.now() });
    const pids = builds.map((b) => b.pid);
    const key = `hand:${mode}:${o.key}:${builds.map((b) => `${b.pid}@${b.born}`).join()}`;
    if (!this.said.has(key)) {
      this.said.add(key);
      const what = to.not ? `left running, ${to.not}` : mode === 'on' ? 'handed to its own daemon to end' : 'its own daemon would be asked to end it';
      this.d.log(`slot growth (w11819${mode === 'on' ? '' : ', warn-only'}): cargo build(s) of ${to.whose} (pid ${pids.join(', ')}): ${what}: the disk is critically low (${gb(free)} GB free) and ffu ${o.id}'s cargo target holds ${gb(o.bytes)} GB, over the ${gb(c.cap)} GB cap`);
      this.d.record({ at: new Date(c.now).toISOString(), trigger: 'slot-growth-stop', slotGrowthStop: mode, handedTo: to.projects, whose: to.whose, ...(to.not ? { notHanded: to.not } : {}), slot: o.id, targetBytes: o.bytes, freeBytes: free, pids, ended: [], removed: 0, freedBytes: 0 });
    }
    if (to.not || mode !== 'on') return undefined;
    this.handedAt.set(o.key, c.now);
    this.lastHand = c.now;
    return o.key;
  }

  private async sweepGap(now: number, cap: number, size: (id: string) => Promise<number>, clock: () => number): Promise<void> {
    if (now < this.nextTry || !this.watch.size || this.d.sweepWaits()) return;
    for (const [id, seen] of this.watch) if (now - seen > GAP_WATCH_MS || (await size(id)) <= cap) this.watch.delete(id);
    if (!this.watch.size) return;
    const from = clock();
    try {
      await this.d.sweep([...this.watch.keys()].sort());
    } finally {
      this.nextTry = now + Math.max(GAP_TRY_EVERY_MS, GAP_TRY_REST * (clock() - from));
    }
  }
}
