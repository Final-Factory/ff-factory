/**
 * The limit on light agent folders per computer (w10659). A folder was deleted only once its workers' requests were over, so a
 * computer kept one for every worker waiting on CI, a build slot or a person: lothdesktop had 41 on 2026-12-23, each with its
 * clones and its copy of the tool caches (`cache/slots/agentN`), beside 9 GB free. Nothing here refuses a start: above the
 * limit the release pass retires folders (PlaceAgain.lightRetire), those of the longest stopped workers first, and such a
 * worker resumes in a new folder.
 */
export type LightCapMode = 'off' | 'warn' | 'on';

/** One mode for every computer, or by machine id, with `default` for the rest. */
export type LightModes = LightCapMode | Record<string, LightCapMode>;

/** Config lightFolderCap: how it runs everywhere (`default`), and a computer's own mode, or its own limit as a number. */
export interface LightFolderCapConfig {
  default?: LightCapMode;
  machines?: Record<string, LightCapMode | number>;
  /**
   * w10897: whether a folder is retired as well while its worker's idle process still runs (it is stopped first, as a game
   * sandbox's is) or a message to it has waited long for an agent place. "warn" only journals which.
   */
  early?: LightModes;
  /**
   * w10897: whether a waiting worker's files outside every repository are copied to its temp folder when nothing else keeps
   * its folder. "off" refuses as before; "warn" does too, and the refusal says what would be copied.
   */
  loose?: LightModes;
  /**
   * w11526: what happens to a folder that only where its repositories are keeps (a bare one, one inside another, a linked
   * worktree), everything in them saved. "off" looks no further; "warn" says in the refusal whether it could go; "on" deletes it,
   * after every check any other folder gets, but where the computer's clean-up is on dry-run (machines.cleanup.staleOutput).
   */
  placed?: LightModes;
}

/**
 * `early` when unset: on for every computer since 2026-12-24, after lothdesktop ran it first. A worker resumed in a new folder
 * started as fast as one resumed in its old one, and spent a median of 0 s (ffu) and 9 s (ff-factory) on the missing clone.
 */
export const LIGHT_EARLY_DEFAULT: LightModes = 'on';
/** `loose` when unset: on for every computer since 2026-12-25, after m3 ran it first and freed three folders kept by loose files alone. */
export const LIGHT_LOOSE_DEFAULT: LightModes = 'on';

/** `placed` when unset: nothing is deleted for it until a person says so. */
export const LIGHT_PLACED_DEFAULT: LightModes = 'warn';

/** The least a derived limit is: a computer set to run one or two agents still keeps some waiting workers' folders. */
export const LIGHT_CAP_FLOOR = 4;

const isMode = (v: unknown): v is LightCapMode => v === 'off' || v === 'warn' || v === 'on';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 999;

/**
 * What applies on `machine`. The limit is `agents`, the agents that may be mid-turn there at once (agentCap: 20 for
 * lothdesktop), so every agent that can run has a folder and only waiting ones lose theirs, but never under LIGHT_CAP_FLOOR. A value the portal does not know
 * (a hand-edited config) reads as "warn", the side that deletes nothing.
 */
export function lightCapOf(c: unknown, machine: string, agents: number): { mode: LightCapMode; cap: number; early: LightCapMode; loose: LightCapMode; placed: LightCapMode } {
  const cfg: LightFolderCapConfig = c && typeof c === 'object' ? c : {};
  return { ...limitOf(c, machine, agents), early: modeOn(cfg.early, machine, LIGHT_EARLY_DEFAULT), loose: modeOn(cfg.loose, machine, LIGHT_LOOSE_DEFAULT), placed: lightPlacedOf(c, machine) };
}

/** What `placed` is on `machine` now: read for each delete, so a change counts from the next one asked. */
export const lightPlacedOf = (c: unknown, machine: string): LightCapMode => modeOn(c && typeof c === 'object' ? (c as LightFolderCapConfig).placed : undefined, machine, LIGHT_PLACED_DEFAULT);

function modeOn(v: unknown, machine: string, unset: LightModes): LightCapMode {
  if (v && typeof v === 'object') {
    const own = Object.entries(v).find(([k]) => k.toLowerCase() === machine.toLowerCase())?.[1];
    v = own === undefined ? (v as Record<string, unknown>).default : own;
  }
  return v === undefined ? typeof unset === 'string' ? unset : modeOn(unset, machine, 'warn') : isMode(v) ? v : 'warn';
}

function limitOf(c: unknown, machine: string, agents: number): { mode: LightCapMode; cap: number } {
  agents = Math.max(LIGHT_CAP_FLOOR, agents);
  if (c === undefined || c === null) return { mode: 'on', cap: agents };
  if (typeof c !== 'object') return { mode: 'warn', cap: agents };
  const cfg = c as LightFolderCapConfig;
  const mode = cfg.default === undefined ? 'on' : isMode(cfg.default) ? cfg.default : 'warn';
  const own = cfg.machines && typeof cfg.machines === 'object' ? Object.entries(cfg.machines).find(([k]) => k.toLowerCase() === machine.toLowerCase())?.[1] : undefined;
  if (own === undefined) return { mode, cap: agents };
  if (isCount(own)) return { mode, cap: own };
  return { mode: isMode(own) ? own : 'warn', cap: agents };
}

/** N of a light folder's id `agentN`. */
export const lightNumber = (id: string): number => Number(id.slice('agent'.length));

/** Why `v` is no valid lightFolderCap setting (set_app_config), or undefined. */
export function lightCapConfigError(v: unknown): string | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'lightFolderCap must be an object: { default?: "off"|"warn"|"on", early?, loose?, placed?: "off"|"warn"|"on" or { default?, <machine id>: ... }, machines?: { <machine id>: "off"|"warn"|"on"|<limit> } }';
  const c = v as Record<string, unknown>;
  for (const k of Object.keys(c)) if (k !== 'default' && k !== 'early' && k !== 'loose' && k !== 'placed' && k !== 'machines') return `lightFolderCap has no key "${k}" (default, early, loose, placed, machines)`;
  if (c.default !== undefined && !isMode(c.default)) return 'lightFolderCap.default must be "off", "warn" or "on"';
  for (const k of ['early', 'loose', 'placed']) {
    const v = c[k];
    const ok = v === undefined || isMode(v) || (!!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(isMode));
    if (!ok) return `lightFolderCap.${k} must be "off", "warn" or "on", or an object of machine id (or "default") to one of them`;
  }
  if (c.machines !== undefined) {
    if (!c.machines || typeof c.machines !== 'object' || Array.isArray(c.machines)) return 'lightFolderCap.machines must be an object of machine id to "off", "warn", "on" or a limit';
    for (const [k, m] of Object.entries(c.machines)) if (!isMode(m) && !isCount(m)) return `lightFolderCap.machines.${k} must be "off", "warn", "on" or a whole number from 1 to 999`;
  }
  return undefined;
}

/** What a retiring delete's answer lists the folder's repositories after (machine/lightFolders.ts), for the worker's next message. */
export const RETIRED_HELD = ' It held: ';
