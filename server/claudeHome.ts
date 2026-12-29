// Claude Code's folder for a worker root's agents (w5305, part of w5297; lothsahn: "under no circumstances should workers
// write outside of ffw"). Before this every agent's transcripts, plugins and settings went to the person's ~/.claude (8.6 GB on
// m5): a main install left CLAUDE_CONFIG_DIR unset, and only `worker.ts install --instance` set it (daemon.json env).
//
// Now a worker root's daemon moves its agents to <root>/claude, in four parts that land together:
// 1. The daemon sets CLAUDE_CONFIG_DIR on its own environment at start (moveClaudeHome), so every reader that follows it (the
//    transcript scrubber, plugin paths, the evidence gate, the transcript meter) looks there. It remembers the folder it left
//    (FF_CLAUDE_LEGACY_DIR): the person's own ~/.claude, which it only reads from now on.
// 2. `worker.ts tools` (the rollout's tools publish after each verified deploy) installs the plugins into the new folder. Until
//    <root>/claude/plugins/installed_plugins.json lists ff-agents, a sandbox's agent starts there without plugins (w11567: it
//    cannot write its transcript in the legacy folder from inside a worker fence; agentClaudeEnv). A light project's root gets
//    them from the computer's main root instead (fillProjectHomes): the tools publish runs for the main root alone.
// 3. cliTranscriptPath looks for a transcript in both folders. (carryTranscript, which copied a resumed conversation's transcript
//    across, went in w8360: it ran only with FF_CLAUDE_LEGACY_DIR, which no agent's environment has had since w5559. The agent
//    host does it again since w11567, from its own environment: bringTranscript.)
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
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createOnly, isLink, presentAt, removeLink } from './fsLink.ts';
import { hasCleanSuffix } from './renameAway.ts';
import { startCheck } from './startChecks.ts';
import { startProgram, type PipedChild } from './pipedChild.ts';
import { execFileOffThread } from './spawnThread.ts';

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
export function ensureSlotHome(workerDir: string, slot: string, legacy: string | undefined, now = Date.now(), medium?: string, owner?: string, timeoutMs = SLOT_CHILD_MS): { dir: string; did: string[] } | undefined {
  const p = prepareSlotHome(workerDir, slot, legacy, now, medium, owner);
  if (p?.work) p.did.push(...inSlotHome(p.work, timeoutMs));
  return p && { dir: p.dir, did: p.did };
}

/**
 * w7646: ensureSlotHome without holding the event loop, for the daemon, which runs it in the background after it has
 * connected to the portal and started its tray (startSlotHomes). The same checks, on a thread (w11127: one realpath of them
 * held BEAST's daemon for 109 s); the writes in the same child process,
 * spawned, and ended (with what it started) when `timeoutMs` passes or `signal` aborts.
 */
export async function ensureSlotHomeAsync(workerDir: string, slot: string, legacy: string | undefined, o: { now?: number; medium?: string; owner?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ dir: string; did: string[] } | undefined> {
  const p = await startCheck('sweep', 'prepareSlotHome', workerDir, slot, legacy, o.now ?? Date.now(), o.medium, o.owner);
  if (p?.work) p.did.push(...(await inSlotHomeAsync(p.work, { timeoutMs: o.timeoutMs, signal: o.signal })));
  return p && { dir: p.dir, did: p.did };
}

/** ensureSlotHome's checks; `work` is what the child must do, when there is anything. */
export function prepareSlotHome(workerDir: string, slot: string, legacy: string | undefined, now: number, medium?: string, owner?: string): { dir: string; did: string[]; work?: SlotHomeWork } | undefined {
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
  const work = (legacy && !presentAt(path.join(dir, CARRIED_MARKER)) && !isLink(path.join(dir, CARRIED_MARKER))) || !slotProjectsLinked(dir, workerDir) || (medium && pluginVersions(workerDir, (p) => fs.readFileSync(p, 'utf8')) && !slotHomeReady(dir, workerDir));
  return { dir, did, ...(work ? { work: { abs: dir, workerDir, legacy, medium, now, ...(owner ? { owner } : {}) } } : {}) };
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
 * w7646: how long an agent launch or a tools publish waits on one slot's child (inSlotHome); the work it got done is kept.
 * 120 s before: on LothDesktop (2026-12-02, CPU at 100% under two CI runners) a slot took about 2 minutes, six slots hit the
 * limit, and each try left a copy behind. 15 minutes is several times the slowest seen; a slot that ends sooner costs nothing.
 */
export const SLOT_CHILD_MS = 15 * 60_000;
/** w7646: how long the daemon's background fill waits on one slot (startSlotHomes): nothing waits on it, so a slow machine finishes. */
export const SLOT_BACKGROUND_MS = 30 * 60_000;
/** w7646: the daemon starts the fill this long after its first link to the portal opens, once its first answers are out. */
export const SLOT_FILL_SETTLE_MS = 10_000;
/** w7646: and this long after its start when no link opens (the portal down, the network not up yet), so the slots still fill. */
export const SLOT_FILL_FALLBACK_MS = 2 * 60_000;

const childArgs = (o: object): string[] => [...process.execArgv.filter((a) => /^--(experimental-strip-types|experimental-transform-types|disable-warning|no-warnings)/.test(a)), path.join(import.meta.dirname, 'slotHomeChild.ts'), JSON.stringify(o)];

/** The child's one JSON line, or the error that says why there is none. */
function childAnswer(abs: string, stdout: string, stderr: string, why: string): string[] {
  const line = stdout.trim().split('\n').pop() ?? '';
  let got: { did?: string[]; error?: string } = {};
  try {
    got = JSON.parse(line) as typeof got;
  } catch {
    throw new Error(`${abs}: the slot home step did not answer (${why}${stderr ? `: ${stderr.trim().split('\n').slice(-2).join(' ')}` : ''})`);
  }
  if (got.error) throw new Error(got.error);
  return got.did ?? [];
}

/**
 * The child process that runs fillSlotHome in the home (slotHomeChild.ts), as the agent host is started (agentHost.ts).
 * w7646: a child ended at `timeoutMs` leaves its stage folder for the next try to resume (seedSlotPlugins), and its lock is
 * taken away here, so the next try never waits on a process that is gone.
 */
export function inSlotHome(o: SlotHomeWork, timeoutMs = SLOT_CHILD_MS): string[] {
  const r = spawnSync(process.execPath, childArgs(o), { cwd: o.abs, encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  if (r.pid && (r.error || r.signal)) releaseSeedLock(o.workerDir, path.basename(o.abs), r.pid);
  return childAnswer(o.abs, r.stdout ?? '', r.stderr ?? '', r.error?.message ?? (r.signal ? `ended by ${r.signal} after ${Math.round(timeoutMs / 1000)} s` : `exit ${r.status}`));
}

/**
 * w7646: inSlotHome, spawned: the event loop runs on while the child works. Past `timeoutMs`, or on `signal`, the child and
 * whatever it started (icacls) are ended (endTree), its seed lock is taken away, and its stage folder stays for the next try.
 */
export function inSlotHomeAsync(o: SlotHomeWork, c: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<string[]> {
  return childAsync(o, o.abs, (pid) => releaseSeedLock(o.workerDir, path.basename(o.abs), pid), c);
}

/**
 * w7646: sweepSlotStages in the same child (its Windows labels run icacls, one per folder, which would hold the event loop),
 * ended like inSlotHomeAsync's. Answers the names it removed.
 */
export function sweepSlotStagesAsync(workerDir: string, slots: string[], c: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<string[]> {
  return childAsync({ sweep: { workerDir, slots } }, path.dirname(workerDir), () => {}, c);
}

/** slotHomeChild.ts run on `payload` in `cwd`, spawned; `ended(pid)` when it was ended or failed, for what it held. */
function childAsync(payload: object, cwd: string, ended: (pid: number) => void, c: { timeoutMs?: number; signal?: AbortSignal }): Promise<string[]> {
  const timeoutMs = c.timeoutMs ?? SLOT_BACKGROUND_MS;
  return new Promise((resolve, reject) => {
    if (c.signal?.aborted) return reject(new Error(`${cwd}: the slot home step was not started (the daemon is stopping)`));
    const child = startProgram(process.execPath, childArgs(payload), { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let why: string | undefined;
    child.stdout!.setEncoding('utf8').on('data', (s: string) => (out += s));
    child.stderr!.setEncoding('utf8').on('data', (s: string) => (err = (err + s).slice(-4000)));
    const end = (reason: string) => {
      if (why) return;
      why = reason;
      void endTree(child);
    };
    const timer = setTimeout(() => end(`ended after ${Math.round(timeoutMs / 1000)} s; the next try resumes its stage folder`), timeoutMs);
    timer.unref?.();
    const onAbort = () => end('ended: the daemon is stopping; the next try resumes its stage folder');
    c.signal?.addEventListener('abort', onAbort, { once: true });
    let settled = false;
    const done = (code: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      c.signal?.removeEventListener('abort', onAbort);
      if (child.pid && (why || error || code !== 0)) ended(child.pid);
      try {
        resolve(childAnswer(cwd, out, err, why ?? error?.message ?? `exit ${code}`));
      } catch (e) {
        reject(e as Error);
      }
    };
    child.on('error', (e) => done(null, e));
    child.on('close', (code) => done(code));
  });
}

/** Ends `child` and what it started: taskkill /T on Windows (its icacls), a kill elsewhere (its spawnSync children end with it). */
async function endTree(child: PipedChild): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (child.pid && process.platform === 'win32') {
    await new Promise<void>((r) => execFileOffThread('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => r()));
  }
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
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
  if (o.legacy && !presentAt(CARRIED_MARKER) && !isLink(CARRIED_MARKER)) did.push(`settings.json ${carrySettings(o.legacy, '.')}`);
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

/**
 * `content` written to `file` by a new name beside it, renamed in. The name has 24 random hex characters (w8332): a worker
 * can write the folder, and on Windows 'wx' follows a junction or a dangling file link planted at a name it could guess (the
 * pid and a time, before) and makes its target (measured in CI, w8299). On failure the temp of that name is removed.
 */
export function writeBeside(file: string, content: string, stamp: string): void {
  const tmp = `${file}.writing-${stamp}-${randomBytes(12).toString('hex')}`;
  let made = true;
  try {
    // One call by path, so that a project's daemon can have it made inside the worker fence (w11555, fenceGuard.ts).
    fs.writeFileSync(tmp, content, { flag: 'wx' });
    // A rename replaces the name only: a link standing at `file` goes, what it led to is never touched.
    fs.renameSync(tmp, file);
    made = false;
  } finally {
    if (made) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // the write's own error is the one said
      }
    }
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
 *
 * w8730: `helperDir` (the worker root's tools-medium, which no worker can write) is where the label helper is built and
 * run from (transcriptLabels.ts labelHelper, machine/winLabel.cs): a slot's labels then take about 15 processes, not one
 * icacls per folder, twice (390 a slot; on LothDesktop at 100% CPU each start took 2.5-3 s, a tools publish over 40
 * minutes for 54 slots). Built at the first walk; without `helperDir`, or when it cannot be built or set a label, icacls
 * sets them as before. `launches` counts the processes both started, for the seed's log line.
 */
export function stageLabels(
  platform: NodeJS.Platform = process.platform,
  helperDir?: string,
): { low: (p: string, fresh?: boolean) => void; medium: (p: string) => { links: string[]; odd: string[] }; launches: () => number } | undefined {
  if (platform !== 'win32') return undefined;
  const t = createRequire(import.meta.url)('./transcriptLabels.ts') as typeof import('./transcriptLabels.ts');
  const said = new Set<string>();
  // Once per process, to stderr: the child's stdout is its one JSON line (slotHomeChild.ts).
  const log = (line: string) => {
    if (said.has(line.slice(0, 60))) return;
    said.add(line.slice(0, 60));
    console.error(line);
  };
  let batch: import('./transcriptLabels.ts').LabelBatch | undefined;
  let walk: import('./transcriptLabels.ts').LabelWalk | undefined;
  let looked = false;
  const opts = () => {
    if (!looked && helperDir) {
      looked = true;
      const exe = t.labelHelper(helperDir, log);
      if (exe) {
        batch = t.helperBatch(exe, log);
        walk = t.helperWalk(exe, log);
      }
    }
    return batch ? { oneCall: true, batch, ...(walk ? { walk } : {}) } : { oneCall: true };
  };
  const at = t.labelLaunches.icacls + t.labelLaunches.helper;
  return {
    low: (p, fresh = false) => {
      const found: string[] = [];
      const odd: string[] = [];
      t.labelTreeSync(p, 'low', undefined, undefined, found, odd, { fresh, ...opts() });
      if (found.length || odd.length) throw new Error(`${p} holds a junction or link, or a name ending in a dot or a space (${[...found, ...odd][0]}): not put in`);
    },
    medium: (p) => {
      const links: string[] = [];
      const odd: string[] = [];
      t.labelTreeSync(p, 'medium', undefined, undefined, links, odd, opts());
      return { links, odd };
    },
    launches: () => t.labelLaunches.icacls + t.labelLaunches.helper - at,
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
  } catch (e) {
    return `plugins not seeded (${(e as Error).message}); ${fill}`;
  }
  return seedPlugins({ dir, workerDir, medium, now, abs, owner, slot: path.basename(abs), low: true, fill });
}

/**
 * seedSlotPlugins' copy, for any home of a root: `medium`'s plugins put in at `dir`. `slot` names its stage folder, lock and
 * backup; `low`: the home is one Low workers write (Windows). `fill`: who fills it when this does not, for the log.
 */
function seedPlugins(o: { dir: string; workerDir: string; medium: string; now: number; abs: string; owner?: string; slot: string; low: boolean; fill: string }): string {
  const { dir, workerDir, medium, now, abs, owner, slot, fill } = o;
  // sync-ok: in the slot home child, or an agent host's launch as seedSlotPlugins always was
  const read = (p: string) => fs.readFileSync(p, 'utf8');
  try {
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
    const parent = slotStageDir(workerDir);
    fs.mkdirSync(parent, { recursive: true });
    const root = realOf(path.dirname(workerDir));
    if (!root || isLink(parent) || realOf(parent) !== keyOf(path.join(root, TOOLS_MEDIUM_CHILD, SLOT_STAGE_CHILD))) return `plugins not seeded: ${parent} is not a folder of its own (a link?) (${fill})`;
    // w7646: one seed of a slot at a time (the daemon's background fill, an agent launch and a tools publish may meet), and
    // one stage folder per slot, `<slot>.stage`, kept when its process is ended part way (a timeout under a full CPU, measured
    // on LothDesktop 2026-12-02: 120 s per slot was not enough, and every try left a new `<slot>-XXXXXX` behind): the next
    // try resumes it instead of copying and labelling again from the start.
    // What the build is made of: a stage folder made of anything else is never resumed.
    const key = createHash('sha256').update(JSON.stringify([read(path.join(from, 'installed_plugins.json')), known ?? null, toAbs, owner ?? '', [...folders].sort()])).digest('hex').slice(0, 24);
    const lock = seedLockFile(workerDir, slot);
    if (!takeSeedLock(lock)) return `plugins not seeded: slot ${slot}'s plugins are being seeded by another process now (${fill}, or that one)`;
    const stage = path.join(parent, `${slot}${STAGE_SUFFIX}`);
    const build = path.join(stage, 'plugins');
    const old = path.join(stage, 'old');
    const stateFile = path.join(stage, STAGE_STATE);
    // w8730: the label helper is built in and run from tools-medium, checked just above to be the root's own folder.
    const labels = o.low ? stageLabels(undefined, path.dirname(parent)) : undefined;
    let state: StageState = { key, copied: false, low: false };
    const save = () => {
      fs.writeFileSync(`${stateFile}.new`, JSON.stringify(state));
      fs.renameSync(`${stateFile}.new`, stateFile);
    };
    let kept = '';
    let finished = false;
    let resumed = false;
    try {
      // A former plugins folder still in the stage (its process ended between the two renames): kept as the backup first.
      if (fs.existsSync(old) || isLink(old)) kept = safeKeep(old, path.join(parent, `${slot}.replaced`), labels);
      const prior = readStageState(stateFile);
      if (isLink(stage)) removeLink(stage);
      else if (fs.existsSync(stage)) {
        if (prior?.key === key && prior.copied && fs.existsSync(build) && !isLink(build)) {
          state = prior;
          resumed = true;
        } else discardStage(stage, labels, prior?.low !== false);
      }
      if (!resumed) {
        fs.mkdirSync(stage);
        save();
        fs.mkdirSync(build);
        for (const f of folders) fs.cpSync(f, path.join(build, inside(from, f)!), { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
        fs.writeFileSync(path.join(build, 'installed_plugins.json'), JSON.stringify(movePaths(installed, from, toAbs), null, 2), { flag: 'wx' });
        if (known) fs.writeFileSync(path.join(build, 'known_marketplaces.json'), JSON.stringify(movePaths(known, from, toAbs), null, 2), { flag: 'wx' });
        state = { ...state, copied: true, low: false };
        save();
        seedHooks.afterCopy?.(stage);
      }
      if (owner && process.platform === 'win32' && !state.owned) {
        // Before any Low label (state.low false), so no Low process can have planted a junction for /T to walk.
        if (state.low) throw new Error(`${build} was labelled Low before it was given to ${owner}: not given (discarded)`);
        const r = spawnSync('icacls', [build, '/setowner', owner, '/T', '/C', '/Q'], { encoding: 'utf8', windowsHide: true, timeout: SLOT_CHILD_MS });
        if (r.status !== 0) throw new Error(`giving ${build} to ${owner}: icacls exited ${r.status ?? r.error?.message}`);
        state = { ...state, owned: true };
        save();
      }
      // Bottom up, a folder Low only after all in it (labelTreeSync): a resumed build's folders that are Low already are
      // skipped, so the walk picks up where the ended one stopped. Their Low parts were writable by a Low process meanwhile,
      // as the slot home they go into is to its own agents; a link found in what is walked still refuses the build.
      if (labels) {
        // w7646: nothing in a build whose labelling never began is Low (made by this process under tools-medium, which no
        // Low process can write to): its walk reads no folder's label first.
        const fresh = !state.low;
        state = { ...state, low: true };
        save();
        labels.low(build, fresh);
      }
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
      if (had) {
        const backup = path.join(parent, `${slot}.replaced`);
        const keptNow = safeKeep(old, backup, labels);
        // w9921: the ff-agents version the slot's running agents loaded goes back in beside the new one, taken from the
        // backup only once it is kept (Medium on Windows, its links taken away), so no worker can swap a folder under it.
        const carried = keptNow.startsWith('what stood at plugins moved to') ? carryLoadedPlugin(backup, to, realDir, read) : '';
        kept = [kept, keptNow, carried].filter(Boolean).join('; ');
      }
      finished = true;
      const notes = [resumed ? 'resumed the stage folder an ended try left' : '', settingsMoved, kept, labels ? `${labels.launches()} label processes` : ''].filter(Boolean);
      return `plugins seeded from ${medium}${notes.length ? ` (${notes.join('; ')})` : ''}`;
    } finally {
      // Never throws, so the stage folder is always removed here (review w7436 P3-1): after a seed, and after a step that
      // failed (a copy error, a link found, a label refused), which the next try starts again. Only a process ended part way
      // never gets here, and its stage folder is what the next try resumes (w7646). `old` still here: the seed failed after
      // it was renamed out (a link is taken away, never followed; a folder is kept as the backup if it can be).
      if (!finished && (fs.existsSync(old) || isLink(old))) safeKeep(old, path.join(parent, `${slot}.replaced`), labels);
      discardStage(stage, labels, !finished && state.low !== false);
      releaseSeedLock(workerDir, slot, process.pid);
    }
  } catch (e) {
    return `plugins not seeded (${(e as Error).message}); ${fill}`;
  }
}

/**
 * w9921: an agent's FF_SKILLS (server/pluginPaths.ts) and the "Base directory for this skill" lines Claude Code gives it name
 * the ff-agents version installed when it started, `<slot>/plugins/cache/final-factory-agents/ff-agents/<version>`. A seed
 * swaps the whole plugins folder, so that folder went with it while the agent ran: on 2026-12-19 BEAST's slot2 and slot4
 * and biscuit's slot1 agents found `$FF_SKILLS/...` gone (1.37.202) after 1.37.204 was published (w9878, w9876, w9873).
 * The version the replaced folder's installed_plugins.json names for ff-agents, when the new folder lacks it, is renamed
 * from the kept backup (`from`, `<slot>.replaced` in tools-medium: Medium on Windows with its links taken away, so no worker
 * can swap a folder on its path) into the new one (`to`), so every agent started since the last seed keeps its scripts until
 * the next seed; older ones stay in the backup. Its agents read it and cannot write it (Medium on Windows); nothing of it
 * enters the build. Moved only when no folder on either path is a link (each real path is where its name says): a link is
 * never followed, nothing is moved then. Never throws; answers what it did, for the log.
 */
function carryLoadedPlugin(from: string, to: string, realDir: string, read: (p: string) => string): string {
  try {
    const json = JSON.parse(read(path.join(from, 'installed_plugins.json'))) as { plugins?: Record<string, { scope?: string; version?: unknown }[]> };
    const list = json.plugins?.['ff-agents@final-factory-agents'];
    const entry = Array.isArray(list) ? (list.find((e) => e?.scope === 'user') ?? list[0]) : undefined;
    const version = typeof entry?.version === 'string' ? entry.version : '';
    if (!/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(version) || version.includes('..')) return '';
    const rel = path.join('cache', 'final-factory-agents', 'ff-agents');
    const src = path.join(from, rel, version);
    const dest = path.join(to, rel, version);
    if (fs.existsSync(dest) || isLink(dest) || !fs.existsSync(path.join(to, rel))) return '';
    const realFrom = realOf(from);
    const steps = (base: string) => [base, ...rel.split(path.sep).map((_, i, a) => path.join(base, ...a.slice(0, i + 1)))];
    const own = (base: string, real: string | undefined) => !!real && steps(base).every((p, i) => !isLink(p) && realOf(p) === keyOf(path.join(real, ...rel.split(path.sep).slice(0, i))));
    if (!own(from, realFrom) || !own(to, keyOf(path.join(realDir, 'plugins')))) return `ff-agents ${version} not kept beside the new plugins: a folder on its path is a link`;
    if (isLink(src) || !fs.existsSync(src) || realOf(src) !== keyOf(path.join(realFrom!, rel, version))) return '';
    fs.renameSync(src, dest);
    return `ff-agents ${version}, which its running agents loaded, kept beside the new plugins`;
  } catch (e) {
    return `ff-agents' loaded version not kept (${(e as Error).message})`;
  }
}

/** w7646, tests only: called once a fresh stage's copy is saved, as a process ended there would leave it (w7646SlotBackground.test.ts). */
export const seedHooks: { afterCopy?: (stage: string) => void } = {};

/** w7646: a slot's stage folder in slotStageDir, `<slot>.stage`, and the file in it that says how far its build got. */
export const STAGE_SUFFIX = '.stage';
const STAGE_STATE = 'state.json';
/** What a stage folder's build is made of (`key`), and which of its steps are done; `low` once its Low labelling began. */
interface StageState {
  key: string;
  copied: boolean;
  owned?: boolean;
  low?: boolean;
}

function readStageState(file: string): StageState | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StageState>;
    return typeof j.key === 'string' && typeof j.copied === 'boolean' ? (j as StageState) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A stage folder removed, never throwing. `relabel` (its labelling may have begun, or nobody knows): each folder in it is
 * labelled Medium again first, top down, and any junction a Low process planted in it taken away, as the seed always did;
 * rmSync then unlinks a junction, never what it leads to (measured on a Dev Drive, w7436). A link at the stage's own name
 * is taken away. A stage folder that cannot be removed stays in tools-medium, where no worker writes; the sweep tries again.
 */
function discardStage(stage: string, labels: ReturnType<typeof stageLabels>, relabel: boolean): void {
  try {
    if (isLink(stage)) {
      removeLink(stage);
      return;
    }
    if (!fs.existsSync(stage)) return;
    if (relabel && labels) {
      for (const e of fs.readdirSync(stage, { withFileTypes: true })) {
        const p = path.join(stage, e.name);
        try {
          if (isLink(p)) removeLink(p);
          else if (e.isDirectory()) for (const l of labels.medium(p).links) removeLink(l);
        } catch {
          // removed below all the same
        }
      }
    }
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // left; the sweep (sweepSlotStages) tries again
  }
}

/** w7646: a lock older than this is taken over whatever its process (a pid used again by another program). */
export const SEED_LOCK_STALE_MS = 3 * 60 * 60_000;
/** The lock a slot's seed holds while it runs: `<slot>.lock` in slotStageDir, `{ pid, at }`. */
export const seedLockFile = (workerDir: string, slot: string): string => path.join(slotStageDir(workerDir), `${slot}.lock`);

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Whether a seed lock no longer holds: gone, its process gone, or older than SEED_LOCK_STALE_MS. One that cannot be read is
 * stale only after a minute (a lock just made may be read before it is written). Exported for its test.
 */
export function seedLockStale(file: string, now = Date.now(), alive: (pid: number) => boolean = pidAlive): boolean {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return true;
  }
  let j: { pid?: unknown; at?: unknown };
  try {
    j = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof j;
  } catch {
    return now - st.mtimeMs > 60_000;
  }
  if (typeof j.pid !== 'number') return now - st.mtimeMs > 60_000;
  if (now - (typeof j.at === 'number' ? j.at : st.mtimeMs) > SEED_LOCK_STALE_MS) return true;
  return !alive(j.pid);
}

/**
 * Takes the seed lock for this process; false while another live process holds it. A stale one is taken over. Two that
 * take over the same stale lock at once could both go on (a narrow race); their renames then fail and the next try heals.
 */
function takeSeedLock(file: string): boolean {
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (!seedLockStale(file)) return false;
    fs.rmSync(file, { force: true });
  }
  return false;
}

/** The seed lock of `slot` taken away when process `pid` holds it (its own at the end; a child the caller ended). */
export function releaseSeedLock(workerDir: string, slot: string, pid: number): void {
  const f = seedLockFile(workerDir, slot);
  try {
    if ((JSON.parse(fs.readFileSync(f, 'utf8')) as { pid?: unknown }).pid === pid) fs.rmSync(f, { force: true });
  } catch {
    // none, or not this process's
  }
}

/** w7646: how old a leftover in slotStageDir must be before the sweep removes it (a seed of code before w7646 may still run). */
export const SWEEP_AFTER_MS = 60 * 60_000;

/** w7646: a slot's one backup of its former plugins in slotStageDir, `<slot>.replaced`. */
const REPLACED_SUFFIX = '.replaced';

/**
 * w7646: slotStageDir swept, by the daemon after its slots are filled (startSlotHomes), only inside the worker install
 * (slotStageDir is <root>/tools-medium/slot-plugins, checked to be no link): the `<slot>-XXXXXX` stage folders that seeds
 * before w7646 left when they were ended part way (79 on LothDesktop, 2026-12-02), a `<slot>.stage` of a slot that is no
 * longer in `slots` (a light folder deleted), and locks whose process is gone; each untouched for SWEEP_AFTER_MS, and never
 * one a live seed holds. A listed slot's `<slot>.stage` stays: the next seed resumes it. A listed slot's `<slot>.replaced` (the
 * one backup) stays; a gone slot's goes, under the same rules (5 of 30 on BEAST, 21 MB each, 2026-12-02). Answers what it removed, for the log.
 */
export function sweepSlotStages(workerDir: string, slots: string[], now = Date.now(), labels?: ReturnType<typeof stageLabels>): string[] {
  const parent = slotStageDir(workerDir);
  if (!fs.existsSync(parent)) return [];
  const root = realOf(path.dirname(workerDir));
  if (!root || isLink(parent) || realOf(parent) !== keyOf(path.join(root, TOOLS_MEDIUM_CHILD, SLOT_STAGE_CHILD))) throw new Error(`${parent} is not a folder of its own (a link?): not swept`);
  // w8730: after the check, so the label helper is only ever built in the root's own tools-medium.
  labels ??= stageLabels(undefined, path.dirname(parent));
  const listed = new Set([...slots, ...PROJECT_HOMES.map((h) => h.stage)]);
  const removed: string[] = [];
  const old = (p: string): boolean => {
    try {
      return now - fs.lstatSync(p).mtimeMs > SWEEP_AFTER_MS;
    } catch {
      return false;
    }
  };
  const held = (slot: string): boolean => !seedLockStale(path.join(parent, `${slot}.lock`), now);
  for (const e of fs.readdirSync(parent, { withFileTypes: true })) {
    const p = path.join(parent, e.name);
    if (e.name.endsWith('.lock')) {
      if (e.isFile() && !held(e.name.slice(0, -'.lock'.length))) {
        fs.rmSync(p, { force: true });
        removed.push(e.name);
      }
      continue;
    }
    if (e.name.endsWith(REPLACED_SUFFIX)) {
      // A listed slot's one backup stays; a gone slot's (a light folder deleted) has no home to go back to: removed.
      const slot = e.name.slice(0, -REPLACED_SUFFIX.length);
      if (listed.has(slot) || held(slot) || !old(p)) continue;
      discardStage(p, labels, true);
    } else if (e.name.endsWith(STAGE_SUFFIX)) {
      const slot = e.name.slice(0, -STAGE_SUFFIX.length);
      if (listed.has(slot) || held(slot) || !old(p)) continue;
      discardStage(p, labels, readStageState(path.join(p, STAGE_STATE))?.low !== false);
    } else {
      // Before w7646: `<slot>-XXXXXX` (mkdtemp). Its labelling may have begun: Medium again first.
      const m = /^(.+)-[A-Za-z0-9]{6}$/.exec(e.name);
      if (!m || !(e.isDirectory() || isLink(p)) || held(m[1]) || !old(p)) continue;
      discardStage(p, labels, true);
    }
    if (!fs.existsSync(p) && !isLink(p)) removed.push(e.name);
  }
  return removed;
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
      .filter((e) => e.isDirectory() && !hasCleanSuffix(e.name) && slotClaudeDir(workerDir, e.name)) // w11175: not one being removed
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** w7646: how many slots the daemon's background fill works on at once (startSlotHomes). */
export const SLOT_PARALLEL = 4;

/**
 * The daemon's start (w5616), in place on `env` (its process.env, which its agent hosts inherit): SLOT_HOME_VAR set to the
 * mode, or removed for off, and with warn or on each of `slots` given its home (ensureSlotHome). Answers the line to log, or
 * undefined for off. Every OS: on Windows a home inherits the Low label of `claude` (machine/lowIntegrity.ts), as the shared
 * home's files do, and its `projects` is a junction.
 *
 * w7646: the variable is set before this returns its promise (an async function runs to its first await at once), so the
 * agent hosts started from then on inherit it; the homes are then filled in the background, SLOT_PARALLEL slots at a time, each in its
 * child process (ensureSlotHomeAsync), never holding the event loop. The daemon calls it after it has connected to the
 * portal and started its tray: on LothDesktop (2026-12-02, a full CPU) the slots took about 2 minutes each, held the daemon
 * off the portal and its tray for half an hour, and every restart meanwhile began them again. A slot not ready yet keeps its
 * agents in the shared home (agentClaudeEnv), as before. `log` gets a line per slot as it ends, with its time; the answer is
 * the summary, with the stale stage folders swept (sweepSlotStagesAsync) unless `sweep` is false.
 *
 * `after`: the fill waits for it (the variable is set before). The daemon passes its first link to the portal (or a minute or
 * two without one): on BEAST (2026-12-02) the fill, started beside the daemon's start steps, slowed their synchronous ones
 * (the pinned python's SHA-256 stamp check of 3786 files, 1.7 s alone) to 17.5 s and 30 s, and the link opened 21-34 s after
 * the start instead of 5 s.
 */
export async function startSlotHomes(env: Env, mode: 'off' | 'warn' | 'on', slots: string[], o: { log?: (line: string) => void; signal?: AbortSignal; timeoutMs?: number; sweep?: boolean; parallel?: number; after?: Promise<unknown> } = {}): Promise<string | undefined> {
  delete env[SLOT_HOME_VAR];
  if (mode === 'off') return undefined;
  const worker = env[WORKER_VAR];
  if (!worker || env.CLAUDE_CONFIG_DIR !== worker) return `slot Claude homes (${mode}): the agents' Claude Code folder is not the worker root's (FF_CLAUDE_HOME legacy, or an instance's own), so every sandbox agent stays where it is`;
  env[SLOT_HOME_VAR] = mode;
  if (o.after) await o.after.catch(() => undefined);
  const started = Date.now();
  const each: string[] = new Array<string>(slots.length);
  let next = 0;
  const fill = async () => {
    for (let i = next++; i < slots.length; i = next++) each[i] = await fillOne(slots[i]);
  };
  const fillOne = async (s: string) => {
    const t0 = Date.now();
    let line: string;
    if (o.signal?.aborted) line = `${s} not filled (the daemon is stopping), stays as it was`;
    else {
      try {
        const made = await ensureSlotHomeAsync(worker, s, env[LEGACY_VAR], { medium: env[MEDIUM_VAR], timeoutMs: o.timeoutMs, signal: o.signal });
        if (!made) line = `${s} (not a folder name, stays shared)`;
        else {
          const did = made.did.length ? `; ${made.did.join(', ')}` : '';
          line = `${s} ${(await startCheck('sweep', 'slotHomeReady', made.dir, worker)) ? 'ready' : 'waits on the agent tools publish for its plugins'}${did}`;
        }
      } catch (e) {
        line = `${s} could not be made (${(e as Error).message}), stays shared`;
      }
    }
    const secs = (Date.now() - t0) / 1000;
    if (secs >= 1) line += ` (${secs.toFixed(1)} s)`;
    o.log?.(`slot Claude homes: ${line}`);
    return line;
  };
  // w7646: SLOT_PARALLEL slots at a time. A slot's time is nearly all icacls process starts (measured on BEAST: 16 ms to
  // start a process, 16-17 ms a whole icacls call), which overlap side by side; each slot has its own stage folder, lock and
  // home, so none touches another's files.
  await Promise.all(Array.from({ length: Math.min(o.parallel ?? SLOT_PARALLEL, slots.length) }, fill));
  let swept = '';
  if (o.sweep !== false && !o.signal?.aborted) {
    try {
      const gone = await sweepSlotStagesAsync(worker, slots, { timeoutMs: o.timeoutMs, signal: o.signal });
      if (gone.length) swept = `; swept ${gone.length} stale stage folder(s) and lock(s) from ${slotStageDir(worker)}`;
    } catch (e) {
      swept = `; stale stage folders not swept (${(e as Error).message})`;
    }
  }
  const what = mode === 'on' ? `sandbox agents start in their slot's home once it is ready, else in ${worker} as before` : 'no agent moves (warn); on starts them there';
  return `slot Claude homes (${mode}): each slot's own Claude Code home in ${path.join(worker, SLOT_HOMES_CHILD)}: ${each.join('; ') || 'no slots'}; ${what}; filled in the background in ${((Date.now() - started) / 1000).toFixed(1)} s${swept} (w5616, w7646)`;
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
  return `Claude Code's folder: ${dir} (was ${legacy}; settings.json ${carried})${pluginsReady(dir) ? '' : '; its plugins are not installed yet, so agents start there without skills until they are'}; ${mediumSaid}`;
}

/** w11567: the two homes of a light project's root, by the names their stage folders have (no slot or light folder has one with a `.`). */
const PROJECT_HOMES = [
  { child: MEDIUM_CLAUDE_CHILD, stage: 'home.medium', low: false },
  { child: 'claude', stage: 'home.shared', low: true },
];

/** What fillProjectHome is given: the home `abs` in the project's root, and the main root's Medium folder its plugins come from. */
export interface ProjectHomeWork {
  root: string;
  child: string;
  medium: string;
  now: number;
}

const projectHomeCurrent = (home: string, medium: string): boolean => {
  // sync-ok: on the check thread (projectHomesDue) or in the slot home child (fillProjectHome)
  const read = (p: string) => fs.readFileSync(p, 'utf8');
  const want = pluginVersions(medium, read);
  const have = pluginVersions(home, read);
  return !!want && !!have && pluginsReady(home) && [...want].every(([k, v]) => have.get(k) === v);
};

/** The homes of the light project's root `root` that lack a plugin of `medium`, or have it at another version; none while `medium` has no plugins. */
export function projectHomesDue(root: string, medium: string): string[] {
  if (!pluginsReady(medium)) return [];
  // sync-ok: on the check thread (startCheck)
  return PROJECT_HOMES.map((h) => h.child).filter((c) => fs.existsSync(path.join(root, c)) && !projectHomeCurrent(path.join(root, c), medium));
}

/**
 * w11567: a light project's root never had plugins of its own: the tools publish runs for the computer's main root alone, so its
 * workers fell back to the person's ~/.claude, where no fence lets them write, and their conversations were lost at the first
 * stop. Its homes are filled from the main root's Medium folder, which no worker can write, the way a slot home is
 * (seedSlotPlugins), whenever that folder's versions differ. In a child process each, never on the daemon's loop. Answers what it did.
 */
export async function fillProjectHomes(root: string, parentRoot: string, c: { timeoutMs?: number; signal?: AbortSignal; now?: number } = {}): Promise<string[]> {
  const medium = mediumClaudeDir(parentRoot);
  if (path.resolve(root) === path.resolve(parentRoot)) return [];
  const did: string[] = [];
  for (const child of await startCheck('sweep', 'projectHomesDue', root, medium)) {
    const work: ProjectHomeWork = { root, child, medium, now: c.now ?? Date.now() };
    const stage = PROJECT_HOMES.find((h) => h.child === child)!.stage;
    try {
      did.push(...(await childAsync({ project: work }, path.join(root, child), (pid) => releaseSeedLock(workerClaudeDir(root), stage, pid), c)).map((l) => `${child}: ${l}`));
    } catch (e) {
      did.push(`${child}: plugins not filled (${(e as Error).message})`);
    }
  }
  return did;
}

/** fillProjectHomes' write, run with the home as this process's working folder (slotHomeChild.ts): refused when `.` is not that folder. */
export function fillProjectHome(o: ProjectHomeWork): string[] {
  const home = PROJECT_HOMES.find((h) => h.child === o.child);
  const base = realOf(o.root);
  const abs = path.join(o.root, o.child);
  if (!home || !base || realOf('.') !== keyOf(path.join(base, o.child))) throw new Error(`${abs} is not a folder of its own (a link?): left as it is`);
  if (projectHomeCurrent(abs, o.medium)) return [];
  return [seedPlugins({ dir: '.', workerDir: workerClaudeDir(o.root), medium: o.medium, now: o.now, abs, slot: home.stage, low: home.low, fill: 'tried again in a few minutes' })];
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

/**
 * Whether the run carries its own credential (a Claude vault token, or an Antigravity sign-in — agyQuery.ts AGY_BUNDLE_ENV,
 * w9576); without one it runs on the machine's stored claude.ai login in the legacy ~/.claude folder.
 */
export const hasOwnCredential = (env: Env) => !!(env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.FF_AGY_BUNDLE);

/**
 * The folder one agent launch uses (part 2): the worker folder, with its plugins in or not (w11567: before, a sandbox's agent
 * went to the legacy folder until they were, where a worker fence refuses its transcript, and its conversation was lost at the
 * next stop); the legacy one for a run on the stored login (its login is there). `env`: the environment the launch starts from; `runEnv`: what the
 * run adds on top (its vault token). `medium` (w5543): a launch that runs at Medium, outside every worker fence (not a
 * sandbox's): the Medium agents' folder once its plugins are in, else the legacy one, never the workers' folder. `slot`
 * (w5616): the sandbox a sandbox agent runs in; with the slot homes on (SLOT_HOME_VAR), its slot's own home once that is
 * ready (slotHomeReady), else the workers' folder as before.
 */
export function agentClaudeEnv<E extends Env>(env: E, runEnv: Env = {}, ready: (dir: string | undefined) => boolean = pluginsReady, medium = false, slot?: string): E {
  if (!env[LEGACY_VAR] || !env.CLAUDE_CONFIG_DIR || env.CLAUDE_CONFIG_DIR !== env[WORKER_VAR]) return env;
  const own = hasOwnCredential({ ...env, ...runEnv });
  if (medium) return own && ready(env[MEDIUM_VAR]) ? { ...env, CLAUDE_CONFIG_DIR: env[MEDIUM_VAR] } : legacyEnv(env);
  if (!own) return legacyEnv(env);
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
  // w8332 review: anything at the marker's name counts, a link or a junction too (existsSync follows one, and a dangling
  // one read as missing: the carry was tried again at every start and failed on its marker)
  if (presentAt(marker) || isLink(marker)) return 'carried before';
  const from = path.join(legacy, 'settings.json');
  const to = path.join(dir, 'settings.json');
  let src: Record<string, unknown>;
  try {
    src = JSON.parse(fs.readFileSync(from, 'utf8').replace(/^﻿/, '')) as Record<string, unknown>;
  } catch {
    // none, or not JSON: nothing to carry; the marker still goes, so a later one of the person's is not taken
    try {
      createOnly(marker, `${new Date().toISOString()} no legacy settings.json\n`); // w8332: never through a planted link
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
    createOnly(marker, `${new Date().toISOString()} carried from ${from}: ${keys.join(', ') || 'nothing new'}\n`);
  } catch (e) {
    return `not carried (${(e as Error).message})`;
  }
  return keys.length ? `carried (${keys.join(', ')})` : 'had nothing new';
}

/** Claude Code's project folder name for a working directory. */
export const projectSlug = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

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

/**
 * w11567: a conversation that ran on the legacy folder and resumes in another home: its transcript, and the folder of the same
 * name beside it (its subagents), copied from `legacy` (the agent host's FF_CLAUDE_LEGACY_DIR) into `env`'s home, since Claude
 * Code reads only its own. The original stays. Undefined when there is nothing to bring; throws when the copy fails.
 */
export async function bringTranscript(legacy: string | undefined, env: Env, cwd: string, sessionId: string): Promise<string | undefined> {
  const home = env.CLAUDE_CONFIG_DIR;
  if (!legacy || !home || path.resolve(legacy) === path.resolve(home) || !/^[A-Za-z0-9_-]{8,80}$/.test(sessionId)) return undefined;
  const from = findTranscript(path.join(legacy, 'projects'), projectSlug(cwd), sessionId);
  if (!from || (await fs.promises.stat(from)).size === 0) return undefined;
  const have = findTranscript(path.join(home, 'projects'), projectSlug(cwd), sessionId);
  if (have && (await fs.promises.stat(have)).size > 0) return undefined;
  const dir = path.join(home, 'projects', path.basename(path.dirname(from)));
  const to = path.join(dir, `${sessionId}.jsonl`);
  // A worker writes in `projects`: a link it put there must not lead this copy out of its home (w8360). A slot home's own
  // `projects` is a link, to the shared one beside ff-slots.
  const projects = path.join(home, 'projects');
  await fs.promises.mkdir(projects, { recursive: true });
  const real = await fs.promises.realpath(projects);
  const base = path.basename(path.dirname(home)) === SLOT_HOMES_CHILD ? path.dirname(path.dirname(home)) : home;
  if (keyOf(real) !== keyOf(path.join(await fs.promises.realpath(base), 'projects'))) throw new Error(`${projects} leads out of its home`);
  await fs.promises.mkdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'EEXIST') throw e;
  });
  if (keyOf(await fs.promises.realpath(dir)) !== keyOf(path.join(real, path.basename(dir)))) throw new Error(`${dir} is a link`);
  const side = from.slice(0, -'.jsonl'.length);
  const beside = path.join(dir, sessionId);
  if (!(await fs.promises.lstat(beside).catch(() => undefined))) await fs.promises.cp(side, beside, { recursive: true }).catch(() => undefined);
  const tmp = `${to}.bringing-${randomBytes(12).toString('hex')}`;
  try {
    await fs.promises.copyFile(from, tmp, fs.constants.COPYFILE_EXCL);
    await fs.promises.rename(tmp, to);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
  return to;
}

/** The legacy folder's projects and the Medium agents' ones, when the daemon moved its agents (the transcript scrubber looks there too). */
export const legacyProjectsDirs = (env: Env): string[] =>
  env[LEGACY_VAR] && env.CLAUDE_CONFIG_DIR === env[WORKER_VAR] ? [env[LEGACY_VAR], env[MEDIUM_VAR]].filter((x): x is string => !!x).map((d) => path.join(d, 'projects')).filter((d) => fs.existsSync(d)) : [];
