/**
 * w5616 (stage 3 of w5544, approved by lothsahn): the per-slot write fence on macOS and Linux. Today a sandbox worker
 * may write every folder of the worker root that workers write (lowIntegrity.ts openChildren), so one sandbox can write
 * another's checkout, temp and caches. With the per-slot fence a worker writes only its own slot's folders
 * (slotWriteSet), the transcript rules of the transcript lock, the devices and the named exceptions outside the root.
 *
 * daemon.json `slotFence` (`ops_worker machine_update slot_fence`): "off" (unset, and the recovery) does nothing; "warn"
 * watches the root folders the per-slot fence would close to every worker (slotFenceWatched) and logs each change there,
 * refusing nothing (lothsahn's lockout rule: warn-only first); "on" is the enforcing fence, a later change: until it lands
 * this build runs "on" as "warn" and says so. Windows gets no per-slot fence (lothsahn: "Stop after stage 3 on
 * Windows"): the setting does nothing there.
 *
 * What the warn watch can and cannot tell: Linux gives an unprivileged reader no writer for a file event (inotify names
 * no process; fanotify's pid needs CAP_SYS_ADMIN), so a line means "this changed", whoever wrote it: a worker, an editor
 * (Linux editors start unfenced: docs/worker-root.md, `editorFence`) or the daemon outside the folders whose writes it
 * marks as its own (slotCaches.ts DaemonWrites). It does not watch the slots' own folders, so a write into a peer slot
 * is not seen; the enforcing fence refuses that (measured: w5600 on m5, w5601 on biscuit).
 */
import fs from 'node:fs';
import path from 'node:path';
import { SLOT_HOMES_CHILD } from '../server/claudeHome.ts';
import { buildGateClaimsDir, buildGateDir } from './buildGate.ts';
import { sessionTempDir } from '../server/cleanup.ts';
import { editorHomeDir, EDITOR_HOMES_CHILD } from './editorHome.ts';
import { isLightId, LIGHT_DIR } from './lightFolders.ts';
import { sandboxGameDataDir } from './gameData.ts';
import { procsMailbox } from './procsBroker.ts';
import { sharedLockParents } from './sharedLockPaths.ts';
import { shellGroupsDir, shellGroupsSlotDir, shellZdotdir } from './shellGroups.ts';
import { sharedLockedFolders, slotCacheDir, SLOTS_CHILD, watchShared, type SharedWatchOptions } from './slotCaches.ts';
import { STORE_CHILD } from './storeLock.ts';
import { WORKER_HOMES_CHILD, workerHomeDir } from '../server/workerIsolation.ts';
import { ROOT_SPOOL_DIR, testHistorySlotDir } from './testHistorySpool.ts';
import { LOCKED_CHILDREN } from './writeLock.ts';

export type SlotFenceSetting = 'off' | 'warn' | 'on';

/** daemon.json `slotFence` as a setting: anything but "warn" or "on" is "off". */
export function slotFenceSetting(v: unknown): SlotFenceSetting {
  return v === 'warn' || v === 'on' ? v : 'off';
}

/** What this build runs for the asked setting: Windows runs nothing (macOS and Linux only). */
export function slotFenceMode(asked: SlotFenceSetting, platform: NodeJS.Platform = process.platform): SlotFenceSetting {
  if (asked === 'off' || platform === 'win32') return 'off';
  return asked;
}

/** The daemon's start line for the setting; undefined when off. */
export function slotFenceLine(asked: SlotFenceSetting, platform: NodeJS.Platform = process.platform): string | undefined {
  if (asked === 'off') return undefined;
  if (platform === 'win32') return `slot fence: ${asked} asked, but the per-slot fence is macOS and Linux only (Windows has none); nothing is watched`;
  if (asked === 'on') return `slot fence: on (w5616): each sandbox agent under the worker fence writes only its own slot's folders in ${SLOT_CLOSED_CHILDREN.join(', ')}, and in ${Object.entries(SLOT_PARTLY_CHILDREN).map(([c, n]) => `${c} (but ${n.join(', ')}, where each slot has its own)`).join(' and ')}; the other worker folders stay open to every worker (docs/worker-fence.md, "The enforcing fence"). Each change in the closed folders is still logged (an editor's or the daemon's). Undo: slot_fence off and a daemon restart`;
  return `slot fence: warn only (w5616): nothing is refused; each change in the root folders the per-slot fence would close to every sandbox worker (all but each slot's sandbox, temp, cache clones, game data and transcripts) is logged once an hour per folder (at a watched folder's top, once an hour per name, at most ${TOP_NAMES_PER_HOUR} names an hour). The watch cannot tell who wrote it (a worker, an unfenced editor or the daemon). Undo: slot_fence off and a daemon restart`;
}

export interface SlotWriteSetInput {
  root: string;
  sandbox: string;
  /** The sandboxes folder (daemon.json `sandboxRoot`); `<root>/sandboxes` when unset. */
  sandboxRoot?: string;
  /** The agents' temp root (daemon.json `tempDir`); `<root>/tmp` when unset. */
  tempDir?: string;
  /** The game data base (FF_GAME_DATA_DIR of the daemon); `<root>/gamedata` when unset. */
  gameDataBase?: string;
  /** The sessions running in the slot: each has its own temp folder (`ffa-<id>`). */
  sessions?: string[];
  /** The Unity slots mailbox (FF_UNITY_SLOTS, `<root>/unity-slots`); with it the set holds the slot's folders in it. */
  slotsDir?: string;
  /**
   * A session in the slot works a nightly-run request (the portal marks it exempt "nightly", machine/benchState.ts; the same
   * mark machine/longRuns.ts checks): the slot also writes `<root>/nightly-history`, the night's history and lab lock.
   */
  nightly?: boolean;
  /**
   * w5616 (lease stage 3): the ffu slots (`slot<N>`) its sessions hold under daemon.json `ffuSlotLease` (slots.json, ffuSlots.ts
   * heldSlots): each is `<root>/ffu-sandboxes/<slot>`, its checkout, target and cargo home. A name that is no slot id adds nothing.
   */
  ffuSlots?: string[];
}

/** A sandbox id as the portal makes them (server/machines.ts SANDBOX_ID): lower case, digits and `-`, at most 40. */
export const SLOT_WRITE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The nights' history folder in the worker root (scripts/nightly/nightly_root.sh in the game repo, w1099). */
export const NIGHTLY_HISTORY_CHILD = 'nightly-history';

/**
 * One slot's own write set (w5616): its sandbox, its editor's temp (`tmp/editor-<slot>`, sharedCaches.ts
 * editorTmpdirEnv), its cache clones (`cache/slots/<slot>`, w5615), its game data (`gamedata/sandboxes/<slot>`,
 * gameData.ts) and each of its sessions' temp folders. Its own transcripts are the transcript lock's rules
 * (transcriptLock.ts), which the per-slot fence keeps as they are.
 *
 * w5616 route 6: with `slotsDir`, also the slot's own subfolders of the two folders every slot wrote in the Unity slots
 * mailbox, `procs/<slot>` (procsBroker.ts procsMailbox) and `shell-groups/<slot>` (shellGroups.ts shellGroupsSlotDir). The
 * detached runs' job files are not here: they sit in the session's own temp (unitySlots.ts jobsDir).
 *
 * w5616: and, always, the slot's own spool folder `test-history/<slot>` (testHistorySpool.ts testHistorySlotDir): the game's
 * editor recorder writes there (FF_TEST_HISTORY_DIR), and the daemon reads and deletes the files; and the slot's own editor
 * home `home/editors/<slot>` (editorHome.ts editorHomeDir), where its fenced editor keeps its prefs, logs and bridge status.
 *
 * w5616: and, always, the slot's own agent home `home/workers/<slot>` (w7343, server/workerIsolation.ts workerHomeDir): with
 * worker isolation on, its agents' HOME and per-worker configs. The daemon's warn watch saw it made on biscuit
 * (2026-12-01: `home/workers/slot1`, `home/workers/agent3`).
 *
 * w5616: a light agent folder's worker (`agentN`, machine/lightFolders.ts, w5924) works in `<sandboxRoot>/agent-work/agentN`,
 * not `<sandboxRoot>/agentN`: that is its folder in the set. The name `agent-work` itself is no slot, so it never gets the
 * folder holding every light folder.
 *
 * w5616 (review w7708 of #1844): a name that is no sandbox id (SLOT_WRITE_ID, the id rule of server/machines.ts SANDBOX_ID:
 * `''`, `..`, `a/b`, upper case) and `agent-work` itself get an empty set, not a folder of the root or the shared light
 * folder. Upper case is refused, not folded: on a Mac's case-insensitive disk `Agent-Work` or `SLOT1` would name another's.
 *
 * w5616: `<root>/nightly-history` (the nights' history, the lab lock and the lab fixtures, scripts/nightly/nightly_root.sh in
 * the game repo) only with `nightly`: the night runs in the slot of a worker whose session works a nightly-run request, and
 * another slot's run takes a folder of its own (FF_NIGHTLY_HISTORY) rather than the night's lab lock (w1461). The fixtures a
 * worker fetches the daemon places there itself (labFixtures.ts installFixture), so no other slot needs the folder.
 *
 * w5616: and, always, the slot's own claims folder of the ffu build gate, `ffu-sandboxes/build-gate/claims/<slot>`
 * (buildGate.ts): its ffu builds' gate (ffu #1572) keeps its claims there and opens the gate's lock files read-only, so
 * nothing else of `build-gate` is in the set. buildGate.ts ensureBuildGateFiles makes the folder and the lock files.
 *
 * w5616 (lease stage 3): and the ffu slots its sessions hold (`ffuSlots`), "writable by that worker only" (lothsahn on r406). Who
 * passes them, and the restage when a session takes or gives one back, come with the fence that enforces this set.
 */
export function slotWriteSet(i: SlotWriteSetInput): string[] {
  if (!SLOT_WRITE_ID.test(i.sandbox) || i.sandbox === LIGHT_DIR) return [];
  const root = path.resolve(i.root);
  const tmp = path.resolve(i.tempDir ?? path.join(root, 'tmp'));
  const slots = i.slotsDir ? path.resolve(i.slotsDir) : undefined;
  // Both helpers give the shared top folder for a name that is no valid sandbox id: never part of one slot's set.
  const mailboxes = slots ? [procsMailbox(slots, i.sandbox), shellGroupsSlotDir(slots, i.sandbox)].filter((d) => d !== path.join(slots, 'procs') && d !== shellGroupsDir(slots)) : [];
  const history = testHistorySlotDir(root, i.sandbox);
  const home = workerHomeDir(root, i.sandbox);
  const editorHome = editorHomeDir(root, i.sandbox);
  const gateClaims = buildGateClaimsDir(root, i.sandbox);
  const sandboxes = path.resolve(i.sandboxRoot ?? path.join(root, 'sandboxes'));
  const own = isLightId(i.sandbox) ? path.join(sandboxes, LIGHT_DIR, i.sandbox) : path.join(sandboxes, i.sandbox);
  return [
    own,
    path.join(root, 'tmp', `editor-${i.sandbox}`),
    slotCacheDir(root, i.sandbox),
    sandboxGameDataDir(path.resolve(i.gameDataBase ?? path.join(root, 'gamedata')), i.sandbox),
    ...(i.sessions ?? []).map((s) => sessionTempDir(tmp, s)),
    ...(history ? [history] : []),
    ...(home ? [home] : []),
    ...(editorHome ? [editorHome] : []),
    ...(gateClaims ? [gateClaims] : []),
    ...mailboxes,
    ...(i.nightly ? [path.join(root, NIGHTLY_HISTORY_CHILD)] : []),
    ...(i.ffuSlots ?? []).filter((s) => /^slot\d{1,3}$/.test(s)).map((s) => path.join(root, 'ffu-sandboxes', s)),
  ];
}

/**
 * w5616: the root children the enforcing fence ("on") closes to sandbox agents: in each, an agent writes only its own
 * slot's entries (slotWriteSet), its own Claude home (`claude/ff-slots/<slot>`) and, outside the transcript lock, the
 * transcripts (`claude/projects`). `sandboxes` and `tmp` close only where they are the sandboxes and temp folders
 * themselves (slotScope). `ffu-sandboxes` stays open: a slot an agent takes in the middle of a turn could not be granted
 * to its running process (Seatbelt and Landlock rules are fixed at start), so the ffu slots stay the lease's own route.
 */
export const SLOT_CLOSED_CHILDREN = ['claude', 'gamedata', NIGHTLY_HISTORY_CHILD, 'sandboxes', ROOT_SPOOL_DIR, 'tmp'];

/**
 * w5616: the root children "on" opens child by child, less the one folder in each that holds an entry per slot:
 * `cache/slots` (the clones, slotCaches.ts) and `home/workers`, `home/editors` (the agent and editor homes). The other
 * children (cache's shared tool folders, home's `.config`, `.local`, `.unity-mcp`) stay open to every worker.
 */
export const SLOT_PARTLY_CHILDREN: Record<string, string[]> = { cache: [SLOTS_CHILD], home: [WORKER_HOMES_CHILD, EDITOR_HOMES_CHILD] };

/** One sandbox agent's per-slot grants under "on" (slotScope): what server/workerFence.ts and machine/writeLock.ts apply. */
export interface SlotScope {
  sandbox: string;
  /** Root children (names) no longer granted whole. */
  closed: string[];
  /** Root children granted child by child, less these names in each. */
  partly: Record<string, string[]>;
  /** The slot's own folders (slotWriteSet), granted. */
  own: string[];
  /** The slot's own Claude home: a launch whose CLAUDE_CONFIG_DIR is another (the shared home, a slot home not ready) keeps `claudeDir` whole. */
  claudeHome: string;
  /** `<root>/claude`. */
  claudeDir: string;
  /** Where the agent's transcripts are written when no per-conversation rule is given: `<root>/claude/projects`. */
  projects: string;
  /** Grants that stay wider than the slot, each with why (the sandboxes or temp folder deeper in the root). */
  wide: string[];
  /**
   * Folders inside open root children that are closed to the slot but for its own entry in them (slotShut): denied on macOS.
   */
  shut: string[];
  /**
   * The real path each grant (own, claudeHome, projects) and each shut folder is given at (slotAnchor), set by the daemon per
   * launch: a grant whose path is missing here is not given. Unset (tests, a scope built by hand): each path as it resolves.
   */
  at?: Record<string, string>;
}

/**
 * w5616 (review w9113 B1): the folders inside root children every worker writes that hold an entry per slot, or a startup
 * file every sandbox agent's shell runs: the Unity slots mailbox's `procs` and `shell-groups` (each slot's own subfolder is in
 * its set) and `zsh` (its `.zshenv` is the ZDOTDIR of every macOS sandbox agent's shell, shellGroups.ts), and the ffu build
 * gate `ffu-sandboxes/build-gate` (each slot's own claims folder is in its set; its lock files are opened read-only). Under
 * "on" macOS denies each, then gives the slot's own entry back (server/workerFence.ts slotRules). Landlock cannot refuse a
 * folder below a granted one: on Linux the mailbox's three are not used (the shell groups and the procs broker are macOS
 * only, daemon.ts), and the gate's claims are granted only at their own real path (slotAnchor), so a link planted in the
 * gate leads no grant elsewhere.
 */
export function slotShut(i: Pick<SlotWriteSetInput, 'root' | 'slotsDir'>): string[] {
  const slots = i.slotsDir ? path.resolve(i.slotsDir) : undefined;
  return [...(slots ? [path.join(slots, 'procs'), shellGroupsDir(slots), shellZdotdir(slots)] : []), buildGateDir(i.root)];
}

/**
 * w5616 (review w9113 B2): the folder a path of a slot's own set is anchored at: the deepest configured folder holding it
 * (the sandboxes, temp, game data or Unity slots folder), else its root child. A sandbox agent can replace neither (each is
 * a child of a folder it cannot write, or holds a folder it cannot change), so each is taken as it resolves.
 */
export function slotAnchorBase(d: string, i: SlotWriteSetInput): string | undefined {
  const root = path.resolve(i.root);
  const p = path.resolve(d);
  const under = (b: string) => p === b || p.startsWith(b + path.sep);
  const top = p.startsWith(root + path.sep) ? path.join(root, path.relative(root, p).split(path.sep)[0]) : undefined;
  const bases = [i.sandboxRoot ?? path.join(root, 'sandboxes'), i.tempDir ?? path.join(root, 'tmp'), i.gameDataBase ?? path.join(root, 'gamedata'), i.slotsDir, top]
    .filter((b): b is string => !!b)
    .map((b) => path.resolve(b))
    .filter(under);
  return bases.sort((a, b) => b.length - a.length)[0];
}

/**
 * w5616 (review w9113 B2, N7): the real path a slot's own folder is granted at: its anchor folder as it resolves, then the
 * rest of the path as written, never through a link below the anchor. A link a slot plants at the folder or on the way to it
 * (its own folder swapped for one into a peer's sandbox, a shared parent swapped for one) then leads the grant nowhere:
 * Seatbelt names this path, and ff-landlock.py's --rw-at grants only an open that lands here. Undefined when the anchor is
 * missing (no grant).
 */
export function slotAnchor(d: string, i: SlotWriteSetInput, realpath: (p: string) => string = fs.realpathSync): string | undefined {
  const base = slotAnchorBase(d, i);
  if (!base) return undefined;
  try {
    return path.join(realpath(base), path.relative(base, path.resolve(d)));
  } catch {
    return undefined;
  }
}

/**
 * w5616 (review w9113 B2): the first link (or file) on the way from the anchor folder to `d`, or undefined when every part
 * that exists is a real folder. The daemon makes no slot folder behind one: a recursive mkdir follows a link in a parent.
 */
export function slotLinkOnTheWay(d: string, i: SlotWriteSetInput): string | undefined {
  const base = slotAnchorBase(d, i);
  if (!base) return undefined;
  let q = base;
  for (const part of path.relative(base, path.resolve(d)).split(path.sep).filter(Boolean)) {
    q = path.join(q, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(q);
    } catch {
      return undefined;
    }
    if (!st.isDirectory()) return q;
  }
  return undefined;
}

/**
 * w5616: the enforcing fence's grants for one sandbox agent: the root children it closes (SLOT_CLOSED_CHILDREN), the
 * ones it opens child by child (SLOT_PARTLY_CHILDREN) and the slot's own folders. A sandboxes or temp folder configured
 * under another root child leaves that child open whole (openChildren), named in `wide` for the log. Undefined for a name
 * with no write set (an invalid id, `agent-work`): that agent keeps the worker fence's grants.
 */
export function slotScope(i: SlotWriteSetInput): SlotScope | undefined {
  const own = slotWriteSet(i);
  if (!own.length) return undefined;
  const root = path.resolve(i.root);
  // A sandboxes or temp folder elsewhere in the root opens its own root child whole (lowIntegrity.ts openChildren): named, not narrowed.
  const wide: string[] = [];
  for (const [c, w] of [['sandboxes', i.sandboxRoot], ['tmp', i.tempDir]] as const) {
    const r = w ? path.resolve(w) : undefined;
    const top = r && r.startsWith(root + path.sep) ? path.relative(root, r).split(path.sep)[0] : undefined;
    if (top && top !== c) wide.push(`the ${c === 'tmp' ? 'temp' : c} folder ${r} is in the root child ${top}, which stays open whole`);
  }
  const claudeDir = path.join(root, 'claude');
  return { sandbox: i.sandbox, closed: [...SLOT_CLOSED_CHILDREN], partly: SLOT_PARTLY_CHILDREN, own, claudeHome: path.join(claudeDir, SLOT_HOMES_CHILD, i.sandbox), claudeDir, projects: path.join(claudeDir, 'projects'), wide, shut: slotShut(i) };
}

/**
 * w5616: the folders of a slot's own set the daemon makes before its agent starts under "on": the agent can make none of
 * them, since their parent is closed, and Landlock skips a rule whose folder is missing. Not the sandbox folder itself
 * (its absence is how the host guard sees a sandbox drive gone, writeLock.ts makeOpenRootChildren) and not the nights'
 * history, which the night's scripts make. Each with ensureOwnDir (a link planted there is replaced, not followed).
 */
export function slotDirsToMake(s: SlotScope, i: Pick<SlotWriteSetInput, 'sandboxRoot' | 'root'>): string[] {
  const sandboxes = path.resolve(i.sandboxRoot ?? path.join(i.root, 'sandboxes'));
  return s.own.filter((d) => !d.startsWith(sandboxes + path.sep) && path.basename(d) !== NIGHTLY_HISTORY_CHILD);
}

export interface SlotFenceWatchInput {
  root: string;
  /** The agents' temp root and the sandboxes folder (the daemon's workFolders for openChildren). */
  tempDir?: string;
  sandboxRoot?: string;
  /** The daemon's folder, when it sits in the root. */
  appDir?: string;
  /** The store lock holds: `repo` is read-only to workers already. */
  lockStore?: boolean;
  /** The shared lock is warn or on: its folders are watched (or locked) by stage 2 already. */
  sharedLock?: boolean;
  /** w5616: daemon.json `ffuSlotLease` is on: each ffu slot (`ffu-sandboxes/slot<N>`) is its holder's own, and the daemon writes the rest. */
  ffuSlotLease?: boolean;
  /** w9186: the Unity slots mailbox (`<root>/unity-slots`), for macOS's `slotShut` subfolders (`procs`, `shell-groups`, `zsh`). */
  slotsDir?: string;
  /** w9186: the OS whose enforcing fence rules decide which folders are actually closed (default `process.platform`). */
  platform?: NodeJS.Platform;
}

/**
 * The folders the enforcing per-slot fence ("on") actually closes to sandbox workers, to watch in "warn" and "on" (w9186):
 * only `SLOT_CLOSED_CHILDREN` (less `sandboxes`, and any folder locked already by the daemon, store lock or shared lock),
 * plus on macOS the `slotShut` subfolders (`unity-slots/{procs,shell-groups,zsh}`, `ffu-sandboxes/build-gate`) that
 * Seatbelt denies. Folders the enforcing fence leaves open to every worker (`cache/sccache` and the rest of `cache` outside
 * `cache/slots`, `home` outside `workers`/`editors`, `player-cache`, `gamedata-home`, and on Linux `unity-slots` and
 * `ffu-sandboxes`) are not watched, so a warn line never claims a write there is refused.
 */
export function slotFenceWatched(i: SlotFenceWatchInput): string[] {
  const root = path.resolve(i.root);
  const platform = i.platform ?? process.platform;
  const shut = new Set<string>(LOCKED_CHILDREN);
  if (i.appDir && path.dirname(path.resolve(i.appDir)) === root) shut.add(path.basename(i.appDir));
  if (i.lockStore) shut.add(STORE_CHILD);
  const sandboxes = path.resolve(i.sandboxRoot ?? path.join(root, 'sandboxes'));
  const locked = i.sharedLock ? new Set(sharedLockedFolders(root).map((f) => path.resolve(f))) : new Set<string>();
  const closedRoot = SLOT_CLOSED_CHILDREN.filter((c) => !shut.has(c))
    .map((c) => path.join(root, c))
    .filter((d) => d !== sandboxes && !sandboxes.startsWith(d + path.sep) && !locked.has(d));
  const shutDirs = platform === 'darwin' ? slotShut({ root, slotsDir: i.slotsDir }).filter((d) => !locked.has(d)) : [];
  return [...new Set([...closedRoot, ...shutDirs])];
}

/**
 * A first-level entry of a watched folder that belongs to one slot or session, or to the shared lock: neither logged nor
 * watched. `tmp`: session temps `ffa-*` and editor temps `editor-*`; `cache`: `slots` (the clones) and, with the shared
 * lock, its locked children; `gamedata`: `sandboxes`; `claude`: `projects` (the transcripts, the transcript lock's) and
 * `ff-slots` (each slot's own Claude home, w5616: claudeHome.ts SLOT_HOMES_CHILD); `test-history`: each
 * slot's own spool folder (a valid sandbox name, w5616: testHistorySpool.ts testHistorySlotDir), not a spool file written
 * at the top (`*.json`), which stays logged; `home`: `workers` and `editors`, which hold only each slot's own agent home
 * (w7343, workerIsolation.ts workerHomeDir) and editor home (w5616, editorHome.ts), not the shared home entries beside
 * them (`.config`, `.unity-mcp`); `ffu-sandboxes`, under daemon.json `ffuSlotLease` on: each `slot<N>`, its holder's own
 * (w5616, machine/ffuSlots.ts), not the shared clone, slots.json or the lock, which only the daemon writes then.
 */
export function slotOwnedTop(i: SlotFenceWatchInput): (top: string, name: string) => boolean {
  const root = path.resolve(i.root);
  const tmp = path.resolve(i.tempDir ?? path.join(root, 'tmp'));
  const cache = path.join(root, 'cache');
  const slots = i.slotsDir ? path.resolve(i.slotsDir) : undefined;
  const lockedInCache = i.sharedLock ? (sharedLockParents().get('cache') ?? new Set<string>()) : new Set<string>();
  const isSlotId = (name: string) => SLOT_WRITE_ID.test(name) && name !== LIGHT_DIR;
  return (top, name) => {
    const t = path.resolve(top);
    // Session temps are in the temp root; editor temps are always in <root>/tmp (slotWriteSet), wherever tempDir is.
    if (t === tmp && name.startsWith('ffa-')) return true;
    if (t === path.join(root, 'tmp') && name.startsWith('editor-')) return true;
    if (t === tmp) return false;
    if (t === cache) return name === SLOTS_CHILD || lockedInCache.has(name);
    if (t === path.join(root, 'gamedata')) return name === 'sandboxes';
    if (t === path.join(root, 'claude')) return name === 'projects' || name === SLOT_HOMES_CHILD;
    if (t === path.join(root, 'home')) return name === WORKER_HOMES_CHILD || name === EDITOR_HOMES_CHILD;
    if (t === path.join(root, ROOT_SPOOL_DIR)) return testHistorySlotDir(root, name) !== undefined && !name.endsWith('.json');
    // w9186: on macOS slotShut watches procs, shell-groups and build-gate directly; each slot's own subfolder there is skipped.
    if (slots && (t === path.join(slots, 'procs') || t === shellGroupsDir(slots))) return isSlotId(name);
    if (t === buildGateDir(root)) return name === 'claims';
    // ffuSlots.ts FFU_SLOTS_DIR (not imported: that module starts git and the spawn thread).
    if (i.ffuSlotLease && t === path.join(root, 'ffu-sandboxes')) return /^slot\d+$/.test(name);
    return false;
  };
}

/** At most this many top-level names of one watched folder are logged an hour (w6851's review); then one line. */
export const TOP_NAMES_PER_HOUR = 20;

/** The line once a watched folder passes TOP_NAMES_PER_HOUR new names in an hour. */
export function slotFenceCapLine(top: string): string {
  return `slot fence (warn): more than ${TOP_NAMES_PER_HOUR} names changed at the top of ${top} this hour; the rest are not logged until the hour is over (w5616)`;
}

/** The warn line for one change (a key of slotCaches.ts sharedEventHandler: one an hour per top entry or folder). */
export function slotFenceWarnLine(file: string, groupedIn?: string): string {
  return `slot fence (warn): ${file} changed${groupedIn ? ` (random .tmp names in ${groupedIn} make one line an hour)` : ''}; it is in no sandbox's own folders, so with slot_fence on a sandbox worker's write there is refused. The watch cannot tell who wrote it: a worker, an unfenced editor or the daemon (w5616)`;
}

/** Start the "warn" watch (slotCaches.ts watchShared: each folder and its first level, one line an hour per folder). */
export function watchSlotFence(i: SlotFenceWatchInput, log: (l: string) => void, o: SharedWatchOptions = {}): () => void {
  return watchShared(slotFenceWatched(i), log, { ...o, skipTop: slotOwnedTop(i), line: slotFenceWarnLine, perFolder: true, topCap: { names: TOP_NAMES_PER_HOUR, line: slotFenceCapLine } });
}
