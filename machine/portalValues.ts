import fs from 'node:fs';
import path from 'node:path';
import { ATTACHMENT_ID } from '../shared/attachments.ts';
import type { SandboxPoolSettings } from '../shared/types.ts';
import type { ToDaemon } from '../server/machineProtocol.ts';
import { inside } from './childDaemons.ts';
import { realPlace, type RealPath } from './childRuns.ts';
import { samePath } from './sandboxes.ts';

// w11566: what a portal sends is JSON from another computer, and some of it names a folder, a file or a git ref here: a worker's
// id is the name of its host folder, which is emptied before each start. So every such value is looked at where it arrives
// (portalValueProblem, the first thing Daemon.onMessage does), in every daemon, whatever childFenceMode says, and a run's folders
// once more with their links followed, right before they are used (runPlaceProblem). A bad value is refused, never repaired: a
// repaired id is another worker's.

const at = (platform: NodeJS.Platform) => (platform === 'win32' ? path.win32 : path.posix);

/** A value for a log line or an answer: quoted, so it cannot break the line, and short. */
export const shown = (v: unknown): string => (typeof v === 'string' ? JSON.stringify(v.slice(0, 80)) : v === undefined ? 'nothing' : `a ${v === null ? 'null' : typeof v}`);

/** Names Windows gives to devices, whatever the folder: refused on every OS, so one rule is tested everywhere. */
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
/** A worker's id: 8 hex digits today (crypto.randomUUID), and what the tests name theirs. Lower case, or two would share a folder on Windows and macOS. */
const SESSION = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** A sandbox or light folder (server/sandboxes.ts SLUG). */
const SANDBOX = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** An id the portal makes for one job: tr_<hex>, steam-<base 36>-<base 36>, w11566. */
const JOB = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const SHA256 = /^[0-9a-f]{64}$/i;

type Said = string | undefined;

const plain = (what: string, re: RegExp) => (v: unknown): Said => (typeof v === 'string' && re.test(v) && !DEVICE.test(v) ? undefined : `${shown(v)} is not ${what}`);
const sessionId = plain("a worker's id", SESSION);
const sandboxId = plain('a sandbox name', SANDBOX);
const jobId = plain('a job id', JOB);
const sha256 = plain('a SHA-256', SHA256);
/** For a field a message may leave out, or send empty. */
const ifSet = (check: (v: unknown) => Said) => (v: unknown): Said => (v === undefined || v === null || v === '' ? undefined : check(v));

const CONTROL = /[\u0000-\u001f\u007f]/;

/** One file's name, with no folder in it: a person's own words, so spaces, brackets and any script are fine. */
function fileName(v: unknown): Said {
  return typeof v !== 'string' || !v || v.length > 255 || CONTROL.test(v) || /[\\/:]/.test(v) || /^\.+$/.test(v) ? `${shown(v)} is not a plain file name` : undefined;
}

/** A git ref or start point handed to git as an argument: never one git reads as an option. */
function gitRef(v: unknown): Said {
  return typeof v !== 'string' || !v || v.startsWith('-') || CONTROL.test(v) || /\s/.test(v) ? `${shown(v)} is not a git branch or commit` : undefined;
}

/**
 * A folder written out in full, for `platforms` (this computer's; a setting shared by every computer names any OS's): from a
 * drive's letter or the root, with no `..`, no other computer (\\server\share), no device path (\\?\) and no `name:stream`.
 */
export function folderProblem(v: unknown, platforms: readonly NodeJS.Platform[]): Said {
  const bad = `${shown(v)} is not a folder's full path on this computer`;
  if (typeof v !== 'string' || !v || CONTROL.test(v)) return bad;
  const ok = platforms.some((p) => {
    // In a list for every OS a backslash would be one of Windows' separators there.
    if (p !== 'win32') return v.startsWith('/') && !v.startsWith('//') && !v.split('/').includes('..') && !(platforms.includes('win32') && v.includes('\\'));
    if (!/^[A-Za-z]:[\\/]/.test(v) || v.slice(2).includes(':')) return false;
    // Windows drops dots and spaces at a name's end: `.. ` is `..`, and `x.` is x.
    return !v.slice(3).split(/[\\/]/).some((n) => n !== '.' && /[. ]$/.test(n));
  });
  return ok ? undefined : bad;
}

/** The variables of a run that move where this daemon itself keeps and deletes its files: no portal sends them. */
const DAEMON_ENV = /^(CLAUDE_CONFIG_DIR|FF_AGY_HOME)$/i;

/** The message of type `T`; not Extract, which misses one listed as `'stop' | 'remove'`. */
type Msg<T extends ToDaemon['type'], M = ToDaemon> = M extends { type: string } ? (T extends M['type'] ? M : never) : never;
/** Null: nothing in it becomes a path, a git argument or a process match (or the code that uses it checks it: docs/multi-project.md 3.2). */
type Look<T extends ToDaemon['type']> = null | ((m: Msg<T>, platform: NodeJS.Platform) => Said);

const first = (...said: Said[]): Said => said.find((s) => s !== undefined);
const each = <T>(v: readonly T[] | undefined, look: (x: T) => Said): Said => first(...(v ?? []).map(look));

/** Every message's own names. Every type is listed: a new one does not compile until someone has looked at what it names. */
const LOOKS: { [T in ToDaemon['type']]: Look<T> } = {
  send: (m, platform) =>
    first(
      sessionId(m.info?.id),
      ifSet(sandboxId)(m.spec?.sandbox),
      folderProblem(m.spec?.cwd, [platform]),
      each(m.attachments, (a) => first(typeof a?.id === 'string' && ATTACHMENT_ID.test(a.id) ? undefined : `${shown(a?.id)} is not an attachment's id`, fileName(a?.name))),
      each(Object.keys(m.spec.init?.files ?? {}), (n) => (/^[A-Za-z0-9_][A-Za-z0-9 ._-]*$/.test(n) && !/[. ]$/.test(n) && !DEVICE.test(n.split('.')[0]) ? undefined : `${shown(n)} is not a plain file name`)),
      ifSet(fileName)(m.info.sdkSessionId),
      each(Object.keys(m.spec.env ?? {}), (k) => (DAEMON_ENV.test(k) ? `it sets ${k.toUpperCase()}, which only this computer's daemon sets` : undefined)),
    ),
  remove: (m) => sessionId(m.sessionId),
  fs: (m) => ifSet(sessionId)((m as { sessionId?: unknown }).sessionId),
  sandbox: (m, platform) => {
    const named = sandboxId(m.sandbox);
    if (named) return named;
    if (m.op === 'rename') return sandboxId(m.to);
    if (m.op === 'delete') return ifSet(sessionId)(m.looseFor);
    if (m.op === 'adopt') return first(folderProblem(m.path, [platform]), gitRef(m.branch), gitRef(m.base), ifSet((v) => folderProblem(v, [platform]))(m.logPath));
    return undefined;
  },
  switch: (m) => first(ifSet(sandboxId)(m.sandbox), gitRef(m.branch), ifSet(gitRef)(m.createFrom)),
  save_work: (m) => first(sandboxId(m.sandbox), gitRef(m.branch)),
  move_rescue: (m) => first(sessionId(m.session), jobId(m.request), ifSet(sandboxId)(m.sandbox), ifSet(gitRef)(m.branch)),
  steam_upload: (m) => first(jobId(m.id), ifSet(sessionId)(m.session), ifSet(sandboxId)(m.sandbox)),
  timed_run: (m) =>
    first(
      jobId(m.order?.id),
      sha256(m.order.save?.sha256),
      each(m.order.variants, (v) => each(v?.pieces, (p) => sha256(p?.sha256))),
    ),
  unity: (m) => ifSet(sandboxId)(m.sandbox),
  live: (m) => ifSet(sandboxId)(m.sandbox),
  lab_fixture: (m) => ifSet(sha256)(m.sha256),
  lab_fixture_upload: (m) => sha256(m.sha256),
  // Its folders are looked at one by one (withoutBadRoots): the clean-up's other settings never wait on a mistyped one.
  cleanup_config: null,
  // Its lists of ids are only compared with the names of folders found here. Its pool is looked at apart (poolRootProblem):
  // refusing the whole message would take the computer away from its portal.
  marked: null,
  welcome: null,
  resumable: null,
  // A reason to show and a time (w11545).
  agents_hold: null,
  // Their id only finds a running worker, or nothing.
  stop: null,
  interrupt: null,
  compact: null,
  mode: null,
  decide: null,
  rpc_result: null,
  // Checked where they are used, each with a pattern of its own.
  test_history_ack: null,
  timed_run_upload: null,
  timed_run_cancel: null,
  bench_revoke: null,
  ffu_runner_adopt: null,
  self_update: null,
  project_assign: null,
  project_unassign: null,
  project_sync: null,
  cell_secret: null,
  machine_config_portal: null,
  // Settings, facts and orders that name no place of their own.
  activity_config: null,
  bench_priorities: null,
  ci_memory: null,
  ci_runner_plan: null,
  claude_smoke: null,
  cleanup_context: null,
  cleanup_now: null,
  cleanup_room: null,
  daemon_control: null,
  disk_usage_now: null,
  computer_files_now: (m) => m.remove && first(ifSet(sandboxId)(m.remove.folder), fileName(m.remove.name), ifSet(sha256)(m.remove.sha256)),
  ffu_slot_count: null,
  ffu_slots_clear: null,
  gh_app_tokens: null,
  own_github: null,
  outside_watch: null,
  portal_ssh: null,
  relocate: null,
  remove_gone_now: null,
  runner_hold: null,
  status_now: null,
  steam_start: null,
  transcribe: null,
  usage_config: null,
  usage_now: null,
  voice_warm: null,
};

/** Why nothing is done with `msg`: a value in it that could name another place than its own. Never throws, whatever it is sent. */
export function portalValueProblem(msg: ToDaemon, platform: NodeJS.Platform = process.platform): string | undefined {
  try {
    const look = Object.hasOwn(LOOKS, msg.type) ? (LOOKS[msg.type] as Look<ToDaemon['type']>) : null;
    const said = (look as ((m: ToDaemon, p: NodeJS.Platform) => Said) | null)?.(msg, platform);
    return said && `${said}; nothing was done (w11566)`;
  } catch (e) {
    return `it is not a message this daemon can read (${(e as Error).message}); nothing was done (w11566)`;
  }
}

const realpathJs = (p: string) => new Promise<string>((resolve, reject) => fs.realpath(p, (e, r) => (e ? reject(e) : resolve(r))));

/**
 * `p` with its links followed, or undefined when that cannot be told. The OS's own answer first; some drives (a RAM disk, a
 * substituted letter) have none, and there Node follows the links itself.
 */
async function settled(p: string, platform: NodeJS.Platform, real?: RealPath): Promise<string | undefined> {
  return (await realPlace(p, platform, real)) ?? (real ? undefined : await realPlace(p, platform, realpathJs));
}

/** Whether both are one folder, by name or once their links are followed. */
export async function samePlace(a: string, b: string, platform: NodeJS.Platform = process.platform, real?: RealPath): Promise<boolean> {
  if (samePath(a, b, platform)) return true;
  const [x, y] = await Promise.all([settled(a, platform, real), settled(b, platform, real)]);
  return !!x && !!y && samePath(x, y, platform);
}

/** Why `p` is not a folder below `parent` with every link followed. */
export async function placeProblem(p: string, parent: string, platform: NodeJS.Platform = process.platform, real?: RealPath): Promise<string | undefined> {
  const [got, up] = await Promise.all([settled(p, platform, real), settled(parent, platform, real)]);
  if (!got || !up) return `where ${p} leads cannot be told`;
  return inside(got, up, platform) && !inside(up, got, platform) ? undefined : `${p} leads to ${got}, outside ${parent}`;
}

/**
 * Why `p`, a folder this daemon empties or deletes, is not itself right there in `root`: a link on the way to it, or in its
 * place, leads elsewhere, another worker's folder in the same root included. `root` may be a link itself (a sandbox root on
 * its Dev Drive).
 */
export async function linkedProblem(p: string, root: string, platform: NodeJS.Platform = process.platform, real?: RealPath): Promise<string | undefined> {
  const x = at(platform);
  const [got, top] = await Promise.all([settled(p, platform, real), settled(root, platform, real)]);
  if (!got || !top) return `where ${p} leads cannot be told`;
  const rel = x.relative(x.resolve(root), x.resolve(p));
  if (!rel || rel.split(x.sep)[0] === '..' || x.isAbsolute(rel)) return `${p} is not in ${root}`;
  // A Mac's disk takes `Slot1` for slot1.
  const fold = (s: string) => (platform === 'darwin' ? s.normalize('NFC').toLowerCase() : s);
  return samePath(fold(x.join(top, rel)), fold(got), platform) ? undefined : `${p} is a link, or in one, and leads to ${got}`;
}

/**
 * The clean-up settings without the nightly folders no computer could have, and those. The list is one for every computer, so
 * it names Windows and Unix folders; one that is not this OS's is not there.
 */
export function withoutBadRoots<T extends { staleOutput?: unknown }>(config: T): { config: T; refused: string[] } {
  const stale = config?.staleOutput as { nightlyRoots?: unknown } | undefined;
  if (!Array.isArray(stale?.nightlyRoots)) return { config, refused: [] };
  const said = stale.nightlyRoots.map((r: unknown) => folderProblem(r, ['win32', 'linux']));
  const refused = said.filter((s): s is string => s !== undefined);
  return refused.length ? { config: { ...config, staleOutput: { ...stale, nightlyRoots: stale.nightlyRoots.filter((_, i) => said[i] === undefined) } }, refused } : { config, refused };
}

export interface RunPlaces {
  cwd: string;
  /** Where a run of its kind may work: its sandbox's root, or the standing agents' folders. Unset: looked at elsewhere (fencedPlaceProblem). */
  parents?: string[];
  /** The sandbox it names, as this daemon has it: it works there and in no other. */
  place?: string;
  /** The folders this daemon makes, fills and empties by the run's id, each with the folder it belongs in. */
  own: { dir: string; parent: string }[];
}

/** Why a run may not use its folders, with links followed: asked right before anything is written or emptied for it. */
export async function runPlaceProblem(o: RunPlaces, platform: NodeJS.Platform = process.platform, real?: RealPath): Promise<string | undefined> {
  if (o.parents) {
    const said = await Promise.all(o.parents.map((p) => placeProblem(o.cwd, p, platform, real)));
    if (said.every((s) => s !== undefined)) return `it was to work in ${o.cwd}, which is not a folder of this computer's workers (${said.join('; ') || 'this computer has none'}) (w11566)`;
  }
  if (o.place && !(await samePlace(o.cwd, o.place, platform, real))) return `it was to work in ${o.cwd}, and its sandbox is at ${o.place} (w11566)`;
  for (const { dir, parent } of o.own) {
    const no = await linkedProblem(dir, parent, platform, real);
    if (no) return `its own folder is not where it belongs: ${no} (w11566)`;
  }
  return undefined;
}

/**
 * Why the sandbox folder a portal names is not used: sandboxes are made, emptied and deleted in it. A worker root install keeps
 * its own (its portal learns it from this daemon's hello: server/machines.ts adoptLayout). An older install's portal decides it,
 * but never a drive, a home folder, or a folder in the clone, or in or around the daemon's own. One that holds the clone is fine: no sandbox is
 * made over it (sandboxes.ts deletable).
 */
export async function poolRootProblem(
  sent: Pick<SandboxPoolSettings, 'root' | 'librarySeed'> | null | undefined,
  o: { own?: string; root?: string; repoPath: string; appDir: string; home: string; platform?: NodeJS.Platform; real?: RealPath },
): Promise<string | undefined> {
  if (!sent || !sent.root) return undefined;
  const platform = o.platform ?? process.platform;
  const no = folderProblem(sent.root, [platform]) ?? ifSet((v) => folderProblem(v, [platform]))(sent.librarySeed);
  if (no) return no;
  if (o.root && o.own) return (await samePlace(sent.root, o.own, platform, o.real)) ? undefined : `${sent.root} is not this computer's sandbox folder, ${o.own}`;
  if (o.root) return await placeProblem(sent.root, o.root, platform, o.real);
  const got = await settled(sent.root, platform, o.real);
  if (!got) return `where ${sent.root} leads cannot be told`;
  const x = at(platform);
  if (x.dirname(got) === got) return `${sent.root} is a whole drive`;
  const holds = async (p: string) => inside((await settled(p, platform, o.real)) ?? p, got, platform);
  if (await holds(o.home)) return `${sent.root} holds a person's home folder`;
  if (await holds(o.appDir)) return `${sent.root} holds this daemon's own folder, ${o.appDir}`;
  for (const p of [o.repoPath, o.appDir]) if (inside(got, (await settled(p, platform, o.real)) ?? p, platform)) return `${sent.root} is in ${p}`;
  return undefined;
}
