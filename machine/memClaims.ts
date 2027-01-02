/**
 * The one count of claimed memory on a computer (w10901; agreed with w10898): the ffu repo's build gate's claims folder,
 * `<root>/ffu-sandboxes/build-gate` (machine/buildGate.ts). `tools/ci-runners/build_gate.py` there already gives every
 * admitted ffu build and heavy test step of CI and of workers a file `claim-<pid>` holding "<GB> <unix time>": what the
 * step may still take, rewritten every few seconds and fading as its memory shows in the free memory. A claim of a dead
 * process, or one not rewritten for 30 s, counts nothing.
 *
 * Who writes: each such step its own, and this daemon one for all the Unity here (`UnityMemory`): only what Unity has
 * YET to grow into. CI's gate waits up to 20 minutes on claims, so a whole editor's peak held beside the editor itself
 * would stall CI. Who only reads: the Unity slots (machine/unitySlots.ts) and, through their report, the placement.
 *
 * Not in the folder: a worker's build in an ffu slot does not run under build_gate.py, so its room is counted here from
 * the process list (`slotBuilds`).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Proc } from './unity.ts';
import type { UnityProcess } from './unitySlots.ts';
import { BUILD_GATE_CLAIMS_CHILD, buildGateDir } from './buildGate.ts';
import { UNITY_PEAK_GB } from '../shared/unityMemory.ts';
import type { CiJobMemory, CiJobsMem } from './ciJobMemory.ts';

/** build_gate.py STALE_S: a claim not rewritten for this long counts nothing. */
export const CLAIM_STALE_MS = 30_000;
/** Well inside CLAIM_STALE_MS. */
export const CLAIM_REFRESH_MS = 10_000;
/** The last figures are rewritten at most this long without a new look: a stuck daemon's claim then ends. */
const CLAIM_KEEP_MS = 2 * 60_000;
/** An editor grew to its peak within about 23 minutes on biscuit (2026-12-23); after this one that sits idle claims nothing. */
export const UNITY_GROWTH_MS = 30 * 60_000;
/**
 * w11443: a worker's cargo build peaks during compilation within a few minutes (measured on lothdesktop 2026-12-25: 2-5 min
 * peak, 11-33 min old trees sat flat at 0.8-1.4 GB). After this long a cargo tree claims no further growth.
 */
export const BUILD_GROWTH_MS = 10 * 60_000;
/** w11443: grace for a brand-new cargo before it spawns its first compiler/linker (resolving deps or waiting on .cargo-lock). */
export const BUILD_START_MS = 2 * 60_000;
/** What one worker's build in an ffu slot may take (ciMemory.ts's room for one build). */
export const SLOT_BUILD_GB = 4;
/** What processes hold is read again at most this often (a PowerShell on Windows). */
const HELD_EVERY_MS = 15_000;

/** What others claimed and do not hold yet (GB): CI's steps (and anything else outside a sandbox), and workers' steps. */
export interface Claims {
  ciGB: number;
  workersGB: number;
  /** w11584: what the other daemons on this root claim (`peers` of the read), in neither figure above. */
  peersGB?: number;
}

const CLAIM_RE = /^claim-(\d+)$/;

/**
 * The live claims in `root`'s build gate, but for `own`'s; nothing there, or nothing readable, is no claim. The claims of
 * `peers`, the other daemons on this root, are Unity's and not a CI step's: counted apart, and never among `pids`, since a
 * worker's build that runs below such a daemon has no claim of its own.
 */
export function readClaims(root: string, o: { now: number; alive(pid: number): boolean; own?: number; pids?: Set<number>; peers?: readonly number[] }): Claims {
  const out: Claims = { ciGB: 0, workersGB: 0 };
  const names = (d: string): string[] => {
    try {
      return fs.readdirSync(d);
    } catch {
      return [];
    }
  };
  const sum = (dir: string): number => {
    let gb = 0;
    for (const n of names(dir)) {
      const pid = Number(CLAIM_RE.exec(n)?.[1]);
      if (!pid || pid === o.own) continue;
      let text: string;
      try {
        text = fs.readFileSync(path.join(dir, n), 'utf8');
      } catch {
        continue; // it ended between the two reads
      }
      const [left, at] = text.trim().split(/\s+/).map(Number);
      if (left > 0 && Number.isFinite(left) && o.now - at * 1000 < CLAIM_STALE_MS && o.alive(pid)) {
        if (o.peers?.includes(pid)) {
          out.peersGB = (out.peersGB ?? 0) + left;
          continue;
        }
        gb += left;
        o.pids?.add(pid);
      }
    }
    return gb;
  };
  const gate = buildGateDir(root);
  out.ciGB = sum(gate);
  const claims = path.join(gate, BUILD_GATE_CLAIMS_CHILD);
  for (const id of names(claims)) out.workersGB += sum(path.join(claims, id));
  return out;
}

/** Write (or, at 0, remove) `pid`'s claim as build_gate.py does: a new file renamed over the old. False: not written. */
export function writeClaim(root: string, pid: number, leftGB: number, now: number): boolean {
  const file = path.join(buildGateDir(root), `claim-${pid}`);
  try {
    if (leftGB < 0.05) {
      fs.rmSync(file, { force: true });
      return true;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.new`, `${leftGB.toFixed(2)} ${Math.round(now / 1000)}`);
    fs.renameSync(`${file}.new`, file);
    return true;
  } catch {
    return false; // Windows: a gate reads the old one; the next refresh writes it
  }
}

/** `root`'s own pid and every process below it. */
function treeOf(pid: number, children: Map<number, number[]>): number[] {
  const out = [pid];
  const seen = new Set(out);
  for (let i = 0; i < out.length; i++) for (const c of children.get(out[i]) ?? []) if (!seen.has(c)) out.push(c), seen.add(c);
  return out;
}

const imageOf = (p: Proc): string => ((p.name || /^"([^"]+)"|^(\S+)/.exec(p.cmd)?.slice(1).find(Boolean)) ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
const GATE_RE = /build_gate\.py/;
const RUNNER_RE = /[\\/]bin[\\/]Runner\.Worker(\.exe)?(\s|"|$)/i;
/** Compilers and linkers whose presence in a cargo tree means it is still compiling or linking (w11443). */
const BUILD_TOOLS = new Set(['rustc', 'clippy-driver', 'cargo-clippy', 'sccache', 'rust-lld', 'lld', 'lld-link', 'link', 'ld', 'ld64', 'cl', 'cc1', 'cc1plus', 'clang', 'gcc', 'rustdoc']);
const HELPER_IMAGES = new Set(['cargo', 'conhost']);

/** Whether `p` is a compiler or linker process (w11443). */
export function isBuildTool(p: Proc): boolean {
  return BUILD_TOOLS.has(imageOf(p));
}

/** cargo commands that compile nothing: formatting, or reading or writing the manifest, the lock file and the registry. */
const NO_BUILD = new Set(['fmt', 'metadata', 'tree', 'fetch', 'update', 'clean', 'locate-project', 'pkgid', 'read-manifest', 'generate-lockfile', 'version', 'help']);
/** cargo's own options before its command that take the next word as their value. */
const CARGO_VALUE_OPTIONS = new Set(['--config', '--color', '-C', '-Z']);

/**
 * A cargo that compiles nothing: one format check of the ffu repo runs a `cargo fmt` per crate, about ten at once, and each
 * counted as a whole build (48 GB for builds on a 64 GB computer, lothdesktop 2026-12-25). An unknown or hidden command line
 * counts as a build.
 */
function buildsNothing(p: Proc): boolean {
  const words = (p.cmd.match(/"[^"]*"|\S+/g) ?? []).slice(1);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === '--version' || w === '-V') return true;
    if (CARGO_VALUE_OPTIONS.has(w)) i++;
    else if (!/^[-+]/.test(w)) return NO_BUILD.has(w);
  }
  return false;
}

/**
 * Workers' cargo builds that claim nothing in the folder: the topmost cargo of each, under neither a CI job nor the build gate.
 * `claimPids` (live `claim-<pid>` ancestors, w11443) guarantees a build_gate.py tree is never double-counted even if its
 * command line is empty or truncated.
 */
export function slotBuilds(procs: Proc[], claimPids?: ReadonlySet<number>): number[] {
  const by = new Map(procs.map((p) => [p.pid, p]));
  return procs
    .filter((p) => imageOf(p) === 'cargo' && !buildsNothing(p))
    .filter((p) => {
      const seen = new Set([p.pid]);
      for (let a = by.get(p.ppid); a && !seen.has(a.pid); a = by.get(a.ppid)) {
        if (imageOf(a) === 'cargo' || GATE_RE.test(a.cmd) || RUNNER_RE.test(a.cmd) || claimPids?.has(a.pid)) return false;
        seen.add(a.pid);
      }
      return true;
    })
    .map((p) => p.pid);
}

export interface UnityMemoryDeps {
  root: string;
  pid: number;
  /** Where the times each Unity was first seen are kept, so an update of the daemon does not forget what still grows. */
  stateFile: string;
  now(): number;
  alive(pid: number): boolean;
  /** Resident memory by pid, GB. */
  memOf(pids: number[]): Promise<Map<number, number>>;
  log?(line: string): void;
  /** w11487: what the CI jobs here hold and may still take; absent, each counts whole. */
  ciJobs?: Pick<CiJobMemory, 'look'>;
  /** w11487: the processes a pause holds still now (machine/benchQuiet.ts): a build among them grows into nothing. */
  paused?(): ReadonlySet<number>;
  /**
   * w11584: the other daemons on this root, by pid. Both see every Unity on the computer, so only the main one claims what
   * those still grow into; a project's claims its own promised starts. `main`: the main daemon's pid, in a project's, while
   * its word is fresh; absent, this daemon claims it all.
   */
  peers?(): { pids: number[]; main?: number };
  /** w11567 step 5: true (default) for the computer's main daemon, false for a project's child daemon sharing this process. */
  isMain?: boolean;
  /** Where the folder is written and read: here when absent, the daemon's on a thread (w10397: one mkdir held it 6.8 s). */
  files?: {
    write(root: string, pid: number, leftGB: number, now: number): Promise<boolean>;
    read(root: string, now: number, own: number, peers?: number[]): Promise<Claims>;
    readWithPids?(root: string, now: number, own: number, peers?: number[]): Promise<Claims & { pids: number[] }>;
  };
}

/** What the slots add to the need of a Unity start, GB. */
export interface MemClaimed {
  ciClaimGB: number;
  /** Workers' builds, in the folder and in ffu slots. */
  buildsGB: number;
  /** Unity running here that still grows. */
  unityGB: number;
  /** w11487: the CI jobs' own part, measured. */
  ci?: CiJobsMem;
  /** The folder's part as this look read it. */
  others: Claims;
}

/** w11567 step 5: active UnityMemory instances sharing one root and process pid (e.g. main + in-process final-factory). */
const processClaims = new Map<string, Set<UnityMemory>>();
const claimKey = (root: string, pid: number): string => `${process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root)}:${pid}`;

/** This daemon's side of the count: what its Unity still grows into, and what everyone else claims. */
export class UnityMemory {
  private readonly d: UnityMemoryDeps;
  private readonly key: string;
  private seen?: Map<number, number>;
  private buildSeen = new Map<number, number>();
  private held = new Map<number, number>();
  private heldAt = -Infinity;
  private heldKey = '';
  private last?: { gb: number; at: number };
  /** What the Unity processes here still grew into at the last look, GB: the part the main daemon claims for both. */
  private growsGB = 0;
  private warned = false;

  constructor(d: UnityMemoryDeps) {
    this.d = d;
    this.key = claimKey(d.root, d.pid);
    let set = processClaims.get(this.key);
    if (!set) processClaims.set(this.key, (set = new Set()));
    set.add(this);
  }

  /** Unregister this instance when its daemon shuts down so its last claim no longer counts for in-process siblings. */
  close(): void {
    this.last = undefined;
    const set = processClaims.get(this.key);
    if (!set) return;
    set.delete(this);
    if (!set.size) processClaims.delete(this.key);
  }

  private siblings(): UnityMemory[] {
    const set = processClaims.get(this.key);
    if (!set || set.size <= 1) return [];
    const out: UnityMemory[] = [];
    for (const s of set) if (s !== this) out.push(s);
    return out;
  }

  private hasMainPeer(): boolean {
    return this.d.peers?.().main !== undefined || (this.d.isMain === false && this.siblings().some((s) => s.d.isMain !== false));
  }

  private activeGb(now: number): number {
    return this.last && now - this.last.at <= CLAIM_KEEP_MS ? this.last.gb : 0;
  }

  /** One look at the process list and the folder. Nothing thrown: a figure that cannot be read counts as before w10901. */
  async look(procs: Proc[], unity: UnityProcess[], waited = false): Promise<MemClaimed> {
    const now = this.d.now();
    const { claims: read, claimPids } = await this.othersWithPids();
    const young = await this.young(unity, now);
    const builds = slotBuilds(procs, claimPids);
    const activeBuilds = new Set(builds);
    for (const pid of this.buildSeen.keys()) if (!activeBuilds.has(pid)) this.buildSeen.delete(pid);
    for (const pid of builds) if (!this.buildSeen.has(pid)) this.buildSeen.set(pid, now);
    const by = new Map(procs.map((p) => [p.pid, p]));
    const children = new Map<number, number[]>();
    for (const p of procs) {
      const ch = children.get(p.ppid);
      if (ch) ch.push(p.pid);
      else children.set(p.ppid, [p.pid]);
    }
    const paused = this.d.paused?.();
    const growingBuilds: { peak: number; unity: false; pids: number[] }[] = [];
    for (const pid of builds) {
      const age = now - this.buildSeen.get(pid)!;
      if (age >= BUILD_GROWTH_MS) continue;
      const pids = treeOf(pid, children);
      if (paused?.size && pids.some((id) => paused.has(id))) continue;
      const compiling = pids.some((id) => {
        const p = by.get(id);
        return p ? isBuildTool(p) : false;
      });
      const hasOtherChild = pids.some((id) => {
        if (id === pid) return false;
        const p = by.get(id);
        return p ? !HELPER_IMAGES.has(imageOf(p)) : false;
      });
      // w11443: count growth while a compiler/linker runs, or during startup before any non-compiler child (like a test binary) spawns.
      if (compiling || (age < BUILD_START_MS && !hasOtherChild)) growingBuilds.push({ peak: SLOT_BUILD_GB, unity: false, pids });
    }
    const trees = [...young.map((u) => ({ peak: UNITY_PEAK_GB[u.kind], unity: true, pids: treeOf(u.pid, children) })), ...growingBuilds];
    await this.readHeld(trees.flatMap((t) => t.pids), now);
    let unityGB = 0;
    let buildsGB = 0;
    for (const t of trees) {
      const left = Math.max(0, t.peak - t.pids.reduce((n, pid) => n + (this.held.get(pid) ?? 0), 0));
      if (t.unity) unityGB += left;
      else buildsGB += left;
    }
    this.growsGB = unityGB;
    const c = this.withPeers(read);
    const ci = await this.d.ciJobs?.look(procs, (pid) => treeOf(pid, children), waited);
    return { ciClaimGB: c.ciGB, buildsGB: buildsGB + c.workersGB, unityGB, ...(ci ? { ci } : {}), others: c };
  }

  /** What others claim now: read again after this daemon wrote its own, so of two starts at one moment one sees the other. */
  async others(): Promise<Claims> {
    const peers = this.d.peers?.().pids;
    const off = await this.d.files?.read(this.d.root, this.d.now(), this.d.pid, peers).catch(() => undefined);
    return this.withPeers(off ?? readClaims(this.d.root, { now: this.d.now(), alive: (pid) => this.d.alive(pid), own: this.d.pid, peers }));
  }

  /** The other daemons' claims beside the workers' steps: of the main one's, only what this daemon does not count itself. */
  private withPeers({ peersGB, ...c }: Claims): Claims {
    let extra = 0;
    if (peersGB) extra += this.d.peers?.().main !== undefined ? Math.max(0, peersGB - this.growsGB) : peersGB;
    const now = this.d.now();
    for (const s of this.siblings()) {
      const gb = s.activeGb(now);
      if (!gb) continue;
      extra += this.d.isMain === false && s.d.isMain !== false ? Math.max(0, gb - this.growsGB) : gb;
    }
    return extra ? { ...c, workersGB: c.workersGB + extra } : c;
  }

  private async othersWithPids(): Promise<{ claims: Claims; claimPids: Set<number> }> {
    const now = this.d.now();
    const peers = this.d.peers?.().pids;
    const off = await this.d.files?.readWithPids?.(this.d.root, now, this.d.pid, peers).catch(() => undefined);
    if (off) return { claims: { ciGB: off.ciGB, workersGB: off.workersGB, ...(off.peersGB ? { peersGB: off.peersGB } : {}) }, claimPids: new Set(off.pids) };
    const claimPids = new Set<number>();
    const claims = readClaims(this.d.root, { now, alive: (pid) => this.d.alive(pid), own: this.d.pid, pids: claimPids, peers });
    return { claims, claimPids };
  }

  /** Claim `gb` for the Unity here (0 removes it): in a project's daemon less what the main one claims already. */
  async claim(gb: number): Promise<void> {
    this.last = { gb: this.hasMainPeer() ? Math.max(0, gb - this.growsGB) : gb, at: this.d.now() };
    await this.write();
  }

  /** Keep the claim fresh between looks. */
  async refresh(): Promise<void> {
    if (!this.last?.gb) return;
    if (this.d.now() - this.last.at > CLAIM_KEEP_MS) this.last.gb = 0;
    await this.write();
  }

  private async write(): Promise<void> {
    const now = this.d.now();
    let total = this.activeGb(now);
    for (const s of this.siblings()) total += s.activeGb(now);
    const args = [this.d.root, this.d.pid, total, now] as const;
    const ok = this.d.files ? await this.d.files.write(...args).catch(() => false) : writeClaim(...args);
    if (!ok && !this.warned) this.d.log?.('unity memory: the claim could not be written; tried again at the next look');
    this.warned = !ok;
  }

  /** The Unity processes still in their growth time, the file read and written off the event loop (w11778). One already here at the very first look has no known start: it claims nothing. */
  private async young(unity: UnityProcess[], now: number): Promise<UnityProcess[]> {
    const first = !this.seen;
    if (!this.seen) {
      let kept: [string, unknown][] = [];
      try {
        kept = Object.entries(JSON.parse(await fs.promises.readFile(this.d.stateFile, 'utf8')) as Record<string, unknown>);
      } catch {
        // none kept
      }
      this.seen = new Map(kept.flatMap(([pid, at]) => (typeof at === 'number' ? [[Number(pid), at] as [number, number]] : [])));
      if (!kept.length) for (const u of unity) this.seen.set(u.pid, 0);
    }
    let changed = first;
    const pids = new Set(unity.map((u) => u.pid));
    for (const pid of this.seen.keys()) if (!pids.has(pid)) changed = this.seen.delete(pid) || changed;
    for (const u of unity) if (!this.seen.has(u.pid)) changed = !!this.seen.set(u.pid, now);
    if (changed) {
      try {
        await fs.promises.mkdir(path.dirname(this.d.stateFile), { recursive: true });
        await fs.promises.writeFile(this.d.stateFile, JSON.stringify(Object.fromEntries(this.seen)));
      } catch {
        // only a restart reads it
      }
    }
    return unity.filter((u) => now - this.seen!.get(u.pid)! < UNITY_GROWTH_MS);
  }

  private async readHeld(pids: number[], now: number): Promise<void> {
    if (!pids.length) return;
    const key = [...pids].sort((a, b) => a - b).join(',');
    if (now - this.heldAt < HELD_EVERY_MS && key === this.heldKey) return;
    try {
      this.held = await this.d.memOf(pids);
      this.heldAt = now;
      this.heldKey = key;
    } catch (e) {
      this.d.log?.(`unity memory: could not read what processes hold: ${(e as Error).message}`);
    }
  }
}
