/**
 * What a project's child daemon holds its runs to, whatever its cell sends (w11548; docs/multi-project.md 3.2).
 *
 * A child daemon (childDaemons.ts) does what its project's portal, the cell, asks. A cell may be a remote one, running
 * code nobody here chose, so nothing it sends may take a run out of the child's root:
 * - A **light** child (its own root) starts every run inside this computer's worker fence, or not at all. A run sent without
 *   a sandbox (a standing agent) gets a folder of its own under the child's sandbox root and is fenced as a sandbox run is.
 * - **Every** child, light or full, never lends the computer's own `gh` login: a run with no project token has none.
 *
 * Each rule only logs until this computer's daemon.json turns it on, for every project or for one (childRulesFor below).
 *
 * A full-profile child (`sharedRoot`, Final Factory's) keeps the fence rules of its parent: it owns the computer's game
 * sandboxes in the parent's root, so "its own root" is the parent's, and its standing agents read the main clone there.
 *
 * Pure but for realpath and lstat, and every rule takes its platform, so the tests cover Windows, macOS and Linux on any of them.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { githubCredentialEnv, type LaunchSpec } from '../server/launch.ts';
import type { ToDaemon } from '../server/machineProtocol.ts';
import { REFUSING_SSH_COMMAND } from '../server/workerSsh.ts';
import type { SandboxPoolSettings } from '../shared/types.ts';
import { NO_GITHUB_TOKEN, NO_PROJECT_GITHUB } from '../shared/ghLogin.ts';
import { inside } from './childDaemons.ts';
import { isLightId } from './lightFolders.ts';
import { hasOwnGithub } from './ownerSecrets.ts';

interface ChildCfg {
  parentAdmission?: string;
  sharedRoot?: boolean;
  fullProfile?: boolean;
}
interface ChildRuleCfg {
  childFenceMode?: unknown;
  childGithubMode?: unknown;
}

/** Any project's child daemon, light or full. */
export const isChild = (cfg: ChildCfg): boolean => !!cfg.parentAdmission;
/**
 * How far this computer holds its projects to the two rules (its own daemon.json `childFenceMode` and `childGithubMode`, copied
 * into each child's; nothing a cell sends reaches either): "on" does what this file says, "warn" (unset, or a value it does not
 * know) changes nothing for a run and logs what "on" would have done, "off" changes nothing and logs nothing (w11556). Unset is
 * "warn" until the live projects are ready.
 */
export type ChildRuleMode = 'off' | 'warn' | 'on';
export function childRuleMode(v: unknown): ChildRuleMode {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return s === 'on' || s === 'off' ? s : 'warn';
}
const RULE_KEYS = ['childFenceMode', 'childGithubMode'] as const;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/**
 * The two rules as one project's child gets them (w11556): the computer's own, but what its daemon.json `childRuleModes` names
 * for that project goes first, to hold one project back or to start with one. `odd` lists what is written there and not used.
 */
export function childRulesFor(cfg: ChildRuleCfg & { childRuleModes?: unknown }, project: string): { rules: ChildRuleCfg; own: string[]; odd: string[] } {
  const rules: ChildRuleCfg = {};
  for (const k of RULE_KEYS) if (cfg[k] !== undefined) rules[k] = cfg[k];
  const all = cfg.childRuleModes;
  if (all === undefined) return { rules, own: [], odd: [] };
  if (!isObject(all)) return { rules, own: [], odd: ['childRuleModes is not an object of projects'] };
  const mine = Object.hasOwn(all, project) ? all[project] : undefined;
  if (mine === undefined) return { rules, own: [], odd: [] };
  if (!isObject(mine)) return { rules, own: [], odd: [`childRuleModes.${project} is not an object of rules`] };
  const own: string[] = [];
  const odd: string[] = [];
  for (const [k, v] of Object.entries(mine)) {
    const rule = RULE_KEYS.find((r) => r === k);
    if (k === 'childProgram') own.push(`childProgram ${childProgram(cfg, project)}`);
    else if (!rule) odd.push(`childRuleModes.${project}.${k} is no rule`);
    else {
      rules[rule] = v;
      own.push(`${rule} ${childRuleMode(v)}`);
    }
  }
  return { rules, own, odd };
}
/**
 * w11567: whose program runs a light project's daemon: a process of its own, or the main daemon's (insideProject.ts). The project's in
 * `childRuleModes` goes before the computer's `childProgram`. Anything but "main": its own.
 */
export function childProgram(cfg: { childProgram?: unknown; childRuleModes?: unknown }, project: string): 'own' | 'main' {
  const all = cfg.childRuleModes;
  const mine = isObject(all) && Object.hasOwn(all, project) ? all[project] : undefined;
  return ((isObject(mine) ? mine.childProgram : undefined) ?? cfg.childProgram) === 'main' ? 'main' : 'own';
}
/** A light child whose every run is fenced or refused. */
export const fencesAll = (cfg: ChildCfg & ChildRuleCfg): boolean => isLightChild(cfg) && childRuleMode(cfg.childFenceMode) === 'on';
/** A child, light or full, whose runs and own git never get the computer's GitHub login. */
export const lendsNoLogin = (cfg: ChildCfg & ChildRuleCfg): boolean => isChild(cfg) && childRuleMode(cfg.childGithubMode) === 'on';
/** The start-up line that says which rules hold; undefined in a daemon that is no child. */
export function childRulesLine(cfg: ChildCfg & ChildRuleCfg): string | undefined {
  if (!isChild(cfg)) return undefined;
  const say = (v: unknown) => `${childRuleMode(v)}${v === undefined ? ' (the default)' : childRuleMode(v) === 'warn' && v !== 'warn' ? ` (daemon.json says ${JSON.stringify(v)}, which is not "on", "warn" or "off")` : ''}`;
  return `project rules: every run fenced: ${isLightChild(cfg) ? say(cfg.childFenceMode) : 'not for a full-profile project'}; the computer's GitHub login never lent: ${say(cfg.childGithubMode)} (w11548)`;
}

/** A child with a root of its own (sibling `ff-<project>`): light or own-root full (w11880). */
export const isOwnRootChild = (cfg: ChildCfg): boolean => isChild(cfg) && !cfg.sharedRoot;
/** A light child (its own root, no game sandboxes or Unity editors): the fence is not a choice there. */
export const isLightChild = (cfg: ChildCfg): boolean => isChild(cfg) && !cfg.sharedRoot && !cfg.fullProfile;

/** The config with this OS's fence key on: a light child's, whatever its daemon.json (its parent's copy) says. */
export function childFenceOn<T extends { workerFence?: string; writeLock?: boolean; workerIntegrity?: string; pathFence?: unknown }>(sent: T, platform: NodeJS.Platform): T {
  const cfg = { ...sent, pathFence: 'on' };
  if (platform === 'darwin') return { ...cfg, workerFence: 'seatbelt' };
  if (platform === 'linux') return { ...cfg, writeLock: true };
  if (platform === 'win32') return { ...cfg, workerIntegrity: 'low' };
  return cfg;
}

const at = (platform: NodeJS.Platform) => (platform === 'win32' ? path.win32 : path.posix);

/** A realpath implementation (sync or async); defaults to `fs.promises.realpath` so disk stalls stay off the event loop (w11859). */
export type RealPath = (p: string) => string | Promise<string>;

/** `p` with its links resolved: of its nearest folder that exists, then the rest. Undefined when that cannot be read. */
export async function realPlace(p: string, platform: NodeJS.Platform, real: RealPath = (at) => fs.promises.realpath(at)): Promise<string | undefined> {
  const x = at(platform);
  let head = x.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return x.join(await real(head), ...rest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      // A link to a place that is not there: making the folder would follow it.
      try {
        if ((await fs.promises.lstat(head)).isSymbolicLink()) return undefined;
      } catch {
        /* nothing there */
      }
      const up = x.dirname(head);
      if (up === head) return undefined;
      rest.unshift(x.basename(head));
      head = up;
    }
  }
}

/**
 * Throws when a link stands anywhere between `root` and `p` (or `p` is not in it). The daemon itself runs outside the fence, so
 * it asks this right before it makes, fills or deletes a folder where a run could have planted one. A link swapped in after the
 * look is worth nothing: the work itself is done inside the fence (server/fencedFiles.ts, w11555).
 */
export async function assertNoLink(root: string, p: string, platform: NodeJS.Platform, real?: RealPath): Promise<void> {
  const x = at(platform);
  const [top, got] = await Promise.all([realPlace(root, platform, real), realPlace(p, platform, real)]);
  const rel = x.relative(x.resolve(root), x.resolve(p));
  const fold = (s: string) => (platform === 'darwin' ? s.normalize('NFC').toLowerCase() : s);
  if (!top || !got || !rel || rel.startsWith('..') || x.isAbsolute(rel) || x.relative(fold(x.join(top, rel)), fold(got)) !== '')
    throw new Error(`${p} is not a plain folder inside ${root}: a link leads out of its place, so it was left alone (w11548)`);
}

/**
 * The pool settings a light child follows: the cell's numbers, but always the child's own sandbox root (the fence opens the
 * sandbox root to every worker, so one naming the daemon's folder would open that), and no game sandbox or editor.
 */
export function childPoolSettings(sent: SandboxPoolSettings | null | undefined, o: { sandboxRoot: string }): SandboxPoolSettings | null | undefined {
  if (!sent) return sent;
  const { librarySeed: _seed, ...rest } = sent;
  return { ...rest, root: o.sandboxRoot, maxSandboxes: 0, maxUnity: 0 };
}

const OWN_RUN = /^own-[a-z0-9][a-z0-9-]{0,34}$/;
const SANDBOX_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The sandbox id a run sent without one gets: its standing agent's id, else its session's. */
export function ownRunId(spec: Pick<LaunchSpec, 'env' | 'guard'>, session: string): string {
  const name = String(spec.env?.FF_STANDING_AGENT ?? session).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 35).replace(/-+$/, '');
  return `own-${name || 'run'}`;
}

/** Where such a run works: beside the sandboxes, where the per-slot fence looks for a sandbox's own folder (slotFence.ts). */
export const ownRunFolder = (sandboxRoot: string, id: string, platform: NodeJS.Platform): string => at(platform).join(sandboxRoot, id);

/** Whether this is a run fencedChildSpec gave a folder: the pool lists none for it. */
export const isOwnRun = (spec: Pick<LaunchSpec, 'cwd' | 'sandbox'>, sandboxRoot: string | undefined, platform: NodeJS.Platform): boolean =>
  !!sandboxRoot && !!spec.sandbox && OWN_RUN.test(spec.sandbox) && at(platform).resolve(spec.cwd) === at(platform).resolve(ownRunFolder(sandboxRoot, spec.sandbox, platform));

/**
 * Variables that choose which program or library a process loads, or where its settings are. The fence is put on by a
 * launcher this daemon starts with the run's environment (python3 for Landlock, sandbox-exec on macOS), so one of these
 * from a cell would run its code before the fence is on. The daemon sets its own after this.
 */
const LOADER_ENV =
  /^(PATH|PATHEXT|COMSPEC|SHELL|ENV|BASH_ENV|BASH_FUNC_.*|ZDOTDIR|IFS|PS4|PROMPT_COMMAND|LD_.*|DYLD_.*|GLIBC_.*|GCONV_PATH|LOCPATH|PYTHON.*|NODE_(OPTIONS|PATH)|BUN_.*|PERL.*|RUBY.*|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES.*|SYSTEMROOT|SYSTEMDRIVE|WINDIR|PSMODULEPATH|COR_.*|CORECLR_.*|COMPLUS_.*|DOTNET_.*|XDG_.*|TMP|TEMP|TMPDIR|GIT_.*|SSH_.*|GH_CONFIG_DIR|GH_HOST|GH_PATH|CLAUDE_CONFIG_DIR|CLAUDE_ENV_FILE|CLAUDE_CODE_GIT_BASH_PATH|CLAUDE_CODE_SHELL.*|__COMPAT_LAYER)$/i;

/**
 * The FF_ variables a cell may set. Any other is dropped: some name a folder or a program this daemon itself uses for the run,
 * outside the fence (FF_AGY_HOME, FF_AGY_PATH, FF_PYTHON). The daemon sets its own after this.
 */
const CELL_FF_ENV =
  /^(FF_(MACHINE_ID|SANDBOX_ID|SANDBOX_PATH|SESSION_ID|STANDING_AGENT|MUTE|NO_STEAM|COMMIT_CHECK|RUST_BUILD_JOBS|AGY_BUNDLE|AGY_MODEL|GH_APP_NAMES|FACTORY_URL|FACTORY_NIGHTLY_KEY|NIGHTLY_FIRED_AT)|FFU_(MUTE|NO_STEAM))$/;
const cellMaySet = (k: string) => !LOADER_ENV.test(k) && (!/^FFU?_/i.test(k) || CELL_FF_ENV.test(k));

/** What only this daemon may put in a launch: the fence itself, and the programs it starts. */
const DAEMON_ONLY = ['fence', 'writeLock', 'writeLockTranscripts', 'writeLockSlotClaude', 'transcriptLabels', 'claudeExecutable', 'stdioMcp', 'childFenced', 'gitLaunch', 'rootFence'] as const;

export interface ChildSpec {
  spec: LaunchSpec;
  /** The folder the cell named, when the run was moved into one of the child's: its notes are carried over once. */
  movedFrom?: string;
}

const whose = (o: { project?: string; root: string }) => `${o.project ?? 'this project'}'s daemon on this computer runs agents only inside its own folder, ${o.root}`;

/** Why a run in `cwd` cannot be fenced: it is not a folder below the child's sandbox root, itself inside the child's root, with links followed. */
export async function fencedPlaceProblem(cwd: unknown, o: { project?: string; root: string; sandboxRoot: string; platform: NodeJS.Platform; real?: RealPath }): Promise<string | undefined> {
  const [root, pool, got] = await Promise.all([
    realPlace(o.root, o.platform, o.real),
    realPlace(o.sandboxRoot, o.platform, o.real),
    typeof cwd === 'string' && at(o.platform).isAbsolute(cwd) ? realPlace(cwd, o.platform, o.real) : Promise.resolve(undefined),
  ]);
  if (!root || !pool || !inside(pool, root, o.platform)) return `${whose(o)}: its sandbox folder ${o.sandboxRoot} is not inside it, so the run cannot be fenced (w11548)`;
  if (!got || !inside(got, pool, o.platform) || inside(pool, got, o.platform)) return `${whose(o)}: ${String(cwd)} is not a folder in it, so the run cannot be fenced and was not started (w11548)`;
  return undefined;
}

/**
 * A run a light child's cell sent, as this daemon runs it: in a sandbox, in a folder inside the child's sandbox root, with
 * nothing in it that only the daemon decides. `refuse` names why one cannot be.
 */
export async function fencedChildSpec(
  sent: LaunchSpec,
  o: { session: string; project?: string; root: string; sandboxRoot: string; platform: NodeJS.Platform; real?: RealPath },
): Promise<ChildSpec | { refuse: string }> {
  const who = whose(o);
  if (!SESSION_ID.test(o.session)) return { refuse: `${who}: the session id is not one it can keep files under (w11548)` };
  const spec: LaunchSpec = { ...sent };
  for (const k of DAEMON_ONLY) delete spec[k];
  if (sent.env) spec.env = Object.fromEntries(Object.entries(sent.env).filter(([k]) => cellMaySet(k)));
  // A seed file is written by this daemon, outside the fence: a plain name in the run's folder only.
  const seeds = Object.keys(sent.init?.files ?? {});
  const bad = seeds.find((n) => !/^[A-Za-z0-9_][A-Za-z0-9 ._-]*$/.test(n) || /[. ]$/.test(n));
  if (bad !== undefined) return { refuse: `${who}: it was asked to write ${JSON.stringify(bad)}, which is not a plain file name (w11548)` };

  let movedFrom: string | undefined;
  if (!spec.sandbox) {
    const id = ownRunId(sent, o.session);
    const cwd = ownRunFolder(o.sandboxRoot, id, o.platform);
    movedFrom = sent.cwd;
    spec.sandbox = id;
    spec.cwd = cwd;
    const swap = (s: string) => (sent.cwd ? s.split(sent.cwd).join(cwd) : s);
    spec.append = `${swap(sent.append ?? '')}\n\nThis computer runs this project's agents inside a write fence: your folder is \`${cwd}\`, and you can write only inside ${o.root}.`;
    if (spec.guard) spec.guard = { ...spec.guard, ownPath: cwd, ...(spec.guard.standing ? { standing: { ...spec.guard.standing, folder: cwd } } : {}) };
  } else if (!SANDBOX_ID.test(spec.sandbox)) return { refuse: `${who}: ${JSON.stringify(spec.sandbox)} is not a sandbox id (w11548)` };
  if (spec.guard) spec.guard = { ...spec.guard, workerRoot: o.root };

  const no = await fencedPlaceProblem(spec.cwd, o);
  if (no) return { refuse: no };
  return { spec, ...(movedFrom ? { movedFrom } : {}) };
}

/** Whether a launch, as the daemon is about to start it, carries this OS's fence: the last look, after every step that builds it. */
export function carriesFence(spec: Pick<LaunchSpec, 'sandbox' | 'fence' | 'writeLock'>, low: boolean, platform: NodeJS.Platform): boolean {
  if (!spec.sandbox) return false;
  if (platform === 'darwin') return !!spec.fence;
  if (platform === 'linux') return !!spec.writeLock?.length;
  if (platform === 'win32') return low;
  return false;
}

/** The launch with a line telling the agent it has no GitHub login, when its project gave it no token (every child). */
export function withGithubNote(spec: LaunchSpec): LaunchSpec {
  if (hasOwnGithub(spec.env) || spec.append?.includes(NO_PROJECT_GITHUB)) return spec;
  return { ...spec, append: `${spec.append ?? ''}\n\nGitHub: ${NO_PROJECT_GITHUB}. gh and git push to GitHub do not work here until a GitHub token is added to this project's vault (GH_TOKEN holds a placeholder, not a token): say so in your report, and do not look for another login.` };
}

/** A project that sends its token as GITHUB_TOKEN only: the same token as GH_TOKEN, the name everything here reads. */
export function withGhToken(spec: LaunchSpec): LaunchSpec {
  const t = spec.env?.GITHUB_TOKEN;
  return t && !hasOwnGithub(spec.env) ? { ...spec, env: { ...spec.env, GH_TOKEN: t } } : spec;
}

/**
 * The environment every git and gh of a child daemon itself starts with (it checks worker folders' remotes, which a worker
 * names): never the computer's login. Its credential helpers are cleared for every host, gh looks in an empty folder of the
 * root's, and GH_TOKEN is a word that is none, so gh asks no keyring, until a run brings the project's own token.
 */
export function childOwnEnv(env: Record<string, string | undefined>, ghDir: string): Record<string, string> {
  const n = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  const cleared = { ...env, [`GIT_CONFIG_KEY_${n}`]: 'credential.helper', [`GIT_CONFIG_VALUE_${n}`]: '', GIT_CONFIG_COUNT: String(n + 1) };
  return {
    [`GIT_CONFIG_KEY_${n}`]: 'credential.helper',
    [`GIT_CONFIG_VALUE_${n}`]: '',
    ...githubCredentialEnv(cleared),
    GH_TOKEN: NO_GITHUB_TOKEN,
    GH_CONFIG_DIR: ghDir,
    GIT_TERMINAL_PROMPT: '0',
  };
}

/** The user's git settings a child daemon's own git keeps. Any other may hold a login, or a program that gives one. */
const GIT_KEPT = /^(core\.(longpaths|autocrlf|eol|symlinks|filemode|precomposeunicode)|safe\.directory|user\.(name|email)|init\.defaultbranch|filter\.lfs\.(clean|smudge|process|required)|https?\.(sslcainfo|sslcapath|sslbackend|schannelusesslcainfo|schannelcheckrevoke|version))$/;

/**
 * A home folder for the git a child daemon starts itself, and the variables that make git use it (safeGit's setOwnGitEnv): no
 * .netrc, no header or URL with a token in it, no askpass program and no ssh key of the computer's user. `settings` is their
 * global git config (`git config --global --includes -z --list`); what GIT_KEPT names is copied. The runs keep the user's home.
 */
export function childGitHome(dir: string, settings: string): Record<string, string> {
  fs.mkdirSync(dir, { recursive: true });
  const quote = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
  const lines = ["# Written by FF Factory at each start (w11548): the user's git settings that hold no login."];
  for (const row of settings.split('\0')) {
    const nl = row.indexOf('\n');
    const key = nl < 0 ? row : row.slice(0, nl);
    if (!GIT_KEPT.test(key) && !(key === 'http.proxy' && !row.includes('@'))) continue;
    // Its home is another folder here, so a path under theirs is written out.
    const value = nl < 0 ? '' : row.slice(nl + 1).replace(/^~(?=\/)/, () => os.homedir());
    const [section, ...rest] = key.split('.');
    const name = rest.pop()!;
    lines.push(rest.length ? `[${section} "${rest.join('.')}"]` : `[${section}]`, nl < 0 ? `\t${name}` : `\t${name} = ${quote(value)}`);
  }
  const file = path.join(dir, '.gitconfig');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return { HOME: dir, XDG_CONFIG_HOME: dir, GIT_CONFIG_GLOBAL: file, GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: REFUSING_SSH_COMMAND, GIT_SSH_VARIANT: 'ssh' };
}

/**
 * Which messages a light child acts on. The refused ones start a program outside the fence (a game player or a test build a
 * worker could have written, an editor, Steam, a Claude in a folder workers write), work on a game sandbox, or change the
 * computer's own state, and a light child has none of these. Every type is listed: a new one does not compile until it is.
 */
const LIGHT_CHILD_DOES: Record<ToDaemon['type'], boolean> = {
  activity_config: true,
  agents_hold: true,
  bench_priorities: true,
  cell_secret: true,
  ci_memory: true,
  cleanup_config: true,
  cleanup_context: true,
  cleanup_now: true,
  cleanup_room: true,
  ffu_slots_clear: true,
  compact: true,
  daemon_control: true,
  decide: true,
  disk_usage_now: true,
  computer_files_now: true,
  ffu_slot_count: true,
  fs: true,
  gh_app_tokens: true,
  own_github: true,
  interrupt: true,
  machine_config_portal: true,
  mode: true,
  project_assign: true,
  project_sync: true,
  project_unassign: true,
  relocate: true,
  remove: true,
  resumable: true,
  rpc_result: true,
  sandbox: true,
  self_update: true,
  send: true,
  status_now: true,
  stop: true,
  test_history_ack: true,
  timed_run_cancel: true,
  transcribe: true,
  usage_config: true,
  usage_now: true,
  voice_warm: true,
  marked: true,
  welcome: true,
  bench_revoke: false,
  ci_runner_plan: false,
  claude_smoke: false,
  ffu_runner_adopt: false,
  lab_fixture: false,
  lab_fixture_upload: false,
  live: false,
  move_rescue: false,
  outside_watch: false,
  portal_ssh: false,
  remove_gone_now: false,
  runner_hold: false,
  save_work: false,
  steam_start: false,
  steam_upload: false,
  switch: false,
  timed_run: false,
  timed_run_upload: false,
  unity: false,
};

/** The answer the sender of `msg` waits for when it is refused for `why`; undefined when it waits for none (w11548, w11566). */
export function refusalReply(msg: ToDaemon, why: string): Record<string, unknown> | undefined {
  switch (msg.type) {
    case 'send':
      return msg.info?.id ? { type: 'failed', sessionId: msg.info.id, error: why } : undefined;
    case 'fs':
      return { type: 'fs_result', id: msg.id, ok: false, error: why };
    case 'timed_run':
      return msg.order?.id ? { type: 'timed_run_done', id: msg.order.id, ok: false, error: why, summary: '', legs: [] } : undefined;
    case 'steam_start':
      return { type: 'steam_start_result', id: msg.id, ok: false, state: 'refused', text: why };
    case 'steam_upload':
      return { type: 'steam_upload_state', id: msg.id, state: 'failed', error: why };
    case 'computer_files_now':
      return { type: 'computer_files_result', id: msg.id, ok: false, error: why };
    case 'claude_smoke':
      return { type: 'claude_smoke_result', id: msg.id, ok: false, error: why };
    case 'unity':
      return { type: 'unity_result', id: msg.id, ok: false, text: why };
    case 'switch':
      return { type: 'switch_result', id: msg.id, ok: false, error: why };
    case 'save_work':
      return { type: 'save_result', id: msg.id, ok: false, error: why };
    case 'lab_fixture':
      return { type: 'lab_fixture_result', id: msg.id, ok: false, error: why };
    case 'lab_fixture_upload':
      return { type: 'lab_fixture_sent', id: msg.id, error: why };
    case 'ffu_runner_adopt':
      return { type: 'ffu_runner_adopt_result', id: msg.id, ok: false, state: 'refused', text: why };
    case 'sandbox':
      return { type: 'sandbox_result', id: msg.id, ok: false, text: why };
    case 'live':
      return { type: 'live_result', id: msg.id, ok: false, text: why };
    case 'move_rescue':
      return { type: 'move_rescue_result', id: msg.id, ok: false, error: why };
    case 'remove_gone_now':
      return { type: 'remove_gone_result', id: msg.id, ok: false, output: '', error: why };
    case 'interrupt':
      return msg.id ? { type: 'interrupt_result', id: msg.id, delivered: false, stopped: false, text: why } : undefined;
    case 'cleanup_now':
      return msg.id ? { type: 'cleanup_result', id: msg.id, ok: false, error: why } : undefined;
    case 'ffu_slots_clear':
      return { type: 'ffu_slots_cleared', id: msg.id, ok: false, error: why };
    case 'disk_usage_now':
      return { type: 'disk_usage_result', id: msg.id, ok: false, error: why };
    case 'relocate':
      return { type: 'relocate_result', id: msg.id, ok: false, error: why };
    case 'self_update':
      return { type: 'self_update_ack', id: msg.id, ok: false, error: why };
    case 'daemon_control':
      return { type: 'daemon_control_result', id: msg.id, ok: false, error: why };
    case 'project_assign':
      return { type: 'project_rollout', project: msg.project, ok: false, why };
    case 'cell_secret':
      return { type: 'cell_secret_saved', project: msg.project, ok: false, why };
    default:
      return undefined;
  }
}

/** Why a light child does not act on `msg`, and the answer its sender waits for; undefined when it does. */
export function lightChildRefusal(msg: ToDaemon): { refuse: string; reply?: Record<string, unknown> } | undefined {
  const why = "this is a project's daemon with light agent folders only: it runs no game, editor, Steam or test build (w11548)";
  // Its temp folder is deleted by its id.
  if (msg.type === 'remove') return SESSION_ID.test(msg.sessionId) ? undefined : { refuse: 'the session id is not one it can keep files under (w11548)' };
  if (msg.type === 'sandbox' ? isLightId(msg.sandbox) : LIGHT_CHILD_DOES[msg.type] === true) return undefined;
  const reply = refusalReply(msg, why);
  return { refuse: why, ...(reply ? { reply } : {}) };
}
