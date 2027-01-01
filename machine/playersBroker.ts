/**
 * The players broker (w5615, stage 2 of w5544; docs/worker-root.md "Per-slot caches and the players broker"). Built players
 * run only from `<root>/players/<sandbox>-<peer>` (docs/worker-root.md 2.5: a stable path, so no firewall prompt). Workers
 * used to fill those folders themselves (the game repo's scripts/nightly/player_slots.py), so any worker could replace the
 * build another sandbox's run was about to start. With daemon.json `sharedLock` "warn" or "on" a worker asks the daemon
 * instead (machine/daemonRpc.ts, from scripts/bench/daemon_rpc.py with FF_PLAYER_BROKER=1):
 * - `players/install` {player, sha?, peer?}: the daemon copies the build into the caller's own slot, a block clone where the
 *   disk has one and never a hard link (a hard link would share the file, and on Windows its label, with the worker's
 *   build), and writes slot.json as player_slots.py does. A slot already holding the same build is kept.
 * - `players/launch` {peer?, args, config?, share?, mute?}: the daemon starts the slot's player, fenced as its timed runs are
 *   (machine/playerFence.ts; on Windows through the Low node copy, so the player runs Low and the worker can end it), with
 *   no credential in its environment, and writes the lease with the caller's session. Answers the pid.
 * - `players/release` {lease}: the caller's own lease goes. `players/status`: the caller's slots.
 * The slot comes from the caller's token (its sandbox), never from the body: a worker reaches only its own two slots.
 * The build must lie in the caller's sandbox, its own temp folder, the nightly folder or a ready entry of this machine's
 * player cache (w6286: `<cache>/<sha>-<os>/player/...` whose build-manifest.json says ok), never in players, the daemon's
 * folder or the secrets, and it is copied with the worker's rights (machine/workerCopy.ts), never the daemon's. Before it
 * writes or deletes in a slot (a folder workers can change under "warn") the broker checks the slot, its player/ and
 * leases/ are plain folders where they should be, and writes no file through a link (w6212 B1, B2).
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { RpcRefused, type Caller } from "./daemonRpc.ts";
import { pinnedOps } from "../server/fsLink.ts";
import { run } from "../server/proc.ts";
import { startCheck } from "../server/startChecks.ts";
import { parseStartTimes, startTimePids, startTimesQuery } from "./processStart.ts";
import { PLAYER_CACHE_ENTRY } from "./playerCache.ts";
import { isLightId } from "./lightFolders.ts";
import { okSandboxId } from "./slotCaches.ts";
import { firstUnplain } from "./lockIn.ts";
import { isLinkAt, linkIn, plainDirAt, real, writeFileSafe, writeNew, type WorkerCopy } from "./workerCopy.ts";
import { steamAskIn, steamAskText, withSteamOff } from "./steamOff.ts";

/** What a running player writes into its own folder (the game's LocalMultiplayerAutomationSessionConfig): not the build. */
export const RUNTIME_FILES = new Set([
  ".ff-local-automation-status.json",
  ".ff-local-automation.json",
]);
export const AUTOMATION_CONFIG = ".ff-local-automation.json";
/** RpcRefused takes the message first; here the status reads first. */
const refuse = (status: number, message: string) =>
  new RpcRefused(message, status);
const MAX_ARGS = 200;
const MAX_ARG = 4096;
/**
 * w7116: players a slot may run at once when a launch asks to share it (body share: true). A nightly scenario has at most
 * three peers (host, a, b): the host in slotK-0 and both clients in slotK-1, as lab.py ran them before the broker (w577).
 */
export const MAX_SHARED_PLAYERS = 2;
/** Under the daemon RPC's 16 KB body (machine/daemonRpc.ts MAX_BODY). */
const MAX_CONFIG = 12 * 1024;

export interface PlayersMarker {
  sha: string;
  fingerprint: string;
  state: "filling" | "ready";
  source: string;
  /** Where the build lands under player/ ('' for an exe's folder, the .app's name for a bundle) and what to start there. */
  lands: string;
  entry: string;
  filled: number;
  used: number;
  /** Written by the daemon's broker (player_slots.py fills a slot of its own otherwise). */
  broker: true;
}

export interface BrokerLaunch {
  exe: string;
  args: string[];
  cwd: string;
  /** The slot folder: the player may write there (its status file), and its run folder. */
  slotDir: string;
  sandbox: string;
  session: string;
  /** The folder of its -logFile, when that lies in the caller's own temp folder: the player writes its log there. */
  logDir?: string;
  /**
   * w9351: the caller's FF_MUTE, as true or false (body `mute`). Absent: muted (w9328). false lets a worker that runs with
   * FF_MUTE=0 hear the player it starts, as its own direct launches do.
   */
  mute?: boolean;
}

export interface PlayersBrokerDeps {
  root: string;
  host: string;
  /** The caller's sandbox folder, from the pool. */
  sandboxPath: (id: string) => string | undefined;
  /** The copy with the worker's rights (machine/workerCopy.ts workerCopier). */
  copy: WorkerCopy;
  removeTree: (dir: string) => Promise<void>;
  /** Where the workers' temp folders are (`ffa-<session>` each; default `<root>/tmp`). */
  tempDir?: string;
  /**
   * w6286: this machine's player cache (machine/playerCache.ts playerCacheRoot), where build_player.sh keeps past builds and
   * most launches take theirs from. Workers write it, as they write nightly, so it opens no more than they could copy: the
   * copy runs with the worker's rights and refuses links (machine/workerCopy.ts), into the caller's own slot only.
   */
  playerCache?: string;
  /** Start the player, fenced, detached; answers its pid or why it was not started. */
  launch: (l: BrokerLaunch) => Promise<{ pid: number } | { refused: string }>;
  /**
   * Whether the local pid names a running process. "eperm" (w9939): the OS has it but would not let the daemon open it (a
   * protected or another user's process; the daemon's own Low-integrity players never answer so), which counts only when its
   * start time says it is the lease's holder.
   */
  alive?: (pid: number) => boolean | "eperm";
  /**
   * w6549: when each of these local pids' processes started (ms since 1970), for those the OS names; a pid left out is
   * one it would not say for. A lease whose pid now belongs to a process that started after the lease was written is a
   * reused pid (Windows hands pids out again soon: lothdesktop/slot3-0's lease named a conhost started an hour after it),
   * so it is dead. Missing (as in tests) or failing, no lease is dropped this way.
   */
  startedAt?: (pids: number[]) => Promise<Map<number, number>>;
  log: (l: string) => void;
  now?: () => number;
  /** The OS the slots' players run on (default process.platform): on win32 a light folder has no slot (w6348). */
  platform?: NodeJS.Platform;
  /**
   * w5615: the shared lock is on, so workers cannot write players: the build is copied (with the worker's rights) into this
   * folder of the caller's own, then moved into the slot by the daemon and locked in place (machine/lockIn.ts), or removed.
   * Both are missing under off and warn, where the copy goes straight into the slot as before.
   */
  stageDir?: (sandbox: string) => string;
  lockIn?: (dst: string) => Promise<boolean>;
}

const inside = (p: string, dir: string) => {
  const r = path.relative(dir, p);
  return r === "" || (!!r && !r.startsWith("..") && !path.isAbsolute(r));
};
const alive0 = (pid: number): boolean | "eperm" => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM" ? "eperm" : false;
  }
};

/**
 * w9939: how old a local lease may be and still count when its pid's start time cannot be read (the start-time query left
 * the pid out, or failed). A broker player ends long before this; lothdesktop/slot2-0 had a 5-day-old lease whose pid Windows
 * had given a process WMI names no CreationDate for, and it refused every install.
 */
export const UNKNOWN_START_LEASE_MS = 24 * 3600_000;

/** How far a process may seem to start after its lease was written and still be the lease's own (clocks round). */
export const REUSE_SLACK_MS = 2000;

/**
 * w6549: when the processes with these pids started, from one query (the daemon's start-time lookup for the broker).
 * Windows: Win32_Process CreationDate, which WMI answers for any process, even one the daemon may not open (process.kill
 * answers EPERM for those). Elsewhere: ps lstart. A pid that is gone, or whose time does not parse, is left out.
 *
 * w7716: a query that did not answer within `timeoutMs` throws (the broker then counts every lease, as when the OS will
 * not say). Before, it answered an empty map, like an answer that names none of the pids, so a stalled WMI read as a wrong answer.
 */
export async function processStartTimes(
  pids: number[],
  platform: NodeJS.Platform = process.platform,
  timeoutMs: number = START_TIMES_TIMEOUT_MS,
): Promise<Map<number, number>> {
  const ok = startTimePids(pids);
  if (!ok.length) return new Map();
  // w7143: the query and its parsing are shared with the update lock (machine/processStart.ts); here it runs on the spawn thread.
  const q = startTimesQuery(ok, platform);
  const r = await run(q.cmd, q.args, { env: q.env, timeoutMs, ...(platform === "win32" ? { probe: "player start times" } : {}) });
  if (r.timedOut) throw new Error(`the start-time query (${q.cmd}) did not answer in ${Math.round(timeoutMs / 1000)} s`);
  return parseStartTimes(r.stdout, platform);
}

/** How long the daemon waits for the start-time query. Windows' WMI can stall for tens of seconds on a loaded machine (w7716). */
export const START_TIMES_TIMEOUT_MS = 30_000;

/** The folder to mirror, where it lands under player/, and the entry to start (player_slots.py split_player). */
export function splitPlayer(player: string): {
  src: string;
  lands: string;
  entry: string;
} {
  const p = path.resolve(player.replace(/[\\/]+$/, ""));
  if (p.endsWith(".app"))
    return { src: p, lands: path.basename(p), entry: path.basename(p) };
  if (/\.(exe|x86_64)$/i.test(p))
    return { src: path.dirname(p), lands: "", entry: path.basename(p) };
  throw refuse(
    400,
    `players/install: player is a built player's .exe, .x86_64 or .app, not ${path.basename(p)}`,
  );
}

/**
 * Which build a folder holds: every file's relative path, size and modification time (never its content: 2-3 GB), the
 * runtime files left out. Not player_slots.py's fingerprint: a slot the broker filled is reused only by the broker.
 */
export function buildKey(tree: string): string {
  const h = createHash("sha256");
  const files: string[] = [];
  const walk = (rel: string) => {
    let es: fs.Dirent[] = [];
    try {
      es = fs.readdirSync(path.join(tree, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of es) {
      const r = rel ? path.join(rel, e.name) : e.name;
      if (RUNTIME_FILES.has(e.name)) continue;
      if (e.isDirectory()) walk(r);
      else files.push(r);
    }
  };
  if (fs.statSync(tree).isDirectory()) walk("");
  for (const r of files.sort()) {
    const st = fs.lstatSync(path.join(tree, r));
    h.update(
      `${r.replace(/\\/g, "/")}\0${st.size}\0${Math.trunc(st.mtimeMs)}\0`,
    );
  }
  return `broker-v1-${h.digest("hex").slice(0, 32)}`;
}

/** The Mac bundle's executable (Contents/MacOS/<CFBundleExecutable>, the only file there in a Unity build). */
export function bundleExe(app: string): string {
  const dir = path.join(app, "Contents", "MacOS");
  const files = fs.readdirSync(dir).filter((n) => !n.startsWith("."));
  if (files.length !== 1)
    throw refuse(
      409,
      `players/launch: ${dir} holds ${files.length} files, not one executable`,
    );
  return path.join(dir, files[0]);
}

/**
 * w6348: on Windows a light agent folder (agentN, machine/lightFolders.ts) has no player slot that can start. Windows Firewall
 * rules name one exact program path, and the worker install's elevated firewall step (scripts/worker/firewall.ps1, w1742)
 * makes them for the game sandboxes' slotK-0/-1 only; light folders are numbered as agents start (agent1..agent999), so no
 * fixed rule list covers them, and the game repo's player_slots.py refuses a player with no rule. So the broker refuses
 * install and launch for them up front, saying where to run instead. Linux and macOS have no per-path rule: they go on.
 */
export const lightSlotRefusal = (sandbox: string, slot: string) =>
  `players: ${sandbox} is a light agent folder, and on Windows its slot ${slot} can start no player: ` +
  `the worker install's firewall step makes allow rules only for the game sandboxes' slots (slotK-0/-1), ` +
  `so player_slots.py would refuse it for a missing firewall rule. Run the player from a game sandbox ` +
  `(a request that needs a sandbox, not only an agent slot) (w6348)`;

export type PlayersRpcHandler = (c: Caller, b: Record<string, unknown>) => unknown;

export function playersRpcHandlers(d: PlayersBrokerDeps): Record<string, PlayersRpcHandler> {
  return playersBroker(d).handlers;
}

/**
 * The broker's RPC handlers, and its sweep of every slot's leases (w9939): sweepLeases reads each players/<slot>/leases
 * the way a call does, so a dead local lease is removed even in a slot nobody calls about. Answers how many it removed.
 */
export function playersBroker(d: PlayersBrokerDeps): {
  handlers: Record<string, PlayersRpcHandler>;
  sweepLeases: () => Promise<number>;
} {
  const now = () => (d.now ?? Date.now)();
  const alive = d.alive ?? alive0;
  const players = path.join(d.root, "players");
  let chain: Promise<unknown> = Promise.resolve();
  /** One install or launch at a time: they share the slot folders and the daemon has one view of them. */
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const p = chain.then(f, f);
    chain = p.catch(() => undefined);
    return p;
  };
  const slotOf = (c: Caller, b: Record<string, unknown>) => {
    if (!okSandboxId(c.sandbox))
      throw refuse(403, "players: only a sandbox worker has player slots");
    const peer = b.peer === undefined ? 0 : b.peer;
    if (peer !== 0 && peer !== 1) throw refuse(400, "players: peer is 0 or 1");
    const name = `${c.sandbox}-${peer}`;
    if (isLightId(c.sandbox) && (d.platform ?? process.platform) === "win32") throw refuse(409, lightSlotRefusal(c.sandbox, name));
    return { name, dir: path.join(players, name), sandbox: c.sandbox };
  };
  const readMarker = (dir: string): PlayersMarker | undefined => {
    try {
      return JSON.parse(
        fs.readFileSync(path.join(dir, "slot.json"), "utf8"),
      ) as PlayersMarker;
    } catch {
      return undefined;
    }
  };
  const writeJson = (file: string, data: unknown) =>
    writeFileSafe(file, JSON.stringify(data, null, 1));
  /**
   * B2: the slot is a plain folder at players/<name> (players itself one at <root>/players), with nothing in it a link,
   * and its player/ and leases/ plain folders where they are. Made when `make` and missing. Refuses otherwise.
   */
  const isLink = isLinkAt; // lstat or the parent's Dirent: a \??\Global\ junction too (w6247)
  const plainSlot = (slot: { name: string; dir: string }, make: boolean) => {
    const bad = (why: string) =>
      refuse(409, `players: ${slot.name} ${why}; the broker writes nothing through a link or junction (w6212)`);
    const there = (p: string) => fs.existsSync(p) || isLink(p);
    if (!make && !there(players)) return; // nothing installed yet: nothing to write through
    if (make && !there(players)) fs.mkdirSync(players, { recursive: true });
    if (!plainDirAt(players, d.root, "players")) throw bad("lies under a players folder that is a link");
    // each folder is checked before the broker makes anything in it, never after
    if (make && !there(slot.dir)) fs.mkdirSync(slot.dir);
    if (!there(slot.dir)) return;
    if (!plainDirAt(slot.dir, players, slot.name)) throw bad("is a link or junction, not a folder");
    for (const e of fs.readdirSync(slot.dir, { withFileTypes: true }))
      if (e.isSymbolicLink()) throw bad(`holds a link (${e.name})`);
    for (const sub of ["leases", "player"]) {
      const p = path.join(slot.dir, sub);
      if (fs.existsSync(p) && !plainDirAt(p, slot.dir, sub)) throw bad(`has ${sub}/ as a link`);
    }
    if (make && !there(path.join(slot.dir, "leases"))) fs.mkdirSync(path.join(slot.dir, "leases"));
  };
  /** Dead leases the broker could not remove, logged once each (w9939). */
  const unremovedLogged = new Set<string>();
  /** When the broker last logged a start-time query that failed (w7716): at most once every 10 minutes. */
  let queryFailLogged = -Infinity;
  /**
   * The slot's live leases (player_slots.py live_leases: a lease whose pid is gone is dead; w6549: so is one whose pid now
   * names a process started after the lease was written).
   *
   * w9939: a dead local lease is removed here, so none is left to block the slot later (nothing else sweeps them: only the
   * python launcher's clean end releases one, and lothdesktop/slot2-0 held 55 from four days). With the start-time lookup
   * on, a local lease whose pid's start the OS will not name is dead too when its pid answered only EPERM, or when it is
   * older than UNKNOWN_START_LEASE_MS: a reused pid of a protected process (no CreationDate in WMI) kept one alive for days.
   * Another computer's lease is never judged or removed here.
   */
  const liveLeases = async (dir: string) => (await judgeLeases(dir)).live;
  /** liveLeases, and how many dead ones it removed. */
  const judgeLeases = async (dir: string, tries = 3): Promise<{ live: Lease[]; removed: number }> => {
    const ld = path.join(dir, "leases");
    const files = await startCheck("soon", "leaseFiles", ld);
    const out: Lease[] = [];
    /** Per local lease: its holder's recorded start (pid_created, exact), or the latest moment it was written (after). */
    const written = new Map<string, { at: number; exact: boolean; eperm: boolean }>();
    /** Local leases found dead, with why: removed below. */
    const dead: { file: string; why: string }[] = [];
    for (const { name: n, text, mtimeMs } of files) {
      try {
        const l = JSON.parse(text) as {
          pid?: number;
          session?: string;
          host?: string;
          time?: number;
          held?: number;
          pid_created?: number;
        };
        const local = !l.host || l.host === d.host;
        if (!Number.isInteger(l.pid)) continue;
        const a = local ? alive(l.pid!) : true;
        if (!a) {
          dead.push({ file: n, why: `pid ${l.pid} is gone` });
          continue;
        }
        // player_slots.py records its holder's start as pid_created (holder_alive compares it the same way). Otherwise
        // the lease was written after its player started: the latest of its time, its held (player_slots.py takes the
        // slot first and sets held when hold() records the player) and the file's own time, so a later write can never
        // make a live player's lease look reused (w6561's review).
        const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x * 1000 : undefined);
        const created = num(l.pid_created);
        if (local)
          written.set(n, {
            ...(created !== undefined
              ? { at: created, exact: true }
              : { at: Math.max(num(l.time) ?? 0, num(l.held) ?? 0, mtimeMs), exact: false }),
            eperm: a === "eperm",
          });
        out.push({
          file: n,
          pid: l.pid!,
          ...(l.session ? { session: l.session } : {}),
          ...(l.host ? { host: l.host } : {}),
        });
      } catch {
        // half-written
      }
    }
    let live = out;
    if (d.startedAt && written.size) {
      let born: Map<number, number> | undefined;
      try {
        born = await d.startedAt(out.filter((l) => written.has(l.file)).map((l) => l.pid));
      } catch (e) {
        // w7716: a stalled WMI shows here, where a slow query matters, not in a unit test's time.
        if (now() - queryFailLogged > 10 * 60_000) {
          queryFailLogged = now();
          d.log(`players broker: the start-time query failed, so every lease with a live pid counts unless it is past the bounds (w6549, w7716, w9939): ${(e as Error).message}`);
        }
      }
      live = out.filter((l) => {
        const w = written.get(l.file);
        if (w === undefined) return true;
        const b = born?.get(l.pid);
        if (b === undefined) {
          // w9939: the start time cannot be read (left out, or the query failed): only EPERM, or a lease past the bound, is dead
          const age = now() - w.at;
          if (w.eperm)
            dead.push({ file: l.file, why: `pid ${l.pid} answers only EPERM and its start time cannot be read${born ? "" : " (the query failed)"}` });
          else if (age > UNKNOWN_START_LEASE_MS)
            dead.push({ file: l.file, why: `pid ${l.pid}'s start time cannot be read${born ? "" : " (the query failed)"} and the lease is ${Math.round(age / 3600_000)} h old` });
          else return true;
          return false;
        }
        if (w.exact ? Math.abs(b - w.at) <= REUSE_SLACK_MS : b <= w.at + REUSE_SLACK_MS) return true;
        dead.push({
          file: l.file,
          why: `pid ${l.pid} now names a process started ${new Date(b).toISOString()}, ${w.exact ? "not its holder's start" : "after the lease"} (${new Date(w.at).toISOString()}) (w6549)`,
        });
        return false;
      });
    }
    let removed = 0;
    /** One was written again since it was read: its new holder is judged too. */
    let again = false;
    for (const x of dead) {
      const f = path.join(ld, x.file);
      try {
        // Checked and removed in one step off the event loop: one written again since it was judged is its new holder's.
        if (!(await startCheck("soon", "dropLease", f, files.find((y) => y.name === x.file)!.text))) {
          again = true;
          continue;
        }
        removed++;
        d.log(`players broker: ${path.basename(dir)}'s lease ${x.file} is dead: ${x.why}; removed it (w9939)`);
      } catch (e) {
        if (!unremovedLogged.has(f)) {
          unremovedLogged.add(f);
          d.log(`players broker: ${path.basename(dir)}'s lease ${x.file} is dead (${x.why}) but could not be removed: ${(e as Error).message} (w9939)`);
        }
      }
    }
    if (again && tries > 1) {
      const next = await judgeLeases(dir, tries - 1);
      return { live: next.live, removed: removed + next.removed };
    }
    return { live, removed };
  };
  const ownTemp = (c: Caller) =>
    path.join(d.tempDir ?? path.join(d.root, "tmp"), `ffa-${c.session.replace(/[^\w-]/g, "").slice(0, 40)}`);
  const allowedSource = (c: Caller, src: string): boolean => {
    const s = real(src);
    const closed = [
      players,
      path.join(d.root, "daemon"),
      path.join(d.root, "secrets"),
    ].map(real);
    if (closed.some((x) => inside(s, x))) return false;
    const sb = c.sandbox ? d.sandboxPath(c.sandbox) : undefined;
    // M1: the caller's own temp folder, not every session's.
    const open = [sb, c.session ? ownTemp(c) : undefined, path.join(d.root, "nightly")]
      .filter((x): x is string => !!x)
      .map(real);
    return open.some((x) => inside(s, x)) || cacheEntryPlayer(s);
  };
  /**
   * w11176: a slot filled from a cached player is a use of that player, so its last-used is written as player_cache.py's touch
   * writes it; without it the build a slot runs looked as old as its last cache hit, to the clean-up's rule and to the cache's
   * own eviction. Nothing outside a ready entry is written (pinnedOps: the folder checked is the one written, whatever a worker
   * swaps in meanwhile), a link at the entry or the file is never followed, and a failure
   * only leaves the older time.
   */
  const touchCacheEntry = async (src: string): Promise<void> => {
    try {
      const s = real(src);
      if (!cacheEntryPlayer(s)) return;
      const cache = real(d.playerCache!);
      const entry = path.join(cache, path.relative(cache, s).split(/[\\/]/)[0]!);
      if (isLinkAt(entry)) return;
      const text = `${new Date(now()).toISOString()}\n`;
      await pinnedOps(cache, entry, {}, [{ op: "write", name: "last-used", text, rename: true }]);
    } catch (e) {
      d.log(`players broker: the last use of the cached player ${src} was not written: ${(e as Error).message} (w11176)`);
    }
  };
  /** w6286: `s` is inside the player/ folder of a ready player-cache entry (as playerCache.ts readPlayerCache reports them). */
  const cacheEntryPlayer = (s: string): boolean => {
    if (!d.playerCache || !fs.existsSync(d.playerCache)) return false;
    const cache = real(d.playerCache);
    if (!inside(s, cache)) return false;
    const [key, sub] = path.relative(cache, s).split(/[\\/]/);
    if (!key || !PLAYER_CACHE_ENTRY.test(key) || sub !== "player") return false;
    // w6293 review: the daemon reads the manifest with its own rights, so only a plain file, never through a link (a link
    // would tell a worker whether a file only the daemon reads is JSON with status ok). The open file must still be the
    // one lstat saw, so a link swapped in between is refused too.
    const file = path.join(cache, key, "build-manifest.json");
    let fd: number | undefined;
    try {
      const before = fs.lstatSync(file, { bigint: true });
      if (!before.isFile() || isLinkAt(file)) return false;
      fd = fs.openSync(file, "r");
      const open = fs.fstatSync(fd, { bigint: true });
      if (open.ino !== before.ino || open.dev !== before.dev) return false;
      const m = JSON.parse(fs.readFileSync(fd, "utf8")) as { status?: unknown };
      return m.status === "ok";
    } catch {
      return false;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };

  const handlers: Record<string, PlayersRpcHandler> = {
    "players/status": async (c) => {
      if (!okSandboxId(c.sandbox))
        throw refuse(403, "players: only a sandbox worker has player slots");
      return {
        slots: await Promise.all(
          [0, 1].map(async (peer) => {
            const dir = path.join(players, `${c.sandbox}-${peer}`);
            return {
              slot: path.basename(dir),
              dir,
              marker: readMarker(dir) ?? null,
              leases: await liveLeases(dir),
            };
          }),
        ),
      };
    },

    "players/install": (c, b) =>
      serial(async () => {
        const slot = slotOf(c, b);
        if (typeof b.player !== "string" || !path.isAbsolute(b.player))
          throw refuse(
            400,
            "players/install: player is the absolute path of a built player",
          );
        const sha = typeof b.sha === "string" ? b.sha.slice(0, 64) : "";
        const { src, lands, entry } = splitPlayer(b.player);
        if (
          !fs.existsSync(src) ||
          !fs.existsSync(path.join(src, lands ? "" : entry))
        )
          throw refuse(404, `players/install: no player at ${b.player}`);
        if (!allowedSource(c, src))
          throw refuse(
            403,
            `players/install: ${src} is not in your sandbox, your own temp folder, the nightly folder or a ready player-cache entry's player folder`,
          );
        const fingerprint = buildKey(src);
        plainSlot(slot, true);
        const m = readMarker(slot.dir);
        const dst = path.join(slot.dir, "player");
        if (
          m?.broker &&
          m.state === "ready" &&
          m.sha === sha &&
          m.fingerprint === fingerprint &&
          m.entry === entry &&
          fs.existsSync(path.join(dst, lands ? entry : entry))
        ) {
          m.used = now();
          writeJson(path.join(slot.dir, "slot.json"), m);
          await touchCacheEntry(src);
          return {
            slot: slot.name,
            slotDir: slot.dir,
            player: path.join(dst, entry),
            filled: false,
            build: fingerprint,
          };
        }
        const live = await liveLeases(slot.dir);
        if (live.length)
          throw refuse(
            409,
            `players/install: ${slot.name} holds a running player (pid ${live.map((l) => l.pid).join(", ")}); end it or use the other peer's slot`,
          );
        plainSlot(slot, false);
        for (const n of fs.readdirSync(slot.dir))
          if (n.startsWith("trash-"))
            await d.removeTree(path.join(slot.dir, n)).catch(() => undefined);
        if (fs.existsSync(dst)) {
          const trash = path.join(slot.dir, `trash-${now()}-${process.pid}`);
          try {
            fs.renameSync(dst, trash);
          } catch (e) {
            throw refuse(
              409,
              `players/install: ${slot.name}'s player folder is in use (${(e as Error).message})`,
            );
          }
          await d.removeTree(trash).catch(() => undefined);
        }
        const marker: PlayersMarker = {
          sha,
          fingerprint,
          state: "filling",
          source: src,
          lands,
          entry,
          filled: now(),
          used: now(),
          broker: true,
        };
        writeJson(path.join(slot.dir, "slot.json"), marker);
        const t0 = now();
        // Under "on" the copy lands in the caller's own stage first: a worker cannot write the slot (w5615).
        const stageRoot = d.stageDir?.(slot.sandbox);
        const into = stageRoot ? path.join(stageRoot, `.ff-player-${process.pid}-${now()}`) : dst;
        try {
          plainSlot(slot, false);
          if (stageRoot) {
            fs.mkdirSync(stageRoot, { recursive: true });
            if (!plainDirAt(stageRoot, d.root, path.relative(d.root, stageRoot)))
              throw new Error(`${stageRoot} is a link or junction, or lies below one (w6212)`);
          }
          if (lands) {
            fs.mkdirSync(into);
            await d.copy(src, path.join(into, lands), { links: "refuse" });
          } else await d.copy(src, into, { links: "refuse" });
          for (const r of RUNTIME_FILES)
            fs.rmSync(path.join(lands ? path.join(into, lands) : into, r), {
              force: true,
            });
          if (stageRoot) {
            plainSlot(slot, false);
            // One disk (both lie in the root): a rename. Across disks it fails, and the install with it.
            fs.renameSync(into, dst);
            if (!(await d.lockIn!(dst))) throw new Error("the copy held a link or a file with a second name; removed again");
          }
        } catch (e) {
          if (stageRoot) await d.removeTree(into).catch(() => undefined);
          await d.removeTree(dst).catch(() => undefined);
          fs.rmSync(path.join(slot.dir, "slot.json"), { force: true });
          throw refuse(
            500,
            `players/install: copying ${src} into ${slot.name} failed: ${(e as Error).message.split("\n")[0]}`,
          );
        }
        marker.state = "ready";
        plainSlot(slot, false);
        writeJson(path.join(slot.dir, "slot.json"), marker);
        await touchCacheEntry(src);
        d.log(
          `players broker: ${c.session} installed ${src} into ${slot.name} in ${((now() - t0) / 1000).toFixed(1)} s (w5615)`,
        );
        return {
          slot: slot.name,
          slotDir: slot.dir,
          player: path.join(dst, entry),
          filled: true,
          build: fingerprint,
        };
      }),

    "players/launch": (c, b) =>
      serial(async () => {
        const slot = slotOf(c, b);
        plainSlot(slot, false);
        const m = readMarker(slot.dir);
        if (!m?.broker || m.state !== "ready")
          throw refuse(
            409,
            `players/launch: ${slot.name} holds no build the broker installed; players/install first`,
          );
        const args = b.args === undefined ? [] : b.args;
        if (
          !Array.isArray(args) ||
          args.length > MAX_ARGS ||
          !args.every(
            (a) =>
              typeof a === "string" && a.length <= MAX_ARG && !a.includes("\0"),
          )
        )
          throw refuse(
            400,
            `players/launch: args is a list of at most ${MAX_ARGS} strings, each at most ${MAX_ARG} characters`,
          );
        // w11878: no game an agent starts uses Steam
        const ask = steamAskIn(args as string[]);
        if (ask) throw refuse(403, `players/launch: ${steamAskText(ask)}`);
        const top = path.join(slot.dir, "player", m.entry);
        if (!fs.existsSync(top))
          throw refuse(
            409,
            `players/launch: ${top} is gone; players/install again`,
          );
        if (b.share !== undefined && typeof b.share !== "boolean")
          throw refuse(400, "players/launch: share is true or false");
        if (b.mute !== undefined && typeof b.mute !== "boolean")
          throw refuse(400, "players/launch: mute is true or false");
        // L1: one running player per slot (it shares the slot's automation config and status file).
        const running = await liveLeases(slot.dir);
        const pids = () => running.map((l) => l.pid).join(", ");
        // w7116: opt-in, a second player of the caller's own run in the slot: a three-peer scenario's two clients both
        // start from slotK-1 (its firewall rule is per exe path, so it needs no new rule). Only with no automation config
        // (each such player reads its whole setup from its arguments), only beside the caller's own session's players,
        // and at most MAX_SHARED_PLAYERS. Without share, or from an older lab.py, L1 refuses as before.
        if (running.length && b.share !== true)
          throw refuse(
            409,
            `players/launch: ${slot.name} already runs a player (pid ${pids()}); end it or use the other peer's slot`,
          );
        if (linkIn(path.join(slot.dir, "player")))
          throw refuse(409, `players/launch: ${slot.name}'s player holds a link now; players/install again (w6212)`);
        // w5615: under "on" every file has one name too (a hard link would share it with a folder a worker writes).
        if (d.lockIn && firstUnplain(path.join(slot.dir, "player")))
          throw refuse(409, `players/launch: ${slot.name}'s player holds a link or a file with a second name; players/install again (w5615)`);
        const exe = m.entry.endsWith(".app") ? bundleExe(top) : top;
        // The game reads its automation config from the folder above its data folder: the exe's folder, or the .app.
        const projectRoot = m.entry.endsWith(".app") ? top : path.dirname(top);
        if (running.length) {
          const shareRefused = (why: string) =>
            refuse(409, `players/launch: ${slot.name} already runs a player (pid ${pids()}) and cannot share it: ${why} (w7116)`);
          if (running.length >= MAX_SHARED_PLAYERS)
            throw shareRefused(`a slot runs at most ${MAX_SHARED_PLAYERS} players`);
          if (running.some((l) => l.session !== c.session))
            throw shareRefused("only beside players this session started");
          if (b.config !== undefined)
            throw shareRefused("a shared launch takes no config");
          if (fs.existsSync(path.join(projectRoot, AUTOMATION_CONFIG)))
            throw shareRefused("the running player was started with an automation config");
          d.log(`players broker: ${c.session} shares ${slot.name} with pid ${pids()} (w7116)`);
        }
        if (b.config !== undefined) {
          if (typeof b.config !== "string" || b.config.length > MAX_CONFIG)
            throw refuse(
              400,
              `players/launch: config is the automation config's JSON text, at most ${MAX_CONFIG} bytes`,
            );
          try {
            JSON.parse(b.config);
          } catch {
            throw refuse(400, "players/launch: config is not JSON");
          }
          writeNew(path.join(projectRoot, AUTOMATION_CONFIG), b.config);
        } else
          fs.rmSync(path.join(projectRoot, AUTOMATION_CONFIG), { force: true });
        const r = await d.launch({
          exe,
          args: withSteamOff(args as string[]),
          cwd: path.dirname(exe),
          slotDir: slot.dir,
          sandbox: slot.sandbox,
          session: c.session,
          ...logDirOf(args as string[], ownTemp(c)),
          ...(b.mute === false ? { mute: false } : {}),
        });
        if ("refused" in r) throw refuse(503, `players/launch: ${r.refused}`);
        const t = now();
        const lease = path.join(
          slot.dir,
          "leases",
          `${d.host}-${r.pid}-${randomBytes(4).toString("hex")}.json`,
        );
        writeJson(lease, {
          pid: r.pid,
          host: d.host,
          sandbox: d.sandboxPath(slot.sandbox) ?? slot.sandbox,
          sha: m.sha,
          build: m.fingerprint,
          time: t / 1000,
          when: new Date(t).toISOString().slice(0, 19),
          session: c.session,
          broker: true,
        });
        m.used = t;
        writeJson(path.join(slot.dir, "slot.json"), m);
        d.log(
          `players broker: ${c.session} started ${exe} in ${slot.name} as pid ${r.pid} (w5615)`,
        );
        return {
          pid: r.pid,
          exe,
          lease,
          slot: slot.name,
          build: m.fingerprint,
        };
      }),

    "players/release": (c, b) => {
      if (!okSandboxId(c.sandbox))
        throw refuse(403, "players: only a sandbox worker has player slots");
      if (typeof b.lease !== "string")
        throw refuse(
          400,
          "players/release: lease is the path players/launch answered",
        );
      const name = path.basename(b.lease);
      for (const peer of [0, 1]) {
        const f = path.join(players, `${c.sandbox}-${peer}`, "leases", name);
        if (path.resolve(b.lease) !== path.resolve(f) || !fs.existsSync(f))
          continue;
        let session: string | undefined;
        try {
          session = (
            JSON.parse(fs.readFileSync(f, "utf8")) as { session?: string }
          ).session;
        } catch {
          // unreadable: the caller's own slot, so it may go
        }
        if (session && session !== c.session)
          throw refuse(
            403,
            "players/release: another session holds that lease",
          );
        fs.rmSync(f, { force: true });
        return { had: true };
      }
      return { had: false };
    },
  };
  const sweepLeases = async () => {
    let removed = 0;
    for (const s of await startCheck("sweep", "playerSlots", d.root)) {
      const slotDir = path.join(players, s);
      if (!(await startCheck("sweep", "holdsLeases", slotDir))) continue;
      // in the broker's one queue, so an install or launch in that slot never reads it half-swept
      removed += await serial(async () => (await judgeLeases(slotDir)).removed);
    }
    return removed;
  };
  return { handlers, sweepLeases };
}

const leaseCount = (dir: string): number => {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith(".json")).length;
  } catch {
    return 0;
  }
};

interface Lease {
  file: string;
  pid: number;
  session?: string;
  host?: string;
}

/** Each lease file of a slot's leases folder with its text and time; one that goes meanwhile is left out. */
export function leaseFiles(dir: string): { name: string; text: string; mtimeMs: number }[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      const f = path.join(dir, name);
      return [{ name, text: fs.readFileSync(f, "utf8"), mtimeMs: fs.statSync(f).mtimeMs }];
    } catch {
      return [];
    }
  });
}

/** Removes a lease that still holds `text` (or is gone already): true. One written again since stays: false. */
export function dropLease(file: string, text: string): boolean {
  let now: string | undefined;
  try {
    now = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (now !== undefined && now !== text) return false;
  fs.rmSync(file, { force: true });
  return true;
}

/** The player slots in `<root>/players`; none when that is a link or cannot be read. */
export function playerSlots(root: string): string[] {
  const players = path.join(root, "players");
  if (!plainDirAt(players, root, "players")) return [];
  try {
    return fs
      .readdirSync(players, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** Whether player slot `slotDir` holds a lease in a leases folder of its own, not a link. */
export function holdsLeases(slotDir: string): boolean {
  const dir = path.join(slotDir, "leases");
  return plainDirAt(dir, slotDir, "leases") && leaseCount(dir) > 0;
}

/** The environment a broker-started player gets: no credential (editorEnv.ts's rule), the display, the sandbox's data root. */
export const PLAYER_DISPLAY_ENV = [
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "XAUTHORITY",
  "LANG",
  "LC_ALL",
  "SHELL",
  "LOGNAME",
  "PULSE_SERVER",
  "TMPDIR",
];

/** The -logFile folder of a launch when it lies in the caller's own temp folder `own` (M1: not another session's), else nothing. */
export function logDirOf(args: string[], own: string): { logDir?: string } {
  const i = args.findIndex((a) => a.toLowerCase() === "-logfile");
  const f = i >= 0 ? args[i + 1] : undefined;
  if (!f || !path.isAbsolute(f)) return {};
  const dir = real(path.dirname(f));
  return inside(dir, real(own)) ? { logDir: dir } : {};
}
