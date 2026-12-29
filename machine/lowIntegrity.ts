/**
 * The Windows worker fence (w5377, the design in docs/worker-root.md 4.1): sandbox agents run at Low integrity, so
 * Windows' no-write-up rule refuses their writes to anything not labelled Low. The daemon labels the worker root's
 * folders that workers write (WORKER_CHILDREN) Low (each with (OI)(CI), so what is made in them later is Low too), keeps
 * every other root folder Medium (w5539), and starts each sandbox agent's claude from
 * a Low-labelled copy of the claude executable; a process started from a Low-labelled file runs at Low, and everything
 * it starts (Bash, git, gh, batch Unity, players) inherits Low (both measured on LothDesktop, w5333 and w5377).
 *
 * Off by default: daemon.json `workerIntegrity: "low"` turns it on, on Windows only. The root itself stays Medium: a Low
 * label on it would give Low processes delete-child over `secrets`. `daemon`, `secrets` and the daemon's own folder stay
 * Medium (a worker cannot rewrite the daemon's code or its tokens), and `repo`, the bare git store every sandbox is a
 * worktree of, is labelled whole (sandbox worktrees commit there); a `repo` with a working tree gets only its `.git`.
 *
 * Not a boundary against a malicious worker: the sandbox editor the daemon starts is Medium and compiles what workers
 * write. It stops accidental writes outside the root, which is lothsahn's rule ("under no circumstances should workers
 * write outside of ffw").
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sharedLockParents, sharedLockRel } from './sharedLockPaths.ts';
import { hasTrickName, isLink as isLinkFs, removeLink } from '../server/fsLink.ts';
import { execFileOffThread } from '../server/spawnThread.ts';
import { startCheck } from '../server/startChecks.ts';
import { wayReached } from '../server/fenceWay.ts';
import { gitLauncherNow } from '../server/safeGit.ts';
import { lowUnityDir } from './compilerServer.ts';
import { DAEMON_ONLY_CHILDREN, MEDIUM_ONLY_CHILDREN, STEAM_CHILD, STEAM_SECRET_FILES, TOOLS_MEDIUM_CHILD } from '../server/claudeHome.ts';

export const LOW_LABEL = '(OI)(CI)low';
/** An explicit Medium label, which overrides the Low one a folder inherits (measured, w5377). */
export const MEDIUM_LABEL = '(OI)(CI)medium';
/**
 * Root children that stay Medium (writeLock.ts LOCKED_CHILDREN, plus the root's own record), the Medium agents' Claude Code
 * folder among them (w5543): a Low worker must not plant a hook or plugin that a Medium agent loads.
 */
export const MEDIUM_CHILDREN = ['daemon', 'secrets', ...MEDIUM_ONLY_CHILDREN];
/**
 * Root children that hold CI runners, which are not worker agents (w5440): they stay Medium, explicitly where an earlier
 * rollout labelled them Low. A runner's Runner.Worker.exe is started per job from its bin folder, and a process started
 * from a Low-labelled exe runs at Low, so a Low runner folder ran every job at Low, where Git Bash's msys dies at start
 * (NtCreateDirectoryObject(\BaseNamedObjects\msys-2.0S5-...): 0xC0000022; BEAST's ffu runners, 2026-11-24 from 12:34Z).
 * Medium also keeps Low workers off the runners' .credentials.
 */
export const CI_CHILDREN = ['ffu-runners'];
/**
 * The root children workers write, the only ones labelled Low (w5539). Every other folder in the root stays Medium, so a
 * folder added there later is out of the workers' reach until it is listed here: before, every child but daemon and
 * secrets was labelled Low, and on BEAST that reached `instances` (update-all.ts, which a scheduled task runs at Medium
 * every 5 minutes), `demos` and the instance portals `ben-factory` and `lens-factory`, whose config holds vault, ledger
 * and Claude keys (w5451 audit, measured: Low labels and mkdir probes from a Low worker). Each name is one some worker
 * tool writes: docs/worker-root.md 2.1 and 4.1 say which.
 */
// Not `steam` (w5551): steamcmd's folder, its config and cached login are the daemon's alone (machine/steamUpload.ts);
// a worker uploads through steam_upload. `gamedata-home` (w5579): FF_PLAYER_HOME, the home every player a worker starts
// gets on Linux and macOS (gameData.ts workerPlayerHomeDir); left out, a fenced worker's player could not write its prefs.
export const WORKER_CHILDREN = [
  'agents', 'cache', 'claude', 'ffu-sandboxes', 'gamedata', 'gamedata-home', 'home', 'logs', 'nightly', 'nightly-history',
  'player-cache', 'players', 'release-records', 'repo', 'sandboxes', 'scratch', 'seed',
  'test-history', 'tmp', 'tools', 'unity-slots', 'voice',
];

/**
 * The worker children lowTargets never makes when they are missing (w6947): repo is the bare store worker.ts cloneRepo makes
 * (an empty one is not labelled), tools the daemon's own layout (w5717: a Low tools folder made ahead would let a worker
 * plant tools/node), and sandboxes, whose absence is how the host guard sees a sandbox drive gone (writeLock.ts
 * makeOpenRootChildren leaves it out for the same reason).
 */
export const NOT_MADE_CHILDREN = ['repo', 'sandboxes', 'tools'];

/**
 * The root children the Linux Landlock lock and the Mac Seatbelt fence open to workers (w5569): WORKER_CHILDREN, plus the
 * root child that holds each `extra` the config puts in the root (its temp or sandboxes folder elsewhere than tmp and
 * sandboxes), less `closed` (daemon, secrets, the daemon's own folder). Names as written: these file systems match case.
 */
export function openChildren(root: string, extra: (string | undefined)[] = [], closed: Iterable<string> = MEDIUM_CHILDREN): string[] {
  const shut = new Set(closed);
  const open = new Set(WORKER_CHILDREN);
  for (const e of extra) if (e && inside(path.resolve(e), path.resolve(root)) && !same(e, root)) open.add(path.relative(path.resolve(root), path.resolve(e)).split(/[\\/]/)[0]);
  return [...open].filter((c) => !shut.has(c)).sort();
}

export interface LowTargetsInput {
  root: string;
  /** The daemon's folder: kept Medium where it sits inside the root. */
  appDir: string;
  /** The root's children (names), as listed now. */
  children: { name: string; dir: boolean }[];
  /** Folders of the install outside the root, and the sandboxes' and temp folders where they are elsewhere. */
  extra?: (string | undefined)[];
  /**
   * The children of `<root>/tools` (w5717), as listed now. Given, `tools` itself turns Medium and each child folder but
   * `node` is labelled Low on its own, so a Low worker keeps writing cargo, rustup, git and the rest but can no longer
   * rename or delete `tools/node` (a Low parent's FILE_DELETE_CHILD let it). Left out: the old layout, `tools` Low.
   */
  toolsChildren?: { name: string; dir: boolean }[];
  /** Single files outside the Low folders a worker must write (the Max events file). */
  files?: (string | undefined)[];
  /** Extras the daemon owns that a worker must write although they sit in the daemon's folder (the Unity slots mailbox). */
  allowInAppDir?: (string | undefined)[];
  exists?: (p: string) => boolean;
  /** A junction or symbolic link (server/fsLink.ts isLink); the shared lock never labels through one (review w6362). */
  isLink?: (p: string) => boolean;
  /**
   * w5959: the tools children kept Medium because they hold a virtual disk (toolsDiskPlan, daemon.json `toolsDiskLock` "on"),
   * and those disks. Each child leaves the Low list and joins `medium` (after `tools`), its disks after it, so a Low worker
   * reads them and writes none. Left out or empty: every tools child but MEDIUM_TOOLS is Low, as before.
   */
  toolsKeepMedium?: { children: string[]; disks: string[] };
  /**
   * w5614: the store lock holds (machine/storeLock.ts): the main clone's git folder is labelled Medium (No-Write-Up), so Low
   * workers read it (the slot repos' borrowed objects) and cannot write it. Off, it is labelled Low as before.
   */
  lockStore?: boolean;
  /**
   * w5615: the shared lock is on (machine/sharedLockPaths.ts): players, seed and the cache seeds are labelled Medium, all
   * of each (`trees`: a worker's files there carry an explicit Low label of their own, which a folder's label leaves), and
   * `cache` and `cache/nuget` are kept Medium with each other child Low on its own, as `tools` (w5717). Off or warn: the
   * same folders go back to Low, all of each, where an earlier "on" left them Medium.
   */
  sharedLock?: boolean;
  /** A folder's entries (tests); fs.readdirSync otherwise. Missing: none. */
  list?: (dir: string) => { name: string; dir: boolean }[];
}

const inside = (child: string, parent: string) => {
  const r = path.relative(parent, child);
  return r === '' || (!!r && !r.startsWith('..') && !path.isAbsolute(r));
};
const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** What labelLow labels (lowTargets). */
export interface LowTargets {
  dirs: string[];
  files: string[];
  medium?: string[];
  /** w5615: the locked folders, labelled whole (labelTree). */
  trees?: string[];
  /**
   * Review w6377: the shared lock's folders on the way (cache, cache/nuget) that hold workers' folders. Nothing inside one
   * is labelled through a link (a worker could swap a child for a junction while its parent is Low). Under "on"
   * (`guardFirst`) they turn Medium before anything inside them goes Low, from the top; under off one is left Medium while
   * a locked folder inside it could not be labelled Low.
   */
  guard?: string[];
  guardFirst?: boolean;
}

/** The folders and files to label Low. Exported for tests. */
export function lowTargets(i: LowTargetsInput): LowTargets & { medium: string[]; trees: string[]; guard: string[] } {
  const exists = i.exists ?? fs.existsSync;
  // The daemon's and the secrets' folders, and the daemon's own where it sits in the root: never labelled, either way.
  const keep = new Set(MEDIUM_CHILDREN.map((c) => c.toLowerCase()));
  if (inside(i.appDir, i.root) && !same(i.appDir, i.root)) keep.add(path.relative(i.root, i.appDir).split(/[\\/]/)[0].toLowerCase());
  const write = new Set(WORKER_CHILDREN.filter((c) => !keep.has(c)));
  // An extra the config puts inside the root (its temp or sandboxes folder elsewhere than tmp and sandboxes) makes its root
  // child a worker one too.
  for (const e of i.extra ?? []) if (e && inside(e, i.root) && !same(e, i.root)) write.add(path.relative(i.root, e).split(/[\\/]/)[0].toLowerCase());
  for (const k of keep) write.delete(k);
  const dirs: string[] = [];
  // Root children no worker writes (the instances, demos and instance portals on BEAST, CI runners, anything new): kept
  // Medium where an earlier rollout labelled them Low (labelLow touches only those that inherited Low).
  const fenced: string[] = [];
  const lockedStore: string[] = [];
  for (const c of i.children) {
    if (!c.dir) continue;
    if (!write.has(c.name.toLowerCase())) {
      if (!keep.has(c.name.toLowerCase())) fenced.push(path.join(i.root, c.name));
      continue;
    }
    if (c.name.toLowerCase() === 'repo') {
      // A worker install's repo is one bare store every sandbox is a worktree of (worker.ts cloneRepo): label all of it,
      // as Landlock and Seatbelt already let workers write it. A clone with a working tree: only its .git.
      const repo = path.join(i.root, c.name);
      const git = path.join(repo, '.git');
      const store = exists(git) ? git : exists(path.join(repo, 'HEAD')) ? repo : undefined;
      if (store) (i.lockStore ? lockedStore : dirs).push(store);
      continue;
    }
    dirs.push(path.join(i.root, c.name));
  }
  // w6947: every worker child that is missing is made here (labelLow makes and labels it), as home always was (lowEnv's
  // APPDATA and LOCALAPPDATA live there): the root is Medium, so a Low worker cannot make one, and on a root that started
  // fenced (LothLaptop's V:\ffw, 2026-11-29) player-cache and gamedata never existed, so player_cache.py and every data
  // write of a slot player were refused. Not repo, tools or sandboxes (NOT_MADE_CHILDREN), nor a root child an extra names.
  const made = new Set(i.children.map((c) => c.name.toLowerCase()));
  for (const e of i.extra ?? []) if (e && inside(e, i.root) && !same(e, i.root)) made.add(path.relative(i.root, e).split(/[\\/]/)[0].toLowerCase());
  for (const c of WORKER_CHILDREN) if (write.has(c) && !made.has(c) && !NOT_MADE_CHILDREN.includes(c)) dirs.push(path.join(i.root, c));
  for (const e of i.extra ?? []) {
    if (!e || inside(e, i.root) || dirs.some((d) => same(d, e))) continue;
    if (inside(e, i.appDir) && !(i.allowInAppDir ?? []).some((a) => !!a && same(a, e))) continue;
    dirs.push(e);
  }
  const files = (i.files ?? []).filter((f): f is string => !!f && !dirs.some((d) => inside(f, d)));
  // The agents' node (server/agentNode.ts, first on every agent's PATH) keeps Medium inside a Low tools folder: a process
  // started from a Low-labelled exe runs at Low, so a Medium agent's node would be Low and the machine's Git it starts
  // would crash (0xC0000022 on msys' shared object directory; measured w5377). A Low agent's node is Low anyway (a Low
  // parent starts Low children), and a worker cannot rewrite the shared node.
  //
  // w5717: inside a Low tools folder a Low worker could still rename `tools/node` away (the parent's
  // FILE_DELETE_CHILD grants DELETE whatever the child's label; measured on LothDesktop) and put its own node.exe there, which every
  // Medium agent, BEAST's instance portals and the elevated `worker.ts tools` run next. So, given the tools folder's
  // children, `tools` itself is kept Medium and each child folder but node is labelled Low on its own first (labelLow
  // labels `dirs` before `medium`, and asks a child of a Medium folder for its own Low label, not an inherited one).
  // The path of node stays, so the firewall rule "Final Factory agent node" still names it. Files right in tools stay
  // Medium: only the daemon and `worker.ts tools` write there (the agent Git's stamp, server/agentGit.ts).
  //
  // w5838: `low` (the Low copies of claude, node and gh the daemon runs, lowCopy), `unity-low` (the junctions Low editors
  // start Unity through) and `shims` (unity-slot, ff-pr, ff-leftovers and ffu-slot, first on every agent's PATH, Medium
  // ones included) are the daemon's alone too: Low, a worker could plant a DLL beside a copy, swap a junction for its own
  // Unity.exe, or rewrite a shim a Medium agent then runs. Kept Medium, a Low worker reads and runs them and writes none.
  const tools = path.join(i.root, 'tools');
  const medium: string[] = [];
  const at = dirs.findIndex((d) => same(d, tools));
  if (at >= 0) {
    if (i.toolsChildren) {
      // w5959: a child that holds a virtual disk, with toolsDiskLock on, stays Medium like MEDIUM_TOOLS (toolsDiskPlan).
      const kept = new Set((i.toolsKeepMedium?.children ?? []).map((c) => c.toLowerCase()));
      dirs.splice(at, 1, ...i.toolsChildren.filter((c) => c.dir && !keptMediumTool(c.name) && !kept.has(c.name.toLowerCase())).map((c) => path.join(tools, c.name)));
      medium.push(tools, ...MEDIUM_TOOLS.map((c) => path.join(tools, c)));
      // w6101: the old shims folder, while it is still there (agents started before the move run it), stays Medium.
      for (const c of i.toolsChildren) if (c.dir && c.name.toLowerCase() === OLD_TOOLS_SHIMS) medium.push(path.join(tools, c.name));
      for (const c of i.toolsChildren) if (c.dir && kept.has(c.name.toLowerCase()) && !keptMediumTool(c.name)) medium.push(path.join(tools, c.name));
      // Its disks after it: one that inherited Low turned Medium with the folder; one Low on its own is raised itself.
      medium.push(...(i.toolsKeepMedium?.disks ?? []).filter((d) => medium.some((m) => same(path.dirname(d), m))));
    } else medium.push(path.join(tools, 'node'));
  }
  medium.push(...fenced, ...lockedStore);
  // w6101: the shims moved to <root>/tools-medium/shims, first on every agent's PATH, Medium ones included. tools-medium is
  // never labelled (MEDIUM_ONLY_CHILDREN), but a rollout before w5539 labelled it Low, which nothing undid (w5876's review):
  // there a Low worker could rename the shims folder away (the parent's FILE_DELETE_CHILD) or plant a command in it. Both
  // are kept Medium (labelLow relabels only one that reads Low).
  const tm = i.children.find((c) => c.dir && c.name.toLowerCase() === TOOLS_MEDIUM_CHILD);
  if (tm) medium.push(path.join(i.root, tm.name), path.join(i.root, tm.name, 'shims'));
  const { trees, guard } = sharedLockLabels(i, dirs, medium);
  return { dirs, files, medium, trees, guard, guardFirst: !!i.sharedLock };
}

/**
 * w5615: the shared lock's part of lowTargets (LowTargetsInput.sharedLock): moves its folders between `dirs` and `medium`
 * and answers the ones labelLow labels all of (`trees`). Only folders under a worker child the fence labels (`dirs`).
 * tools is left to lowTargets' own rule above: it already keeps node, low, unity-low, uv and gh Medium.
 */
function sharedLockLabels(i: LowTargetsInput, dirs: string[], medium: string[]): { trees: string[]; guard: string[] } {
  const exists = i.exists ?? fs.existsSync;
  const link = i.isLink ?? isLinkFs;
  const list = i.list ?? ((d: string) => {
    try {
      return fs.readdirSync(d, { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory() && !e.isSymbolicLink() }));
    } catch {
      return [];
    }
  });
  const abs = (rel: string) => path.join(i.root, ...rel.split('/'));
  const at = (p: string) => dirs.findIndex((d) => same(d, p));
  const under = (p: string) => dirs.some((d) => inside(p, d)) || medium.some((m) => same(m, p));
  // Review w6362: a link a worker planted under off or warn at a folder on the way (cache/nuget a junction to the daemon's
  // folder) or at a locked one would have icacls label its target, alone or walked. Neither it nor anything under it is
  // labelled; labelLow's walk skips links inside a locked folder.
  const viaLink = (p: string) => {
    for (let q = p; inside(q, i.root) && !same(q, i.root); q = path.dirname(q)) if (link(q)) return true;
    return false;
  };
  const locked = sharedLockRel(false).map(abs).filter((p) => under(p) && !viaLink(p));
  // w8290: cache/sccache left the lock (lothsahn: "Fix the caches and just make them work"). Under "on" before, it and its
  // entries were labelled Medium one by one; it is walked Low once now, either way (labelTree skips a folder that reads Low
  // already, and every link), so the slots' sccache writes it.
  const opened = [abs('cache/sccache')].filter((p) => under(p) && !viaLink(p) && exists(p));
  if (!i.sharedLock) {
    // Back to Low where "on" left them Medium (labelLow touches one only when it does not read Low). Only the locked folders
    // are walked whole; the parents are labelled alone (review w6355 H1): workers write the rest of `cache` (cache/slots),
    // and a walk of it could meet a junction they planted.
    const back = locked.filter((p) => exists(p));
    const all = [...sharedLockParents(false).keys()].map(abs);
    for (const p of all.filter(viaLink)) if (at(p) >= 0) dirs.splice(at(p), 1);
    const parents = all.filter((p) => (under(p) || at(p) >= 0) && exists(p) && !viaLink(p));
    // Review w6374: the locked folders first, then the folders on the way, deepest first (cache/nuget before cache). A
    // parent Low while a locked child is still Medium lets a worker rename that child aside and plant a junction in its
    // place before the walk reaches it; a child labelled Low under a Medium parent cannot be swapped.
    for (const p of parents) if (at(p) >= 0) dirs.splice(at(p), 1);
    for (const p of [...back, ...opened]) if (at(p) < 0) dirs.push(p);
    dirs.push(...[...parents].sort((a, b) => b.length - a.length));
    return { trees: [...back, ...opened], guard: parents };
  }
  const guard: string[] = [];
  // Parents first, from the top: each leaves `dirs` for `medium`, its other children join `dirs` on their own.
  for (const [rel, names] of [...sharedLockParents(false)].sort((a, b) => a[0].length - b[0].length)) {
    const p = abs(rel);
    if (!under(p) && !medium.some((m) => same(m, path.dirname(p)))) continue;
    if (viaLink(p)) {
      // Neither Low nor Medium: whatever it leads to keeps its label.
      const k = at(p);
      if (k >= 0) dirs.splice(k, 1);
      continue;
    }
    const k = at(p);
    if (k >= 0) dirs.splice(k, 1);
    medium.push(p);
    guard.push(p);
    const kids = list(p).filter((c) => c.dir && !names.has(c.name) && !link(path.join(p, c.name))).map((c) => path.join(p, c.name));
    // Review w6374: swapped for a link while it was listed, the names came from wherever that leads: none is labelled.
    if (viaLink(p)) continue;
    dirs.push(...kids);
  }
  for (const p of locked) {
    const k = at(p);
    if (k >= 0) dirs.splice(k, 1);
    medium.push(p);
  }
  // A child of the Medium `cache` now, it joined `dirs` with its siblings above (and gets a Low label of its own).
  return { trees: [...locked, ...opened.filter((p) => at(p) >= 0)], guard };
}

/**
 * The children of `<root>/tools` only the daemon and `worker.ts tools` write, kept Medium (w5717 node; w5838 the rest; w7004 the
 * placed uv and gh, which Low agents read and run: server/agentUvGh.ts; w7004 the pinned rustup and Rust toolchain: server/agentRust.ts;
 * w7864 the pinned sccache the Medium runners and Low slots run: server/agentSccache.ts, its folder named by sccachePin.ts SCCACHE_FOLDER, checked equal by a test;
 * w8273 the pinned Antigravity CLI, server/agentUvGh.ts: w8014 placed it without a place here, so the fence labelled it Low and every
 * update's label check put it there again, a 250 MB swap whose put-aside copy a running agy.exe keeps from being removed;
 * w8987 the pinned ShellCheck and gitleaks, server/agentUvGh.ts, placed the same way and kept Medium from the start;
 * w8269 git-session, each Low session's own Git, made by the daemon, whose junctions a worker must not be able to swap: server/sessionGit.ts).
 */
export const MEDIUM_TOOLS = ['node', 'low', 'unity-low', 'uv', 'gh', 'python', 'rust', 'sccache-0.20.1', 'agy', 'shellcheck', 'gitleaks', 'git-session'];

/**
 * w6101: `<root>/tools/shims`, the Windows shims folder from w5838 until the move to `<root>/tools-medium/shims`. Out of
 * MEDIUM_TOOLS, but never labelled Low while it is there: agents started before the move still run it first on their
 * PATH. The daemon removes it once none does (dropOldToolsShims); `tools` is Medium, so no Low worker makes it again.
 */
export const OLD_TOOLS_SHIMS = 'shims';
/**
 * w7004: the stages and put-aside copies of the placed uv, gh, (w8273) agy, (w8987) shellcheck, gitleaks, rust and (w7864) sccache (server/agentUvGh.ts, `uv-<version>.part-<ts>`,
 * `gh.old-<ts>`; server/agentRust.ts), left out of the walk: one it labelled Low mid-placement would carry that label into `tools\uv` with the
 * rename. Left alone, they inherit Medium from `tools`.
 */
const UV_GH_PASSING = /^(?:uv|gh|agy|shellcheck|gitleaks|python|rust|sccache)(?:-\d[\w.]*\.part(?:-\d+)?|\.old-\d+)$/i;
/** A tools child the fence keeps Medium: MEDIUM_TOOLS, uv's and gh's stages (w7004), and the old shims folder while it is there (w6101). */
const keptMediumTool = (name: string) => MEDIUM_TOOLS.includes(name.toLowerCase()) || name.toLowerCase() === OLD_TOOLS_SHIMS || UV_GH_PASSING.test(name);

/**
 * Where the daemon wrote the workers' shims on Windows from w5838 (a Medium folder, not the Low slots mailbox) until w6101
 * moved them to `<root>/tools-medium/shims` (pathFence.ts enforcedShimDir), the one name on every OS. Still written, and
 * Medium (OLD_TOOLS_SHIMS), only while an agent host started before the move has it on its PATH (agentHost.ts
 * hostsWithPathDir); then removed (dropOldToolsShims).
 */
export const toolsShimsDir = (root: string) => path.join(root, 'tools', 'shims');

/**
 * The files the daemon writes in the shims folder on Windows (w6101): unity-slot, ff-leftovers, ff-pr, ffu-slot, ff-eval (w8920) and ff-runs (w9813), each
 * a `sh` script and a `.cmd`. installPythonShim writes none on Windows. A test writes them all and compares.
 */
export const WINDOWS_SHIM_FILES = ['ff-eval', 'ff-eval.cmd', 'ff-leftovers', 'ff-leftovers.cmd', 'ff-pr', 'ff-pr.cmd', 'ff-runs', 'ff-runs.cmd', 'ffu-slot', 'ffu-slot.cmd', 'unity-slot', 'unity-slot.cmd'];

/**
 * w6101: what sits in a Windows shims folder that the daemon does not write (WINDOWS_SHIM_FILES), by name. Every agent's
 * PATH starts there, so a `git.cmd` planted while `tools-medium` was still Low (a rollout before w5539) would run for
 * Medium agents too. The daemon moves each one out (quarantineStrayShims). A folder that cannot be read answers its error.
 */
export function strayShimFiles(dir: string, list: (d: string) => string[] = (d) => fs.readdirSync(d)): { strays: string[]; error?: string } {
  try {
    const want = new Set(WINDOWS_SHIM_FILES);
    // The temporary files writeAtomic and the installers leave on a failed write (`….tmp`) run by no bare name.
    return { strays: list(dir).filter((n) => !want.has(n.toLowerCase()) && !n.toLowerCase().endsWith('.tmp')).sort() };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { strays: [] } : { strays: [], error: (e as Error).message };
  }
}

/** w6101: the Windows shims folder, `<root>/tools-medium/shims`: the name macOS and Linux use (pathFence.ts enforcedShimDir). */
export const windowsShimsDir = (root: string) => path.join(root, TOOLS_MEDIUM_CHILD, 'shims');

/**
 * w6101: the Windows daemon's shims at start. They are written to `<root>/tools-medium/shims` (windowsShimsDir), first on
 * new agents' PATH. `<root>/tools/shims` (toolsShimsDir, Medium) is written too only while an agent host started before
 * the move has it on its PATH (`waits`, hostsWithPathDir); dropOldToolsShims removes it once none does. A failed write in
 * the new folder falls back to the old one, which is Medium, so recovery needs nobody at the machine; it is a WARNING.
 * Answers the folder to put first on PATH (undefined if neither could be written) and whether the old one is still needed.
 */
export function windowsShims(root: string, o: { write: (dir: string) => void; waits: () => string[]; log: (l: string) => void }): { bin: string | undefined; oldNeeded: boolean } {
  const dir = windowsShimsDir(root);
  const old = toolsShimsDir(root);
  try {
    o.write(dir);
  } catch (e) {
    o.log(`unity slots: WARNING: could not write the shims in ${dir} (${(e as Error).message}); new agents get ${old} first on their PATH instead, which Low workers cannot write either, and the next daemon start tries again (w6101)`);
    try {
      o.write(old);
      return { bin: old, oldNeeded: true };
    } catch (e2) {
      o.log(`unity slots: WARNING: could not write the shims in ${old} either: ${(e2 as Error).message} (w6101)`);
      return { bin: undefined, oldNeeded: false };
    }
  }
  const w = o.waits();
  if (!w.length) {
    o.log(`unity slots: the shims are in ${dir}, first on agents' PATH (w6101); no agent host has ${old} on its PATH, so it is not written and goes`);
    return { bin: dir, oldNeeded: false };
  }
  try {
    o.write(old);
  } catch (e) {
    o.log(`unity slots: WARNING: could not write the shims in ${old}: ${(e as Error).message}; agents started before the move to ${dir} run what is left there (w6101)`);
  }
  o.log(`unity slots: the shims are in ${dir}, first on new agents' PATH (w6101); ${old} is written too for the ${w.length} agent host(s) started before the move that have it on their PATH (${w.join(', ')}), and goes once they have ended`);
  return { bin: dir, oldNeeded: true };
}

/**
 * w6101: removes `<root>/tools/shims` once no agent host has it on its PATH (`waits`), looked at now and then every
 * `everyMs`. `tools` is Medium, so no Low worker can make it again or swap it for a link. Answers the timer while it
 * still waits (cleared by itself once the folder is gone), or undefined. `again`: `waits` off the event loop, for the timer.
 */
export function dropOldToolsShims(root: string, o: { waits: () => string[]; again?: () => Promise<string[]>; log: (l: string) => void; everyMs?: number; remove?: (p: string) => void; exists?: (p: string) => boolean }): ReturnType<typeof setInterval> | undefined {
  const old = toolsShimsDir(root);
  const remove = o.remove ?? removeEntry;
  const tryDrop = (asked = false): boolean => {
    let w: string[];
    try {
      w = asked ? [] : o.waits();
    } catch {
      return false;
    }
    if (w.length) return false;
    try {
      if (!(o.exists ?? fs.existsSync)(old)) return true;
      remove(old);
      o.log(`unity slots: removed the old shims folder ${old}: no agent host has it on its PATH (w6101)`);
    } catch (e) {
      o.log(`unity slots: WARNING: could not remove the old shims folder ${old}: ${(e as Error).message}; tried again in a minute (w6101)`);
      return false;
    }
    return true;
  };
  if (tryDrop()) return undefined;
  let looking = false;
  const t = setInterval(() => {
    // w11816: the repeated look is off the event loop, one at a time; only once nothing waits does the drop itself run
    if (!o.again) return void (tryDrop() && clearInterval(t));
    if (looking) return;
    looking = true;
    void o.again()
      .then((w) => void (!w.length && tryDrop(true) && clearInterval(t)), () => undefined)
      .finally(() => (looking = false));
  }, o.everyMs ?? 60_000);
  t.unref?.();
  return t;
}

/**
 * w6101: moves each file in the Windows shims folder that the daemon does not write (strayShimFiles) into
 * `<root>/tools-medium/quarantine/shims-<time>-<pid>`, a folder no agent has on its PATH and no worker writes, where a
 * person can look at it; nothing is deleted. Each move is a WARNING; one that fails says so and leaves the file. At start
 * and again once the fence has labelled (`tools-medium` may have read Low until then).
 */
export function quarantineStrayShims(root: string, o: { log: (l: string) => void; list?: (d: string) => string[]; rename?: (from: string, to: string) => void; mkdir?: (d: string) => void; now?: () => number }): string[] {
  const dir = windowsShimsDir(root);
  const s = strayShimFiles(dir, o.list);
  if (s.error) o.log(`unity slots: WARNING: could not read ${dir} to look for files the daemon does not write there: ${s.error} (w6101)`);
  if (!s.strays.length) return [];
  const to = path.join(root, TOOLS_MEDIUM_CHILD, 'quarantine', `shims-${(o.now ?? Date.now)()}-${process.pid}`);
  const moved: string[] = [];
  try {
    (o.mkdir ?? ((d) => fs.mkdirSync(d, { recursive: true })))(to);
  } catch (e) {
    o.log(`unity slots: WARNING: could not make ${to} to move ${s.strays.join(', ')} out of ${dir}: ${(e as Error).message}; left in place (w6101)`);
    return [];
  }
  for (const n of s.strays) {
    try {
      (o.rename ?? fs.renameSync)(path.join(dir, n), path.join(to, n));
      moved.push(n);
      o.log(`unity slots: WARNING: ${path.join(dir, n)} is not a shim the daemon writes, and every agent's PATH starts in this folder; moved to ${to} (w6101)`);
    } catch (e) {
      o.log(`unity slots: WARNING: ${path.join(dir, n)} is not a shim the daemon writes, and could not be moved out: ${(e as Error).message}; left in place (w6101)`);
    }
  }
  return moved;
}

type Ran = { code: number | null; stdout: string; stderr: string };
export type Exec = (cmd: string, args: string[], o?: { timeoutMs?: number }) => Promise<Ran>;

/** Whether icacls says this path carries an explicit or inherited Low mandatory label. Exported for tests. */
export const isLabelledLow = (icaclsOut: string) => /Mandatory Label\\Low Mandatory Level/i.test(icaclsOut);
/**
 * Whether icacls says this path carries a label below Medium (Low or Untrusted), explicit or inherited: a Low process may
 * write such a folder, and may relabel one it owns as Untrusted (review of #1850). Exported for tests.
 */
export const isLabelledBelowMedium = (icaclsOut: string) => /Mandatory Label\\(Low|Untrusted) Mandatory Level/i.test(icaclsOut);
/** Whether icacls says this path carries a Low label of its own, not an inherited one (`(I)`). Exported for tests. */
export const isExplicitLow = (icaclsOut: string) => /Mandatory Label\\Low Mandatory Level:(?!\(I\))/i.test(icaclsOut);
/** Whether icacls says this path carries a Medium label of its own (w5615). Exported for tests. */
export const isExplicitMedium = (icaclsOut: string) => /Mandatory Label\\Medium Mandatory Level:(?!\(I\))/i.test(icaclsOut);

/**
 * Review w6380: the WARNING for a path labelLow leaves alone because a name in it ends in a dot or a space (fsLink.ts
 * isTrickName): Windows would open the path without it, perhaps a junction beside it. Quoted, so a trailing space shows.
 * Exported for tests.
 */
export const trickWarning = (p: string) =>
  `worker integrity: WARNING: ${JSON.stringify(p)} has a name ending in a dot or a space, or a device name such as NUL, skipped: not labelled, since icacls would open another path (perhaps a junction beside it) or fail on it (w6380, w6452)`;

/** Whether `p`, or a folder on the way up from it to `top` (both included), is a link. */
export function linkBetween(p: string, top: string, isLink: (p: string) => boolean = isLinkFs): boolean {
  for (let q = p; inside(q, top); q = path.dirname(q)) if (isLink(q)) return true;
  return false;
}

/**
 * Labels each target Low unless it is already, and says what it did. icacls' label on a folder with (OI)(CI) reaches
 * the files already in it (measured, w5333). Never throws: a target it cannot label is reported, and the caller runs its
 * agents unfenced when any failed. A target with a name ending in a dot or a space is skipped with a WARNING, not a
 * failure (review w6380), as a link is.
 *
 * Setting a mandatory label needs WRITE_OWNER on the path. An owner has only READ_CONTROL and WRITE_DAC by right, so where
 * the account's write comes from a group ACE (BEAST's F:\ffw inherits Authenticated Users:(M) from the drive, and the
 * daemon's token is not elevated, so Administrators:(F) does not count) icacls answers "Access is denied". The owner may
 * still change the DACL, so labelLow then grants the account Full on the path and labels it again (measured on BEAST,
 * w5402: denied, then the grant, then the label succeeds and reaches the files inside).
 *
 * w11127: each link check runs whole on the fence's own thread (one held BEAST's event loop for 57.6 s). It is made at the
 * same point as before; a check that could not be made counts as a failure, never as "no link".
 */
export async function labelLow(t: LowTargets, exec: Exec, say: (line: string) => void, account = currentAccount(), isLink?: (p: string) => boolean): Promise<boolean> {
  let ok = true;
  // Review w6377: a path inside a guarded folder (cache, cache/nuget), or one on the way to it, that is a link now: icacls
  // would label where it leads (the daemon's folder, when a worker moved cache/slots aside and planted a junction there).
  const guard = t.guard ?? [];
  const tops = guard.filter((g) => !guard.some((h) => !same(h, g) && inside(g, h)));
  const linkedOnTheWay = async (p: string) => {
    const top = tops.find((g) => inside(p, g));
    if (!top) return false;
    return isLink ? linkBetween(p, top, isLink) : startCheck('fence', 'linkBetween', p, top);
  };
  // Under "on", guarded folders that could not turn Medium first: nothing inside one is labelled Low this pass.
  const open: string[] = [];
  // w5615: a shared-lock folder is labelled whole: files a Low worker made there carry a Low label of their own. Never with
  // icacls /T, which follows junctions with or without /L (review w6355 H1, measured): a junction a worker planted in the
  // seed before "on" would get its target relabelled. transcriptLabels.ts labelTree walks it and skips every link.
  const tree = (p: string) => (t.trees ?? []).some((x) => same(x, p));
  const setLabel = async (p: string, label: string) => {
    if (tree(p)) {
      // Imported here: transcriptLabels.ts imports this file.
      const { icaclsOf, labelTree } = await import('../server/transcriptLabels.ts');
      const found: string[] = [];
      const odd: string[] = [];
      const low = label === LOW_LABEL;
      const links = await labelTree(p, low ? 'low' : 'medium', icaclsOf(exec), account, found, odd);
      for (const o of odd) say(trickWarning(o));
      if (!links) return;
      if (low) {
        say(`worker integrity: WARNING: ${p} holds ${links} link${links === 1 ? '' : 's'} (a junction or symlink), skipped: not followed, not labelled (w5615)`);
        return;
      }
      // Review w6362: a link a worker planted under off or warn, left in a locked seed, leads every reader of the seed to
      // wherever it points (a folder the worker writes). The folder holding it is Medium now, so once removed it stays
      // gone; only the link goes, never what it leads to (fsLink.ts removeLink).
      for (const l of found) {
        removeLink(l);
        say(`worker integrity: removed link ${l} from the locked ${p} (a junction or symlink a worker made before "on"; its target is kept) (w5615)`);
      }
      return;
    }
    let r = await exec('icacls', [p, '/setintegritylevel', label], { timeoutMs: 30 * 60_000 });
    if (r.code !== 0 && account && /access is denied/i.test(r.stderr + r.stdout)) {
      const g = await exec('icacls', [p, '/grant', `${account}:${label.startsWith('(OI)') ? '(OI)(CI)' : ''}F`], { timeoutMs: 30 * 60_000 });
      if (g.code === 0) {
        say(`worker integrity: gave ${account} Full on ${p}, which setting its label needs (WRITE_OWNER)`);
        r = await exec('icacls', [p, '/setintegritylevel', label], { timeoutMs: 30 * 60_000 });
      }
    }
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(-300));
  };
  // A target right inside a folder kept Medium (w5717: `tools`) needs a Low label of its own: an inherited one turns
  // Medium with its parent.
  const own = (p: string) => (t.medium ?? []).some((m) => same(path.dirname(p), m));
  const failed: string[] = [];
  const tricked = new Set<string>();
  const one = async (p: string, label: string) => {
    if (hasTrickName(p)) {
      // Review w6380: not a failure either, or a worker could turn the fence off by planting such a name. Said once, though
      // a child of a folder kept Medium comes here twice.
      if (!tricked.has(p)) say(trickWarning(p));
      tricked.add(p);
      return;
    }
    let linked: boolean;
    try {
      linked = await linkedOnTheWay(p);
    } catch (e) {
      ok = false;
      failed.push(p);
      say(`worker integrity: could not label ${p} Low: whether it is a link could not be checked (${(e as Error).message}) (w11127)`);
      return;
    }
    if (linked) {
      // Not a failure: a worker could otherwise turn the fence off by planting a link. Its own folder is not labelled.
      say(`worker integrity: WARNING: ${p} is (or lies below) a junction or symlink now, not labelled: icacls would label where it leads (w6377)`);
      return;
    }
    if (open.some((g) => inside(p, g))) {
      say(`worker integrity: WARNING: left ${p} as it is: the folder above it could not turn Medium first (w6377)`);
      return;
    }
    // Review w6377, off: a folder on the way stays Medium while a locked folder inside it is not Low yet, so the next pass
    // walks that one under a Medium parent, where no worker can swap it for a junction.
    if (!t.guardFirst && guard.some((g) => same(g, p))) {
      const stuck = failed.filter((f) => inside(f, p));
      if (stuck.length) {
        say(`worker integrity: WARNING: left ${p} Medium: ${stuck.join(', ')} could not be labelled Low (w6377)`);
        return;
      }
    }
    try {
      if (!fs.existsSync(p)) {
        if (label === LOW_LABEL) fs.mkdirSync(p, { recursive: true });
        else fs.writeFileSync(p, '', { flag: 'a' });
      }
      const now = await exec('icacls', [p], { timeoutMs: 60_000 });
      if (now.code === 0 && (own(p) ? isExplicitLow(now.stdout) : isLabelledLow(now.stdout))) return;
      await setLabel(p, label);
      say(`worker integrity: labelled ${p} Low`);
    } catch (e) {
      ok = false;
      failed.push(p);
      say(`worker integrity: could not label ${p} Low: ${(e as Error).message}`);
    }
  };
  // Review w6377: under "on" the folders on the way turn Medium before their children go Low, from the top. While cache is
  // Low a worker can move a child of it aside and plant a junction in its place; once cache is Medium it cannot, and each
  // child is read for a link (linkedOnTheWay) just before it is labelled.
  if (t.guardFirst) {
    for (const g of [...guard].sort((a, b) => a.length - b.length)) {
      if (open.some((o) => inside(g, o))) {
        open.push(g);
        continue;
      }
      try {
        if (!fs.existsSync(g)) continue;
        if (hasTrickName(g)) throw new Error('its name, or a name on the way to it, ends in a dot or a space or is a device name such as NUL, so icacls would open another path or fail on it (w6380, w6452)');
        if (await linkedOnTheWay(g)) throw new Error('it is (or lies below) a junction or symlink now');
        const now = await exec('icacls', [g], { timeoutMs: 60_000 });
        if (now.code === 0 && isExplicitMedium(now.stdout)) continue;
        await setLabel(g, MEDIUM_LABEL);
        say(`worker integrity: kept ${g} Medium`);
      } catch (e) {
        open.push(g);
        say(`worker integrity: WARNING: could not keep ${g} Medium before its children, so they are left as they are: ${(e as Error).message} (w6377)`);
      }
    }
  }
  for (const d of t.dirs) await one(d, LOW_LABEL);
  for (const f of t.files) await one(f, 'low');
  // Folders kept Medium inside a Low one (lowTargets' medium): only those that exist and inherited Low. A failure here is
  // not counted, so the fence stays on, but it is a WARNING: since w5838 these hold the daemon's Low copies (tools/low,
  // whose LowCopies then sweeps it before every run), the Unity junctions and the shims every agent runs (w5877).
  for (const p of t.medium ?? []) {
    try {
      if (!fs.existsSync(p) || open.some((o) => inside(p, o))) continue;
      if (hasTrickName(p)) throw new Error('its name, or a name on the way to it, ends in a dot or a space or is a device name such as NUL, so icacls would open another path or fail on it (w6380, w6452)');
      if (await linkedOnTheWay(p)) throw new Error('it is (or lies below) a junction or symlink now (w6377)');
      const now = await exec('icacls', [p], { timeoutMs: 60_000 });
      // w5615: a shared-lock folder until it carries Medium of its own (its parent's Medium reaches it inherited, not its files).
      if (now.code !== 0 || (tree(p) ? isExplicitMedium(now.stdout) : !isLabelledLow(now.stdout))) continue;
      // A child that could not get its own Low label would turn Medium with its parent, and workers could no longer write it.
      const stuck = failed.filter((f) => same(path.dirname(f), p));
      if (stuck.length) {
        say(`worker integrity: WARNING: left ${p} Low: ${stuck.join(', ')} could not be labelled Low on its own`);
        continue;
      }
      // A file (w5959: a virtual disk in a tools child kept Medium) takes a file's label, with no inheritance flags.
      await setLabel(p, fs.statSync(p).isDirectory() ? MEDIUM_LABEL : 'medium');
      say(`worker integrity: kept ${p} Medium`);
    } catch (e) {
      say(`worker integrity: WARNING: could not keep ${p} Medium, so Low workers may write it: ${(e as Error).message}`);
    }
  }
  // w5717: once their parent is Medium, the children it holds are read again; one that lost its Low label is labelled again.
  for (const d of t.dirs.filter(own)) await one(d, LOW_LABEL);
  for (const f of t.files.filter(own)) await one(f, 'low');
  return ok;
}

/**
 * w11555: `<root>/tools` and what the daemon keeps in it, as far as Low workers can still change it: a link, or a label below
 * Medium (or one this cannot read, as on a Windows in another language) after labelling. A light child's daemon works there
 * outside the fence, so it starts no run with one left. The sessions' Gits are looked at one by one: one from before the label may be Low of its own.
 */
export async function openKeptTools(root: string, exec: Exec): Promise<string[]> {
  const tools = path.join(root, 'tools');
  const open: string[] = [];
  const gits = path.join(tools, 'git-session');
  const sessions = fs.lstatSync(gits, { throwIfNoEntry: false })?.isDirectory() ? fs.readdirSync(gits).map((n) => path.join(gits, n)) : [];
  for (const p of [tools, ...[...MEDIUM_TOOLS, OLD_TOOLS_SHIMS].map((c) => path.join(tools, c)), ...sessions]) {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) continue;
    const now = st.isSymbolicLink() ? undefined : await exec('icacls', [p], { timeoutMs: 60_000 });
    if (now?.code !== 0 || isLabelledBelowMedium(now.stdout) || (/\(NW\)/.test(now.stdout) && !/Mandatory Label\\(Medium|High|System) /i.test(now.stdout))) open.push(p);
  }
  return open;
}

/**
 * The CI runners whose job process would start at Low (w5440): each `<root>/<CI child>/<runner>/bin/Runner.Worker.exe`
 * that icacls says is labelled Low. The daemon checks this after labelling and says it loudly, since such a runner fails
 * every Windows job before its first step. Exported for tests.
 */
export async function lowRunners(root: string, exec: Exec, o: { list?: (dir: string) => string[]; exists?: (p: string) => boolean } = {}): Promise<string[]> {
  const list = o.list ?? ((d: string) => { try { return fs.readdirSync(d); } catch { return []; } });
  const exists = o.exists ?? fs.existsSync;
  const low: string[] = [];
  for (const c of CI_CHILDREN) {
    for (const r of list(path.join(root, c))) {
      const exe = path.join(root, c, r, 'bin', 'Runner.Worker.exe');
      if (!exists(exe)) continue;
      const now = await exec('icacls', [exe], { timeoutMs: 60_000 });
      if (now.code === 0 && isLabelledLow(now.stdout)) low.push(exe);
    }
  }
  return low;
}

/** stat, lstat and realpath for folderChainProblem (tests give fakes). */
export interface FolderFs {
  stat(p: string): { isDirectory(): boolean };
  lstat(p: string): { isSymbolicLink(): boolean };
  realpath(p: string): string;
}
export const realFolderFs: FolderFs = { stat: fs.statSync, lstat: fs.lstatSync, realpath: fs.realpathSync.native };

/**
 * Why a Low process could put a folder of its own in place of the Windows folder `dir`, or undefined when it cannot: `dir`
 * and every folder above it up to the drive root must be no link and read by icacls as neither Low nor Untrusted
 * (isLabelledBelowMedium). A folder's FILE_DELETE_CHILD lets a Low process rename a Medium child away whatever the child's
 * label (w5717; w6101 had a Medium shims folder in a Low one), so one below-Medium folder anywhere above is enough (review of
 * ff-factory #1850, w7768). With `leafMayLink`, `dir` itself may be a link or junction (a PATH entry): then its target's
 * real path and every folder above that are checked the same way. `cache` shares icacls' answers across calls (one PATH's
 * entries). A folder that cannot be read is a reason too.
 */
export async function folderChainProblem(
  dir: string,
  exec: Exec,
  o: { fsx?: FolderFs; cache?: Map<string, Promise<string | undefined>>; leafMayLink?: boolean } = {},
): Promise<string | undefined> {
  const fsx = o.fsx ?? realFolderFs;
  const cache = o.cache ?? new Map<string, Promise<string | undefined>>();
  // a trailing separator would let lstat follow the link it names: the folder is looked at without one
  const plain = (p: string) => {
    const bare = p.replace(/[\\/]+$/, '');
    return /^[a-z]:$/i.test(bare) ? `${bare}\\` : bare;
  };
  const label = (p: string) => {
    const k = p.toLowerCase();
    let v = cache.get(k);
    if (!v) {
      v = exec('icacls', [p], { timeoutMs: 60_000 }).then(
        (r) =>
          r.code !== 0
            ? `icacls could not read ${p} (exit ${r.code}: ${(r.stderr || r.stdout).trim().slice(-120)})`
            : isLabelledBelowMedium(r.stdout)
              ? `${p} is labelled ${isLabelledLow(r.stdout) ? 'Low' : 'Untrusted'}`
              : undefined,
        (e: Error) => `icacls could not read ${p} (${e.message.slice(0, 120)})`,
      );
      cache.set(k, v);
    }
    return v;
  };
  const chain = async (from: string, leafMayLink: boolean): Promise<string | undefined> => {
    for (let q = from; ; ) {
      const up = path.win32.dirname(q);
      if (up !== q && !(q === from && leafMayLink) && fsx.lstat(q).isSymbolicLink()) return `${q} is a link or junction`;
      const why = await label(q);
      if (why) return why;
      if (up === q) return undefined;
      q = up;
    }
  };
  dir = plain(dir);
  try {
    if (!fsx.stat(dir).isDirectory()) return `${dir} is not a folder`;
    const why = await chain(dir, !!o.leafMayLink);
    if (why) return why;
    if (o.leafMayLink && fsx.lstat(dir).isSymbolicLink()) {
      const real = plain(fsx.realpath(dir));
      const there = await chain(real, false);
      if (there) return `it links to ${real}, and ${there}`;
    }
    return undefined;
  } catch (e) {
    return `${dir} could not be read (${((e as NodeJS.ErrnoException).code ?? (e as Error).message).slice(0, 120)})`;
  }
}

/**
 * w7229: the staging folder of a runner move (runnerMove.ts stageDirOf) or an adoption (runnerAdopt.ts) checked before a
 * copy is made there: throws when it, or any folder above it up to the drive root, is a link, cannot be read by icacls or
 * is labelled Low or Untrusted (folderChainProblem, w7768), so a Low worker could write it or put its own folder in its place
 * (and plant a file in a staged bin).
 */
export async function runnerStageCheck(dir: string, exec: Exec, fsx: FolderFs = realFolderFs): Promise<void> {
  const why = await folderChainProblem(dir, exec, { fsx });
  if (why) throw new Error(`the staging folder ${dir} is not safe from a Low worker: ${why}, so a worker could write the copy before it starts: not staged there (w7229, w7768)`);
}

/**
 * w7229: a runner folder just re-made inside `<root>/ffu-runners` (runnerMove.ts copy, before its listener is ever started
 * there) labelled Medium when it came in Low: the backstop behind staging in a Medium folder. The move staged its copy in
 * `<root>/tmp/runner-place` until w7229, which the fence labels Low, and a rename within one volume keeps the folder's
 * security descriptor, so the copy arrived carrying that Low label as an inherited one (`(I)`) although `ffu-runners` is
 * Medium: BEAST's ffu-beast, 2026-11-30 07:19Z, whose listener then ran at Low and whose every job died in 'Set up
 * runner' (Git Bash 0xC0000022). It reads only the two job exes: a file with a Low label of its own would keep it, which
 * a copy the daemon made in a Medium folder does not have. Labelling the folder `(OI)(CI)medium`
 * reaches the files inside (labelLow, measured w5333); where icacls is denied for want of WRITE_OWNER the account is given
 * Full on the folder first (labelLow, w5402). Throws when a job exe still reads Low afterwards, so the move fails safe: the
 * copy is removed and the runner keeps running where it was. Answers what it did, or undefined when nothing was Low.
 */
export async function keepRunnerMedium(dir: string, exec: Exec, account = currentAccount()): Promise<string | undefined> {
  const exes = ['Runner.Worker.exe', 'Runner.Listener.exe'].map((e) => path.join(dir, 'bin', e));
  const low = async () => {
    const out: string[] = [];
    for (const exe of exes) {
      if (!fs.existsSync(exe)) continue;
      const r = await exec('icacls', [exe], { timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error(`icacls could not read ${exe}: ${(r.stderr || r.stdout).trim().slice(-200)}`);
      if (isLabelledLow(r.stdout)) out.push(exe);
    }
    return out;
  };
  if (!(await low()).length) return undefined;
  let r = await exec('icacls', [dir, '/setintegritylevel', MEDIUM_LABEL], { timeoutMs: 10 * 60_000 });
  let granted = false;
  if (r.code !== 0 && account && /access is denied/i.test(r.stderr + r.stdout)) {
    const g = await exec('icacls', [dir, '/grant', `${account}:(OI)(CI)F`], { timeoutMs: 10 * 60_000 });
    if (g.code === 0) {
      granted = true;
      r = await exec('icacls', [dir, '/setintegritylevel', MEDIUM_LABEL], { timeoutMs: 10 * 60_000 });
    }
  }
  if (r.code !== 0) throw new Error(`labelling ${dir} Medium failed: ${(r.stderr || r.stdout).trim().slice(-200)}`);
  const still = await low();
  if (still.length) throw new Error(`${still.join(', ')} still labelled Low after labelling ${dir} Medium, so its jobs would start at Low`);
  return `labelled ${dir} Medium (it came in Low from the staging folder)${granted ? `, after giving ${account} Full on it` : ''} (w7229)`;
}

/** A virtual disk's file name: a WSL distro's `ext4.vhdx`, a Hyper-V or Docker disk. */
const DISK_IMAGE = /\.vhdx?$/i;

/**
 * The virtual disks that sit in a folder workers write (w5948): each `<root>/tools/<child>/*.vhdx` (or `.vhd`) whose child
 * the fence labels Low (lowTargets: every tools child but MEDIUM_TOOLS). The daemon says each one loudly after labelling and
 * changes nothing (warn-only, lothsahn's lockout rule), unless daemon.json `toolsDiskLock` is "on" (w5959, toolsDiskPlan). BEAST's `tools/wsl-ffu-sniper/ext4.vhdx` is the disk of the
 * `ffu-sniper` WSL distro (imported 2026-11-06 for FFU's SteamOS build, ffu docs/steamos.md "Setting up a container host on
 * Windows"). A Low worker cannot start WSL (`wsl.exe` answers Wsl/E_ACCESSDENIED at Low, measured on BEAST, w5870), but it can
 * rewrite the disk while the distro is stopped, and the next `wsl -d` by a Medium process runs what it planted as root in
 * the distro, which reaches the user's drives (/mnt/<drive>) and starts Windows programs at Medium (WSL interop). The
 * fix is to move the disk out of the workers' reach, into a root child no worker fence opens (one not in WORKER_CHILDREN
 * stays Medium): `wsl --manage <distro> --move <root>\wsl\<distro>`, the distro stopped. A move within one volume is a
 * rename, so the disk keeps the Low label it inherited and nothing relabels `<root>\wsl` later: after the move,
 * `icacls <root>\wsl\<distro>\ext4.vhdx /setintegritylevel M` (or `/reset`) and check that icacls no longer shows
 * `Mandatory Label\Low` (w5958's review). Exported for tests.
 */
export function lowDiskImages(root: string, toolsChildren: { name: string; dir: boolean }[] | undefined, list: (dir: string) => string[] = (d) => { try { return fs.readdirSync(d); } catch { return []; } }): string[] {
  const found: string[] = [];
  for (const c of toolsChildren ?? []) {
    if (!c.dir || keptMediumTool(c.name)) continue;
    const dir = path.join(root, 'tools', c.name);
    for (const f of list(dir)) if (DISK_IMAGE.test(f)) found.push(path.join(dir, f));
  }
  return found;
}

/** The warning the daemon logs for one disk lowDiskImages finds (w5948). Exported for tests. */
export const lowDiskImageWarning = (disk: string, root: string) =>
  `WARNING worker integrity: the virtual disk ${disk} is in a folder workers write (labelled Low): a Low worker can rewrite it while its VM or WSL distro is stopped, and the next start by a Medium process runs what it planted at Medium (w5948). Nothing was changed: move it into a folder no worker writes, e.g. \`wsl --manage <distro> --move ${path.join(root, 'wsl', '<distro>')}\` with the distro stopped (\`wsl --list -v\` names the distro), then relabel the moved disk, which keeps its Low label (a move on one volume is a rename): \`icacls ${path.join(root, 'wsl', '<distro>', 'ext4.vhdx')} /setintegritylevel M\`, and check icacls no longer shows Mandatory Label\\Low.`;

/**
 * daemon.json `toolsDiskLock` (w5959, the enforce step after w5948's warn): what the daemon does about a virtual disk in a
 * Low tools child. Absent or "warn": the WARNING of w5948 and nothing else. "on": the child that holds it stays Medium
 * (lowTargets' toolsKeepMedium), so a Low worker can no longer rewrite the disk, nor anything else in that child. Set and
 * set back by `ops_worker machine_update tools_disk_lock`; read at the daemon's start, so "warn" plus the restart that
 * update makes labels the child Low again (labelLow gives a child of the Medium tools folder its own Low label).
 */
export type ToolsDiskLockMode = 'warn' | 'on';

/**
 * Which tools children to keep Medium for their virtual disks, and the lines to log (w5959). Pure: `disks` is what
 * lowDiskImages found. Chosen over refusing to start the distro: the daemon starts no WSL distro or VM (a person, or a
 * Medium agent, runs `wsl -d`), so there is nothing of its own to refuse, while the label it already sets at every start is
 * what keeps a Low worker from writing the disk. Exported for tests.
 */
export function toolsDiskPlan(root: string, disks: readonly string[], mode: ToolsDiskLockMode | undefined): { keep: { children: string[]; disks: string[] }; lines: string[] } {
  const tools = path.join(root, 'tools');
  if (mode !== 'on') return { keep: { children: [], disks: [] }, lines: disks.map((d) => `${lowDiskImageWarning(d, root)} daemon.json "toolsDiskLock": "on" (ops_worker machine_update tools_disk_lock on) keeps its folder Medium (w5959).`) };
  const children = [...new Set(disks.map((d) => path.relative(tools, d).split(/[\\/]/)[0]))];
  const lines = children.map((c) => {
    const held = disks.filter((d) => path.relative(tools, d).split(/[\\/]/)[0] === c);
    return `WARNING worker integrity: kept ${path.join(tools, c)} Medium (daemon.json "toolsDiskLock": "on", w5959): it holds the virtual disk${held.length > 1 ? 's' : ''} ${held.join(', ')}, which a Low worker could rewrite while its VM or WSL distro is stopped. Workers can no longer write anything in ${path.join(tools, c)}. Move the disk out (\`wsl --manage <distro> --move ${path.join(root, 'wsl', '<distro>')}\`, then \`icacls <moved disk> /setintegritylevel M\`), or set it back with ops_worker machine_update tools_disk_lock warn, which labels the folder Low again at the daemon's next start.`;
  });
  return { keep: { children, disks: [...disks] }, lines };
}

/** The account the daemon runs as, as icacls names it (DOMAIN\\user), or undefined off Windows. */
export const currentAccount = (env: NodeJS.ProcessEnv = process.env): string | undefined =>
  env.USERNAME ? (env.USERDOMAIN ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME) : undefined;

export const lowToolsDir = (root: string) => path.join(root, 'tools', 'low');

/** A run that waits for its answer: the Low copies' checks happen in runSpec, which is synchronous (w5838). */
export type ExecSync = (cmd: string, args: string[]) => Ran;

export const execSync: ExecSync = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr || (r.error ? r.error.message : '') };
};

export type ExecAsync = (cmd: string, args: string[]) => Promise<Ran>;

/**
 * w6479: execSync's answer without holding the daemon's event loop: the program starts from the spawn thread
 * (server/spawnThread.ts) and the loop runs on while it does (PowerShell's lock of a Low copy took 7.8 s of a 14.9 s
 * block on LothDesktop). The same timeout; a program that did not exit (a timeout, a kill) or could not start answers code
 * null and the error's message, as spawnSync's does.
 */
export const execOffThread: ExecAsync = (cmd, args) =>
  new Promise((resolve) =>
    execFileOffThread(cmd, args, { timeout: 60_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = !err ? 0 : typeof err.code === 'number' ? err.code : null;
      resolve({ code, stdout: stdout ?? '', stderr: stderr || (err && code === null ? err.message : '') });
    }),
  );

/** One program a LowCopies step runs: run by `exec` (make, check) or `execAsync` (makeAsync). */
type Program = { cmd: string; args: string[] };
/**
 * One piece of file work of a LowCopies step (w11127): on the event loop in make and check, on the fence's thread in makeAsync
 * and checkAsync, the smallest look too (w11807: under the worker fence one mkdir held Wingman's daemon for 82 s). The answer is
 * text: a hash; a stat's key; `<size> <mtime in ms>` for `stat`; '1' or '' for `sweep` (something was there); 'file', 'other' or '' for
 * `kind`; a JSON list for `names`, `exist` (which of these are there), `away` (awayFrom) and `old` (the copies unwritten since `before`).
 */
type FileWork =
  | { file: 'hash' | 'remove' | 'sweep' | 'stat' | 'key' | 'mkdir' | 'names' | 'kind'; path: string }
  | { file: 'copy' | 'rename'; path: string; to: string }
  | { file: 'exist'; paths: string[] }
  | { file: 'away'; paths: string[]; root: string }
  | { file: 'old'; path: string; before: number };
type Step = Program | FileWork;
const powershell = (script: string): Program => ({ cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')] });

/** A file's SHA-256, read in 1 MB pieces: about 250 ms for claude.exe's 300 MB (measured on BEAST, w5838). */
export function fileHash(p: string): string {
  const h = createHash('sha256');
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/**
 * What a file's stat shows of a change: any write moves its change time, and setting that back needs
 * FILE_WRITE_ATTRIBUTES, which a read-only copy refuses a Low process; a new file has a new file id (ino).
 */
const statKey = (p: string) => {
  // bigint: a 64-bit NTFS file id and 100 ns times survive whole (w5838 review: as a double, ino loses its low bits).
  const st = fs.statSync(p, { bigint: true });
  return `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`;
};

/**
 * The programs whose copies (this run's and earlier runs') LowCopies keeps and ages out (prune). w8447: uv (w8101's slot
 * prune, the workers' cache prune) was not listed, so a make of node or claude that swept tools/low while a uv make waited
 * on a program after its copy had its final name (the icacls check, or prune's PowerShell delete of an old copy still
 * running, which BEAST has at every make) removed the uv copy as planted: the uv make answered a path that was gone, and
 * BEAST's prune got spawn ENOENT. The sweep also never removes a copy this run made or is making (sweep).
 */
export const LOW_COPY_BASES = ['claude', 'node', 'gh', 'uv', 'uvx', 'agy'] as const;
/** The names `LowCopies.make` gives its copies (`<base>-<size>-<mtime>[-<n>][.exe]`, base one of LOW_COPY_BASES); anything else in `tools/low` is planted. */
export const LOW_COPY_NAME = new RegExp(`^(${LOW_COPY_BASES.join('|')})-\\d+-\\d+(-\\d+)?(\\.exe)?$`, 'i');

/** How many names a copy may take while older ones of the same build still run (LowCopies.make, w5877). */
const COPY_SLOTS = 20;

/**
 * Removes `p` without following it (w5838): a junction or link goes itself, never what it leads to (a Unity install); a
 * real folder goes with everything in it. Nothing there: nothing to do, and false.
 */
export function removeEntry(p: string): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return false;
  }
  fs.rmSync(p, { recursive: !st.isSymbolicLink() && st.isDirectory(), force: true });
  return true;
}

const isFile = (p: string): boolean => {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
};

/** The copies in `dir` unwritten since `before`; none where it cannot be read. */
function settledCopies(dir: string, before: number): string[] {
  const settled = (p: string) => {
    try {
      const st = fs.lstatSync(p);
      return st.isFile() && Math.max(st.mtimeMs, st.ctimeMs, st.birthtimeMs) < before;
    } catch {
      return false;
    }
  };
  try {
    return fs.readdirSync(dir).filter((n) => LOW_COPY_NAME.test(n)).map((n) => path.join(dir, n)).filter(settled);
  } catch {
    return [];
  }
}

/**
 * w11809: which of these are not the daemon's own to delete: the fence does not leave the path to it (wayReached), or its folder is
 * not really `root`'s own `tools/low` as the disk has it now (one that cannot be looked at counts as not). With no launcher there
 * is no fence to ask: none.
 */
function awayFrom(root: string, paths: readonly string[]): string[] {
  if (!gitLauncherNow()) return [];
  const own = (p: string) => {
    try {
      // sync-ok: on the fence's thread in makeAsync, checkAsync and retryOld; in make and check a synchronous PowerShell follows it
      const want = path.join(fs.realpathSync.native(root), path.relative(root, lowToolsDir(root)));
      // sync-ok: as above
      return fs.realpathSync.native(path.dirname(p)).toLowerCase() === want.toLowerCase() && !wayReached(p);
    } catch {
      return false;
    }
  };
  return paths.filter((p) => !own(p));
}

/** A LowCopies step's file work (w11127), answered as FileWork says. Under the fence its check and its change are one step here. */
export function lowFileWork(s: FileWork, hash: (p: string) => string = fileHash, remove: (p: string) => void = removeEntry): string {
  switch (s.file) {
    case 'hash':
      return hash(s.path);
    case 'remove':
      remove(s.path);
      return '';
    case 'sweep':
      return removeEntry(s.path) ? '1' : '';
    case 'stat': {
      const st = fs.statSync(s.path);
      return `${st.size} ${Math.floor(st.mtimeMs)}`;
    }
    case 'key':
      return statKey(s.path);
    case 'mkdir':
      fs.mkdirSync(s.path, { recursive: true });
      return '';
    case 'names':
      return JSON.stringify(fs.readdirSync(s.path));
    case 'kind':
      return isFile(s.path) ? 'file' : fs.existsSync(s.path) ? 'other' : '';
    case 'copy':
      fs.rmSync(s.to, { force: true });
      fs.copyFileSync(s.path, s.to);
      return '';
    case 'rename':
      fs.renameSync(s.path, s.to);
      return '';
    case 'exist':
      return JSON.stringify(s.paths.filter((p) => fs.existsSync(p)));
    case 'away':
      return JSON.stringify(awayFrom(s.root, s.paths));
    case 'old':
      return JSON.stringify(settledCopies(s.path, s.before));
  }
}

/** These keys of `env` (any case, as Windows' are), for a run that should have only them (w5838). */
export function pickEnv(keys: readonly string[], env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const want = new Set(keys.map((k) => k.toLowerCase()));
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => want.has(e[0].toLowerCase()) && typeof e[1] === 'string'));
}

/**
 * What a fence probe that failed with a bare environment is tried again with (w5838 review): where Windows keeps its
 * programs, the profile and temp folders, and nothing the daemon adds (vault tokens, daemon.json `env`).
 */
export const PROBE_ENV_KEYS = ['SystemRoot', 'windir', 'SystemDrive', 'PATH', 'PATHEXT', 'ComSpec', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME'];

/**
 * icacls' arguments that leave a copy read-only to the account (w5838): no inherited entries, read and run for the account
 * and for OWNER RIGHTS (which takes away the owner's implicit WRITE_DAC), Full for SYSTEM and Administrators. Measured on
 * BEAST from a Low process: the copy still runs; a write, an append, a new grant and a new label are refused. The daemon
 * still removes or replaces it through the folder's delete-child right (measured: Node's rmSync and renameSync).
 */
export const readOnlyGrants = (account: string) => ['/inheritance:r', '/grant:r', '*S-1-3-4:(RX)', `${account}:(RX)`, '*S-1-5-18:(F)', '*S-1-5-32-544:(F)'];

/**
 * Whether icacls shows a copy nobody but SYSTEM and Administrators can write (w5838): an OWNER RIGHTS:(RX) entry, nothing
 * inherited, and every other entry read-and-run only, but SYSTEM's and Administrators' Full (w5877: an extra
 * `Everyone:(F)` beside the OWNER RIGHTS entry is not read-only). Exported for tests.
 */
export function isReadOnlyCopy(icaclsOut: string): boolean {
  if (!/OWNER RIGHTS:\(RX\)/i.test(icaclsOut) || /\(I\)/i.test(icaclsOut)) return false;
  for (const raw of icaclsOut.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^Successfully processed /i.test(line)) continue;
    // w5904: icacls prints some rights in mixed case (`Rc`), and a line it cannot read is not read-only.
    const m = /^(.*):((?:\([A-Za-z]+(?:,[A-Za-z]+)*\))+)$/.exec(line);
    if (!m) return false;
    if (/Mandatory Label\\/i.test(m[1])) continue;
    const rights = m[2].toUpperCase();
    if (rights === '(RX)') continue;
    if (rights === '(F)' && /(NT AUTHORITY\\SYSTEM|BUILTIN\\Administrators)$/i.test(m[1])) continue;
    return false;
  }
  return true;
}

/**
 * w11516: whether icacls shows `account` holds Full Control on a folder itself (non-IO, for FILE_DELETE_CHILD so
 * read-only copies and `.part` files can be renamed and removed) and inherited by new files (OI, for WRITE_OWNER).
 * Exported for tests.
 */
export function hasAccountDirFull(icaclsStdout: string, account: string): boolean {
  const esc = account.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\s)${esc}:((?:\\([^)]*\\))+)(?:\\s|$)`, 'gmi');
  let onDir = false;
  let onFiles = false;
  for (const m of icaclsStdout.matchAll(re)) {
    const flags = m[1].toUpperCase();
    if (!flags.includes('(F)') || flags.includes('(N)')) continue;
    if (!flags.includes('(IO)')) onDir = true;
    if (flags.includes('(OI)')) onFiles = true;
  }
  return onDir && onFiles;
}

/**
 * The PowerShell that locks a new copy in one call (w5904): the read-only access list (readOnlyGrants' entries, the
 * account by the daemon's own SID) and the Low label are set together by SetNamedSecurityInfoW, on the `.part` while it
 * is still Medium, so a Low worker never sees it labelled Low and writable: icacls sets them in two calls, and a write
 * handle or an entry a worker adds between them survives the second (measured by w5904 on BEAST).
 *
 * w11516: setting a mandatory label needs WRITE_OWNER on `.part`, which a fresh root on a drive whose ACL grants only
 * Authenticated Users:(M) (e.g. BEAST's F:\ff-wingman\tools\low) does not inherit, so SetNamedSecurityInfoW returns
 * ERROR_ACCESS_DENIED (5). Because the daemon owns `.part`, it still has implicit WRITE_DAC: while `.part` is still
 * Medium, Grant sets a protected DACL giving `$sid`, SYSTEM and Administrators Full (FA, which includes WRITE_OWNER) and
 * Set is retried immediately — still zero window where `.part` is Low and writable. Prints `ok` (plus `granted` on a
 * second line when Grant was needed so the caller can also grant Full on `tools/low` for FILE_DELETE_CHILD) or
 * `err <win32 error>`. Exported for tests.
 */
export function lockCopyScript(p: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -TypeDefinition @"',
    'using System; using System.Runtime.InteropServices;',
    'public static class FfLock {',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint rev, out IntPtr sd, IntPtr size);',
    '  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetSecurityDescriptorSacl(IntPtr sd, out bool present, out IntPtr sacl, out bool defaulted);',
    '  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetSecurityDescriptorDacl(IntPtr sd, out bool present, out IntPtr dacl, out bool defaulted);',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] public static extern uint SetNamedSecurityInfoW(string path, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);',
    '  [DllImport("kernel32.dll")] public static extern IntPtr LocalFree(IntPtr p);',
    '  public static uint Set(string path, string sddl) {',
    '    IntPtr sd; if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero)) return (uint)Marshal.GetLastWin32Error();',
    '    try { bool p, d; IntPtr dacl, sacl;',
    '      if (!GetSecurityDescriptorDacl(sd, out p, out dacl, out d) || !GetSecurityDescriptorSacl(sd, out p, out sacl, out d)) return (uint)Marshal.GetLastWin32Error();',
    // DACL (0x4) + LABEL (0x10) + PROTECTED_DACL (0x80000000): one call, no inherited entries.
    '      return SetNamedSecurityInfoW(path, 1, 0x80000014, IntPtr.Zero, IntPtr.Zero, dacl, sacl); } finally { LocalFree(sd); }',
    '  }',
    '  public static uint Grant(string path, string sddl) {',
    '    IntPtr sd; if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero)) return (uint)Marshal.GetLastWin32Error();',
    '    try { bool p, d; IntPtr dacl;',
    '      if (!GetSecurityDescriptorDacl(sd, out p, out dacl, out d)) return (uint)Marshal.GetLastWin32Error();',
    // DACL (0x4) + PROTECTED_DACL (0x80000000): Medium stays Medium while granting WRITE_OWNER via implicit WRITE_DAC.
    '      return SetNamedSecurityInfoW(path, 1, 0x80000004, IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero); } finally { LocalFree(sd); }',
    '  }',
    '}',
    '"@',
    '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$sddl = "D:P(A;;0x1200a9;;;OW)(A;;0x1200a9;;;$sid)(A;;FA;;;SY)(A;;FA;;;BA)S:(ML;;NW;;;LW)"',
    `$r = [FfLock]::Set(${psqLock(p)}, $sddl)`,
    '$g = $false',
    `if ($r -eq 5 -and [FfLock]::Grant(${psqLock(p)}, "D:P(A;;FA;;;$sid)(A;;FA;;;SY)(A;;FA;;;BA)") -eq 0) { $g = $true; $r = [FfLock]::Set(${psqLock(p)}, $sddl) }`,
    "if ($r -eq 0) { 'ok'; if ($g) { 'granted' } } else { 'err ' + $r }",
  ].join('\n');
}

// w6321 review (w6325): PowerShell also ends a single-quoted string at the curly quotes U+2018, U+2019, U+201A and
// U+201B, so each of them is doubled as well as the ASCII one.
const psqLock = (s: string) => `'${s.replace(/['‘’‚‛]/g, '$&$&')}'`;

/**
 * w6321: a PowerShell script that removes these files with .NET's File.Delete (DeleteFileW: DELETE access alone, which the
 * folder's delete-child right gives where the file's own access list is read and run only), and says `gone <i>` or
 * `err <i> <why>` for each. Exported for tests.
 */
export function deleteFilesScript(paths: readonly string[]): string {
  // Each path once, in a list a loop walks (w6325: a line a path, with the path in it twice, made about 730 characters of
  // command line a path, and past about 44 paths Windows refused the call, ENAMETOOLONG).
  return [
    "$ErrorActionPreference = 'Stop'",
    `$p = @(${paths.map(psqLock).join(',')})`,
    'for ($i = 0; $i -lt $p.Count; $i++) { try { [System.IO.File]::Delete($p[$i]); if ([System.IO.File]::Exists($p[$i])) { "kept $i" } else { "gone $i" } } catch { "err $i " + $_.Exception.GetBaseException().Message } }',
  ].join('\n');
}

/**
 * w6321 review (w6325): the paths in batches of at most DELETE_BATCH, each script at most DELETE_SCRIPT_CHARS long, so its
 * call (base64 of UTF-16: 8/3 characters a script character, about 21,000) stays well inside Windows' 32,767-character
 * command line. A single path longer than that still gets a batch of its own (its call then fails alone). Exported for tests.
 */
export const DELETE_BATCH = 20;
export const DELETE_SCRIPT_CHARS = 8_000;
export function deleteBatches(paths: readonly string[]): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  for (const p of paths) {
    if (cur.length && (cur.length >= DELETE_BATCH || deleteFilesScript([...cur, p]).length > DELETE_SCRIPT_CHARS)) {
      out.push(cur);
      cur = [];
    }
    cur.push(p);
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * w6417: whether this daemon makes Low copies at all: Windows, `workerIntegrity: "low"` and a worker root, the same three
 * lowSetup starts from. The daemon makes its LowCopies the first time a copy is asked for when this holds, so a copy is
 * there from the daemon's start, never only once the start's labelling (half an hour on LothDesktop) is done.
 */
export function lowCopiesWanted(cfg: { workerIntegrity?: string; root?: string }, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && cfg.workerIntegrity === 'low' && !!cfg.root;
}

/**
 * w9149: the Low copy of `agy.exe` a Windows sandbox Antigravity worker runs (`FF_AGY_PATH`), matching `checkedLowClaude`.
 *
 * `<root>\tools\agy` is Medium-only (`MEDIUM_TOOLS`), so without a Low copy in `<root>\tools\low` (`LowCopies`), `agy.exe`
 * starts at Medium integrity (`S-1-16-8192`) while the worker's cargo targets, `ffu.exe`, `ffu-client` tests and
 * `git-session\<id>\cmd\git.exe` (hard-linked from Low `tools\git`) carry `Mandatory Label\Low Mandatory Level`. Spawning a
 * Low-labelled binary that initializes `user32.dll` / console from a Medium parent/ConPTY exits immediately with
 * `0xC0000142` (`STATUS_DLL_INIT_FAILED`) before `main()`, and running `agy.exe` at Medium also bypasses the Low write fence.
 *
 * Fail-closed: if a sandbox `agy` run has `low` on and no verified Low copy of `agy.exe` can be checked or made, this throws
 * so the run is held rather than starting at Medium.
 */
export function checkedLowAgy(
  low: { agy?: string },
  deps: {
    check: (copy: string) => string | undefined;
    source: () => string | undefined;
    make: (exe: string) => string | undefined;
    probe: (copy: string) => { ok: boolean; why?: string };
  },
): string {
  if (low.agy) {
    const ok = deps.check(low.agy);
    if (!ok) throw new Error(`worker integrity: the Low agy copy ${low.agy} could not be checked or made again; sandbox agy runs are held (w9149)`);
    low.agy = ok;
    return ok;
  }
  const src = deps.source();
  if (!src) throw new Error('worker integrity: pinned agy is not placed here; sandbox agy runs are held instead of starting at Medium (w9149)');
  const made = deps.make(src);
  if (!made) throw new Error(`worker integrity: could not make a Low agy copy from ${src}; sandbox agy runs are held instead of starting at Medium (w9149)`);
  const p = deps.probe(made);
  if (!p.ok) throw new Error(`worker integrity: the Low agy copy ${made} could not run (${p.why ?? 'probe failed'}); sandbox agy runs are held instead of starting at Medium (w9149)`);
  low.agy = made;
  return made;
}

/**
 * The Low-labelled copies of claude, node, gh and uv in `<root>\tools\low` the daemon runs (w5333, w5540, w5430): a process
 * started from a Low-labelled file runs at Low. Each is named by its source's size and mtime, so a new claude gets a new
 * copy; copies of older builds are removed when nothing runs them.
 *
 * w5838: a Low worker can write a Low-labelled file, so before this one could replace a copy and have the next agent, editor
 * or probe run its program with what the daemon passes in (another person's vault tokens, for an agent). Now:
 * - the folder is Medium (lowTargets, MEDIUM_TOOLS): a worker cannot add, rename or delete a file there, nor plant a DLL;
 * - each copy is read-only, its access list and Low label set in one call on the `.part` while it is still Medium
 *   (lockCopyScript, w5904), so a worker cannot rewrite it either; where that fails, icacls sets them in two calls
 *   (readOnlyGrants) with a WARNING, and where that fails too the copy is hashed in full before every run instead;
 * - `check` before every run: the copy still has its source's bytes (a full hash every time, w5877), else it is made
 *   again from the source, with a WARNING in the log;
 * - a copy left by an earlier daemon run is never taken over (make).
 */
export class LowCopies {
  private copies = new Map<string, { source: string; readOnly: boolean }>();
  /** w5877: set when `tools/low` is not Medium (folderCheck): then it is swept before every run. */
  private folderOpen = false;
  /** w11516: log the one-time `tools/low` Full grant once, and stop retrying if `icacls /grant` itself fails. */
  private dirGrantSaid = false;
  private dirGrantFailed = false;
  private sources = new Map<string, { key: string; hash: string }>();

  private root: string;
  private say: (line: string) => void;
  private exec: ExecSync;
  private account: string | undefined;
  private hash: (p: string) => string;
  private remove: (p: string) => void;
  /** w6321: the old copies already said kept (still running) in this daemon run. */
  private keptSaid = new Set<string>();
  private execAsync: ExecAsync;
  /**
   * w6479: the names a make still in flight (makeAsync, awaiting its PowerShell or icacls) has taken for its copy, and those
   * it is removing (w11127), so none is taken for a copy while its removal is under way: a make
   * that runs meanwhile neither picks one, nor removes it or its `.part` as an old copy or a stray. Empty between makes,
   * so a make that runs alone does exactly what it did before.
   */
  private busy = new Set<string>();

  constructor(root: string, say: (line: string) => void, exec: ExecSync = execSync, account: string | undefined = currentAccount(), hash: (p: string) => string = fileHash, remove: (p: string) => void = removeEntry, execAsync?: ExecAsync) {
    this.root = root;
    this.say = say;
    this.exec = exec;
    this.account = account;
    this.hash = hash;
    this.remove = remove;
    // A test's own exec answers makeAsync's steps too, so both runs see the same programs.
    this.execAsync = execAsync ?? (exec === execSync ? execOffThread : async (cmd, args) => exec(cmd, args));
  }

  private fileWork(s: FileWork): Ran {
    return { code: 0, stdout: lowFileWork(s, this.hash, this.remove), stderr: '' };
  }

  /** fileWork on the fence's thread: its errors come back with their code. A test's own hash or remove runs here. */
  private async fileWorkAsync(s: FileWork): Promise<Ran> {
    if (this.hash !== fileHash || this.remove !== removeEntry) return this.fileWork(s);
    return { code: 0, stdout: await startCheck('fence', 'lowFileWork', s), stderr: '' };
  }

  /** Runs a step body with `exec`, each program in turn: a throw from it is thrown into the body, where a call was. */
  private drive<T>(g: Generator<Step, T, Ran>): T {
    let n = g.next();
    while (!n.done) {
      let r: Ran;
      try {
        r = 'file' in n.value ? this.fileWork(n.value) : this.exec(n.value.cmd, n.value.args);
      } catch (e) {
        n = g.throw(e);
        continue;
      }
      n = g.next(r);
    }
    return n.value;
  }

  /** drive's twin for makeAsync: each program and each piece of file work runs off the event loop, in the same order. */
  private async driveAsync<T>(g: Generator<Step, T, Ran>): Promise<T> {
    let n = g.next();
    while (!n.done) {
      let r: Ran;
      try {
        r = await ('file' in n.value ? this.fileWorkAsync(n.value) : this.execAsync(n.value.cmd, n.value.args));
      } catch (e) {
        n = g.throw(e);
        continue;
      }
      n = g.next(r);
    }
    return n.value;
  }

  /** Which of these are there. */
  private *exist(paths: string[]): Generator<Step, Set<string>, Ran> {
    return new Set(JSON.parse((yield { file: 'exist', paths }).stdout) as string[]);
  }

  private *sourceHash(exe: string): Generator<Step, string, Ran> {
    const key = (yield { file: 'key', path: exe }).stdout;
    const had = this.sources.get(exe);
    if (had?.key === key) return had.hash;
    const hash = (yield { file: 'hash', path: exe }).stdout;
    this.sources.set(exe, { key, hash });
    return hash;
  }

  /**
   * The Low copy of `exe`, made now; undefined (and says why) when it cannot be made: the caller decides.
   *
   * w5838 re-review (w5877): a copy is never taken over from an earlier daemon run, whose folder was Low: a Low worker
   * could have opened it for writing, or set its access list to pass as read-only, while it was labelled Low. Each run of
   * the daemon makes its own (a copy it made in this run is reused while its bytes match). An old one still running cannot
   * be removed, so the copy goes to the next free name (`<base>-<size>-<mtime>-<n>`) instead of holding the fence.
   */
  make(exe: string): string | undefined {
    return this.drive(this.makeSteps(exe));
  }

  /**
   * w6479: make, with its programs (PowerShell's lock and removals, icacls) run off the daemon's event loop: the same
   * programs in the same order, so the same copy, label and access list. The daemon's start (lowSetup) makes its copies so.
   */
  makeAsync(exe: string): Promise<string | undefined> {
    return this.driveAsync(this.makeSteps(exe));
  }

  /** make's body: each program it runs is a step (yield), answered by drive or driveAsync. */
  private *makeSteps(exe: string): Generator<Step, string | undefined, Ran> {
    // Copies made by another make while this one waits on a program (makeAsync) are that make's: never pruned by this one.
    const before = new Map(this.copies);
    try {
      const [size, mtime] = (yield { file: 'stat', path: exe }).stdout.split(' ');
      const dir = lowToolsDir(this.root);
      yield { file: 'mkdir', path: dir };
      yield* this.folderCheck(dir);
      yield* this.sweep(dir);
      const base = path.basename(exe, path.extname(exe));
      const stem = `${base}-${size}-${mtime}`;
      const want = yield* this.sourceHash(exe);
      const names = Array.from({ length: COPY_SLOTS }, (_, n) => path.join(dir, `${stem}${n ? `-${n}` : ''}${path.extname(exe)}`));
      for (const p of names) if (this.copies.get(p)?.source === exe && (yield* this.exist([p])).size && (yield* this.sameAs(p, want)) && this.copies.has(p)) return p;
      // w6321: every taken name is an earlier run's copy or not its source's bytes, so all of them go in one pass (one
      // PowerShell call where Node cannot remove them, removeCopies); one still running is kept and its name skipped.
      const there = yield* this.exist(names);
      const taken = names.filter((p) => there.has(p) && !this.busy.has(p));
      for (const p of taken) {
        if (!(yield* this.sameAs(p, want))) this.say(`worker integrity: WARNING: the Low copy ${p} is not ${exe} (its bytes differ, or it cannot be read); made again (w5838)`);
        else this.say(`worker integrity: ${p} was made by an earlier daemon run; made again, never taken over (w5838)`);
      }
      // Another make may have taken or replaced one of these while they were read (w11127): that one is its copy.
      const kept = yield* this.removeCopies(taken.filter((p) => !this.busy.has(p) && this.copies.get(p) === before.get(p)));
      for (const [p, why] of kept) {
        this.keptSaid.add(p);
        this.say(`worker integrity: could not remove ${p} (${why}); its name is skipped (w6321)`);
      }
      const copy = yield* this.freeName(names);
      if (!copy) {
        // w6085 (item 1 of the w5838 reviews): every name is held by a copy still running from an earlier daemon run.
        // Said loudly: at the daemon's start this turns the Low fence off and holds sandbox runs until the next start;
        // before a run (check) that run is held and the next one tries again. A name frees as its program exits.
        const left = yield* this.exist(names);
        const held = names.filter((p) => left.has(p) || this.busy.has(p)).map((p) => path.basename(p));
        this.say(`worker integrity: WARNING: no free name for the Low copy of ${exe} in ${dir}: all ${COPY_SLOTS} names are taken by copies still running from earlier daemon runs (${held.join(', ')}); a name frees as its program exits, and nothing of it is run until then (w6085)`);
      }
      if (!copy) throw new Error(`no free name for it in ${dir}: ${COPY_SLOTS} copies of it could not be removed; the last said: ${[...kept.values()].pop() ?? 'nothing'} (w6321)`);
      try {
        return yield* this.place(exe, copy, want, dir, before);
      } finally {
        this.busy.delete(copy);
      }
    } catch (e) {
      this.say(`worker integrity: WARNING: could not make a Low copy of ${exe}: ${(e as Error).message}`);
      return undefined;
    }
  }

  /**
   * The first of these names with no file and no other make on it, held in busy (the caller gives it back). w11807: held before
   * the look, which another make may run beside, so no two makes take one name.
   */
  private *freeName(names: readonly string[]): Generator<Step, string | undefined, Ran> {
    for (const p of names) {
      if (this.busy.has(p)) continue;
      this.busy.add(p);
      let free = false;
      try {
        free = !(yield* this.exist([p])).size;
      } finally {
        if (!free) this.busy.delete(p);
      }
      if (free) return p;
    }
    return undefined;
  }

  /** makeSteps' copy, lock and check of `exe` at the free name `copy` (held in busy meanwhile); throws why it could not. */
  private *place(exe: string, copy: string, want: string, dir: string, before: ReadonlyMap<string, unknown>): Generator<Step, string, Ran> {
    {
      const part = `${copy}.part`;
      yield { file: 'copy', path: exe, to: part };
      // w5904: the access list and the Low label in one call, while the `.part` is still Medium (no label: a Low worker
      // cannot open it for writing), and only then its name. icacls' two calls are the fallback, with a WARNING.
      const ps = yield powershell(lockCopyScript(part));
      const locked = ps.code === 0 && /^ok$/m.test(ps.stdout);
      // w11516: when the lock needed a self-grant on `.part` for WRITE_OWNER, `tools/low` itself also lacks Full
      // (FILE_DELETE_CHILD), without which renaming the now read-only `.part` (OWNER RIGHTS:(RX)) fails with EPERM.
      // Grant Full on `tools/low` BEFORE `renameSync`, and again in the `icacls` fallback if that needed a self-grant.
      if (locked && /^granted$/m.test(ps.stdout)) yield* this.grantDirFull(dir);
      if (!locked) {
        // w11516: prefer `err <n>` from stdout over PowerShell CLIXML progress noise in stderr.
        const why = /^err \d+/m.exec(ps.stdout)?.[0] || (ps.stderr || ps.stdout).trim().slice(-200) || 'no answer';
        this.say(`worker integrity: WARNING: could not lock the Low copy ${copy} in one call (${why}); labelled and made read-only in two, so a Low worker may write it in between (w5904)`);
      }
      yield { file: 'rename', path: part, to: copy };
      let g: Ran | undefined;
      if (!locked) {
        let r = yield { cmd: 'icacls', args: [copy, '/setintegritylevel', 'low'] };
        if (r.code !== 0 && this.account && /access is denied/i.test(r.stderr + r.stdout)) {
          const full = yield { cmd: 'icacls', args: [copy, '/grant', `${this.account}:F`] };
          if (full.code === 0) {
            yield* this.grantDirFull(dir);
            r = yield { cmd: 'icacls', args: [copy, '/setintegritylevel', 'low'] };
          }
        }
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(-300));
        g = this.account ? (yield { cmd: 'icacls', args: [copy, ...readOnlyGrants(this.account)] }) : undefined;
      }
      const now = yield { cmd: 'icacls', args: [copy] };
      if (now.code !== 0 || !isExplicitLow(now.stdout)) throw new Error(`it is not labelled Low (${(now.stderr || now.stdout).trim().slice(-200)})`);
      const readOnly = (locked || g?.code === 0) && isReadOnlyCopy(now.stdout);
      if (!readOnly) this.say(`worker integrity: WARNING: could not make the Low copy ${copy} read-only (${g ? (g.stderr || g.stdout).trim().slice(-200) || 'its access list still lets someone write it' : locked ? 'its access list still lets someone write it' : 'no account name'}); it is hashed in full before every run, as every copy is (w5838)`);
      // Checked once it is labelled and read-only, so nothing written before that is run.
      if ((yield { file: 'hash', path: copy }).stdout !== want) throw new Error(`its bytes differ from ${exe} after copying`);
      this.copies.set(copy, { source: exe, readOnly });
      yield* this.prune(dir, copy, before);
      return copy;
    }
  }

  /**
   * w6321: removes earlier copies (its own older ones and every earlier daemon run's) of LOW_COPY_BASES, all but
   * `keep`: the names and the disk come back by themselves. Windows refuses to remove a file a live process runs (measured
   * on LothDesktop: Node's rmSync and .NET's File.Delete both, EPERM / access denied), so one still running stays and is
   * tried again after the next copy is made; it is said once per daemon run, not at every make.
   */
  private *prune(dir: string, keep: string, before: ReadonlyMap<string, unknown>): Generator<Step, void, Ran> {
    // Listed first: what other makes hold is asked after it, with no wait before the removals take their names (w11807).
    const names = JSON.parse((yield { file: 'names', path: dir }).stdout) as string[];
    // This run's copies of other programs stay (each still its program's copy); its own older one of `keep`'s program goes.
    // w6479: so do the copies another make made or is making while this one waited (not in `before`, or busy).
    const current = new Set([...this.copies].filter(([p, c]) => p !== keep && (c.source !== this.copies.get(keep)?.source || before.get(p) !== c)).map(([p]) => p));
    const old = names.filter((n) => LOW_COPY_NAME.test(n)).map((n) => path.join(dir, n)).filter((p) => p !== keep && !current.has(p) && !this.busy.has(p));
    for (const [p, why] of yield* this.removeCopies(old)) {
      if (this.keptSaid.has(p)) continue;
      this.keptSaid.add(p);
      this.say(`worker integrity: kept the old Low copy ${p} (${why}); tried again after the next copy is made (w6321)`);
    }
  }

  /**
   * w11175: the old copies in `tools/low` that prune would take, written over an hour ago: prune runs only when a copy is made,
   * so one in use then (LothLaptop: 986 MB) stayed until the next. None before this run has made its first copy.
   */
  async oldCopies(now = Date.now()): Promise<string[]> {
    if (!this.copies.size) return [];
    const old = await this.fileWorkAsync({ file: 'old', path: lowToolsDir(this.root), before: now - 3_600_000 });
    return (JSON.parse(old.stdout) as string[]).filter((p) => !this.copies.has(p) && !this.busy.has(p));
  }

  /** w11175: tries the old copies again, off the event loop; Windows refuses one that still runs. Answers what went. */
  async retryOld(now = Date.now()): Promise<string[]> {
    // Asked again after the wait: a copy made or tried meanwhile is not old.
    const old = (await this.oldCopies(now)).filter((p) => !this.copies.has(p) && !this.busy.has(p));
    if (!old.length) return [];
    const kept = await this.driveAsync(this.removeCopies(old));
    return old.filter((p) => !kept.has(p));
  }

  /**
   * w6321: removes these copies; answers the ones still there, each with why. Node 22's unlink (libuv) opens a file for
   * FILE_WRITE_ATTRIBUTES as well as DELETE, which a read-only copy's access list (OWNER RIGHTS:(RX)) refuses, so it
   * answers EPERM (measured on LothDesktop: Node 22.17.1 EPERM, Node 24.22.1 removes it); .NET's File.Delete
   * (DeleteFileW) asks for DELETE alone, which the folder's delete-child right gives, so those go in one PowerShell call.
   * A copy a live process runs is refused by Windows either way (measured), so it is never removed. Under a worker fence
   * that call is made only for a copy that is really in `tools/low` (awayFrom, w11809).
   */
  private *removeCopies(paths: readonly string[]): Generator<Step, Map<string, string>, Ran> {
    for (const p of paths) this.busy.add(p);
    try {
      return yield* this.removeHeld(paths);
    } finally {
      for (const p of paths) this.busy.delete(p);
    }
  }

  /** removeCopies' body, its names held in busy meanwhile. */
  private *removeHeld(paths: readonly string[]): Generator<Step, Map<string, string>, Ran> {
    const kept = new Map<string, string>();
    const retry: { p: string; why: string }[] = [];
    for (const p of paths) {
      try {
        yield { file: 'remove', path: p };
        this.copies.delete(p);
      } catch (e) {
        const err = e as NodeJS.ErrnoException;
        const why = err.code ?? err.message;
        const kind = (yield { file: 'kind', path: p }).stdout; // '' : gone after all
        if (kind === 'file' && (err.code === 'EPERM' || err.code === 'EACCES')) retry.push({ p, why });
        else if (kind) kept.set(p, `${why}: ${err.message}`.slice(0, 300));
        else this.copies.delete(p);
      }
    }
    if (!retry.length) return kept;
    const nodeSaid = new Map(retry.map((x) => [x.p, x.why]));
    // w6325: one call a batch, so a long backlog fits the command line; a batch whose call fails (refused, a timeout, a
    // throw) keeps only its own paths, each said with that call's own error, and the next batch still runs.
    for (const all of deleteBatches(retry.map((x) => x.p))) {
      // w11809: looked at for each batch, right before its program starts.
      let away = new Set(all); // a look that fails: none is tried
      try {
        away = new Set(JSON.parse((yield { file: 'away', paths: all, root: this.root }).stdout) as string[]);
      } catch {}
      for (const p of away) kept.set(p, `Node: ${nodeSaid.get(p)}; File.Delete: not tried: not shown to be in the daemon's own tools/low (w11809)`);
      const batch = all.filter((p) => !away.has(p));
      if (!batch.length) continue;
      let r: Ran;
      try {
        r = yield powershell(deleteFilesScript(batch));
      } catch (e) {
        r = { code: null, stdout: '', stderr: (e as Error).message };
      }
      const said = new Map<number, string>();
      for (const l of r.stdout.split(/\r?\n/)) {
        const m = /^(gone|kept|err) (\d+) ?(.*)$/.exec(l.trim());
        if (m) said.set(Number(m[2]), m[1] === 'err' ? m[3] : m[1]);
      }
      const left = yield* this.exist(batch);
      batch.forEach((p, i) => {
        if (!left.has(p)) {
          this.copies.delete(p);
          return;
        }
        const ps = said.get(i) ?? ((r.stderr || r.stdout).trim().slice(-200) || `no answer (exit ${r.code})`);
        kept.set(p, `Node: ${nodeSaid.get(p)}; File.Delete: ${ps}`.slice(0, 300));
      });
    }
    return kept;
  }

  /** w11516: grants `this.account:(OI)(CI)F` on a Medium `tools/low` folder for WRITE_OWNER inheritance and FILE_DELETE_CHILD. */
  private *grantDirFull(dir: string): Generator<Step, void, Ran> {
    if (!this.account || this.folderOpen || this.dirGrantFailed) return;
    const dg = yield { cmd: 'icacls', args: [dir, '/grant', `${this.account}:(OI)(CI)F`] };
    if (dg.code === 0) {
      if (!this.dirGrantSaid) {
        this.dirGrantSaid = true;
        this.say(`worker integrity: gave ${this.account} Full on ${dir}, which setting labels and removing read-only copies needs (WRITE_OWNER, FILE_DELETE_CHILD) (w11516)`);
      }
    } else {
      this.dirGrantFailed = true;
    }
  }

  /**
   * w5838 re-review (w5877): whether `tools/low` really is Medium. If labelLow could not keep it so, a Low worker can plant
   * a DLL beside the copies at any time, so the folder is swept before every run too, with a WARNING once.
   */
  private *folderCheck(dir: string): Generator<Step, void, Ran> {
    const r = yield { cmd: 'icacls', args: [dir] };
    const open = r.code !== 0 || isLabelledLow(r.stdout);
    if (open && !this.folderOpen) this.say(`worker integrity: WARNING: ${dir} is not labelled Medium, so Low workers may write it; it is swept before every run of a copy (w5838)`);
    this.folderOpen = open;
    // w11516: a fresh root on a drive whose ACL grants only Authenticated Users:(M) (e.g. BEAST's F:\ff-wingman\tools\low)
    // lacks an explicit `<account>:(OI)(CI)F` ACE, so neither setting Low labels (WRITE_OWNER) nor renaming/removing
    // read-only copies or stranded `.part` files (FILE_DELETE_CHILD) can succeed until `tools/low` has Full.
    if (!open && this.account && !hasAccountDirFull(r.stdout, this.account)) yield* this.grantDirFull(dir);
  }

  /** Whether `copy` has these bytes; a copy that cannot be read (a folder, a locked file planted at its name) has not. */
  private *sameAs(copy: string, want: string): Generator<Step, boolean, Ran> {
    try {
      return (yield { file: 'hash', path: copy }).stdout === want;
    } catch {
      return false;
    }
  }

  /**
   * w5838 review: everything in `tools/low` that is not named as a copy goes, with a WARNING each: a DLL planted beside the
   * copies while the folder was still Low (before this change) would be loaded by every copy run from it.
   */
  private *sweep(dir: string): Generator<Step, void, Ran> {
    for (const n of JSON.parse((yield { file: 'names', path: dir }).stdout) as string[]) {
      if (LOW_COPY_NAME.test(n)) continue;
      const p = path.join(dir, n);
      // w8447: never a copy this run made or is making, whatever its name (a program not in LOW_COPY_BASES).
      if (this.copies.has(p) || this.busy.has(p)) continue;
      // w6479: a make still in flight's `.part` (makeAsync) is its copy being made, not a stray.
      const of = n.endsWith('.part') ? p.slice(0, -'.part'.length) : p;
      if (this.busy.has(of)) continue;
      // w11807: held while it goes, so no make beside this one starts a copy whose `.part` this would remove.
      const held = [...new Set([p, of])];
      for (const h of held) this.busy.add(h);
      try {
        if ((yield { file: 'sweep', path: p }).stdout) this.say(`worker integrity: WARNING: removed ${p}: it is not a copy the daemon made (planted while the folder was Low?) (w5838)`);
      } catch (e) {
        this.say(`worker integrity: WARNING: ${p} is not a copy the daemon made and could not be removed: ${(e as Error).message} (w5838)`);
      } finally {
        for (const h of held) this.busy.delete(h);
      }
    }
  }

  /**
   * Before each run of `copy` (w5838): the path to run, which is `copy` while it still has its source's bytes, else a copy
   * made again from the source (a new path when the source changed). Undefined when `copy` is not one of this daemon's or
   * cannot be made again: the caller does not run it.
   */
  check(copy: string): string | undefined {
    return this.drive(this.checkSteps(copy));
  }

  /**
   * w10397: check, with its reads and programs off the daemon's event loop: a sandbox agent's start held it for 6.9 s and 5.3 s
   * (LothDesktop, 2026-12-26 and 2026-12-27). `stillThe` tells the start itself whether the copy is the one checked.
   */
  async checkAsync(copy: string): Promise<{ path: string; key: string } | undefined> {
    const ok = await this.driveAsync(this.checkSteps(copy, true));
    const key = ok && this.checkedKey.get(ok);
    return ok && key ? { path: ok, key } : undefined;
  }

  /** Whether a copy checkAsync passed moments ago is still that file, unwritten (statKey), of a source unchanged. */
  stillThe(c: { path: string; key: string }): boolean {
    const source = this.copies.get(c.path)?.source;
    try {
      return !!source && !this.folderOpen && statKey(c.path) === c.key && this.sources.get(source)?.key === statKey(source);
    } catch {
      return false;
    }
  }

  /** What checkAsync's copies showed before their bytes were read: a write during or after the read shows as another key. */
  private readonly checkedKey = new Map<string, string>();

  private *checkSteps(copy: string, note = false): Generator<Step, string | undefined, Ran> {
    if (note) this.checkedKey.delete(copy);
    const c = this.copies.get(copy);
    if (!c) return undefined;
    try {
      // w5838 re-review (w5877): every copy is hashed in full before every run (about 250 ms for claude, measured on
      // BEAST). Its stat is no proof: a worker that could write it can put its times back after a same-size rewrite.
      if (this.folderOpen) yield* this.sweep(path.dirname(copy));
      const sourceKey = (yield { file: 'key', path: c.source }).stdout;
      const sourceSame = this.sources.get(c.source)?.key === sourceKey;
      const key = note ? (yield { file: 'key', path: copy }).stdout : '';
      if (sourceSame && (yield { file: 'hash', path: copy }).stdout === (yield* this.sourceHash(c.source))) {
        if (note) this.checkedKey.set(copy, key);
        return copy;
      }
      if (sourceSame) this.say(`worker integrity: WARNING: the Low copy ${copy} was changed since it was made from ${c.source}; made again before this run (w5838)`);
    } catch (e) {
      this.say(`worker integrity: WARNING: the Low copy ${copy} could not be checked (${(e as Error).message}); made again before this run (w5838)`);
    }
    // One made again has no key: the start checks it itself.
    return yield* this.makeSteps(c.source);
  }

}

/**
 * What a Low agent's environment changes: the per-user folders programs write without asking (APPDATA, LOCALAPPDATA)
 * move into the root, since a Low process cannot write the person's own. TEMP and TMP are already the session's folder in
 * the root (daemon sessionTempEnv). The Git for Low workers (server/agentGit.ts) goes first on PATH and is Claude Code's
 * Git Bash: the machine's Git, at its own path, crashes at Low (0xC0000022 opening msys' shared object directory, which a
 * Medium msys made first; measured w5333), and a copy at another path gets its own.
 *
 * w5430: gh keeps its login in `%APPDATA%\GitHub CLI` unless GH_CONFIG_DIR names a folder, so the APPDATA move hid the
 * machine's gh login from every Low worker ("You are not logged into any GitHub hosts"; `ff-pr push` and `gh pr create`
 * failed on LothDesktop and BEAST). `ghConfigDir` (ghConfigDirFor, the daemon user's own login) puts it back as
 * GH_CONFIG_DIR: gh reads that folder and the Windows keyring at Low (measured w5427, "Logged in to github.com account
 * Lothsahn (keyring)"), and no token is copied anywhere. server/launch.ts gives git gh as its github.com helper for it.
 */
export function lowEnv(root: string, gitDir: string | undefined, pathKey: string, pathNow: string | undefined, ghConfigDir?: string): Record<string, string> {
  const home = path.join(root, 'home');
  return {
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    ...(ghConfigDir ? { GH_CONFIG_DIR: ghConfigDir } : {}),
    ...(gitDir
      ? {
          CLAUDE_CODE_GIT_BASH_PATH: path.join(gitDir, 'bin', 'bash.exe'),
          [pathKey]: [path.join(gitDir, 'cmd'), path.join(gitDir, 'usr', 'bin'), pathNow].filter(Boolean).join(path.delimiter),
        }
      : {}),
  };
}

/**
 * The daemon user's own gh login folder, for a Low worker's GH_CONFIG_DIR (w5430, lowEnv): the daemon's GH_CONFIG_DIR when
 * set, else `%APPDATA%\GitHub CLI` when gh has logged in there (its hosts.yml). Undefined when gh has no login here.
 */
export function ghConfigDirFor(env: NodeJS.ProcessEnv, exists: (p: string) => boolean = fs.existsSync): string | undefined {
  if (env.GH_CONFIG_DIR) return env.GH_CONFIG_DIR;
  if (!env.APPDATA) return undefined;
  const dir = path.join(env.APPDATA, 'GitHub CLI');
  return exists(path.join(dir, 'hosts.yml')) ? dir : undefined;
}

export { lowUnityDir };

/**
 * Junctions `<root>\tools\unity-low\<version>` to each installed editor's `Editor` folder, for FF_UNITY_EDITOR_ROOT
 * (the game repo's scripts start a Windows batch Unity from `$FF_UNITY_EDITOR_ROOT/<version>/Unity.exe` when it is set).
 * Unity's Roslyn names its compiler server's pipe from the compiler's folder, so a Low Unity started through a junction
 * gets its own Low server and no Medium editor's compile can reach it (measured, w5347; docs/worker-root.md 4.1). The
 * junctions live in the root; nothing on the install's drive is written. Returns the versions it has.
 */
export async function lowUnityJunctions(root: string, editors: { version: string; bin: string }[], exec: Exec, say: (line: string) => void, list: (dir: string) => string[] = (d) => fs.readdirSync(d)): Promise<string[]> {
  const dir = lowUnityDir(root);
  const have: string[] = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    say(`worker integrity: could not make ${dir}: ${(e as Error).message}`);
    return have;
  }
  const seen = new Set<string>();
  for (const e of editors) {
    if (seen.has(e.version) || !/^[0-9][0-9A-Za-z.]*$/.test(e.version)) continue;
    seen.add(e.version);
    const target = path.dirname(e.bin); // <install>\<version>\Editor
    const link = path.join(dir, e.version);
    try {
      // w5838: and only when it still leads to the install's Editor folder: the daemon's editors start Unity through it.
      // w5877: and not labelled Low on its own: a worker could have given it a Low label while the folder was Low, kept when
      // the folder turned Medium, and then point it elsewhere after this check.
      if (fs.existsSync(path.join(link, 'Unity.exe')) && junctionLeadsTo(link, target)) {
        const now = await exec('icacls', [link], { timeoutMs: 60_000 });
        if (!(now.code === 0 && isExplicitLow(now.stdout))) {
          have.push(e.version);
          continue;
        }
        say(`worker integrity: WARNING: the Unity junction ${link} carries a Low label of its own; made again (w5838)`);
      }
      removeEntry(link); // a real folder planted at this version's name too (w5838 review), never what a junction leads to
      const r = await exec('cmd.exe', ['/d', '/c', 'mklink', '/J', link, target], { timeoutMs: 60_000 });
      if (r.code !== 0 || !fs.existsSync(path.join(link, 'Unity.exe'))) throw new Error((r.stderr || r.stdout).trim().slice(-300) || 'no Unity.exe through it');
      have.push(e.version);
    } catch (err) {
      say(`worker integrity: could not junction Unity ${e.version} at ${link}: ${(err as Error).message}`);
    }
  }
  // w5838 review: the daemon starts `<this folder>/<version>/Unity.exe` (unity.ts fencedEditorBin), so a folder planted
  // for another version while this folder was Low would be started with the daemon's environment: all but the junctions
  // just checked go.
  let names: string[] = [];
  try {
    names = list(dir);
  } catch (err) {
    // w6085 (item 5 of the w5838 reviews): a folder that cannot be read is not swept, so what was planted there stays; said.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') say(`worker integrity: WARNING: could not read ${dir} to sweep it, so anything planted there stays: ${(err as Error).message} (w6085)`);
  }
  for (const n of names) {
    if (have.includes(n)) continue;
    const p = path.join(dir, n);
    try {
      removeEntry(p);
      say(`worker integrity: WARNING: removed ${p}: it is not a junction to an installed Unity (w5838)`);
    } catch (err) {
      say(`worker integrity: WARNING: ${p} is not a junction to an installed Unity and could not be removed: ${(err as Error).message} (w5838)`);
    }
  }
  return have;
}

/** Whether the junction (or link) `link` leads to `target`. Exported for tests. */
export function junctionLeadsTo(link: string, target: string, readlink: (p: string) => string = fs.readlinkSync): boolean {
  try {
    const plain = (p: string) => path.resolve(p.replace(/^\\\\\?\\/, '')).replace(/[\\/]+$/, '').toLowerCase();
    return plain(readlink(link)) === plain(target);
  } catch {
    return false;
  }
}

/**
 * Low-integrity Roslyn compiler servers that run from an install's own path rather than a junction under the root:
 * every Medium compile on the machine would reach them and fail with CS2012 (w5347). The daemon ends them as soon as it
 * sees one; a worker that started Unity by the install's path is told why in its own failed run. w6857: the test lives in
 * compilerServer.ts (isStrayLowServer), shared with that advice.
 */
export { strayLowServers } from './compilerServer.ts';

/**
 * w5546 (lothsahn: "workers can't read the secrets and daemon folders on any OS"): the read half of the Windows fence. A
 * mandatory label with No-Read-Up (NR) on a Medium path refuses reads to Low processes, as No-Write-Up (NW, icacls' only
 * policy) refuses writes. icacls cannot set NR, so the daemon sets the label's SDDL through SetNamedSecurityInfoW
 * (LABEL_SECURITY_INFORMATION), which also passes an inheritable label on to what is already inside a folder.
 *
 * Closed: the daemon's folder (its own, and `<root>\daemon` where that differs), `<root>\secrets` and `<root>\root.json`.
 * Given back with an explicit Medium No-Write-Up label (an explicit label overrides an inherited one, measured in w5377):
 * what workers read or run in the daemon's folder (daemonReads.ts FENCE_READ_ALLOW) and the runs' own GitHub App token
 * files (gh-app\sessions, w5547: every Low worker shares one Low token, so a Low worker can read every run's file there,
 * which holds only the apps runs on that machine were given; macOS and Linux give each run only its own).
 *
 * Never on the system drive (lothsahn: "Never touch C: on Windows"): a target that is, or resolves through a junction to,
 * the system drive is skipped and said (a junction out to C:, as the root plan once gave BEAST's daemon and secrets; BEAST has none, w7178).
 */
export const NO_READ_UP = { dir: 'S:(ML;OICI;NWNR;;;ME)', file: 'S:(ML;;NWNR;;;ME)' };
export const READ_BACK = { dir: 'S:(ML;OICI;NW;;;ME)', file: 'S:(ML;;NW;;;ME)' };
/** What a label not set because the read fence changed is said as (w6120). */
const STOPPED = 'not set: the read fence changed (w6120)';
/** A label target that gives a path back to workers (no No-Read-Up): setting it only ever opens (w6120). */
const givenBack = (x: { sddl: string }) => !x.sddl.includes('NWNR');

export interface LabelTarget {
  path: string;
  sddl: string;
}

/** The NR labels, closed paths first, then the read-backs. Paths that do not exist are left out. Exported for tests. */
export function noReadUpTargets(o: { root: string; appDir: string; childAppDirs?: readonly string[]; allowBack: readonly string[]; extraBack?: readonly string[]; secrets?: readonly string[]; stat?: (p: string) => 'dir' | 'file' | undefined; path?: typeof path }): LabelTarget[] {
  // The host OS's join by default; a test of Windows paths on POSIX passes path.win32 (w5968 review of #1324).
  const P = o.path ?? path;
  const stat =
    o.stat ??
    ((p: string) => {
      try {
        return fs.statSync(p).isDirectory() ? 'dir' : 'file';
      } catch {
        return undefined;
      }
    });
  const out: LabelTarget[] = [];
  const add = (p: string, l: { dir: string; file: string }) => {
    const k = stat(p);
    if (k && !out.some((t) => t.path.toLowerCase() === p.toLowerCase())) out.push({ path: p, sddl: k === 'dir' ? l.dir : l.file });
  };
  // secrets: every secrets folder (readFence.ts secretsDirs), the Dev Drive host folder's too (B3 of the #1193 lockout review).
  // steam (w5639): steamcmd's cached login and the upload config; the daemon runs the uploads at Medium, which NR leaves alone.
  const daemonOnly = DAEMON_ONLY_CHILDREN.map((c) => P.join(o.root, c));
  for (const p of [o.appDir, ...(o.childAppDirs ?? []), P.join(o.root, 'daemon'), P.join(o.root, 'secrets'), ...(o.secrets ?? []), ...daemonOnly, P.join(o.root, 'root.json')]) add(p, NO_READ_UP);
  // w5731 (N2 of the #1237 review): steam's secret files by name, so one that kept an explicit Low label (BEAST's steam was
  // Low from 2026-11-24 to 2026-11-25) gets NR of its own; the folder's inherited label would not reach it.
  for (const f of STEAM_SECRET_FILES) add(P.join(o.root, STEAM_CHILD, ...f.split('/')), NO_READ_UP);
  for (const a of [...o.allowBack, ...(o.extraBack ?? [])]) add(P.isAbsolute(a) ? a : P.join(o.appDir, a), READ_BACK);
  for (const cad of o.childAppDirs ?? []) {
    for (const a of o.allowBack) if (!P.isAbsolute(a)) add(P.join(cad, a), READ_BACK);
  }
  return out;
}

/**
 * Whether icacls says the path already carries this label explicitly (not inherited): its Medium label line with NR for a
 * closed path, without NR for a read-back. Exported for tests.
 */
export function hasLabel(icaclsOut: string, sddl: string): boolean {
  const line = icaclsOut.split(/\r?\n/).find((l) => /Mandatory Label\\Medium Mandatory Level/i.test(l));
  if (!line || /\(I\)/.test(line)) return false;
  return /\bNR\b/.test(line) === sddl.includes('NWNR') && /\bNW\b/.test(line);
}

/** Whether a path is on (or, through a junction, resolves to) the system drive. Exported for tests. */
export function onSystemDrive(p: string, systemDrive = process.env.SystemDrive || 'C:', real: (p: string) => string = (x) => fs.realpathSync.native(x)): boolean {
  const drive = (x: string) => path.win32.parse(path.win32.resolve(x)).root.slice(0, 2).toLowerCase();
  const sys = systemDrive.slice(0, 2).toLowerCase();
  if (drive(p) === sys) return true;
  try {
    return drive(real(p)) === sys;
  } catch {
    return false;
  }
}

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * The PowerShell that sets each label and prints `ok <i>` or `err <i> <win32 error>` per target. With `stop` (w6120), before
 * each closing (No-Read-Up) target it reads the read fence's mode file, and from the first time that does not hold `want`
 * on it prints `stopped <i>` for each closing target instead of setting it; a given-back target is always set. Exported
 * for tests.
 */
export function labelScript(t: readonly LabelTarget[], stop?: { file: string; want: string }): string {
  const set = (x: LabelTarget, i: number) => `$r = [FfLabel]::Set(${psq(x.path)}, ${psq(x.sddl)}); if ($r -eq 0) { 'ok ${i}' } else { 'err ${i} ' + $r }`;
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -TypeDefinition @"',
    'using System; using System.Runtime.InteropServices;',
    'public static class FfLabel {',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint rev, out IntPtr sd, IntPtr size);',
    '  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetSecurityDescriptorSacl(IntPtr sd, out bool present, out IntPtr sacl, out bool defaulted);',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] public static extern uint SetNamedSecurityInfoW(string path, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);',
    '  [DllImport("kernel32.dll")] public static extern IntPtr LocalFree(IntPtr p);',
    '  public static uint Set(string path, string sddl) {',
    '    IntPtr sd; if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero)) return (uint)Marshal.GetLastWin32Error();',
    '    try { bool p, d; IntPtr sacl; if (!GetSecurityDescriptorSacl(sd, out p, out sacl, out d)) return (uint)Marshal.GetLastWin32Error();',
    '      return SetNamedSecurityInfoW(path, 1, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl); } finally { LocalFree(sd); }',
    '  }',
    '}',
    '"@',
    ...(stop ? ['$ffStop = $false', `function FfWanted { try { return ([IO.File]::ReadAllText(${psq(stop.file)}).Trim() -eq ${psq(stop.want)}) } catch { return $false } }`] : []),
    ...t.map((x, i) => (stop && !givenBack(x) ? `if (-not $ffStop -and -not (FfWanted)) { $ffStop = $true }; if ($ffStop) { 'stopped ${i}' } else { ${set(x, i)} }` : set(x, i))),
  ].join('\n');
}

/**
 * Sets the No-Read-Up labels (w5546). A target on the system drive is skipped and said; one refused for want of
 * WRITE_OWNER gets the account's Full grant first (as labelLow, w5402) and is tried again. Returns whether every label not
 * skipped was set; never throws.
 *
 * `still` (w6120): whether this pass is still wanted (the read fence still `on`). Once it is not, no closing step starts:
 * the label run does not start, no more grants are made for closed paths, and the retry after the grants sets only the
 * given-back paths that were refused (a given-back label only opens, and a closed parent set by the first run would
 * otherwise keep the folder inside it closed until the next pass opens it). Returns false then, said as a stop, so the next
 * pass (the new mode's) sets what it wants. `stopUnless` (the mode file and the mode wanted) stops a label run between its
 * Sets too (labelScript); the Set going at that moment runs to its end, as one Set walks a folder inside Windows.
 */
export async function labelNoReadUp(t: readonly LabelTarget[], exec: Exec, say: (line: string) => void, o: { account?: string; systemDrive?: (p: string) => boolean | Promise<boolean>; grant?: boolean; what?: string; still?: () => boolean | Promise<boolean>; stopUnless?: { file: string; want: string; onStop?: () => void } } = {}): Promise<boolean> {
  let stopped = false;
  // A look at the mode that fails counts as no longer wanted: a closing step needs a plain yes.
  const still = async () => {
    try {
      return !stopped && (await (o.still ?? (() => true))());
    } catch {
      return false;
    }
  };
  const sys = o.systemDrive ?? ((p: string) => onSystemDrive(p));
  const todo: LabelTarget[] = [];
  for (const x of t) {
    if (await sys(x.path)) {
      say(`worker integrity: left ${x.path} without a read label: it is on the system drive, which the fence does not touch`);
      continue;
    }
    // Already so: not set again (setting a folder's label walks everything inside it).
    const now = await exec('icacls', [x.path], { timeoutMs: 60_000 });
    if (now.code === 0 && hasLabel(now.stdout, x.sddl)) continue;
    todo.push(x);
  }
  if (!todo.length) return true;
  if (!(await still())) {
    say(`worker integrity: read labels not set on ${todo.length} path(s): the read fence changed before the label run started (${o.what ?? "the daemon's folder, secrets and root.json"}); the next pass sets the new mode's`);
    return false;
  }
  // w5980: the given-back paths first. Setting a closed folder's label walks everything inside it, so a given-back folder
  // labelled after its closed parent sat closed until the walk reached its own label: on LothDesktop the gh shim's
  // app\machine\ghApp.ts read as missing to Low workers for minutes (15:54-15:55 UTC, 2026-11-26). A given-back folder that
  // already carries its explicit label keeps it through the parent's walk (the explicit label comes first and wins).
  todo.sort((a, b) => Number(a.sddl.includes('NWNR')) - Number(b.sddl.includes('NWNR')));
  const runOnce = async (list: readonly LabelTarget[]) => {
    const script = labelScript(list, o.stopUnless);
    const r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { timeoutMs: 10 * 60_000 });
    const failed = new Map<number, string>();
    const seen = new Set<number>();
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^(ok|err|stopped) (\d+)(?: (\d+))?$/.exec(line.trim());
      if (!m) continue;
      seen.add(Number(m[2]));
      if (m[1] === 'err') failed.set(Number(m[2]), m[3] ?? '?');
      if (m[1] === 'stopped') {
        stopped = true;
        failed.set(Number(m[2]), STOPPED);
      }
    }
    list.forEach((_, i) => !seen.has(i) && failed.set(i, `no answer (${(r.stderr || r.stdout).trim().slice(-200)})`));
    return failed;
  };
  let failed = await runOnce(todo);
  if (stopped) say(`worker integrity: the read fence changed during the label run: ${[...failed.values()].filter((c) => c === STOPPED).length} closed path(s) left without their label`);
  const account = o.account ?? currentAccount();
  const denied = [...failed].filter(([, c]) => c === '5').map(([i]) => todo[i]);
  // w5749: the owner's folders on the system drive get their label only (lothsahn's go), never a grant.
  if (denied.length && account && o.grant !== false) {
    // w6120: once the mode changed, only the given-back paths (which open) are granted and set again, never a closed one.
    const retry: LabelTarget[] = [];
    for (const x of denied) {
      if (!givenBack(x) && (stopped || (stopped = !(await still())))) continue;
      const g = await exec('icacls', [x.path, '/grant', `${account}:${x.sddl.includes('OICI') ? '(OI)(CI)' : ''}F`], { timeoutMs: 30 * 60_000 });
      if (g.code === 0) say(`worker integrity: gave ${account} Full on ${x.path}, which setting its label needs (WRITE_OWNER)`);
      retry.push(x);
    }
    if (!stopped && !(await still())) stopped = true;
    const list = stopped ? retry.filter(givenBack) : retry;
    if (stopped) say(`worker integrity: the read fence changed: ${denied.length - list.length} closed path(s) refused for want of WRITE_OWNER get no grant or retry and stay without their label${list.length ? `; setting the ${list.length} given-back one(s) only` : ''}`);
    const again = list.length ? await runOnce(list) : new Map<number, string>();
    const rest = new Map<number, string>();
    for (const [i, c] of failed) {
      const j = list.indexOf(todo[i]);
      if (j >= 0) {
        if (again.has(j)) rest.set(i, again.get(j)!);
      } else if (stopped && denied.includes(todo[i])) rest.set(i, STOPPED);
      else rest.set(i, c);
    }
    failed = rest;
  }
  for (const [i, c] of failed) say(`worker integrity: could not set ${todo[i].sddl} on ${todo[i].path}: ${c}`);
  say(`worker integrity: read labels set on ${todo.length - failed.size} of ${todo.length} paths (${o.what ?? "No-Read-Up on the daemon's folder, secrets and root.json; their worker reads given back"})`);
  if (stopped) o.stopUnless?.onStop?.();
  return failed.size === 0;
}

/** One file as it is now, so one made anew at the same path is told apart; undefined when it is not there. */
export const fileMark = (p: string): string | undefined => {
  try {
    const s = fs.statSync(p);
    return s.isFile() ? `${s.ino}:${s.birthtimeMs}` : undefined;
  } catch {
    return undefined;
  }
};

/**
 * w11582: gives back the files of noReadUpTargets that were made after the label pass. A pass labels only what is there, and a
 * file made later in the daemon's folder inherits that folder's No-Read-Up, so a project daemon's first start, whose portal
 * sends person-play.json and cleanup.json seconds after the labels, had them refused and its read fence taken off. Only
 * given-back files are looked at: this opens what the pass itself would have opened, and closes nothing. `seen` holds the files
 * already found labelled (path to fileMark), so a repeated look starts no icacls. False when one could not be labelled.
 */
export async function labelMadeLater(t: readonly LabelTarget[], seen: Map<string, string>, exec: Exec, say: (line: string) => void, o: { systemDrive?: (p: string) => boolean; mark?: (p: string) => string | undefined } = {}): Promise<boolean> {
  const sys = o.systemDrive ?? ((p: string) => onSystemDrive(p));
  const mark = o.mark ?? fileMark;
  const fresh: { x: LabelTarget; m: string }[] = [];
  for (const x of t) {
    if (x.sddl !== READ_BACK.file) continue;
    const m = mark(x.path);
    if (m && seen.get(x.path) !== m && !sys(x.path)) fresh.push({ x, m });
  }
  return labelFresh(fresh.map(({ x, m }) => ({ path: x.path, mark: m })), seen, exec, say, sys);
}

/** The labelling half of labelMadeLater, for files a look has found fresh and off the system drive (readLabelLook.ts readBackLook, w11807). */
export async function labelFresh(fresh: readonly { path: string; mark: string }[], seen: Map<string, string>, exec: Exec, say: (line: string) => void, systemDrive: (p: string) => boolean = () => false): Promise<boolean> {
  if (!fresh.length) return true;
  const t = fresh.map((f) => ({ path: f.path, sddl: READ_BACK.file }));
  if (!(await labelNoReadUp(t, exec, say, { systemDrive, what: 'given-back files made after the label pass, w11582' }))) return false;
  for (const f of fresh) seen.set(f.path, f.mark);
  return true;
}

/**
 * Takes the No-Read-Up labels off again (w5546 lockout review B1: the read fence off or warn, or a reverted build): each
 * closed path that still carries an explicit NR label gets the plain No-Write-Up one. A path without one is not touched
 * (setting a folder's label walks everything in it). Returns the paths it opened, or undefined when one could not be set.
 */
export async function openNoReadUp(t: readonly LabelTarget[], exec: Exec, say: (line: string) => void, o: { account?: string; systemDrive?: (p: string) => boolean } = {}): Promise<string[] | undefined> {
  const open: LabelTarget[] = [];
  for (const x of t.filter((x) => x.sddl.includes('NWNR'))) {
    const now = await exec('icacls', [x.path], { timeoutMs: 60_000 });
    if (now.code === 0 && hasLabel(now.stdout, x.sddl)) open.push({ path: x.path, sddl: x.sddl.replace('NWNR', 'NW') });
  }
  if (open.length && !(await labelNoReadUp(open, exec, say, o))) return undefined;
  return open.map((x) => x.path);
}

/**
 * The C# of relabelInside: walks each root, never into a reparse point nor below a skipped (read-back) folder, leaves the
 * label targets themselves alone (but walks into them), and on every other path with an EXPLICIT label at Medium or above
 * adds No-Read-Up (close) or takes it off (open), keeping the label's level, flags and other rights. A path with an explicit
 * label below Medium (w11615) is raised to Medium with No-Read-Up on close, except at or under a `low` path; open leaves it
 * Medium. Prints `was <its old label, owner and times> <path>` before raising one, `set <path>`,
 * `err <code> <path>`, `stopped <looked at>` once the stop file no longer holds the wanted mode (w6120; checked every 256
 * paths, an empty stop file name never), and last `done <looked at> <changed> <failed>`. No `$` or backtick inside: it sits in a PowerShell
 * here-string.
 */
const RELABEL_CS = String.raw`using System; using System.IO; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text.RegularExpressions;
public static class FfWalk {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern uint GetNamedSecurityInfoW(string name, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, out IntPtr sacl, out IntPtr sd);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr sd, uint rev, uint info, out IntPtr s, IntPtr len);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint rev, out IntPtr sd, IntPtr size);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetSecurityDescriptorSacl(IntPtr sd, out bool present, out IntPtr sacl, out bool defaulted);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern uint SetNamedSecurityInfoW(string path, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  static string Label(string p, out uint err) {
    IntPtr sacl, sd; err = GetNamedSecurityInfoW(p, 1, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out sacl, out sd);
    if (err != 0) return null;
    try { IntPtr s; if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, 1, 0x10, out s, IntPtr.Zero)) { err = (uint)Marshal.GetLastWin32Error(); return null; }
      try { return Marshal.PtrToStringUni(s); } finally { LocalFree(s); } } finally { LocalFree(sd); }
  }
  static uint Set(string path, string sddl) {
    IntPtr sd; if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero)) return (uint)Marshal.GetLastWin32Error();
    try { bool p, d; IntPtr sacl; if (!GetSecurityDescriptorSacl(sd, out p, out sacl, out d)) return (uint)Marshal.GetLastWin32Error();
      return SetNamedSecurityInfoW(path, 1, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl); } finally { LocalFree(sd); }
  }
  static int Level(string l) {
    if (l == "LW") return 0x1000; if (l == "ME") return 0x2000; if (l == "MP") return 0x2100; if (l == "HI") return 0x3000; if (l == "SI") return 0x4000;
    int n; if (l.StartsWith("S-1-16-") && int.TryParse(l.Substring(7), out n)) return n; return -1;
  }
  static bool Inherited(string flags) { for (int i = 0; i + 1 < flags.Length; i += 2) if (flags.Substring(i, 2) == "ID") return true; return false; }
  static bool Wanted(string stopFile, string wantMode) {
    if (stopFile.Length == 0) return true;
    try { return File.ReadAllText(stopFile).Trim() == wantMode; } catch { return false; }
  }
  static bool Under(string p, string[] tops) {
    foreach (var t in tops) { string q = t.TrimEnd('\\'); if (p.Equals(q, StringComparison.OrdinalIgnoreCase) || p.StartsWith(q + "\\", StringComparison.OrdinalIgnoreCase)) return true; }
    return false;
  }
  static string Origin(string p, bool dir) {
    string owner = "?", t = "?";
    try { owner = (dir ? (System.Security.AccessControl.FileSystemSecurity)Directory.GetAccessControl(p, System.Security.AccessControl.AccessControlSections.Owner) : File.GetAccessControl(p, System.Security.AccessControl.AccessControlSections.Owner)).GetOwner(typeof(System.Security.Principal.SecurityIdentifier)).Value; } catch { }
    try { t = "made=" + File.GetCreationTimeUtc(p).ToString("o") + " written=" + File.GetLastWriteTimeUtc(p).ToString("o"); } catch { }
    return "owner=" + owner + " " + t;
  }
  public static string[] Run(string[] roots, string[] skip, string[] targets, bool close, string stopFile, string wantMode, string[] low) {
    var o = new List<string>(); var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    var sk = new HashSet<string>(skip, StringComparer.OrdinalIgnoreCase); var tg = new HashSet<string>(targets, StringComparer.OrdinalIgnoreCase);
    var rx = new Regex(@"\(ML;([A-Z]*);([A-Z]*);;;([A-Z0-9-]+)\)");
    var st = new Stack<KeyValuePair<string, bool>>(); foreach (var r in roots) st.Push(new KeyValuePair<string, bool>(r, true));
    int looked = 0, changed = 0, failed = 0, steps = 0;
    while (st.Count > 0) {
      if (steps++ % 256 == 0 && !Wanted(stopFile, wantMode)) { o.Add("stopped " + looked); break; }
      var e = st.Pop(); string p = e.Key.TrimEnd('\\'); if (!seen.Add(p) || sk.Contains(p)) continue;
      FileAttributes a; try { a = File.GetAttributes(p); } catch { continue; }
      if (!e.Value && (a & FileAttributes.ReparsePoint) != 0) continue;
      looked++;
      if (!tg.Contains(p)) {
        uint err; string l = Label(p, out err);
        if (l == null) { failed++; o.Add("err " + err + " " + p); }
        else {
          Match m = rx.Match(l);
          int level = m.Success && !Inherited(m.Groups[1].Value) ? Level(m.Groups[3].Value) : -1;
          if (close && level >= 0 && level < 0x2000 && !Under(p, low)) {
            o.Add("was " + m.Value + " " + Origin(p, (a & FileAttributes.Directory) != 0) + " " + p);
            uint se = Set(p, "S:(ML;" + m.Groups[1].Value + ";NWNR;;;ME)"); if (se == 0) { changed++; o.Add("set " + p); } else { failed++; o.Add("err " + se + " " + p); }
          }
          if (level >= 0x2000) {
            string f = m.Groups[1].Value, rights = m.Groups[2].Value, lv = m.Groups[3].Value, want = null;
            bool nr = rights.Contains("NR");
            if (close && !nr) want = "S:(ML;" + f + ";" + rights + "NR;;;" + lv + ")";
            if (!close && nr) { string rest = rights.Replace("NR", ""); want = "S:(ML;" + f + ";" + (rest.Length > 0 ? rest : "NW") + ";;;" + lv + ")"; }
            if (want != null) { uint se = Set(p, want); if (se == 0) { changed++; o.Add("set " + p); } else { failed++; o.Add("err " + se + " " + p); } }
          }
        }
      }
      if ((a & FileAttributes.Directory) != 0) {
        try { foreach (var c in Directory.EnumerateFileSystemEntries(p)) st.Push(new KeyValuePair<string, bool>(c, false)); }
        catch (Exception x) { failed++; o.Add("err list " + p + " (" + x.GetType().Name + ")"); }
      }
    }
    o.Add("done " + looked + " " + changed + " " + failed); return o.ToArray();
  }
}`;

/** The PowerShell that runs RELABEL_CS on these roots. Exported for tests. */
export function relabelScript(roots: readonly string[], skip: readonly string[], targets: readonly string[], close: boolean, stop?: { file: string; want: string }, low: readonly string[] = []): string {
  const arr = (a: readonly string[]) => `@(${a.map(psq).join(', ')})`;
  return ["$ErrorActionPreference = 'Stop'", 'Add-Type -TypeDefinition @"', RELABEL_CS, '"@', `[FfWalk]::Run([string[]]${arr(roots)}, [string[]]${arr(skip)}, [string[]]${arr(targets)}, $${close}, ${psq(stop?.file ?? '')}, ${psq(stop?.want ?? '')}, [string[]]${arr(low)})`].join('\n');
}

/**
 * w5968 (review of #1324): a label set on a folder reaches only what inherits it. A file or folder that carries an
 * EXPLICIT label keeps it, and the first label wins, so a file a High (elevated) process made inside a closed folder,
 * which gets `S:(ML;;NW;;;HI)` of its own, would stay readable by Low under the folder's No-Read-Up (suspected on the
 * Windows CI runner; there the cause was the child's enabled SeBackupPrivilege, docs/worker-fence.md, but a daemon that
 * once ran elevated can leave such files). Medium creators give no explicit label. So after labelNoReadUp (`close`) every explicitly labelled path at Medium or above inside the
 * closed folders gets NR too, keeping its level; `open` takes that NR off again. Read-back folders, the label targets
 * themselves, reparse points and the system drive are never touched. Returns whether every path that needed it was set;
 * never throws.
 *
 * w11615: a Low creator's file carries an explicit Low label, and keeps it when it is moved in, so inside a closed folder
 * every Low worker could read and rewrite it (seen once, on the Windows CI runner: a mirror's daemon.json, by a labeller
 * not found). `close` raises it to Medium with No-Read-Up and says its old label, owner and times, which name where it came
 * from; `open` leaves it Medium. `low` is what the config lets workers write there (workerIntegrityAllow): kept Low.
 *
 * `stopUnless` (w6120, close only): the read fence's mode file and the mode this pass sets; the walk stops once the file
 * holds another (checked every 256 paths), and false is returned, said as a stop. Stopping leaves fewer paths closed,
 * never more. `open` always walks to the end: it is the way back.
 */
export async function relabelInside(t: readonly LabelTarget[], mode: 'close' | 'open', exec: Exec, say: (line: string) => void, o: { systemDrive?: (p: string) => boolean; stopUnless?: { file: string; want: string; onStop?: () => void }; low?: readonly string[] } = {}): Promise<boolean> {
  const sys = o.systemDrive ?? ((p: string) => onSystemDrive(p));
  const roots = t.filter((x) => x.sddl === NO_READ_UP.dir && !sys(x.path)).map((x) => x.path);
  if (!roots.length) return true;
  const skip = t.filter((x) => x.sddl === READ_BACK.dir).map((x) => x.path);
  const script = relabelScript(roots, skip, t.map((x) => x.path), mode === 'close', mode === 'close' ? o.stopUnless : undefined, o.low);
  const r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { timeoutMs: 10 * 60_000 });
  const lines = r.stdout.split(/\r?\n/).map((l) => l.trim());
  const done = lines.map((l) => /^done (\d+) (\d+) (\d+)$/.exec(l)).find(Boolean);
  if (!done) {
    say(`worker integrity: could not look for explicit labels inside the closed folders: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    return false;
  }
  const errs = lines.filter((l) => l.startsWith('err '));
  for (const e of errs.slice(0, 20)) say(`worker integrity: explicit label inside a closed folder: ${e}`);
  const raised = lines.filter((l) => l.startsWith('was '));
  for (const w of raised.slice(0, 20)) say(`worker integrity: explicit label below Medium inside a closed folder, which Low workers could read: ${w}`);
  if (raised.length > 20) say(`worker integrity: ... and ${raised.length - 20} more below Medium inside the closed folders`);
  const [looked, changed, failed] = done.slice(1).map(Number);
  const stopped = lines.some((l) => /^stopped \d+$/.test(l));
  if (stopped) o.stopUnless?.onStop?.();
  if (stopped) say(`worker integrity: the read fence changed during the walk inside the closed folders: stopped after ${looked} path(s), ${changed} given No-Read-Up; the next pass sets the new mode's`);
  else if (changed || failed) say(`worker integrity: ${mode === 'close' ? 'No-Read-Up added to' : 'No-Read-Up taken off'} ${changed} explicitly labelled path(s) inside the closed folders (${looked} looked at${failed ? `, ${failed} could not be` : ''})`);
  return failed === 0 && !stopped;
}

/** An empty label SACL: setting it takes a path's explicit label off, so it inherits its parent's again (w5749, measured). */
export const NO_LABEL = 'S:';

/**
 * w5749: takes the owner's No-Read-Up labels off again (read fence off or warn, or the enforce stage reverted): each path
 * that carries the explicit Medium NR label gets no explicit label at all, as before the fence labelled it (an owner's
 * folder on the system drive had none). A path without that label is not touched. Measured on V: (2026-11-25): after
 * `S:` icacls shows only the label inherited from the parent, on the folder and on the file inside. Returns the paths it
 * took the label off, or undefined when one could not be.
 */
export async function unlabelNoReadUp(paths: readonly string[], exec: Exec, say: (line: string) => void): Promise<string[] | undefined> {
  const todo: string[] = [];
  for (const p of paths) {
    const now = await exec('icacls', [p], { timeoutMs: 60_000 });
    if (now.code === 0 && hasLabel(now.stdout, NO_READ_UP.dir)) todo.push(p);
  }
  if (!todo.length) return [];
  const script = labelScript(todo.map((p) => ({ path: p, sddl: NO_LABEL })));
  const r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { timeoutMs: 10 * 60_000 });
  const ok = new Set(r.stdout.split(/\r?\n/).flatMap((l) => (/^ok (\d+)$/.exec(l.trim()) ? [Number(/^ok (\d+)$/.exec(l.trim())![1])] : [])));
  const failed = todo.filter((_, i) => !ok.has(i));
  for (const p of failed) say(`worker integrity: could not take the read label off ${p}: ${(r.stderr || r.stdout).trim().slice(-200)}`);
  return failed.length ? undefined : todo;
}

/** The PowerShell that deletes each generic Credential Manager entry and prints `ok <i>`, `gone <i>` or `err <i> <code>`. Exported for tests. */
export function credDeleteScript(targets: readonly string[]): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -TypeDefinition @"',
    'using System; using System.Runtime.InteropServices;',
    'public static class FfCred {',
    '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool CredDeleteW(string target, uint type, uint flags);',
    '  public static uint Del(string t) { return CredDeleteW(t, 1, 0) ? 0u : (uint)Marshal.GetLastWin32Error(); }',
    '}',
    '"@',
    ...targets.map((t, i) => `$r = [FfCred]::Del(${psq(t)}); if ($r -eq 0) { 'ok ${i}' } elseif ($r -eq 1168) { 'gone ${i}' } else { 'err ${i} ' + $r }`),
  ].join('\n');
}

/**
 * w5749: deletes generic Credential Manager entries (the gh login's, once it is in hosts.yml). A missing entry (1168,
 * ERROR_NOT_FOUND) counts as done. Returns the targets it could not delete.
 */
export async function deleteGenericCreds(targets: readonly string[], exec: Exec): Promise<{ deleted: string[]; failed: string[] }> {
  if (!targets.length) return { deleted: [], failed: [] };
  const r = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(credDeleteScript(targets), 'utf16le').toString('base64')], { timeoutMs: 60_000 });
  const said = new Map<number, string>();
  for (const l of r.stdout.split(/\r?\n/)) {
    const m = /^(ok|gone|err) (\d+)/.exec(l.trim());
    if (m) said.set(Number(m[2]), m[1]);
  }
  return { deleted: targets.filter((_, i) => said.get(i) === 'ok'), failed: targets.filter((_, i) => !['ok', 'gone'].includes(said.get(i) ?? '')) };
}

/** Whether icacls says this path carries a Medium mandatory label. Exported for tests. */
export const isLabelledMedium = (icaclsOut: string) => /Mandatory Label\\Medium Mandatory Level/i.test(icaclsOut);

/**
 * w5557: reads back the owner's game folder's label after labelLow kept it Medium (daemon.json
 * `workerIntegrityLockGameData`) and says what a Low worker meets there: a Medium label refuses its writes (no-write-up),
 * a Low one lets them through. A folder that does not exist yet is said as such; the next start labels it.
 */
export async function ownerGameDataLock(dir: string, exec: Exec, exists: (p: string) => boolean = fs.existsSync): Promise<string> {
  if (!exists(dir)) return `worker integrity: the owner's game folder ${dir} does not exist yet; it is kept Medium on the next start after it does`;
  const r = await exec('icacls', [dir], { timeoutMs: 60_000 });
  if (r.code === 0 && isLabelledMedium(r.stdout) && !isLabelledLow(r.stdout)) return `worker integrity: the owner's game folder ${dir} is Medium; a Low worker's write there is refused`;
  return `worker integrity: the owner's game folder ${dir} is NOT Medium (${r.code === 0 ? 'icacls shows no Medium label' : (r.stderr || r.stdout).trim().slice(-200)}); a Low worker could write the owner's saves`;
}
