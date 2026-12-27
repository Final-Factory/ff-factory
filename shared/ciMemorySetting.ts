// w10898: the two memory marks between which workers' builds wait beside a CI job (machine/ciMemory.ts), as a live setting on
// the machine record (the machine_settings tool, setting ciMemoryGB). The same code and tool for every computer.
//
// lothsahn, 2026-12-24 (w10899): "everything needs to be standard across all machines. If machines differ, it should be a
// setting you can change."
//
// The portal sends the marks to the computer's daemon (ToDaemon ci_memory) when they change and at every connect; the daemon
// keeps them in <worker root>/ci-memory.json and says in its stats which it uses.

export interface CiMemorySettings {
  /** Pause workers' compiles while a CI job runs and less than this is available (GB). */
  pauseBelowAvailGB: number;
  /** The first may go on once this much is available again (GB); the gap between the two marks is the room one build needs. */
  resumeAtAvailGB: number;
}

/** The machine_settings name of the marks. */
export const CI_MEMORY_SETTING = 'ciMemoryGB';

/** Below this the pause comes too late: ffu's build gate already holds the CI build itself back under 6 GB (build_gate.py). */
export const CI_MEMORY_LEAST_PAUSE_GB = 6;
/** The least room between the marks: a build that holds most of its memory still needs 2 GB to go on (RESUME_ROOM_GB). */
export const CI_MEMORY_LEAST_GAP_GB = 2;
export const CI_MEMORY_MOST_GB = 128;

/** Where nobody set marks on a computer; a computer not named here has none (off). biscuit has 26.5 GB RAM (w10817); beast has 127.8 GB commit shared with 4 ffu slots, Unity and CI (w11439). */
export const CI_MEMORY_DEFAULTS: Readonly<Record<string, string>> = { biscuit: '8/12', beast: '18/24' };

/** The marks as a coordinator set them ("8/12" or "off"): who, why, when. No entry: the default. */
export interface CiMemoryEntry {
  marks: string;
  why: string;
  by: string;
  at: string;
}

/** "8/12" as marks, "off" as null, and undefined for anything else (a file, a message or a tool's value). */
export function ciMemoryMarks(v: unknown): CiMemorySettings | null | undefined {
  if (v === 'off') return null;
  const m = typeof v === 'string' ? /^(\d{1,3}(?:\.\d)?)\/(\d{1,3}(?:\.\d)?)$/.exec(v) : null;
  if (!m) return undefined;
  const [pause, resume] = [Number(m[1]), Number(m[2])];
  if (pause < CI_MEMORY_LEAST_PAUSE_GB || resume < pause + CI_MEMORY_LEAST_GAP_GB || resume > CI_MEMORY_MOST_GB) return undefined;
  return { pauseBelowAvailGB: pause, resumeAtAvailGB: resume };
}

export const ciMemoryDefaultOf = (id: string): string => (Object.hasOwn(CI_MEMORY_DEFAULTS, id.toLowerCase()) ? CI_MEMORY_DEFAULTS[id.toLowerCase()]! : 'off');

/** The marks a computer should use: its entry's, else its default. */
export const ciMemoryOf = (m: { id: string; ciMemory?: CiMemoryEntry }): string => (m.ciMemory && ciMemoryMarks(m.ciMemory.marks) !== undefined ? m.ciMemory.marks : ciMemoryDefaultOf(m.id));

/** The tool's value as given: "8/12", "off" or "default". Throws on any other. */
export function ciMemoryArg(v: number | string): string {
  const t = String(v).toLowerCase().replace(/\s+/g, '');
  if (t === 'default' || ciMemoryMarks(t) !== undefined) return t;
  throw new Error(`machine_settings: ${CI_MEMORY_SETTING} takes <pause below>/<go on at> in GB available, such as 8/12 (at least ${CI_MEMORY_LEAST_PAUSE_GB}, a gap of at least ${CI_MEMORY_LEAST_GAP_GB}, at most ${CI_MEMORY_MOST_GB}), or off or default, not "${v}"`);
}

/** The setting read back live: the marks set (by whom, when, why) or the default, and the ones its daemon last said it uses. */
export function ciMemoryLine(m: { id: string; online?: boolean; ciMemory?: CiMemoryEntry }, uses: string | undefined): string {
  const set = ciMemoryOf(m);
  const e = m.ciMemory;
  const head = `Memory marks for builds beside a CI job, GB available: pause below/go on at (w10898, machine_settings ${CI_MEMORY_SETTING}): ${e ? `${set} set by ${e.by} at ${e.at.slice(0, 16).replace('T', ' ')}Z: ${e.why}` : `${set} (default)`}`;
  if (!m.online) return `${head}; in use there: not known (its daemon is offline and takes them when it links again)`;
  if (uses === undefined) return `${head}; in use there: not known (its daemon just started, or is older than this setting and keeps ${ciMemoryDefaultOf(m.id)})`;
  return `${head}; in use there: ${uses}${uses === set ? '' : ' (DIFFERS: its daemon takes a change at once and reports it with its next stats)'}`;
}
