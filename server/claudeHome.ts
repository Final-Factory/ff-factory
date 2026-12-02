// Claude Code's folder for a worker root's agents (w5305, part of w5297; lothsahn: "under no circumstances should workers
// write outside of ffw"). Before this every agent's transcripts, plugins and settings went to the person's ~/.claude (8.6 GB on
// m5): a main install left CLAUDE_CONFIG_DIR unset, and only `worker.ts install --instance` set it (daemon.json env).
//
// Now a worker root's daemon moves its agents to <root>/claude, in four parts that land together:
// 1. The daemon sets CLAUDE_CONFIG_DIR on its own environment at start (moveClaudeHome), so every reader that follows it (the
//    transcript scrubber, plugin paths, the evidence gate, the transcript meter) looks there. It remembers the folder it left
//    (FF_CLAUDE_LEGACY_DIR): the person's own ~/.claude, which it only reads from now on.
// 2. `worker.ts tools` (the rollout's tools publish after each verified deploy) installs the plugins into the new folder. Until
//    <root>/claude/plugins/installed_plugins.json lists ff-agents, each agent launch keeps the legacy folder (agentClaudeEnv), so
//    skills load either way.
// 3. A resumed conversation's transcript is copied across before its process starts (carryTranscript); cliTranscriptPath looks
//    in both folders.
// 4. settings.json is carried across once (carrySettings), without its credentials or its plugin lists; ~/.claude.json's Unity
//    MCP entry is read from both folders (claudeJsonFiles).
//
// What stays in the legacy folder, on purpose: the machine's own claude.ai login (macOS keeps it in the Keychain under a name
// that depends on CLAUDE_CONFIG_DIR, Windows and Linux in .credentials.json; it is never moved or copied), so the usage probe and
// an agent on the stored login run with CLAUDE_CONFIG_DIR unset (loginClaudeEnv); and registerAgents.sh's checkout marker and
// plugin set (`$HOME/.claude/final-factory-agents-*`), which registerAgents.sh writes and publish-skills reads at that fixed
// path. docs/worker-root.md "Claude Code's folder".
//
// w5543 (the w5451 audit's item 6): <root>/claude is writable by workers (Low-labelled on Windows, inside every fence), so a
// hook or plugin a worker planted there would run in every agent that loads it, Medium ones too. Agents that run at Medium
// (every launch that is not a sandbox's: standing agents and the like) get their own folder, <root>/claude-medium, which no
// fence lets a worker write: Windows keeps it Medium (lowIntegrity.ts MEDIUM_CHILDREN), Landlock and Seatbelt keep it
// read-only (writeLock.ts LOCKED_CHILDREN, workerFence.ts READ_ONLY_IN_ROOT). The tools publish installs the plugins into both
// folders in one run (agentTools.ts). Until the Medium folder's plugins are in, a Medium agent starts on the legacy folder,
// never on the workers' one (agentClaudeEnv).
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isLink, removeLink } from './fsLink.ts';

/** The folder the daemon moved its agents from (the person's ~/.claude); set only by moveClaudeHome. */
export const LEGACY_VAR = 'FF_CLAUDE_LEGACY_DIR';
/** The worker root's own Claude Code folder, <root>/claude; set only by moveClaudeHome. */
export const WORKER_VAR = 'FF_CLAUDE_WORKER_DIR';
/** The Medium agents' own Claude Code folder, <root>/claude-medium (w5543); set only by moveClaudeHome. */
export const MEDIUM_VAR = 'FF_CLAUDE_MEDIUM_DIR';
/** daemon.json env `FF_CLAUDE_HOME: "legacy"` keeps a machine on ~/.claude (the off switch). */
export const SWITCH_VAR = 'FF_CLAUDE_HOME';

type Env = Record<string, string | undefined>;

/** <root>/claude. */
export const workerClaudeDir = (root: string) => path.join(root, 'claude');
/** The root child that holds the Medium agents' folder: no worker fence lets a worker write it (w5543). */
export const MEDIUM_CLAUDE_CHILD = 'claude-medium';
/** <root>/claude-medium. */
export const mediumClaudeDir = (root: string) => path.join(root, MEDIUM_CLAUDE_CHILD);
/** The root child that holds the daemon's and Medium agents' tool caches (w5565: their uv cache, machine/sharedCaches.ts). */
export const MEDIUM_CACHE_CHILD = 'cache-medium';
/**
 * The root child that holds steamcmd, its config and its cached login, and FFBox's release scripts the daemon runs
 * (w5551, machine/steamUpload.ts): the daemon's alone; a worker uploads a release only through steam_upload.
 */
export const STEAM_CHILD = 'steam';
/**
 * The root child that holds FF Factory's own checkout of final-factory-agents and the agent tools publish's run folders (w5597,
 * server/agentTools.ts toolsCheckout): the publish runs git and registerAgents.sh there at the daemon's level, so no worker
 * may plant a hook or a script in it. Workers read it (the FF_SKILLS fallback, server/pluginPaths.ts).
 */
export const TOOLS_MEDIUM_CHILD = 'tools-medium';
/**
 * The root child that holds Medium agents' own temp folders (w5862, machine/mediumFolders.ts), when daemon.json
 * `mediumAgentFolders` is "on": `<root>/tmp` is a worker folder, so a Low worker could plant a script or DLL in a Medium
 * agent's temp folder there that the Medium agent then runs at Medium.
 */
export const MEDIUM_TMP_CHILD = 'tmp-medium';
/**
 * The root child that is the daemon's own temp folder (w6000, machine/daemonTemp.ts): its TMPDIR, TEMP and TMP, so what it
 * and the git, gh, ssh, python and scripts it starts put in a temp file stays in the root. Not under `<root>/tmp`, a worker
 * folder (review B1 of #1345): a worker could plant a file or a link there that the daemon then opens, runs or writes through
 * at its own level, the threat MEDIUM_TMP_CHILD names.
 */
export const DAEMON_TMP_CHILD = 'tmp-daemon';
/** The root's children only Medium writes: kept Medium on Windows, read-only under the Landlock and Seatbelt fences. */
export const MEDIUM_ONLY_CHILDREN = [MEDIUM_CLAUDE_CHILD, MEDIUM_CACHE_CHILD, TOOLS_MEDIUM_CHILD, MEDIUM_TMP_CHILD] as const;
/**
 * Root children only the daemon writes (steam, and its own temp folder tmp-daemon, w6000), read-only under the Landlock and Seatbelt fences (writeLock.ts LOCKED_CHILDREN,
 * workerFence.ts READ_ONLY_IN_ROOT). On Windows they are no worker child (lowIntegrity.ts WORKER_CHILDREN), so a rollout
 * that labelled one Low relabels it Medium.
 */
export const DAEMON_ONLY_CHILDREN = [STEAM_CHILD, DAEMON_TMP_CHILD] as const;
/**
 * The files in <root>/steam that hold a credential or the upload's config (w5731): the upload config, the uploads record and
 * steamcmd's config.vdf, where its cached login (ConnectCache) sits. Each gets its own No-Read-Up label on Windows
 * (lowIntegrity.ts noReadUpTargets), so a file that kept an explicit Low label from before is closed too: an explicit label
 * on a file wins over the one its folder hands down. Paths only; nothing opens them.
 */
export const STEAM_SECRET_FILES = ['config.json', 'uploads.json', 'steamcmd/config/config.vdf'] as const;

/**
 * w5616 (stage 3 of w5544; lothsahn on r406: "Give each sandbox slot its own Claude Code home; transcripts stay where the
 * portal reads…"): the folder in <root>/claude that holds each sandbox slot's own Claude Code home, `ff-slots/<slot>`. The
 * shared <root>/claude holds the settings.json hooks, plugins, MCP servers (.claude.json) and shell snapshots every sandbox
 * agent loads, so a worker that writes it runs code in its peers' sessions; a home per slot keeps each slot's to itself once
 * the per-slot fence opens only the slot's own (docs/worker-fence.md "Per-slot Claude Code home"). Inside <root>/claude, so
 * every fence that opens the shared home opens these too until the enforcing fence narrows it to the slot's own.
 */
export const SLOT_HOMES_CHILD = 'ff-slots';
/** daemon.json `slotClaudeHome` as the daemon set it on its environment at start: "warn" or "on"; unset is off. Its hosts inherit it. */
export const SLOT_HOME_VAR = 'FF_CLAUDE_SLOT_HOMES';
/** A sandbox id that may name a folder (slot1, agent-work): no separator, no dot first. */
const SLOT_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** <worker home>/ff-slots/<slot>, or undefined for an id that cannot name a folder. */
export const slotClaudeDir = (workerDir: string, slot: string): string | undefined => (SLOT_ID.test(slot) ? path.join(workerDir, SLOT_HOMES_CHILD, slot) : undefined);
/** daemon.json `slotClaudeHome` read as a mode: anything but warn or on is off. */
export const slotHomeMode = (v: unknown): 'off' | 'warn' | 'on' => (v === 'warn' || v === 'on' ? v : 'off');

// The system's own resolution (realpathSync.native): on a Dev Drive (ReFS) the JS realpath answers a junction's own path and
// lstat calls it a folder (review w7005, measured on BEAST F: with Node 24.22; fsLink.ts isLink, w5915). Compared without
// case on Windows, as fsLink.ts does.
const realOf = (p: string): string | undefined => {
  try {
    const r = fs.realpathSync.native(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  } catch {
    return undefined;
  }
};
const keyOf = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/**
 * Whether slot `slot`'s home is a real folder at its own place: its real path is <real worker home>/ff-slots/<slot>, so
 * neither it nor ff-slots is a link a worker put there to have the daemon, the agent host or the tools publish (all outside
 * every fence) write somewhere else. False when it is missing.
 */
export function slotHomeInPlace(workerDir: string, slot: string): boolean {
  const dir = slotClaudeDir(workerDir, slot);
  const base = realOf(workerDir);
  return !!dir && !!base && realOf(dir) === keyOf(path.join(base, SLOT_HOMES_CHILD, slot));
}

/** Whether `dir`'s `projects` leads where the shared home's does (the transcripts the portal reads, transcriptLock.ts or not). */
export function slotProjectsLinked(dir: string, workerDir: string): boolean {
  const want = realOf(path.join(workerDir, 'projects'));
  return !!want && realOf(path.join(dir, 'projects')) === want;
}

/**
 * Makes slot `slot`'s home in `workerDir` and answers it with what it did, for the log; undefined for an id that cannot name
 * a folder. Its settings.json is carried from the legacy folder once (carrySettings, as the shared and Medium homes'), and its
 * `projects` is a link to the shared home's, so every transcript stays where the portal, the scrubber and a resume in
 * another slot read it. Whatever else stands at `projects` (a folder a worker made, a link elsewhere) is moved aside to
 * `projects.replaced-<time>` and the link made again. Plugins are the tools publish's (server/agentTools.ts); a home that
 * has none ready yet is seeded from the Medium agents' folder `medium` when that is on the shared home's versions
 * (seedSlotPlugins, w7392). Run outside every fence: by the daemon at start and by the agent host before a sandbox or
 * light folder agent starts. Safe to repeat.
 *
 * Review w7400 (P1): a worker can write `ff-slots`, so it could swap the home for a link to a folder outside the fence after
 * the check here and have every write below land there. So the writes are done by fillSlotHome in a child process whose
 * working folder is the home (inSlotHome), after it checks where `.` really is, with names relative to it: on macOS and Linux
 * a working folder is the folder itself, wherever it is moved; on Windows a process's working folder, and every folder above
 * it, cannot be renamed while it runs (measured on LothDesktop: EBUSY, and EPERM for ff-slots). Never a chdir of this
 * process: its threads spawn programs, and those would start in the worker's folder.
 */
export function ensureSlotHome(workerDir: string, slot: string, legacy: string | undefined, now = Date.now(), medium?: string, owner?: string): { dir: string; did: string[] } | undefined {
  const dir = slotClaudeDir(workerDir, slot);
  if (!dir) return undefined;
  const did: string[] = [];
  const parent = path.join(workerDir, SLOT_HOMES_CHILD);
  if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
  const base = realOf(workerDir);
  if (!base || realOf(parent) !== keyOf(path.join(base, SLOT_HOMES_CHILD))) throw new Error(`${parent} is not a folder of its own (a link?): left as it is, and every slot stays on the shared home`);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir);
    did.push('made');
  }
  if (!slotHomeInPlace(workerDir, slot)) throw new Error(`${dir} is not a folder of its own (a link, or ${SLOT_HOMES_CHILD} is one): left as it is, and the slot stays on the shared home`);
  const shared = path.join(workerDir, 'projects');
  if (!fs.existsSync(shared)) fs.mkdirSync(shared, { recursive: true });
  // Only when there is something to do: a child process per launch costs about 0.1 s.
  const work = (legacy && !fs.existsSync(path.join(dir, CARRIED_MARKER))) || !slotProjectsLinked(dir, workerDir) || (medium && pluginVersions(workerDir, (p) => fs.readFileSync(p, 'utf8')) && !slotHomeReady(dir, workerDir));
  if (work) did.push(...inSlotHome({ abs: dir, workerDir, legacy, medium, now, ...(owner ? { owner } : {}) }));
  return { dir, did };
}

/** What fillSlotHome is given. */
export interface SlotHomeWork {
  /** the home's own path, <workerDir>/ff-slots/<slot> */
  abs: string;
  workerDir: string;
  legacy?: string;
  medium?: string;
  now: number;
  /** Windows, an elevated tools publish (w613): the account the seeded plugins are given to (seedSlotPlugins). */
  owner?: string;
}

/**
 * w7646: how long one slot's home step (its child, and the icacls in it) may run. 120 s before: on LothDesktop
 * (2026-12-02, CPU at 100% under two CI runners) a slot took about 2 minutes, six slots hit the limit, and each try left a
 * copy behind. 15 minutes is several times the slowest seen; a slot that ends sooner costs nothing more.
 */
export const SLOT_CHILD_MS = 15 * 60_000;

/** The child process that runs fillSlotHome in the home (slotHomeChild.ts), as the agent host is started (agentHost.ts). */
export function inSlotHome(o: SlotHomeWork): string[] {
  const args = process.execArgv.filter((a) => /^--(experimental-strip-types|experimental-transform-types|disable-warning|no-warnings)/.test(a));
  const r = spawnSync(process.execPath, [...args, path.join(import.meta.dirname, 'slotHomeChild.ts'), JSON.stringify(o)], { cwd: o.abs, encoding: 'utf8', timeout: SLOT_CHILD_MS, windowsHide: true });
  const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
  let got: { did?: string[]; error?: string } = {};
  try {
    got = JSON.parse(line) as typeof got;
  } catch {
    throw new Error(`${o.abs}: the slot home step did not answer (${r.error?.message ?? `exit ${r.status}`}${r.stderr ? `: ${r.stderr.trim().split('\n').slice(-2).join(' ')}` : ''})`);
  }
  if (got.error) throw new Error(got.error);
  return got.did ?? [];
}

/**
 * ensureSlotHome's writes, run with the home `o.abs` as this process's working folder (slotHomeChild.ts), every name
 * relative to it. Refuses unless `.` really is <real workerDir>/ff-slots/<slot>: a link swapped in before the child started
 * leads elsewhere, and nothing is written there.
 */
export function fillSlotHome(o: SlotHomeWork): string[] {
  const base = realOf(o.workerDir);
  const here = realOf('.');
  if (!base || here !== keyOf(path.join(base, SLOT_HOMES_CHILD, path.basename(o.abs)))) throw new Error(`${o.abs} is not a folder of its own (a link swapped in?): left as it is, and the slot stays on the shared home`);
  const did: string[] = [];
  if (o.legacy && !fs.existsSync(CARRIED_MARKER)) did.push(`settings.json ${carrySettings(o.legacy, '.')}`);
  const shared = path.join(o.workerDir, 'projects');
  if (!slotProjectsLinked('.', o.workerDir)) {
    const l = 'projects';
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(l);
    } catch {
      st = undefined;
    }
    if (isLink(l)) {
      // A link to elsewhere (a junction left on a root that moved, or one a worker swapped) holds nothing of its own:
      // removed, never followed (removeLink takes the link away, never what it leads to; a Dev Drive junction too, and one
      // whose target is gone, which lstat cannot read there: review w7023).
      removeLink(l);
      did.push('removed a projects link that pointed elsewhere');
    } else if (st?.isDirectory() && fs.readdirSync(l).length === 0) fs.rmdirSync(l);
    else if (st) {
      const aside = `${l}.replaced-${new Date(o.now).toISOString().replace(/[:.]/g, '-')}`;
      fs.renameSync(l, aside);
      did.push(`moved what stood at projects to ${path.basename(aside)}`);
    }
    // A junction on Windows (no privilege needed; it takes an absolute target), a relative link elsewhere, so a root that
    // moves keeps its links.
    if (process.platform === 'win32') fs.symlinkSync(shared, l, 'junction');
    else fs.symlinkSync(path.relative(o.abs, shared), l);
    did.push('projects linked to the shared transcripts');
  }
  const seeded = seedSlotPlugins('.', o.workerDir, o.medium, o.now, o.abs, o.owner);
  if (seeded) did.push(seeded);
  return did;
}

/** Whether `p` lies inside `base` (never `base` itself, never through `..`). */
const inside = (base: string, p: string): string | undefined => {
  const rel = path.relative(base, p);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : undefined;
};

/** `v` with every string that names a path inside `from` moved to the same place inside `to`. */
function movePaths(v: unknown, from: string, to: string): unknown {
  if (typeof v === 'string') {
    const rel = inside(from, v);
    return rel ? path.join(to, rel) : v;
  }
  if (Array.isArray(v)) return v.map((x) => movePaths(x, from, to));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, movePaths(x, from, to)]));
  return v;
}

/** A home's settings.json that is not a plain file of its own: never read, never written through (review w7394, P1). */
export class NotOwnFile extends Error {}

/**
 * Review w7394 (P1): a JSON file in a home a worker can write (its settings.json), read only when it is a plain file with one
 * name. The agent host reads it outside every fence and writes it back into the home, so a link (`ln -s <daemon>/daemon.json
 * settings.json`), a second hard link, a folder or a pipe there would hand the worker a fenced file: those throw NotOwnFile.
 * Opened with O_NOFOLLOW (macOS, Linux: a link is refused by the open itself, so it cannot be swapped in after a check) and
 * non-blocking (a pipe never hangs it); the checks are on the open file. Windows has no O_NOFOLLOW: a link is refused by name
 * (a Low process cannot make a file symlink there, EPERM measured by w7394; a junction is a folder). Missing: undefined.
 */
export function readOwnJson(file: string): Record<string, unknown> | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (isLink(file) || code === 'ELOOP' || code === 'EMLINK') throw new NotOwnFile(`${file} is a link`);
    if (code === 'ENOENT') return undefined;
    if (code === 'EISDIR' || code === 'EPERM' || code === 'EACCES') throw new NotOwnFile(`${file} is not a file of its own (${code})`);
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new NotOwnFile(`${file} is not a file`);
    if (st.nlink > 1) throw new NotOwnFile(`${file} has ${st.nlink} hard links`);
    if (isLink(file)) throw new NotOwnFile(`${file} is a link`);
    const j = JSON.parse(fs.readFileSync(fd, 'utf8').replace(/^﻿/, '')) as unknown;
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${file} is not a JSON object`);
    return j as Record<string, unknown>;
  } finally {
    fs.closeSync(fd);
  }
}

/** `content` written to `file` by a new name beside it ('wx': never through a link a worker planted there) renamed in. */
function writeBeside(file: string, content: string, stamp: string): void {
  const tmp = `${file}.writing-${process.pid}-${stamp}`;
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx' });
    // A rename replaces the name only: a link standing at `file` goes, what it led to is never touched.
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Review w7394: a slot home's settings.json that is not a plain file of its own (a link, a second hard link, a folder) moved
 * to `settings.json.replaced-<stamp>` (the name moves; what a link leads to is never touched). Answers what it did.
 */
export function moveAsideNotOwnSettings(dir: string, stamp: string): string | undefined {
  const file = path.join(dir, 'settings.json');
  try {
    readOwnJson(file);
    return undefined;
  } catch (e) {
    if (!(e instanceof NotOwnFile)) return undefined;
    const aside = `${file}.replaced-${stamp}`;
    fs.renameSync(file, aside);
    return `${e.message}: moved to ${path.basename(aside)}`;
  }
}

/**
 * w7392: the slot home's settings.json given the Medium folder's `enabledPlugins` entries for `plugins` and its
 * `extraKnownMarketplaces` entries for `marketplaces`; every other key stays as it is. Written beside and renamed in. One
 * that is not a plain file of its own is moved aside first and never read (review w7394); answers that, for the log.
 */
function enablePlugins(dir: string, medium: string, plugins: string[], marketplaces: string[], stamp: string): string | undefined {
  type Settings = Record<string, unknown> & { enabledPlugins?: Record<string, unknown>; extraKnownMarketplaces?: Record<string, unknown> };
  // The Medium folder is the publish's own (no worker writes it); read the same careful way all the same.
  const src = (readOwnJson(path.join(medium, 'settings.json')) ?? {}) as Settings;
  const file = path.join(dir, 'settings.json');
  const moved = moveAsideNotOwnSettings(dir, stamp);
  const out = (readOwnJson(file) ?? {}) as Settings;
  const pick = (from: Record<string, unknown> | undefined, keys: string[]) => Object.fromEntries(keys.filter((k) => from && k in from).map((k) => [k, from![k]]));
  const on = pick(src.enabledPlugins, plugins);
  const mps = pick(src.extraKnownMarketplaces, marketplaces);
  if (Object.keys(on).length) out.enabledPlugins = { ...(out.enabledPlugins && typeof out.enabledPlugins === 'object' ? out.enabledPlugins : {}), ...on };
  if (Object.keys(mps).length) out.extraKnownMarketplaces = { ...(out.extraKnownMarketplaces && typeof out.extraKnownMarketplaces === 'object' ? out.extraKnownMarketplaces : {}), ...mps };
  writeBeside(file, JSON.stringify(out, null, 2), stamp);
  return moved;
}

/**
 * w7408: the root child folder (in tools-medium, which no worker fence lets a worker write: claudeHome.ts MEDIUM_ONLY_CHILDREN)
 * where a slot home's plugins are built before they go in, and where what stood at a slot's `plugins` before is kept (the one
 * backup, `<slot>.replaced`). <root> is the worker home's parent (<root>/claude).
 */
export const SLOT_STAGE_CHILD = 'slot-plugins';
export const slotStageDir = (workerDir: string): string => path.join(path.dirname(workerDir), TOOLS_MEDIUM_CHILD, SLOT_STAGE_CHILD);

/**
 * w7408, Windows: the staged plugins labelled Low before they go into the slot home (its agents run Low and write there, as
 * they did when the publish installed in place), and the old plugins labelled Medium once they are out of it, before anything
 * walks or removes them. Both by transcriptLabels.ts labelTreeSync, which never uses icacls /T and labels a folder Low only
 * after everything in it (so no Low process can plant a junction in a folder it has yet to walk) and Medium before it reads
 * a folder's entries. Loaded at the call, on Windows only: transcriptLabels.ts imports this module. Undefined elsewhere,
 * where the fences are by path (Landlock, Seatbelt) and tools-medium is read-only to every worker. Exported for its test.
 */
export function stageLabels(platform: NodeJS.Platform = process.platform): { low: (p: string) => void; medium: (p: string) => { links: string[]; odd: string[] } } | undefined {
  if (platform !== 'win32') return undefined;
  const t = createRequire(import.meta.url)('./transcriptLabels.ts') as typeof import('./transcriptLabels.ts');
  return {
    low: (p) => {
      const found: string[] = [];
      const odd: string[] = [];
      t.labelTreeSync(p, 'low', undefined, undefined, found, odd);
      if (found.length || odd.length) throw new Error(`${p} holds a junction or link, or a name ending in a dot or a space (${[...found, ...odd][0]}): not put in`);
    },
    medium: (p) => {
      const links: string[] = [];
      const odd: string[] = [];
      t.labelTreeSync(p, 'medium', undefined, undefined, links, odd);
      return { links, odd };
    },
  };
}

/**
 * w7392: a slot home made after the last agent tools publish (a light folder's agentN home, made at its first launch, which
 * the daemon's start never lists) gets its plugins at once, from the Medium agents' folder `medium` (<root>/claude-medium),
 * so its agent need not wait for the next deploy's publish. w7408: and the tools publish fills every slot home this way too,
 * after it installed the Medium folder (agentTools.ts), never by running `claude plugin install` with the slot home as
 * CLAUDE_CONFIG_DIR: that path could be swapped for a link while it ran (review w7400), and a cwd hold does not stop that on
 * macOS and Linux. That folder is written only by the publish, from a fresh clone, and no worker fence lets a worker write
 * it; the publish fails when its versions differ from the shared home's. Copied: the cache folders installed_plugins.json
 * names and the marketplace checkout known_marketplaces.json names, both lists with their paths moved into the slot's
 * `plugins`.
 *
 * w7408: it is built in slotStageDir (tools-medium), which no worker can write, so nothing can be swapped under the copy
 * (built in the slot home, a worker could swap one of its sub-folders for a link while it filled, review w7400); on Windows
 * it is then labelled Low (stageLabels). In the slot home only two names are written, each by one rename relative to `dir`:
 * `settings.json` (enablePlugins) and `plugins`. What stood at `plugins` before is renamed out to the stage folder (a
 * rename never follows a link at its last name), then kept as the one backup `<slot>.replaced` in slotStageDir (a link is
 * taken away; the backup before it is removed there, where no worker can plant a link, Medium first on Windows). Nothing
 * is done for a home that is ready, or when the Medium folder is not on the shared home's versions (the publish then
 * warns). Answers what it did, for the log.
 * `dir` is the name every file is reached by (`.` in fillSlotHome's child, whose working folder is the home: review w7400),
 * `abs` the home's own path, which the lists name and whose last name is the slot. `owner` (Windows, an elevated publish):
 * the account the build is given to, while it is still in the stage folder and no Low process can write in it, so icacls
 * /T never walks a junction a worker made (registerInto's giveTo did that in the slot home before w7408).
 */
export function seedSlotPlugins(dir: string, workerDir: string, medium: string | undefined, now = Date.now(), abs = dir, owner?: string): string | undefined {
  if (!medium || slotHomeReady(abs, workerDir)) return undefined;
  const read = (p: string) => fs.readFileSync(p, 'utf8');
  const fill = 'the agent tools publish fills this home';
  try {
    const want = pluginVersions(workerDir, read);
    // The shared home has no plugins yet either: nothing to match, and nothing to say.
    if (!want) return undefined;
    const have = pluginVersions(medium, read);
    if (!have || !pluginsReady(medium) || want.size !== have.size || [...want].some(([k, v]) => have.get(k) !== v)) {
      return `plugins not seeded: the Medium agents' folder ${medium} is not on the shared home's plugins (${fill})`;
    }
    const from = path.join(medium, 'plugins');
    const to = path.join(dir, 'plugins');
    const toAbs = path.join(abs, 'plugins');
    const installed = JSON.parse(read(path.join(from, 'installed_plugins.json'))) as { plugins?: Record<string, { installPath?: unknown }[]> };
    const knownFile = path.join(from, 'known_marketplaces.json');
    const known = fs.existsSync(knownFile) ? (JSON.parse(read(knownFile)) as Record<string, { installLocation?: unknown }>) : undefined;
    const folders = new Set<string>();
    for (const list of Object.values(installed.plugins ?? {})) for (const e of Array.isArray(list) ? list : []) if (typeof e?.installPath === 'string') folders.add(e.installPath);
    for (const m of Object.values(known ?? {})) if (typeof m?.installLocation === 'string') folders.add(m.installLocation);
    // A path outside the Medium folder's plugins is never copied (nor followed); the home then is not ready.
    const outside = [...folders].find((f) => !inside(from, f));
    if (outside) return `plugins not seeded: ${outside} is outside ${from} (${fill})`;
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    const slot = path.basename(abs);
    const parent = slotStageDir(workerDir);
    fs.mkdirSync(parent, { recursive: true });
    const root = realOf(path.dirname(workerDir));
    if (!root || isLink(parent) || realOf(parent) !== keyOf(path.join(root, TOOLS_MEDIUM_CHILD, SLOT_STAGE_CHILD))) return `plugins not seeded: ${parent} is not a folder of its own (a link?) (${fill})`;
    const stage = fs.mkdtempSync(path.join(parent, `${slot}-`));
    const build = path.join(stage, 'plugins');
    const old = path.join(stage, 'old');
    const labels = stageLabels();
    let kept = '';
    try {
      fs.mkdirSync(build);
      for (const f of folders) fs.cpSync(f, path.join(build, inside(from, f)!), { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
      fs.writeFileSync(path.join(build, 'installed_plugins.json'), JSON.stringify(movePaths(installed, from, toAbs), null, 2), { flag: 'wx' });
      if (known) fs.writeFileSync(path.join(build, 'known_marketplaces.json'), JSON.stringify(movePaths(known, from, toAbs), null, 2), { flag: 'wx' });
      if (owner && process.platform === 'win32') {
        const r = spawnSync('icacls', [build, '/setowner', owner, '/T', '/C', '/Q'], { encoding: 'utf8', windowsHide: true, timeout: SLOT_CHILD_MS });
        if (r.status !== 0) throw new Error(`giving ${build} to ${owner}: icacls exited ${r.status ?? r.error?.message}`);
      }
      labels?.low(build);
      // `claude plugin install` also turns each plugin on in the home's settings.json (enabledPlugins, and the marketplace in
      // extraKnownMarketplaces), which carrySettings never carries: without them the copied plugins load disabled
      // (measured on LothDesktop, Claude Code `plugin list`). Only those entries, the Medium folder's values, before the
      // plugins go in, so a home that reads ready has them on.
      const settingsMoved = enablePlugins(dir, medium, Object.keys(installed.plugins ?? {}), Object.keys(known ?? {}), stamp);
      const had = fs.existsSync(to) || isLink(to);
      if (had) fs.renameSync(to, old);
      fs.renameSync(build, to);
      const realDir = realOf(dir);
      if (!realDir || isLink(to) || realOf(to) !== keyOf(path.join(realDir, 'plugins'))) return `plugins not seeded: ${to} is no longer a folder of its own (a link?); ${fill}`;
      // Seeded now: a backup that cannot be kept is a note, never a "not seeded" (review w7436 P3-1).
      if (had) kept = safeKeep(old, path.join(parent, `${slot}.replaced`), labels);
      const notes = [settingsMoved, kept].filter(Boolean);
      return `plugins seeded from ${medium}${notes.length ? ` (${notes.join('; ')})` : ''}`;
    } finally {
      // Never throws, so the stage folder is always removed (review w7436 P3-1). `old` still here: the seed failed after it
      // was renamed out (a link is taken away, never followed; a folder is kept as the backup if it can be).
      if (!kept && (fs.existsSync(old) || isLink(old))) safeKeep(old, path.join(parent, `${slot}.replaced`), labels);
      // A build left by a failed step may be Low already (Windows): Medium again, top down, and any junction a Low process
      // planted in it taken away, before it is removed.
      try {
        if (labels && fs.existsSync(build) && !isLink(build)) for (const l of labels.medium(build).links) removeLink(l);
      } catch {
        // removed below all the same: Node's rmSync unlinks a junction, never what it leads to (measured on a Dev Drive, w7436)
      }
      try {
        fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // left in tools-medium, where no worker writes; the next seed of the slot makes a new stage folder
      }
    }
  } catch (e) {
    return `plugins not seeded (${(e as Error).message}); ${fill}`;
  }
}

/**
 * w7408: `old` (a slot's former plugins, just renamed out of its home into the stage folder) kept as `backup`, the one backup
 * per slot; the one before is removed. Both lie in tools-medium, where no worker can write by path (Landlock, Seatbelt); on
 * Windows a Low process could still reach a Low folder there by its name, so `old` is labelled Medium first, top down, and
 * any junction found in it is taken away (never followed). One with a folder whose name ends in a dot or a space (which
 * the walk cannot label: review w7436 P3-3) is not kept: it is removed (rmSync unlinks a junction in it, never following
 * it). A record of what was there, not a way back: its plugins were replaced because they were not on master's
 * (docs/worker-fence.md). Never throws (review w7436 P3-1): a backup that cannot be kept is left in the stage folder,
 * which the caller removes. Answers what it did, for the log.
 */
function safeKeep(old: string, backup: string, labels: ReturnType<typeof stageLabels>): string {
  try {
    if (isLink(old)) {
      removeLink(old);
      return 'a link that stood at plugins taken away';
    }
    const found = labels?.medium(old) ?? { links: [], odd: [] };
    for (const l of found.links) removeLink(l);
    if (found.odd.length) {
      fs.rmSync(old, { recursive: true, force: true, maxRetries: 3 });
      return `what stood at plugins removed, not kept: it held a name ending in a dot or a space (${JSON.stringify(found.odd[0])})`;
    }
    if (isLink(backup)) removeLink(backup);
    else fs.rmSync(backup, { recursive: true, force: true, maxRetries: 3 });
    fs.renameSync(old, backup);
    return `what stood at plugins moved to ${backup} (the one backup kept)`;
  } catch (e) {
    return `what stood at plugins not kept (${(e as Error).message})`;
  }
}

/** installed_plugins.json's versions of each plugin, `name@marketplace` -> sorted versions; undefined when unreadable. */
function pluginVersions(dir: string, read: (p: string) => string): Map<string, string> | undefined {
  try {
    const json = JSON.parse(read(path.join(dir, 'plugins', 'installed_plugins.json'))) as { plugins?: Record<string, { version?: unknown }[]> };
    if (!json.plugins || typeof json.plugins !== 'object') return undefined;
    return new Map(Object.entries(json.plugins).map(([k, v]) => [k, (Array.isArray(v) ? v.map((e) => String(e?.version)) : []).sort().join(',')]));
  } catch {
    return undefined;
  }
}

/**
 * Whether a slot's home may take its agents: its plugins are in (pluginsReady), each plugin the shared home has is there at
 * the shared home's version (a slot is never on older or other plugins than its peers, whatever its own folder holds), and
 * its `projects` leads to the shared transcripts. False on any doubt.
 */
export function slotHomeReady(dir: string, workerDir: string, ready: (dir: string | undefined) => boolean = pluginsReady, read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): boolean {
  if (!ready(dir) || !slotHomeInPlace(workerDir, path.basename(dir)) || path.dirname(dir) !== path.join(workerDir, SLOT_HOMES_CHILD) || !slotProjectsLinked(dir, workerDir)) return false;
  const want = pluginVersions(workerDir, read);
  const have = pluginVersions(dir, read);
  if (!want || !have) return false;
  for (const [k, v] of want) if (have.get(k) !== v) return false;
  return true;
}

/** The slot homes made in a worker root's Claude Code folder (w5616): the folder names under ff-slots that slotClaudeDir takes, sorted. */
export function slotHomesIn(workerDir: string): string[] {
  try {
    return fs
      .readdirSync(path.join(workerDir, SLOT_HOMES_CHILD), { withFileTypes: true })
      .filter((e) => e.isDirectory() && slotClaudeDir(workerDir, e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * The daemon's start (w5616), in place on `env` (its process.env, which its agent hosts inherit): SLOT_HOME_VAR set to the
 * mode, or removed for off, and with warn or on each of `slots` given its home (ensureSlotHome). Answers the line to log, or
 * undefined for off. Every OS: on Windows a home inherits the Low label of `claude` (machine/lowIntegrity.ts), as the shared
 * home's files do, and its `projects` is a junction.
 */
export function startSlotHomes(env: Env, mode: 'off' | 'warn' | 'on', slots: string[], log?: (line: string) => void): string | undefined {
  delete env[SLOT_HOME_VAR];
  if (mode === 'off') return undefined;
  const worker = env[WORKER_VAR];
  if (!worker || env.CLAUDE_CONFIG_DIR !== worker) return `slot Claude homes (${mode}): the agents' Claude Code folder is not the worker root's (FF_CLAUDE_HOME legacy, or an instance's own), so every sandbox agent stays where it is`;
  env[SLOT_HOME_VAR] = mode;
  // w7646: a line per slot as it starts and ends, with its time: the daemon's log moves while the slots are filled, so an
  // update waiting for the daemon sees it is starting (scripts/worker/codeHeal.ts daemonLogWatch) and does not restart it.
  const each = slots.map((s, i) => {
    const t0 = Date.now();
    log?.(`slot Claude homes: ${s} (${i + 1} of ${slots.length})...`);
    let line: string;
    try {
      const made = ensureSlotHome(worker, s, env[LEGACY_VAR], Date.now(), env[MEDIUM_VAR]);
      if (!made) line = `${s} (not a folder name, stays shared)`;
      else {
        const did = made.did.length ? `; ${made.did.join(', ')}` : '';
        line = `${s} ${slotHomeReady(made.dir, worker) ? 'ready' : 'waits on the agent tools publish for its plugins'}${did}`;
      }
    } catch (e) {
      line = `${s} could not be made (${(e as Error).message}), stays shared`;
    }
    const secs = (Date.now() - t0) / 1000;
    if (secs >= 1) line += ` (${secs.toFixed(1)} s)`;
    log?.(`slot Claude homes: ${line}`);
    return line;
  });
  const what = mode === 'on' ? `sandbox agents start in their slot's home once it is ready, else in ${worker} as before` : 'no agent moves (warn); on starts them there';
  return `slot Claude homes (${mode}): each slot's own Claude Code home in ${path.join(worker, SLOT_HOMES_CHILD)}: ${each.join('; ') || 'no slots'}; ${what} (w5616)`;
}

/** Whether a worker root's agents move to <root>/claude: CLAUDE_CONFIG_DIR not set already (an instance's own) and no off switch. */
export function movesClaudeHome(env: Env): boolean {
  return !env.CLAUDE_CONFIG_DIR && env[SWITCH_VAR] !== 'legacy';
}

/**
 * The daemon's start (part 1), in place on `env` (its process.env): CLAUDE_CONFIG_DIR = <root>/claude, the folder made, the
 * legacy one remembered and its settings.json carried across. Returns what it did, for the log; undefined when it moved nothing.
 */
export function moveClaudeHome(env: Env, root: string, home: string, log: (line: string) => void = () => {}): string | undefined {
  if (!movesClaudeHome(env)) return undefined;
  const dir = workerClaudeDir(root);
  const medium = mediumClaudeDir(root);
  const legacy = path.join(home, '.claude');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    log(`Claude Code's folder: could not make ${dir} (${(e as Error).message}); agents stay on ${legacy}`);
    return undefined;
  }
  env[LEGACY_VAR] = legacy;
  env[WORKER_VAR] = dir;
  env.CLAUDE_CONFIG_DIR = dir;
  const carried = carrySettings(legacy, dir);
  // The Medium agents' folder: made by the daemon (Medium, outside every fence); its settings come from the legacy folder,
  // never from the workers' one. Without it Medium agents stay on the legacy folder (agentClaudeEnv).
  let mediumSaid: string;
  try {
    fs.mkdirSync(medium, { recursive: true });
    env[MEDIUM_VAR] = medium;
    mediumSaid = `Medium agents' folder ${medium} (settings.json ${carrySettings(legacy, medium)}${pluginsReady(medium) ? '' : '; plugins not installed yet, so Medium agents start on the old folder'})`;
  } catch (e) {
    mediumSaid = `could not make the Medium agents' folder ${medium} (${(e as Error).message}); they stay on ${legacy}`;
  }
  return `Claude Code's folder: ${dir} (was ${legacy}; settings.json ${carried})${pluginsReady(dir) ? '' : '; its plugins are not installed yet, so agents start on the old folder until the tools publish installs them'}; ${mediumSaid}`;
}

/** Whether `dir`'s plugins/installed_plugins.json lists ff-agents with an install folder that exists. */
export function pluginsReady(dir: string | undefined, exists: (p: string) => boolean = fs.existsSync, read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): boolean {
  if (!dir) return false;
  try {
    const json = JSON.parse(read(path.join(dir, 'plugins', 'installed_plugins.json'))) as { plugins?: Record<string, { installPath?: unknown }[]> };
    const list = json.plugins?.['ff-agents@final-factory-agents'];
    return Array.isArray(list) && list.some((e) => typeof e?.installPath === 'string' && exists(path.join(e.installPath, 'skills')));
  } catch {
    return false;
  }
}

/** `env` without CLAUDE_CONFIG_DIR: Claude Code's own default, ~/.claude, with the Keychain entry it always had. */
function legacyEnv<E extends Env>(env: E): E {
  const out = { ...env };
  delete out.CLAUDE_CONFIG_DIR;
  return out;
}

/** Whether the run carries its own Claude credential (a vault token); without one it runs on the machine's stored login. */
export const hasOwnCredential = (env: Env) => !!(env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);

/**
 * The folder one agent launch uses (part 2): the worker folder once its plugins are in, else the legacy one; the legacy one
 * also for a run on the stored login (its login is there). `env`: the environment the launch starts from; `runEnv`: what the
 * run adds on top (its vault token). `medium` (w5543): a launch that runs at Medium, outside every worker fence (not a
 * sandbox's): the Medium agents' folder once its plugins are in, else the legacy one, never the workers' folder. `slot`
 * (w5616): the sandbox a sandbox agent runs in; with the slot homes on (SLOT_HOME_VAR), its slot's own home once that is
 * ready (slotHomeReady), else the workers' folder as before.
 */
export function agentClaudeEnv<E extends Env>(env: E, runEnv: Env = {}, ready: (dir: string | undefined) => boolean = pluginsReady, medium = false, slot?: string): E {
  if (!env[LEGACY_VAR] || !env.CLAUDE_CONFIG_DIR || env.CLAUDE_CONFIG_DIR !== env[WORKER_VAR]) return env;
  const own = hasOwnCredential({ ...env, ...runEnv });
  if (medium) return own && ready(env[MEDIUM_VAR]) ? { ...env, CLAUDE_CONFIG_DIR: env[MEDIUM_VAR] } : legacyEnv(env);
  if (!own || !ready(env.CLAUDE_CONFIG_DIR)) return legacyEnv(env);
  const dir = slot && env[SLOT_HOME_VAR] === 'on' ? slotClaudeDir(env.CLAUDE_CONFIG_DIR, slot) : undefined;
  return dir && slotHomeReady(dir, env.CLAUDE_CONFIG_DIR, ready) ? { ...env, CLAUDE_CONFIG_DIR: dir } : env;
}

/** The environment that reads the machine's own claude.ai login (the usage probe): the legacy folder, where the login is. */
export function loginClaudeEnv<E extends Env>(env: E): E {
  return env[LEGACY_VAR] && env.CLAUDE_CONFIG_DIR === env[WORKER_VAR] ? legacyEnv(env) : env;
}

/**
 * w5559 (lothsahn: "workers can't read BEAST's old Claude login folder"): what never reaches an agent's environment. The
 * legacy folder holds the machine's own claude.ai login (.credentials.json on Windows and Linux), and a worker runs on its
 * vault token, never on that login (server/secrets.ts machineRunEnv), so only the daemon and its readers keep the path.
 */
export const LOGIN_PATH_VARS = [LEGACY_VAR] as const;

/** `env` without a path to the machine's own Claude login (LOGIN_PATH_VARS), for an agent's process. */
export function withoutLoginPaths<E extends Env>(env: E): E {
  const out = { ...env };
  for (const k of LOGIN_PATH_VARS) delete out[k];
  return out;
}

/**
 * The files that hold a claude.ai login a worker could read (w5559): `.credentials.json` in the person's ~/.claude, in the
 * legacy folder the daemon left and in the environment's own Claude Code folder, whether or not it exists now (Claude Code
 * writes it at the next login or refresh). The read fences deny each (server/workerFence.ts, machine/writeLock.ts,
 * machine/lowIntegrity.ts); the folders themselves stay readable, since skills read other files there by fixed path
 * (`~/.claude/final-factory-agents-checkout`, `~/.claude/plugins/cache/...`). macOS keeps its login in the Keychain instead.
 */
export function claudeLoginFiles(env: Env, home: string): string[] {
  // w5543: the Medium agents' folder too, though they run on their own token and write no login there.
  const dirs = [path.join(home, '.claude'), env[LEGACY_VAR], env.CLAUDE_CONFIG_DIR, env[MEDIUM_VAR]].filter((x): x is string => !!x);
  const files = dirs.map((d) => path.join(d, '.credentials.json'));
  return files.filter((f, i) => files.findIndex((x) => path.resolve(x) === path.resolve(f)) === i);
}

/**
 * The login files the read fences close (w5559): claudeLoginFiles without the workers' own folder (FF_CLAUDE_WORKER_DIR),
 * where every run's Claude Code starts on its vault token (server/secrets.ts machineRunEnv) and holds no machine login, so a
 * refused read there could only fail a worker's own Claude Code.
 */
export function fencedLoginFiles(env: Env, home: string): string[] {
  const key = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const own = env[WORKER_VAR] ? key(path.join(env[WORKER_VAR], '.credentials.json')) : undefined;
  return claudeLoginFiles(env, home).filter((f) => key(f) !== own);
}

/** The folder whose plugins a reader on the daemon uses (FF_SKILLS, the evidence gate): the agents' one while the worker folder has none. */
export function pluginClaudeEnv<E extends Env>(env: E, ready: (dir: string | undefined) => boolean = pluginsReady): E {
  return env[LEGACY_VAR] && env.CLAUDE_CONFIG_DIR === env[WORKER_VAR] && !ready(env.CLAUDE_CONFIG_DIR) ? legacyEnv(env) : env;
}

/**
 * The folder whose plugins the daemon itself runs a script from (the evidence gate's pr_evidence.py, w5543): the daemon runs
 * at Medium, so the Medium agents' folder, else the legacy one; never the workers' folder, which a worker can write.
 */
export function mediumPluginClaudeEnv<E extends Env>(env: E, ready: (dir: string | undefined) => boolean = pluginsReady): E {
  if (!env[LEGACY_VAR] || env.CLAUDE_CONFIG_DIR !== env[WORKER_VAR]) return env;
  return ready(env[MEDIUM_VAR]) ? { ...env, CLAUDE_CONFIG_DIR: env[MEDIUM_VAR] } : legacyEnv(env);
}

/** Every Claude Code folder a transcript or config may be in, the environment's own first, no repeats. */
export function claudeDirs(env: Env, home: string): string[] {
  const own = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const all = [own, env[WORKER_VAR], env[MEDIUM_VAR], env[LEGACY_VAR]].filter((x): x is string => !!x);
  return all.filter((d, i) => all.findIndex((x) => path.resolve(x) === path.resolve(d)) === i);
}

/**
 * The ~/.claude.json files to read the machine's Unity MCP entry from: the environment's own Claude Code config first
 * (`$CLAUDE_CONFIG_DIR/.claude.json`), then the person's ~/.claude.json, where MCP for Unity registers it.
 */
export function claudeJsonFiles(env: Env, home: string): string[] {
  const all = [env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : undefined, path.join(home, '.claude.json')].filter((x): x is string => !!x);
  return [...new Set(all)];
}

/** settings.json keys never carried: credentials and their helpers, and the plugin lists the tools publish writes itself. */
const NOT_CARRIED = new Set(['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper', 'enabledPlugins', 'extraKnownMarketplaces']);
/** An `env` entry of settings.json that is, or may be, a credential: never carried. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|COOKIE/i;
/** The marker that the legacy settings.json was carried (once: a person's later edit in either folder is theirs). */
export const CARRIED_MARKER = '.ff-settings-carried';

/**
 * Part 4: the legacy settings.json's keys the worker folder's settings.json lacks, once, without NOT_CARRIED keys or
 * credential-looking env entries. Never prints a value. Returns a word for the log.
 */
export function carrySettings(legacy: string, dir: string): string {
  const marker = path.join(dir, CARRIED_MARKER);
  if (fs.existsSync(marker)) return 'carried before';
  const from = path.join(legacy, 'settings.json');
  const to = path.join(dir, 'settings.json');
  let src: Record<string, unknown>;
  try {
    src = JSON.parse(fs.readFileSync(from, 'utf8').replace(/^﻿/, '')) as Record<string, unknown>;
  } catch {
    // none, or not JSON: nothing to carry; the marker still goes, so a later one of the person's is not taken
    try {
      fs.writeFileSync(marker, `${new Date().toISOString()} no legacy settings.json\n`, { flag: 'wx' });
    } catch {
      // read-only: tried again next start
    }
    return fs.existsSync(from) ? 'not carried (not JSON)' : 'none to carry';
  }
  let dst: Record<string, unknown> = {};
  try {
    dst = readOwnJson(to) ?? {};
  } catch (e) {
    // Review w7394 (P1): a link or a second hard link at a home's settings.json is never read nor written through (a
    // worker's planted link to a fenced file would come back to it as a real file). No marker: tried again next start.
    if (e instanceof NotOwnFile) return `not carried (${e.message})`;
    // not JSON: replaced by what is carried, as before
  }
  const keys: string[] = [];
  for (const [k, v] of Object.entries(src)) {
    if (NOT_CARRIED.has(k) || k in dst) continue;
    if (k === 'env' && v && typeof v === 'object') {
      const env = Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([n]) => !SECRET_NAME.test(n)));
      if (Object.keys(env).length) dst.env = env;
      else continue;
    } else dst[k] = v;
    keys.push(k);
  }
  try {
    if (keys.length) writeBeside(to, JSON.stringify(dst, null, 2) + '\n', String(Date.now()));
    fs.writeFileSync(marker, `${new Date().toISOString()} carried from ${from}: ${keys.join(', ') || 'nothing new'}\n`, { flag: 'wx' });
  } catch (e) {
    return `not carried (${(e as Error).message})`;
  }
  return keys.length ? `carried (${keys.join(', ')})` : 'had nothing new';
}

/** Claude Code's project folder name for a working directory. */
export const projectSlug = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/**
 * Part 3: before a conversation resumes in `env`'s folder, copy its transcript (<id>.jsonl and its <id>/ folder: subagents,
 * tool results) from another folder it is in. Copies, never moves: the legacy folder keeps its copy for an older daemon.
 * Returns where it came from, or undefined when nothing was copied (already there, nowhere else, or no move configured).
 */
export function carryTranscript(cwd: string, sessionId: string, env: Env, home: string): string | undefined {
  if (!env[LEGACY_VAR] || !/^[A-Za-z0-9_-]{8,80}$/.test(sessionId)) return undefined;
  const dirs = claudeDirs(env, home);
  const own = path.join(dirs[0], 'projects');
  const slug = projectSlug(cwd);
  if (findTranscript(own, slug, sessionId)) return undefined;
  for (const d of dirs.slice(1)) {
    const projects = path.join(d, 'projects');
    const src = findTranscript(projects, slug, sessionId);
    if (src) {
      const f = path.basename(path.dirname(src));
      const dest = path.join(own, f);
      fs.mkdirSync(dest, { recursive: true });
      const side = path.join(projects, f, sessionId);
      if (fs.existsSync(side)) fs.cpSync(side, path.join(dest, sessionId), { recursive: true, force: false, errorOnExist: false });
      // the transcript last, through a temporary name: a half copy is never what the CLI resumes
      const tmp = path.join(dest, `.${sessionId}.jsonl.carry`);
      fs.copyFileSync(src, tmp);
      fs.renameSync(tmp, path.join(dest, `${sessionId}.jsonl`));
      return src;
    }
  }
  return undefined;
}

/** <projects>/<folder>/<id>.jsonl: the working directory's folder first, then any (a long path's hashed name, a moved sandbox). */
export function findTranscript(projects: string, slug: string, sessionId: string): string | undefined {
  const direct = path.join(projects, slug, `${sessionId}.jsonl`);
  if (fs.existsSync(direct)) return direct;
  try {
    for (const d of fs.readdirSync(projects)) {
      const p = path.join(projects, d, `${sessionId}.jsonl`);
      if (fs.existsSync(p)) return p;
    }
  } catch {
    // no projects folder
  }
  return undefined;
}

/** The legacy folder's projects and the Medium agents' ones, when the daemon moved its agents (the transcript scrubber looks there too). */
export const legacyProjectsDirs = (env: Env): string[] =>
  env[LEGACY_VAR] && env.CLAUDE_CONFIG_DIR === env[WORKER_VAR] ? [env[LEGACY_VAR], env[MEDIUM_VAR]].filter((x): x is string => !!x).map((d) => path.join(d, 'projects')).filter((d) => fs.existsSync(d)) : [];
