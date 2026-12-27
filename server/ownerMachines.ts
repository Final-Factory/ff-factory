// w11546 (docs/multi-project.md §3.2): whether a project's owner, who is not the portal's admin, may connect computers to
// their own project, and with what limits. Off unless the admin turned it on (PUT /api/admin/owner-machines), read on
// every request. It is kept in the hub's projects.json, beside the assignments it governs, and not in config.json, so
// set_app_config has no key for it: its one writer is the admin's route.
import { HUB_PROJECT } from './auth.ts';
import type { ProjectRecord } from './projects.ts';

/** off: only the admin assigns. own: an owner may use the computers recorded as theirs. all: any enrolled computer. */
export type OwnerMachinesMode = 'off' | 'own' | 'all';
export interface OwnerMachinesSetting {
  mode: OwnerMachinesMode;
  /** Whose each computer is: machine id to login. Nothing else in the portal records it; one not listed is nobody's. */
  owners: Record<string, string>;
}

const MODES: readonly unknown[] = ['off', 'own', 'all'];
const ID = /^[a-z0-9][a-z0-9-]{0,23}$/;
const LOGIN = /^[a-zA-Z0-9._-]{2,32}$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The setting as projects.json holds it. Anything unreadable is off, and an odd owner entry is nobody's (fails closed). */
export function readOwnerMachines(raw: unknown): OwnerMachinesSetting {
  const o = isObj(raw) ? raw : {};
  const owners: Record<string, string> = Object.create(null);
  if (isObj(o.owners)) for (const [m, u] of Object.entries(o.owners)) if (ID.test(m) && typeof u === 'string' && LOGIN.test(u)) owners[m] = u;
  return { mode: MODES.includes(o.mode) ? (o.mode as OwnerMachinesMode) : 'off', owners };
}

/** The setting after the admin's change (`owners` merges by computer; null clears one), or why the change is refused. */
export function changeOwnerMachines(now: OwnerMachinesSetting, body: unknown, known: { machine: (id: string) => boolean; login: (u: string) => boolean }): OwnerMachinesSetting | string {
  if (!isObj(body)) return 'a body of { mode, owners }';
  const extra = Object.keys(body).find((k) => k !== 'mode' && k !== 'owners');
  if (extra) return `no such field "${extra.slice(0, 40)}": only mode and owners`;
  if (body.mode === undefined && body.owners === undefined) return 'mode or owners is needed';
  if (body.mode !== undefined && !MODES.includes(body.mode)) return 'mode is "off", "own" or "all"';
  const next: OwnerMachinesSetting = { mode: (body.mode as OwnerMachinesMode | undefined) ?? now.mode, owners: Object.assign(Object.create(null), now.owners) };
  if (body.owners !== undefined) {
    if (!isObj(body.owners)) return 'owners is an object of computer id to login (null: nobody)';
    for (const [m, u] of Object.entries(body.owners)) {
      if (u === null && ID.test(m)) {
        delete next.owners[m];
        continue;
      }
      if (!ID.test(m) || !known.machine(m)) return `no computer "${m.slice(0, 40)}"`;
      if (typeof u !== 'string' || !LOGIN.test(u) || !known.login(u)) return `owners.${m}: no such login`;
      next.owners[m] = u;
    }
  }
  return next;
}

/** Whether `username` may choose this computer under the setting. */
export const inScope = (s: OwnerMachinesSetting, username: string, machine: string): boolean => s.mode === 'all' || (s.mode === 'own' && !!username && s.owners[machine] === username);

export interface Share {
  cap: number;
  reserve: number;
  profile?: 'light' | 'full';
}

/** The room a computer has for project `id`, given what every other project holds there. Aggregates only: no names. */
export interface Room {
  /** Its agent slots, every project's together. */
  slots: number;
  /** The most agents `id` may run there without holding a slot another project has in reserve. */
  maxCap: number;
  /** The most it may reserve without lowering what another project can reach there now. */
  maxReserve: number;
  /** Another project holds the computer whole (the one full assignment a computer takes). */
  held: boolean;
}

/**
 * What the other projects hold on `machine`, queued assignments counted. While the hub's own process serves Final Factory
 * (`builtIn`), that project uses every computer with no recorded share: it counts as reaching all of the slots.
 */
export function roomFor(all: readonly ProjectRecord[], id: string, machine: string, slots: number, dflt: { cap: number; reserve: number }): Room {
  const others: Share[] = [];
  for (const p of all) {
    if (p.id === id || p.archived) continue;
    if (p.builtIn) others.push({ cap: slots, reserve: 0 });
    const m = p.machines && Object.hasOwn(p.machines, machine) ? p.machines[machine] : undefined;
    if (m) others.push({ cap: m.cap ?? dflt.cap, reserve: m.reserve ?? dflt.reserve, profile: m.profile });
  }
  const owed = others.reduce((n, o) => n + o.reserve, 0);
  // What project `o` can reach is the slots less every reserve but its own: a new reserve may not push that under its cap.
  const maxReserve = others.reduce((n, o) => Math.min(n, slots - (owed - o.reserve) - o.cap), slots);
  return { slots, maxCap: Math.max(0, slots - owed), maxReserve: Math.max(0, maxReserve), held: others.some((o) => o.profile === 'full') };
}

/**
 * Why an owner's share would take from another project, or undefined. `was` is the project's share there now: keeping or
 * lowering what the admin gave takes nothing new, so it always passes, even on a computer the admin overcommitted.
 */
export function takingProblem(room: Room, machine: string, want: Share, was?: Share): string | undefined {
  if (want.profile === 'full' && room.held) return `${machine} is already held whole by another project, and only the admin can move it`;
  if (room.slots <= 0) return `${machine} takes no agents`;
  if (want.cap > room.maxCap && want.cap > (was?.cap ?? 0)) {
    return room.maxCap ? `the cap on ${machine} is at most ${room.maxCap}: the rest of its ${room.slots} agent slots are reserved for other projects` : `every agent slot of ${machine} is reserved for other projects`;
  }
  if (want.reserve > room.maxReserve && want.reserve > (was?.reserve ?? 0)) return `the reserve on ${machine} is at most ${room.maxReserve}: more would take agent slots another project uses there`;
  return undefined;
}

/**
 * Why an owner may not connect a computer to this project at all, or undefined. A connected computer runs what the project's
 * cell tells it to, as its own user there. A cell on the hub runs the hub's release; one elsewhere runs whatever its host has.
 */
export function cellProblem(cell: { hubRelease?: true }): string | undefined {
  return cell.hubRelease ? undefined : "this project's server runs on a computer of its own, outside the main portal, so only the admin connects computers to it";
}

/** The kind of assignment a project needs: Final Factory's work needs the whole computer (its game sandboxes and editors). */
export const profileNeeded = (project: string): 'light' | 'full' => (project === HUB_PROJECT ? 'full' : 'light');

/** Why an owner may not ask for this kind of assignment: a full one hands the computer's sandboxes to the project. What the admin gave stays as it is. */
export function profileProblem(project: string, profile: 'light' | 'full', was?: Share): string | undefined {
  const need = was?.profile === 'full' ? 'full' : profileNeeded(project);
  if (profile === need) return undefined;
  return need === 'full' ? 'this project needs a full assignment there (profile "full")' : 'only the admin gives this project a full assignment';
}
