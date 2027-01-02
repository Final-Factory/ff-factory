/**
 * The door (w11567, step 2): what a portal may ask of this computer, looked at before anything is done with its message. One worker
 * program will serve every project's portal; then the computer is still the main portal's, and each portal acts on its own project's
 * work only. `LIGHT_CHILD_DOES` (childRuns.ts) answers another question, what a separate daemon may do to itself, and stays in force.
 *
 * Today every daemon has one portal, so the door refuses nothing it did before but a thing labelled as another project's, and that
 * only once FF_LINK_DOOR says so. A project's own daemon logs, once a type, what it would be refused inside the main daemon: those
 * types need another way before a project moves there.
 */
import type { ToDaemon } from '../server/machineProtocol.ts';
import { SESSION_ID } from './childRuns.ts';

/**
 * computer: changes the whole computer, or tells of all of it: the main portal's.
 * game: starts a game, a test build or the like on the computer, and names nobody's thing: the main portal's and a full project's.
 * owned: acts on a worker, a sandbox or a call: its project's portal's.
 * project: facts and settings of the sender's own project. They are kept once for the whole daemon today, so a second portal in one
 *   daemon waits until each is kept per project (step 3).
 * settings: how a daemon runs its own clean-up, pause, usage look and slots, kept in its own folder: a light project's, whose folder no
 *   other shares, may be set by its portal. A full project's folder is the main daemon's too, so there they are the main portal's.
 * harmless: changes nothing and tells of no other project.
 */
export type DoorClass = 'computer' | 'game' | 'owned' | 'project' | 'settings' | 'harmless';

/** Every type is listed: a new one does not compile until it is. */
export const DOOR: Record<ToDaemon['type'], DoorClass> = {
  cell_secret: 'computer',
  ci_runner_plan: 'computer',
  claude_smoke: 'computer',
  cleanup_now: 'computer',
  cleanup_room: 'computer',
  computer_files_now: 'computer',
  daemon_control: 'computer',
  disk_usage_now: 'computer',
  ffu_runner_adopt: 'computer',
  ffu_slots_clear: 'computer',
  machine_config_portal: 'computer',
  outside_watch: 'computer',
  portal_ssh: 'computer',
  project_assign: 'computer',
  project_sync: 'computer',
  project_unassign: 'computer',
  relocate: 'computer',
  remove_gone_now: 'computer',
  runner_hold: 'computer',
  self_update: 'computer',
  steam_start: 'computer',

  activity_config: 'settings',
  ci_memory: 'settings',
  cleanup_config: 'settings',
  ffu_slot_count: 'settings',
  usage_config: 'settings',

  lab_fixture: 'game',
  lab_fixture_upload: 'game',
  timed_run: 'game',
  timed_run_cancel: 'game',
  timed_run_upload: 'game',

  bench_revoke: 'owned',
  compact: 'owned',
  decide: 'owned',
  fs: 'owned',
  interrupt: 'owned',
  live: 'owned',
  mode: 'owned',
  move_rescue: 'owned',
  remove: 'owned',
  rpc_result: 'owned',
  sandbox: 'owned',
  save_work: 'owned',
  send: 'owned',
  steam_upload: 'owned',
  stop: 'owned',
  switch: 'owned',
  test_history_ack: 'owned',
  unity: 'owned',

  agents_hold: 'project',
  bench_priorities: 'project',
  cleanup_context: 'project',
  gh_app_tokens: 'project',
  marked: 'project',
  own_github: 'project',
  resumable: 'project',
  usage_now: 'project',
  welcome: 'project',

  status_now: 'harmless',
  transcribe: 'harmless',
  voice_warm: 'harmless',
};

/** Whose a thing is by its label (scopeLabel.ts); undefined: no label, so not known. */
export interface Owners {
  session(id: string): string | undefined;
  sandbox(id: string): string | undefined;
  /** The sandbox a path lies in. */
  file(path: string): string | undefined;
  /** The worker whose call to a portal waits under this id. */
  call(id: string): string | undefined;
}

export interface DoorLink {
  /** The project this portal is of, or 'hub'. */
  scope: string;
  /** The computer is this portal's to run. */
  main: boolean;
  /** It may run the game here (a full project). */
  game?: boolean;
  /** It shares the main daemon's folder (final-factory). Absent: assumed when game is true. */
  shared?: boolean;
  /** The only portal of its daemon: what acts on the computer acts on that daemon alone, as today, and is never refused here. */
  alone?: boolean;
}

export interface DoorRefusal {
  class: DoorClass | 'unknown';
  why: string;
  /** It names a thing labelled as another project's. */
  foreign: boolean;
}

type Thing = { kind: keyof Owners; id: string };

/** The things an `owned` message acts on. */
function thingsOf(msg: ToDaemon): Thing[] {
  const things: Thing[] = [];
  const add = (kind: keyof Owners, id: unknown) => void (typeof id === 'string' && id && things.push({ kind, id }));
  switch (msg.type) {
    case 'send':
      add('session', msg.info?.id);
      add('sandbox', msg.spec?.sandbox);
      break;
    case 'fs':
      if (msg.op !== 'read') break;
      add('session', msg.sessionId);
      add('file', msg.path);
      break;
    case 'rpc_result':
      add('call', msg.id);
      break;
    case 'compact':
    case 'decide':
    case 'interrupt':
    case 'mode':
    case 'remove':
    case 'stop':
      add('session', msg.sessionId);
      break;
    case 'live':
      add('session', msg.sessionId);
      add('sandbox', msg.sandbox);
      break;
    case 'bench_revoke':
      add('session', msg.session);
      break;
    case 'move_rescue':
    case 'steam_upload':
    case 'unity':
      add('session', msg.session);
      add('sandbox', msg.sandbox);
      break;
    case 'switch':
      add('sandbox', msg.sandbox);
      add('session', msg.callerSessionId);
      for (const id of msg.seatSessionIds ?? []) add('session', id);
      break;
    case 'sandbox':
    case 'save_work':
    case 'test_history_ack':
      add('sandbox', msg.sandbox);
      break;
  }
  return things;
}

/** What may name a thing nobody has a label for: it makes that thing, or finds nothing to act on. */
const makesIt = (msg: ToDaemon) => msg.type === 'send' || msg.type === 'rpc_result' || (msg.type === 'sandbox' && msg.op === 'create');

/** What finds nothing to act on once its agent has ended here; `remove` only when no file of the agent's is left either. */
const NEEDS_AGENT: ReadonlySet<ToDaemon['type']> = new Set(['stop', 'interrupt', 'compact', 'mode', 'decide', 'remove']);

/** Whether agent `id` does not run here, and with `files`, that nothing of it is on the disk. */
export type Gone = (id: string, files: boolean) => boolean;

const KIND: Record<keyof Owners, string> = { session: 'agent', sandbox: 'sandbox', file: 'file', call: 'call' };
const named = (id: string) => id.replace(/[^\w.:/\\ -]/g, '?').slice(0, 120);

/** Why `msg` is not this portal's to send; undefined when it is. */
export function doorRefusal(msg: ToDaemon, link: DoorLink, owners: Owners, gone: Gone = () => false): DoorRefusal | undefined {
  const cls = Object.hasOwn(DOOR, msg.type) ? DOOR[msg.type] : undefined;
  const no = (why: string, foreign = false): DoorRefusal => ({ class: cls ?? 'unknown', why: `${why} (w11567)`, foreign });
  if (!cls) return link.main ? undefined : no('this computer does not know what it does');
  if (cls === 'computer') return link.main ? undefined : no("it acts on the whole computer, which is the main portal's");
  if (cls === 'game') return link.main || link.game ? undefined : no('it runs or reads the game, and this project has light agent folders only');
  if (cls === 'settings') return link.main || !(link.shared ?? link.game) ? undefined : no("it sets what is kept in the folder it shares with the main portal's daemon");
  if (cls !== 'owned') return undefined;
  let unknown: string | undefined;
  let known = false;
  for (const t of thingsOf(msg)) {
    // An id that is no plain name leads to no folder of ours to read a label in.
    const whose = t.kind === 'session' && !SESSION_ID.test(t.id) ? undefined : owners[t.kind](t.id);
    if (whose !== undefined && whose !== link.scope) return no(`${KIND[t.kind]} ${named(t.id)} is ${whose === 'hub' ? "the main portal's" : `project ${named(whose)}'s`}, not ${link.scope === 'hub' ? "the main portal's" : `project ${link.scope}'s`}`, true);
    if (whose !== undefined) known = true;
    else if (NEEDS_AGENT.has(msg.type) && SESSION_ID.test(t.id) && gone(t.id, msg.type === 'remove')) continue;
    else unknown ??= `nothing says whose ${KIND[t.kind]} ${named(t.id)} is`;
  }
  // A file of a worker's lies in its temp folder, which is in no sandbox: that it is this project's worker says enough.
  return unknown && !link.main && !makesIt(msg) && !(msg.type === 'fs' && known) ? no(unknown) : undefined;
}

/** Whether `msg` names something the labels say is `scope`'s. */
export const namesOwn = (msg: ToDaemon, scope: string, owners: Owners): boolean =>
  thingsOf(msg).some((t) => (t.kind !== 'session' || SESSION_ID.test(t.id)) && owners[t.kind](t.id) === scope);

/** FF_LINK_DOOR (daemon.json `env`): "warn" (unset, or a word it does not know) only logs, "computer" refuses all but the owned things, "on" those too, "off" looks at nothing. */
export type DoorMode = 'off' | 'warn' | 'computer' | 'on';
export function doorMode(v: string | undefined): DoorMode {
  const s = v?.trim().toLowerCase();
  return s === 'off' || s === 'computer' || s === 'on' ? s : 'warn';
}

/** Whether `r` is refused, not only logged. */
export const doorHolds = (mode: DoorMode, r: DoorRefusal, link: DoorLink): boolean =>
  (mode === 'on' || (mode === 'computer' && r.class !== 'owned')) && (!link.alone || r.foreign);
