/**
 * w11545: two daemons on one worker root (a full-profile project child and its parent) share the temp root, the game
 * sandboxes, the FFU slots and the light folders, but each hears only its own portal's requests. Judged on its own facts
 * alone, each took the other's workers for finished ones and could delete their folders. So each writes what its portal
 * says holds work here, and judges by both. Fail closed: while the other's facts are missing, old or not from its portal,
 * nothing here can be shown finished.
 *
 * A daemon writes only its OWN facts here, never the merged ones (or a closed request would echo between the two for ever).
 */
import fs from 'node:fs';
import path from 'node:path';
import { isLightId } from './lightFolders.ts';
import type { SessionOwner } from '../server/resumable.ts';
import type { WorkerFenceReport } from '../shared/types.ts';
import type { StaleContext } from '../server/staleOutput.ts';
import type { BenchWord } from './sharedBench.ts';
import type { PeerUnity } from './unitySlots.ts';

export const SHARED_ROOT = {
  /** How often each daemon writes its facts. */
  WRITE_MS: 15_000,
  /** Older than this they may be wrong: the other daemon is stopped, hung or cut off. */
  MAX_AGE_MS: 90_000,
  /** w11573: a word dated further ahead than this is not taken for a new one: the computer's clock was set back since. */
  AHEAD_MS: 5000,
  /** w11679: a delete in a worker's temp folder goes by no word older than two writes: one missed write may be a slow disk, two are not. */
  DELETE_AGE_MS: 30_000,
  /** How long that delete waits for the read of the other's file. */
  DELETE_READ_MS: 10_000,
  /** How long one read of the other's file answers for. */
  READ_MS: 1000,
  /** w10397: how often the daemon reads the other's file (and the light folders) off its loop, and how long one such read answers for. */
  LOOK_MS: 3000,
  LOOK_KEPT_MS: 8000,
  /** w11579: how long a project's daemon waits for the main daemon to say anything about its fence, and how often it looks. */
  FENCE_WAIT_MS: 180_000,
  FENCE_LOOK_MS: 1000,
};

export const sharedRootFactsFile = (appDir: string) => path.join(appDir, 'shared-root-facts.json');

export interface PeerSandbox {
  id: string;
  path: string;
  ready: boolean;
  /** Not known to be stopped. */
  editorRunning: boolean;
}

/** What one daemon's portal and its own process table say holds work on the shared root. */
export interface SharedRootFacts {
  at: string;
  project: string;
  pid: number;
  /** Linked to its portal and welcomed: its owners are as the portal last said. */
  connected: boolean;
  /** Sessions whose process or agent host runs. */
  live: string[];
  /** Every session it has an entry or a host folder for. */
  sessions: string[];
  /** Sandboxes and light folders a live session works in. */
  folders: string[];
  /** The light folders that are its own (w11587: the main daemon's too, every one no project made): only its workers start there, and only it deletes them. Absent: an older daemon, which cannot say. */
  made?: string[];
  /** w11579, a project's daemon: the light folders it waits for the main daemon to make caches for. */
  clones?: string[];
  /** w11579: the main daemon's own worker fence in this run of it. */
  fence?: Pick<WorkerFenceReport, 'state' | 'why'>;
  resumable: string[];
  /** The game sandboxes it manages (one daemon on a root manages them all), for the daemon that cleans the disk. */
  pool?: PeerSandbox[];
  owners?: Record<string, SessionOwner>;
  /** When its portal last sent them (ISO). */
  ownersAt?: string;
  wakes: [string, number][];
  mayReturn?: string[];
  /** The workers its portal knows whole, and those it knows only in part (moved to another portal). Absent (an older daemon): it knows none. */
  known?: string[];
  partKnown?: string[];
  context?: StaleContext;
  /** w11584: its Unity starts and its bench marks, for the limits that are one per computer. Absent: an older daemon, or none yet. */
  unity?: PeerUnity;
  bench?: BenchWord;
  /** w11175: whether it plays a timed run now. Absent: an older daemon, which cannot say. */
  timedRun?: boolean;
  /** The requests its portal holds queued for an FFU slot (server/cleanupFolders.ts ffuQueued). */
  ffuQueued?: number[];
  /** Its portal has never said anything to it, and it has run no worker here: it holds only what is listed above. */
  neverLinked?: boolean;
}

/**
 * What a daemon's portal said last, for a daemon that has started again and not heard it yet: `last` is its own facts file
 * as it found it. Not linked, so nothing is judged finished by it; but where its workers work can still be told.
 */
export function withLastWord(said: SharedRootFacts, last: SharedRootFacts | undefined): SharedRootFacts {
  const own = said.bench || !last?.bench ? said : { ...said, bench: last.bench };
  if (own.owners || !last) return own;
  return {
    ...own,
    connected: false,
    resumable: [...new Set([...last.resumable, ...own.resumable])],
    ...(last.owners ? { owners: last.owners } : {}),
    ...(last.owners && last.ownersAt ? { ownersAt: last.ownersAt } : {}),
    ...(last.mayReturn ? { mayReturn: last.mayReturn } : {}),
    ...(last.neverLinked && !last.owners ? { neverLinked: true } : {}),
  };
}

export interface SharedRootPeer {
  /** The other daemon's facts file. */
  file: string;
  /** It ran here and was unassigned: its last facts hold its workers' folders for good, whatever their age. */
  retired?: boolean;
}

export function readSharedRootFacts(file: string): SharedRootFacts | undefined {
  try {
    return factsOf(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function factsOf(text: string): SharedRootFacts | undefined {
  try {
    const f = JSON.parse(text) as SharedRootFacts;
    const lists = [f?.live, f?.sessions, f?.folders, f?.resumable, f?.wakes];
    return lists.every(Array.isArray) && Number.isFinite(Date.parse(f.at)) ? f : undefined;
  } catch {
    return undefined;
  }
}

/** w11573: whether a word dated `at` was said lately. One dated ahead of the clock may be of any age. */
const lately = (at: number, now: number) => now - at <= SHARED_ROOT.MAX_AGE_MS && at - now <= SHARED_ROOT.AHEAD_MS;
/** How old a word is, for a person to read. */
const ageSaid = (at: number, now: number) => (at - now > SHARED_ROOT.AHEAD_MS ? `is dated ${Math.round((at - now) / 1000)} s ahead of this computer's clock, which was set back` : `is ${Math.round((now - at) / 1000)} s old`);
/** A date as a lower bound: one ahead of the clock says nothing. */
const noLater = (at: number, now: number) => (at - now > SHARED_ROOT.AHEAD_MS ? 0 : Math.min(at, now));

/**
 * w11579: whether the main daemon's fence is there for a project's daemon to use, by a word of its that is fresh and from a
 * process that still runs: `on`, `why` it is not (for good), or `wait` with what is missing meanwhile.
 */
export function mainFence(f: SharedRootFacts | undefined, alive: (pid: number) => boolean, now = Date.now()): { on: true } | { why: string } | { wait: string; settingUp?: true } {
  if (!f) return { wait: 'it has said nothing yet' };
  if (!alive(f.pid)) return { wait: 'the process that spoke last has ended' };
  const at = Date.parse(f.at);
  if (!lately(at, now)) return { wait: `its last word ${ageSaid(at, now)}` };
  if (!f.fence) return { wait: 'it does not say how its fence is' };
  if (f.fence.state === 'on') return { on: true };
  if (f.fence.state === 'setting_up') return { wait: 'it is still setting its fence up', settingUp: true };
  return { why: f.fence.state === 'off' ? 'the main daemon\'s worker fence is off' : `the main daemon's worker fence failed: ${f.fence.why ?? 'no reason given'}` };
}

/** The writes of each facts file: how many were asked for, the newest facts, and the off-loop write that is going on. */
const factWrites = new Map<string, { n: number; last: SharedRootFacts; busy?: Promise<void> }>();
function asked(file: string, f: SharedRootFacts) {
  const w = factWrites.get(file) ?? { n: 0, last: f };
  w.n++;
  w.last = f;
  factWrites.set(file, w);
  return w;
}

/**
 * w10397: writeSharedRootFacts off the daemon's loop, for the write every WRITE_MS. One at a time; when newer facts were
 * asked for meanwhile, by either function, they are written after it, so the file always ends with the newest.
 */
export function writeSharedRootFactsSoon(file: string, f: SharedRootFacts): Promise<void> {
  const w = asked(file, f);
  const run = async () => {
    const tmp = `${file}.${process.pid}.soon.tmp`;
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    let n: number;
    do {
      n = w.n;
      await fs.promises.writeFile(tmp, JSON.stringify(w.last), { mode: 0o600 });
      if (w.n === n) await fs.promises.rename(tmp, file);
    } while (w.n !== n);
  };
  return (w.busy ??= run().finally(() => (w.busy = undefined)));
}

/** Once no off-loop write of `file` is going on: what is written then is not replaced by older facts, not even for a moment. */
export async function sharedRootFactsSettled(file: string): Promise<void> {
  for (let busy = factWrites.get(file)?.busy; busy; busy = factWrites.get(file)?.busy) await busy.catch(() => undefined);
}

/** Atomic: the other daemon reads whole facts or the last ones. */
export function writeSharedRootFacts(file: string, f: SharedRootFacts): void {
  asked(file, f);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(f), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** w11573: light folder `id` of a disconnected project is gone: its last facts name it no more, and the number can be used again. */
export function forgetLightFolder(file: string, id: string): void {
  const f = readSharedRootFacts(file);
  if (!f) return;
  const other = (x: string | undefined) => x?.toLowerCase() !== id.toLowerCase();
  const owners = f.owners && Object.fromEntries(Object.entries(f.owners).map(([sid, { sandbox, ...o }]) => [sid, other(sandbox) && sandbox !== undefined ? { ...o, sandbox } : o]));
  writeSharedRootFacts(file, { ...f, folders: f.folders.filter(other), ...(f.made ? { made: f.made.filter(other) } : {}), ...(owners ? { owners } : {}) });
}

/** w11587: said of a light folder of another portal's; the portal goes by it (server/machines.ts, PEER_FOLDER_REFUSAL). */
export const PEER_OWNS = 'belongs to another portal on this machine (its daemon made it)';

/** What the other daemons on this root hold, as one view. */
export interface PeerView {
  /** Why it cannot be said what they hold, or undefined when every one is known. */
  unknown?: string;
  /** Not even where its workers work can be said: its word is missing, old, or from before its portal's first. */
  silent?: string;
  /** The oldest of the running ones' words, and of what their portals said (ms): a session newer than it may be missing here. */
  at?: number;
  ownersAt?: number;
  live: Set<string>;
  sessions: Set<string>;
  /** Lower case. */
  folders: Set<string>;
  /** w11587: the light folders that are theirs, lower case; `madeUnknown`: why one of them cannot say which, so any not known as this daemon's own may be. */
  made: Set<string>;
  madeUnknown?: string;
  resumable: Set<string>;
  owners: Record<string, SessionOwner>;
  wakes: Map<string, number>;
  mayReturn: Set<string>;
  /** w11573: the workers of the projects that were disconnected here, which no connected one knows: they are never coming back by themselves. */
  retired: Set<string>;
  /** w11573: the light folders (lower case) that only a disconnected project holds, and its name: a person may free one. */
  left: Map<string, string>;
  /** The light folders one of them waits for caches for (w11579). */
  clones: Set<string>;
  pool: PeerSandbox[];
  /** w11576: where every sandbox one of them ever listed last was, a retired one's too, and why one may be missing here. */
  places: string[];
  poolUnknown?: string;
  /** Lower case: known whole to one of them; known in part to one of them, which wins. */
  known: Set<string>;
  partKnown: Set<string>;
  open: Set<string>;
  closed: Set<string>;
  /** w11584: the processes of the running ones that spoke lately, and their Unity starts. */
  pids: number[];
  unity: (PeerUnity & { project: string })[];
  /** Their bench marks, however old: a daemon that restarts still has its workers. */
  bench: BenchWord[];
  ffuQueued: number[];
  /** w11175: why the timed runs' results here stay for now: one of them plays a timed run, or has not said lately that it plays none. */
  timedHold?: string;
}

export function peerView(peers: SharedRootPeer[], now = Date.now(), read: (file: string) => SharedRootFacts | undefined = readSharedRootFacts): PeerView {
  const v: PeerView = {
    live: new Set(),
    sessions: new Set(),
    folders: new Set(),
    made: new Set(),
    resumable: new Set(),
    owners: {},
    wakes: new Map(),
    mayReturn: new Set(),
    retired: new Set(),
    left: new Map(),
    pool: [],
    clones: new Set(),
    places: [],
    known: new Set(),
    partKnown: new Set(),
    open: new Set(),
    closed: new Set(),
    pids: [],
    unity: [],
    bench: [],
    ffuQueued: [],
  };
  // What the connected ones hold: never a disconnected one's to give up, whichever is read first.
  const held = new Set<string>();
  const theirs = new Set<string>();
  for (const p of peers) {
    const f = read(p.file);
    if (!f) {
      v.unknown ??= `the other daemon on this root has not said what it holds (${p.file})`;
      // Of one unassigned nothing runs any more: it uses no folder now, whatever is finished.
      if (!p.retired) {
        v.silent ??= v.unknown;
        v.madeUnknown ??= v.unknown;
        v.timedHold ??= v.unknown;
      }
      v.poolUnknown ??= v.unknown;
      continue;
    }
    v.places.push(...(f.pool ?? []).map((s) => s.path));
    if (!f.pool) v.poolUnknown ??= `project ${f.project}'s daemon has not said which sandboxes it has`;
    // A light folder it made is its own to delete, used or not, connected or not.
    for (const id of f.made ?? []) {
      v.folders.add(id.toLowerCase());
      v.made.add(id.toLowerCase());
      if (p.retired) v.left.set(id.toLowerCase(), f.project);
      else held.add(id.toLowerCase());
    }
    if (!f.made && !p.retired) v.madeUnknown ??= `project ${f.project}'s daemon does not say which light folders are its own (older code)`;
    if (p.retired) {
      // Its processes are gone, and nobody says any more which of its sessions are done: each keeps its folders. The game
      // sandboxes they worked in are the parent's again, whose portal saves what a worker left there (w2358).
      for (const id of [...f.sessions, ...f.resumable, ...Object.keys(f.owners ?? {}), ...(f.mayReturn ?? [])]) {
        v.sessions.add(id);
        v.resumable.add(id);
        v.mayReturn.add(id);
      }
      for (const id of [...f.sessions, ...f.resumable, ...Object.keys(f.owners ?? {}), ...(f.mayReturn ?? []), ...(f.known ?? [])]) v.retired.add(id);
      // A light folder that one of them works in may be the parent's: nobody else is put beside its files.
      for (const id of [...f.folders, ...Object.values(f.owners ?? {}).map((o) => o.sandbox)]) if (id && isLightId(id)) {
        v.folders.add(id.toLowerCase());
        v.left.set(id.toLowerCase(), f.project);
      }
      continue;
    }
    // What it held last still holds, however old: only "nothing else is held" needs fresh facts.
    for (const id of f.live) v.live.add(id);
    for (const id of f.sessions) v.sessions.add(id);
    for (const id of [...f.folders, ...Object.values(f.owners ?? {}).map((o) => o.sandbox)]) if (id) held.add(id.toLowerCase());
    for (const id of [...f.sessions, ...f.live, ...f.resumable, ...Object.keys(f.owners ?? {}), ...(f.mayReturn ?? []), ...(f.known ?? []), ...(f.partKnown ?? [])]) theirs.add(id.toLowerCase());
    for (const id of f.folders) v.folders.add(id.toLowerCase());
    for (const id of f.resumable) v.resumable.add(id);
    Object.assign(v.owners, f.owners);
    for (const [id, at] of f.wakes) v.wakes.set(id, at);
    for (const id of f.mayReturn ?? []) v.mayReturn.add(id);
    v.pool.push(...(f.pool ?? []));
    for (const id of f.known ?? []) v.known.add(id.toLowerCase());
    for (const id of f.partKnown ?? []) v.partKnown.add(id.toLowerCase());
    for (const id of f.context?.open ?? []) v.open.add(id);
    for (const id of f.context?.closed ?? []) v.closed.add(id);
    if (f.bench) v.bench.push(f.bench);
    const at = Date.parse(f.at);
    const fresh = lately(at, now);
    if (fresh) {
      v.pids.push(f.pid);
      v.ffuQueued.push(...(f.ffuQueued ?? []));
      if (f.unity) v.unity.push({ ...f.unity, project: f.project });
    }
    if (f.timedRun !== false || !fresh) v.timedHold ??= f.timedRun && fresh ? `project ${f.project}'s daemon plays a timed run` : `project ${f.project}'s daemon has not said lately whether it plays a timed run`;
    v.at = Math.min(v.at ?? Infinity, noLater(at, now));
    v.ownersAt = Math.min(v.ownersAt ?? Infinity, noLater(Date.parse(f.ownersAt ?? '') || 0, now));
    const clock = at - now > SHARED_ROOT.AHEAD_MS ? ` (its last word ${ageSaid(at, now)})` : '';
    if (!fresh || (!f.owners && !f.neverLinked)) v.silent ??= `project ${f.project}'s daemon has not said lately where its workers work${clock}`;
    if (fresh) for (const id of f.clones ?? []) v.clones.add(id.toLowerCase());
    if (!fresh) v.poolUnknown ??= `project ${f.project}'s daemon has not said lately which sandboxes it has${clock}`;
    if (!fresh) v.unknown ??= clock ? `project ${f.project}'s daemon has not said lately what it holds${clock}` : `project ${f.project}'s daemon last said what it holds ${Math.round((now - at) / 1000)} s ago`;
    else if (!f.connected) v.unknown ??= `project ${f.project}'s daemon is not linked to its portal`;
    else if (!f.owners || !f.mayReturn || !f.context) v.unknown ??= `project ${f.project}'s portal has not said which workers its requests are on`;
  }
  for (const id of v.retired) if (theirs.has(id.toLowerCase())) v.retired.delete(id);
  for (const id of held) v.left.delete(id);
  return v;
}

/**
 * The view, made again at most once a second (one clean-up pass asks for it hundreds of times). w10397: from what `refresh`
 * last read off the loop, while that is LOOK_KEPT_MS young, or MAX_AGE_MS while a read is going on (a computer whose files hang must not hang
 * the daemon too); each word's age is judged anew, so one kept too long turns old like any other. Else it reads the files here.
 */
export class SharedRootPeers {
  private memo?: { at: number; key: string; view: PeerView };
  private readonly peers: () => SharedRootPeer[];
  private readonly now: () => number;
  /** What refresh read, and the read going on; `gen` drops one that began before a reread. */
  private kept?: { at: number; key: string; facts: Map<string, SharedRootFacts | undefined> };
  private reading?: Promise<void>;
  private gen = 0;
  /** When the read the view is of began (performance.now). */
  private from = -1;

  constructor(peers: () => SharedRootPeer[], now: () => number = Date.now) {
    this.peers = peers;
    this.now = now;
  }

  /** w11580: the next view reads the files, however young the last one is. */
  reread(): void {
    this.gen++;
    this.kept = undefined;
    this.memo = undefined;
  }

  /** Whether the next view is of files read after `t` (performance.now). */
  readAfter(t: number): boolean {
    return !!this.kept && this.from > t;
  }

  /** Read the files off the loop, for the views until the next one. Never throws. */
  refresh(): Promise<void> {
    return (this.reading ??= this.readSoon().finally(() => (this.reading = undefined)));
  }

  /** w11820: reread and refresh in one: the views after it are of a read that began now. */
  async readAgain(): Promise<void> {
    for (let tries = 0; tries < 3; tries++) {
      this.reread();
      const gen = this.gen;
      await this.readSoon();
      if (gen === this.gen) return;
    }
  }

  /**
   * w11679: before a delete: the files read anew, by a read that began now, and why what they say cannot be gone by, or undefined.
   * The views that follow are of this read.
   */
  async readForDelete(): Promise<string | undefined> {
    if (!this.peers().length) return undefined;
    this.reread();
    const read = this.readSoon();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), SHARED_ROOT.DELETE_READ_MS)));
    const got = await Promise.race([read, late]).finally(() => clearTimeout(timer));
    return got === 'late' ? LATE : this.tooOld();
  }

  /**
   * w11175: before an old timed run's results go: PeerView.timedHold by a read that began now and a word as young as any delete
   * needs. Unlike readForDelete it does not ask for a link to the other's portal: that daemon knows its own runs without one.
   */
  async timedHoldForDelete(): Promise<string | undefined> {
    const why = await this.readForDelete();
    if (why === LATE) return why;
    const v = this.view();
    return v?.timedHold ?? (v?.at !== undefined && this.now() - v.at > SHARED_ROOT.DELETE_AGE_MS ? `the other daemon on this root last said whether it plays a timed run ${Math.round((this.now() - v.at) / 1000)} s ago` : undefined);
  }

  /** The same for a caller that cannot wait: the files are read here. */
  readForDeleteNow(): string | undefined {
    if (!this.peers().length) return undefined;
    this.reread();
    return this.tooOld();
  }

  private tooOld(): string | undefined {
    const v = this.view();
    if (!v) return undefined;
    if (v.unknown) return v.unknown;
    return v.at !== undefined && this.now() - v.at > SHARED_ROOT.DELETE_AGE_MS ? `the other daemon on this root last said what it holds ${Math.round((this.now() - v.at) / 1000)} s ago` : undefined;
  }

  private async readSoon(): Promise<void> {
    const peers = this.peers();
    if (!peers.length) return;
    const gen = this.gen;
    const from = performance.now();
    const at = this.now();
    const facts = new Map(await Promise.all(peers.map(async (p) => [p.file, await fs.promises.readFile(p.file, 'utf8').then(factsOf, () => undefined)] as const)));
    if (gen !== this.gen) return;
    this.kept = { at, key: keyOf(peers), facts };
    this.from = from;
    this.memo = undefined;
  }

  private look(peers: SharedRootPeer[], key: string, now: number): PeerView {
    const k = this.kept;
    if (k?.key === key && now >= k.at) {
      // w11820: a late one is read again off the loop. Until then the facts read last answer, and peerView judges them by their own
      // age: past MAX_AGE_MS the other daemon is unknown, so everything is kept, as when its file cannot be read.
      if (now - k.at >= SHARED_ROOT.LOOK_KEPT_MS) void this.refresh();
      return peerView(peers, now, (file) => k.facts.get(file));
    }
    this.kept = undefined;
    return peerView(peers, now);
  }

  /** Undefined: this daemon has its root to itself. */
  view(): PeerView | undefined {
    const peers = this.peers();
    if (!peers.length) return undefined;
    const now = this.now();
    const key = keyOf(peers);
    if (this.memo?.key !== key || now - this.memo.at >= SHARED_ROOT.READ_MS || now < this.memo.at) this.memo = { at: now, key, view: this.look(peers, key, now) };
    return this.memo.view;
  }
}

const LATE = "the other daemon's word on this root could not be read in time";
const keyOf = (peers: SharedRootPeer[]) => peers.map((p) => `${p.file}|${!!p.retired}`).join('\n');
