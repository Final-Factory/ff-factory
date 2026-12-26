/**
 * What a project's child daemon holds its runs to, whatever its cell sends (w11548; docs/multi-project.md 3.2).
 *
 * A child daemon (childDaemons.ts) does what its project's portal, the cell, asks. A cell may be a remote one, running
 * code nobody here chose, so nothing it sends may take a run out of the child's root:
 * - A **light** child (its own root) starts every run inside this computer's worker fence, or not at all. A run sent without
 *   a sandbox (a standing agent) gets a folder of its own under the child's sandbox root and is fenced as a sandbox run is.
 * - **Every** child, light or full, never lends the computer's own `gh` login: a run with no project token has none.
 *
 * A full-profile child (`sharedRoot`, Final Factory's) keeps the fence rules of its parent: it owns the computer's game
 * sandboxes in the parent's root, so "its own root" is the parent's, and its standing agents read the main clone there.
 *
 * Pure but for realpath, and every rule takes its platform, so the tests cover Windows, macOS and Linux on any of them.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { LaunchSpec } from '../server/launch.ts';
import type { ToDaemon } from '../server/machineProtocol.ts';
import type { SandboxPoolSettings } from '../shared/types.ts';
import { NO_PROJECT_GITHUB } from '../shared/ghLogin.ts';
import { inside } from './childDaemons.ts';
import { isLightId } from './lightFolders.ts';
import { hasOwnGithub } from './ownerSecrets.ts';

interface ChildCfg {
  parentAdmission?: string;
  sharedRoot?: boolean;
}

/** Any project's child daemon, light or full. */
export const isChild = (cfg: ChildCfg): boolean => !!cfg.parentAdmission;
/** A child with a root of its own: the fence is not a choice there. */
export const isLightChild = (cfg: ChildCfg): boolean => isChild(cfg) && !cfg.sharedRoot;

/** The config with this OS's fence key on: a light child's, whatever its daemon.json (its parent's copy) says. */
export function childFenceOn<T extends { workerFence?: string; writeLock?: boolean; workerIntegrity?: string }>(cfg: T, platform: NodeJS.Platform): T {
  if (platform === 'darwin') return { ...cfg, workerFence: 'seatbelt' };
  if (platform === 'linux') return { ...cfg, writeLock: true };
  if (platform === 'win32') return { ...cfg, workerIntegrity: 'low' };
  return cfg;
}

const at = (platform: NodeJS.Platform) => (platform === 'win32' ? path.win32 : path.posix);

/** `p` with its links resolved: of its nearest folder that exists, then the rest. Undefined when that cannot be read. */
export function realPlace(p: string, platform: NodeJS.Platform, real: (p: string) => string = fs.realpathSync.native): string | undefined {
  const x = at(platform);
  let head = x.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return x.join(real(head), ...rest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      // A link to a place that is not there: making the folder would follow it.
      try {
        if (fs.lstatSync(head).isSymbolicLink()) return undefined;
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
 * The pool settings a light child follows: the cell's numbers, but never a sandbox root outside the child's root (the fence
 * opens the sandbox root to every worker), and no game sandbox or editor.
 */
export function childPoolSettings(sent: SandboxPoolSettings | null | undefined, o: { root: string; sandboxRoot: string; platform: NodeJS.Platform; real?: (p: string) => string }): SandboxPoolSettings | null | undefined {
  if (!sent) return sent;
  const root = realPlace(o.root, o.platform, o.real);
  const asked = typeof sent.root === 'string' && at(o.platform).isAbsolute(sent.root) ? realPlace(sent.root, o.platform, o.real) : undefined;
  const ok = root && asked && inside(asked, root, o.platform) && !inside(root, asked, o.platform);
  const { librarySeed: _seed, ...rest } = sent;
  return { ...rest, root: ok ? sent.root : o.sandboxRoot, maxSandboxes: 0, maxUnity: 0 };
}

const OWN_RUN = /^own-[a-z0-9][a-z0-9-]{0,34}$/;
const SANDBOX_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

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

/** What only this daemon may put in a launch: the fence itself, and the programs it starts. */
const DAEMON_ONLY = ['fence', 'writeLock', 'writeLockTranscripts', 'writeLockSlotClaude', 'ownTemp', 'transcriptLabels', 'claudeExecutable', 'stdioMcp'] as const;

export interface ChildSpec {
  spec: LaunchSpec;
  /** The folder the cell named, when the run was moved into one of the child's: its notes are carried over once. */
  movedFrom?: string;
}

/**
 * A run a light child's cell sent, as this daemon runs it: in a sandbox, in a folder inside the child's sandbox root, with
 * nothing in it that only the daemon decides. `refuse` names why one cannot be.
 */
export function fencedChildSpec(
  sent: LaunchSpec,
  o: { session: string; project?: string; root: string; sandboxRoot: string; platform: NodeJS.Platform; real?: (p: string) => string },
): ChildSpec | { refuse: string } {
  const who = `${o.project ?? 'this project'}'s daemon on this computer runs agents only inside its own folder, ${o.root}`;
  const x = at(o.platform);
  if (!SESSION_ID.test(o.session)) return { refuse: `${who}: the session id is not one it can keep files under (w11548)` };
  const spec: LaunchSpec = { ...sent };
  for (const k of DAEMON_ONLY) delete spec[k];
  if (sent.env) spec.env = Object.fromEntries(Object.entries(sent.env).filter(([k]) => !LOADER_ENV.test(k)));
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

  const root = realPlace(o.root, o.platform, o.real);
  const pool = realPlace(o.sandboxRoot, o.platform, o.real);
  const cwd = typeof spec.cwd === 'string' && x.isAbsolute(spec.cwd) ? realPlace(spec.cwd, o.platform, o.real) : undefined;
  if (!root || !pool || !inside(pool, root, o.platform)) return { refuse: `${who}: its sandbox folder ${o.sandboxRoot} is not inside it, so the run cannot be fenced (w11548)` };
  if (!cwd || !inside(cwd, pool, o.platform) || inside(pool, cwd, o.platform)) return { refuse: `${who}: ${spec.cwd} is not a folder in it, so the run cannot be fenced and was not started (w11548)` };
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

/**
 * Messages a light child never acts on: each starts a program outside the fence (a game player or a test build a worker could
 * have written, an editor, Steam, a Claude in a folder workers write) or works on a game sandbox, and a light child has none.
 * The answer each sender waits for, or undefined for any other message.
 */
export function lightChildRefusal(msg: ToDaemon): { refuse: string; reply?: Record<string, unknown> } | undefined {
  const why = "this is a project's daemon with light agent folders only: it runs no game, editor, Steam or test build (w11548)";
  const no = (reply?: Record<string, unknown>) => ({ refuse: why, ...(reply ? { reply } : {}) });
  switch (msg.type) {
    case 'timed_run':
      return no(msg.order?.id ? { type: 'timed_run_done', id: msg.order.id, ok: false, error: why, summary: '', legs: [] } : undefined);
    case 'timed_run_upload':
      return no();
    case 'steam_start':
      return no({ type: 'steam_start_result', id: msg.id, ok: false, state: 'refused', text: why });
    case 'steam_upload':
      return no({ type: 'steam_upload_state', id: msg.id, state: 'failed', error: why });
    case 'claude_smoke':
      return no({ type: 'claude_smoke_result', id: msg.id, ok: false, error: why });
    case 'unity':
      return no({ type: 'unity_result', id: msg.id, ok: false, text: why });
    case 'switch':
      return no({ type: 'switch_result', id: msg.id, ok: false, error: why });
    case 'save_work':
      return no({ type: 'save_result', id: msg.id, ok: false, error: why });
    case 'lab_fixture':
      return no({ type: 'lab_fixture_result', id: msg.id, ok: false, error: why });
    case 'lab_fixture_upload':
      return no({ type: 'lab_fixture_sent', id: msg.id, error: why });
    case 'ffu_runner_adopt':
      return no({ type: 'ffu_runner_adopt_result', id: msg.id, ok: false, state: 'refused', text: why });
    case 'sandbox':
      return isLightId(msg.sandbox) ? undefined : no({ type: 'sandbox_result', id: msg.id, ok: false, text: why });
    case 'remove':
      // Its temp folder is deleted by its id.
      return SESSION_ID.test(msg.sessionId) ? undefined : { refuse: 'the session id is not one it can keep files under (w11548)' };
    default:
      return undefined;
  }
}
