// w8509, w11267: the per-machine work settings (noBuildWork, noLoadTests, noGpuWork, noNewHeavyWork). No imports: light modules
// (server/machinePin.ts, on CI's identity check without node_modules) read it.

/**
 * The three work settings a machine may carry (w8509, lothsahn: "We should have a no build work setting per worker, and you
 * should be able to control all 3 settings you just mentioned, so you can adjust load on machines dynamically as things
 * change"). Each steers only new work: placement, the capacity lines, timed_place and timed_run, the ffu move offers, a room
 * or away move, start_agent and the pins read them on their next decision; a running worker is never ended by a change.
 * - noBuildWork: no build or test work at all (w8420's rule): only read-only agent work goes there.
 * - noLoadTests: no load, stress, soak or CPU-saturation test (a timed run times one game player: GPU work, not a load test).
 * - noGpuWork: nothing that runs on its GPU: no Unity editor (game-repo work, Live view), no game player or pair-run leg, no
 *   player build, no window or GPU capture, no timed run (a timed leg runs built players). CPU builds and tests, FFU cargo
 *   work and headless agent work still go there.
 * - noNewHeavyWork (w11267): nothing new that builds or tests FFU or Unity, opens an editor, plays or takes timings
 *   (shared/capacity.ts heavyWorkOf); agents whose work needs only an agent slot still start there, by themselves too. Off
 *   everywhere by default. It ends at a time or with a request (`until`, `untilRequest`) by itself. FFU slot waiters keep
 *   their places meanwhile, a day at most, and are released past that (linePauseEnd). It holds only this portal's own project's work: each project's portal keeps its own machine
 *   records, so another project's work on the same computer never reads it.
 */
export const WORK_SETTINGS = ['noBuildWork', 'noLoadTests', 'noGpuWork', 'noNewHeavyWork'] as const;
export type WorkSettingKey = (typeof WORK_SETTINGS)[number];

/** One setting as a person's orchestrator or the dispatcher set it (machine_settings): on or off, why, who, when. */
export interface WorkSettingEntry {
  on: boolean;
  why: string;
  by: string;
  at: string;
  /** w11267, noNewHeavyWork only: when it lifts itself (ISO time). With `untilRequest` too, whichever comes first. */
  until?: string;
  /** w11267, noNewHeavyWork only: the request whose close lifts it. */
  untilRequest?: string;
}
export type WorkSettingsRecord = Partial<Record<WorkSettingKey, WorkSettingEntry>>;

/** The reasons in force on a machine, each undefined when that setting is off. */
export type WorkBars = Partial<Record<WorkSettingKey, string>>;

/**
 * w11617: what the portal tells a computer's daemon to refuse in a worker's shell: its work settings, and its no-players hold
 * (Machine.noPlayers, server/machines.ts noPlayersOf), which is not a work setting: machine_settings does not change it, and
 * placement reads it by its own name.
 */
export type ShellBars = WorkBars & { noPlayers?: string };

/**
 * The defaults, used for a setting nobody has set on that machine (Machine.workSettings has no entry for it): in place from
 * the deploy with nobody setting them by hand, and changed at runtime with machine_settings, whose entry then wins (an "off"
 * entry turns a default off). LothLaptop: lothsahn, w8509: "lothLaptop can do build and test work. It just can't run load
 * tests or stuff on its integrated GPU" (it shut off, overheated, at 08:51Z on 2026-12-05 under four ffu runners and a game
 * worker, w8420). BEAST: lothsahn, w8509: "Avoid load tests on beast as it has a failing CPU".
 */
export const WORK_SETTING_DEFAULTS: Record<string, WorkBars> = {
  lothlaptop: {
    noLoadTests: 'lothsahn (w8509): "lothLaptop can do build and test work. It just can\'t run load tests or stuff on its integrated GPU"',
    noGpuWork: 'lothsahn (w8509): "lothLaptop can do build and test work. It just can\'t run load tests or stuff on its integrated GPU"',
  },
  beast: {
    noLoadTests: 'lothsahn (w8509): "Avoid load tests on beast as it has a failing CPU"',
  },
};

let source: ((id: string) => WorkSettingsRecord | undefined) | undefined;
let ended: ((e: WorkSettingEntry) => string | undefined) | undefined;

/**
 * Where the machines' own entries are read from (server/machines.ts MachineManager sets it to its store), and why an entry
 * with an end is over (server/heavyWork.ts heavyEndOf), or undefined while it holds. Asked at every read, so an ended entry
 * bars nothing even before the sweep takes it off the record.
 */
export function setWorkSettingsSource(fn: ((id: string) => WorkSettingsRecord | undefined) | undefined, endOf?: (e: WorkSettingEntry) => string | undefined): void {
  source = fn;
  ended = endOf;
}

/** w11267: how long an entry holds, in words ("until 2026-12-25 09:00 UTC or until w5 closes, whichever is first"), or ''. */
export function untilText(e: Pick<WorkSettingEntry, 'until' | 'untilRequest'>): string {
  const ends = [...(e.until ? [`until ${e.until.slice(0, 16).replace('T', ' ')} UTC`] : []), ...(e.untilRequest ? [`until ${e.untilRequest} closes`] : [])];
  return ends.length > 1 ? `${ends.join(' or ')}, whichever is first` : (ends[0] ?? '');
}

const DAY_MS = 24 * 3_600_000;
const minute = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/**
 * w11596: how long a noNewHeavyWork keeps the FFU build slot line as it is (nobody woken, every place kept), or undefined when
 * the workers waiting there are released to carry on without a slot. It keeps the line when it has an end, for a day from when
 * it was set at most: an `until` past that day, with no request that may end it sooner, releases them at once, and one still on
 * after the day (an `untilRequest` open for long) releases them then, so nobody waits for days unseen. A day is what a slot
 * wait may last before a person looks at it (shared/blockers.ts BLOCKER_STUCK_MS).
 */
export function linePauseEnd(e: Pick<WorkSettingEntry, 'at' | 'until' | 'untilRequest'>, now: number): { ends: string } | undefined {
  const last = (Date.parse(e.at) || 0) + DAY_MS;
  const until = e.until ? Date.parse(e.until) : NaN;
  if (now >= last || !(e.untilRequest || until <= last)) return undefined;
  return { ends: until <= last ? untilText(e) : `until ${e.untilRequest} closes, or ${minute(last)} at the latest` };
}

const idOf = (m: { id: string } | string | undefined) => (typeof m === 'string' ? m : m?.id)?.toLowerCase();

/** Why setting `key` is on for machine `m` (its own entry, else the default), or undefined when it is off. */
export function workSettingOf(m: { id: string } | string | undefined, key: WorkSettingKey): string | undefined {
  const id = idOf(m);
  if (!id) return undefined;
  const e = source?.(id)?.[key];
  if (e?.on && ended?.(e)) return undefined;
  if (e) return e.on ? `${e.why.trim() || 'no reason given'} (set by ${e.by}, ${e.at.slice(0, 10)}${untilText(e) ? `, ${untilText(e)}` : ''}; ${key === 'noNewHeavyWork' ? 'w11267' : 'w8509'})` : undefined;
  return Object.hasOwn(WORK_SETTING_DEFAULTS, id) ? WORK_SETTING_DEFAULTS[id]![key] : undefined;
}

/** w11596: why and until when machine `m`'s noNewHeavyWork keeps its FFU slot line waiting (linePauseEnd), or undefined: it is off, or releases the waiters. */
export function heavyPauseOf(m: { id: string } | string | undefined, now: number): { why: string; ends: string } | undefined {
  const id = idOf(m);
  const why = workSettingOf(id, 'noNewHeavyWork');
  const e = why && id ? source?.(id)?.noNewHeavyWork : undefined;
  const p = e && linePauseEnd(e, now);
  return why && p ? { why, ...p } : undefined;
}

/** Every setting in force on machine `m`. */
export function workBarsOf(m: { id: string } | string | undefined): WorkBars {
  const out: WorkBars = {};
  for (const k of WORK_SETTINGS) {
    const why = workSettingOf(m, k);
    if (why) out[k] = why;
  }
  return out;
}

/** Why a machine takes no build or test work (w8420, now the noBuildWork setting), or undefined when it takes it. */
export const noBuildWorkOf = (m: { id: string } | string | undefined) => workSettingOf(m, 'noBuildWork');
/** Why a machine takes no load tests (w8509), or undefined. */
export const noLoadTestsOf = (m: { id: string } | string | undefined) => workSettingOf(m, 'noLoadTests');
/** Why a machine takes no GPU work (w8509), or undefined. */
export const noGpuWorkOf = (m: { id: string } | string | undefined) => workSettingOf(m, 'noGpuWork');


/** What a kind of work is, for the checks that have no request to read (an editor start, a pair leg, a timed run, an ffu slot). */
export type WorkKind = 'game' | 'editor' | 'players' | 'timed' | 'ffu';
const KIND_WHAT: Record<WorkKind, string> = {
  game: 'game-repo work (a game sandbox and its Unity editor)',
  editor: 'a Unity editor (a compile and a window)',
  players: 'a pair run (game players on two computers)',
  timed: 'timed work (a benchmark, a perf A/B or a probe)',
  ffu: 'FFU work (an ffu build slot, cargo builds and tests)',
};
/** The settings that bar each kind. */
const KIND_BARRED_BY: Record<WorkKind, readonly WorkSettingKey[]> = {
  game: ['noBuildWork', 'noGpuWork', 'noNewHeavyWork'],
  // w11267: a new editor takes a new Unity slot; one that is up already goes on (Agents.editorBarOf)
  editor: ['noBuildWork', 'noGpuWork', 'noNewHeavyWork'],
  players: ['noBuildWork', 'noGpuWork', 'noNewHeavyWork'],
  // w8509 review: a timed run times one game player (GPU work); it is no load test, so BEAST (noLoadTests) keeps them.
  timed: ['noBuildWork', 'noGpuWork', 'noNewHeavyWork'],
  ffu: ['noBuildWork', 'noNewHeavyWork'],
};

/** A setting that bars some work on a machine: which, why it is on, and what the work is. */
export interface WorkBar {
  key: WorkSettingKey;
  why: string;
  what: string;
}

/** Whether machine `m` may take `kind` of work: the first setting that bars it, or undefined. */
export function kindBarOf(m: { id: string } | string | undefined, kind: WorkKind, what = KIND_WHAT[kind]): WorkBar | undefined {
  for (const key of KIND_BARRED_BY[kind]) {
    const why = workSettingOf(m, key);
    if (why) return { key, why, what };
  }
  return undefined;
}

const SETTING_SAYS: Record<WorkSettingKey, string> = {
  noBuildWork: 'takes no build or test work',
  noLoadTests: 'takes no load tests',
  noGpuWork: 'takes no GPU work',
  noNewHeavyWork: 'takes no new heavy work',
};
const SETTING_ALLOWS: Record<WorkSettingKey, string> = {
  noBuildWork: 'only read-only agent work goes there',
  noLoadTests: 'CPU builds and tests still go there',
  noGpuWork: 'CPU builds and tests, FFU cargo work and headless agent work still go there',
  noNewHeavyWork: 'work that needs only an agent slot still goes there',
};

/** What a setting says in a line ("takes no GPU work"). */
export const settingSays = (key: WorkSettingKey) => SETTING_SAYS[key];

/** w11163: how an owner's yes for one load test is recorded, in every noLoadTests refusal. */
export const LOAD_TEST_YES_HOW = "An owner can let one request's load test onto it with their own yes, which their orchestrator records (update_work load_test_yes with their words; w11163)";

/** w11267: how an owner lets one request's heavy work through, in every noNewHeavyWork refusal. */
export const HEAVY_WORK_YES_HOW = "It waits for another computer, or for the setting's end. An owner can let one request's heavy work onto it with their own yes, which their orchestrator records (update_work heavy_work_yes with their words). Work that builds nothing needs no yes, only its mark: a disk clean-up of this computer is marked disk_cleanup (request_work or update_work with the computer's id, or start_agent disk_cleanup true), other work that needs only an agent slot decide_work seat agent and ffu_build false";

/** The one refusal line for work a machine's setting bars (w8420, w8509). */
export const workBarText = (id: string, b: WorkBar) => `${id} ${SETTING_SAYS[b.key]} (${b.key}: ${b.why}), and this is ${b.what}: ${SETTING_ALLOWS[b.key]}${b.key === 'noLoadTests' ? `. ${LOAD_TEST_YES_HOW}` : b.key === 'noNewHeavyWork' ? `. ${HEAVY_WORK_YES_HOW}` : ''}`;

/**
 * w11267: what a computer's daemon is told while its noNewHeavyWork is on: why, when it ends at the latest, and which of this
 * portal's workers there take no new build slot. Its own field of the message, never one of the bars other projects' daemons read.
 */
export interface HeavyBar {
  why: string;
  until?: string;
  sessions: string[];
  /** w11596: the slot line is kept as it is, and until when in words (linePauseEnd); absent: whoever asks is told to carry on without a slot. */
  keeps?: string;
}

/** w11267: what a worker already on such a computer does when it needs a new build slot there. */
export const HEAVY_WORK_CARRY_ON = 'A slot you hold stays yours. Carry on without a new one: commit and push your branch and let CI build and test it (say in the pull request that nothing was built here), or, when the work needs builds of its own, push and end your turn with a report that it needs another computer (the dispatcher moves it with stop_agent move_to)';

/** w11596: the same while the slot line is kept (linePauseEnd). */
export const HEAVY_WORK_WAIT = 'A slot you hold stays yours. To wait for a new one, call blocked_on with ffu_slot: true and end your turn: your place in line is kept, and slots go out in the same order when this ends. When the work can go on without a build here, commit and push your branch and let CI build and test it';

const PAUSED = '; paused: ';
/** w11596: a slot wait's `what` in its worker's words, saying `paused` (slotPausedText) after them, or no more when the pause is over. */
export const slotWaitWhat = (what: string, paused?: string) => `${what.split(PAUSED)[0]}${paused ? `${PAUSED}${paused}` : ''}`;

/** w11596: what a request waits for in a slot line that is kept, in the words every view of it shows. */
export const slotPausedText = (machine: string, ends: string) => `no new slot is handed out on ${machine} ${ends} (noNewHeavyWork); its place in line is kept`;

/** w11267: a computer's noNewHeavyWork in plain words for its row on the dashboard, or undefined when it is off or its time is over. */
export function heavyWorkLine(m: { workSettings?: WorkSettingsRecord } | undefined, now: number): string | undefined {
  const e = m?.workSettings?.noNewHeavyWork;
  if (!e?.on || (e.until && Date.parse(e.until) <= now)) return undefined;
  return `No new heavy work here (${untilText(e) || 'until an owner lifts it'}): ${e.why.trim() || 'no reason given'}. Set by ${e.by}. Light agents still start.`;
}
