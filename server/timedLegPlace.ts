/**
 * Where a Queued timed leg goes next (w2055). lothsahn, 2026-10-24: "If timing runs arrive and small machines (single slot)
 * are working on non timing work, the dispatcher should pre-empt their existing work and move it to make space for the
 * timing work if it's possible for the existing worker to push their work and swap to a new machine", "This is much better
 * than just adding the work to an open slot on a busy large machine", then the order this follows: "Timing should prefer
 * small, then medium, etc. if machines are all busy, queue timing runs up on small machines and make them wait vs
 * scheduling them on shared boxes, unless high or urgent priority", "If all small machines are offline, don't wait for them
 * to come online", and "By free machine you mean idle... Doing no other work. Free might imply an empty slot."
 *
 * Each blockerWatch pass (Orchestrators.timedLegBound) asks timedLegStep for every Queued, un-started leg:
 *  1. an IDLE computer (notIdle: no other work on it at all, an empty slot alone is not enough), by size class, small first,
 *     then medium, large, xlarge: the leg starts there;
 *  2. else a computer of the base class (the smallest class with a computer online that takes timed work; small while any
 *     small one is up) whose only work is workers that can move (Occupant.move, decided by Agents.preemptFacts): they move
 *     (w2046's moveForRoom), and the leg starts in the slot they free;
 *  3. else a high or urgent leg widens at once to the computers that take timed runs, big ones included (w2048's
 *     fallback); a normal or low one waits Queued on the base class's computers, never on a busy shared one.
 * The class's computers are those that take timed work at all (timedEligible): never m5 (w1861), not held or avoided,
 * with a game sandbox, on the leg's platform. A computer offline for less than the blip window (TIMED_WAIT_IDLE_MIN, 5 min:
 * every daemon drop the journal showed on 2026-10-24 was under 30 s) still counts as up; one gone longer does not, so its
 * class is skipped until it comes back, re-checked every pass.
 */
import { atLeast, type WorkPriority } from '../shared/types.ts';
import { agentBusyReasons, avoidOf, busyReasons, classOf, GAME_CI_MEM_RESERVE_GB, GAME_CI_MEM_UNITY_GB, classRank, classText, holdOf, placeId, SIZE_CLASSES, type Computer, type PlacementPrefs, type SizeClass } from './placement.ts';

const NOT_A_NAME = String.raw`(?!(?:not|never|no|avoid|except|without|off|on|to|in|at|or|and|nor)\b)[\w-]+`;
const RUNNER_SETUP = new RegExp(
  String.raw`\b(?:no|without|(?:not|never|don['’]t)\s+(?:to\s+)?(?:add|install|register|create|make|set\s+up|change|start))` +
    String.raw`(?:\s+${NOT_A_NAME}){0,3}?\s+(?:runners?(?:\s+(?:count|slots?|services?|changes?|settings?|restarts?))?|(?:config(?:uration)?|settings?)(?:\s+changes?)?|reboots?|restarts?)` +
    String.raw`(?:\s+(?:is\s+|are\s+)?(?:needed|required|wanted))?` +
    String.raw`\s+(?:on|to|of|for|at|in)\s+(?:the\s+)?${NOT_A_NAME}(?:(?:\s*[,/]\s*(?:(?:or|and|nor)\s+)?|\s+(?:or|and|nor)\s+)(?:(?:on|to|of|for|at|in)\s+)?${NOT_A_NAME})*`,
  'gi',
);

/**
 * `text` without its phrases about how a computer is set up ("no extra runner on biscuit", "do not install a runner on
 * m3"): they say what not to change there, not that the work stays off it. w10842's link leg, pinned to biscuit, was read
 * as barred from it by that phrase and waited 4 h (w10922). Each becomes ";", which ends the reach of a "not" before it.
 */
export function withoutSetupPhrases(text: string): string {
  return text.replace(RUNNER_SETUP, ';');
}

/**
 * Explicit machine exclusions in a timed leg's brief or constraints (w9287: e.g. "Do NOT run on BEAST or LothLaptop").
 * Strips FF Factory's auto-appended timed-leg boilerplate and ignores clauses citing a stale "crash hold" (w6687).
 */
export function excludedMachinesFromText(text: string | undefined, known: readonly string[]): Record<string, string> {
  if (!text?.trim() || !known.length) return {};
  const body = withoutSetupPhrases(text.replace(/\n\nFF Factory filed this for worker[\s\S]*/, ''));
  const out: Record<string, string> = {};
  for (const raw of known) {
    const id = placeId(raw);
    if (!id || out[id]) continue;
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(String.raw`\b(?:not|never|no|avoid|except|without|off)\b[^.;\n]{0,40}\b${escaped}\b`, 'gi');
    for (const m of body.matchAll(re)) {
      const start = Math.max(0, body.lastIndexOf('\n', m.index ?? 0) + 1);
      const end = body.indexOf('\n', (m.index ?? 0) + m[0].length);
      const line = body.slice(start, end === -1 ? body.length : end);
      if (/\bcrash\s+hold\b/i.test(line)) continue;
      out[id] = `brief rules out ${id}: "${m[0].replace(/\s+/g, ' ').trim().slice(0, 80)}"`;
      break;
    }
  }
  return out;
}

/** A worker that holds a sandbox on a computer, and whether it can leave it for a timed leg (Agents.preemptFacts). */
export interface Occupant {
  session: string;
  /** The open requests it serves. */
  requests: readonly string[];
  /** Movable: the computer it moves to (moveDecision's pick). */
  move?: string;
  /** Movable: it serves no open request, so its sandbox is released and it goes nowhere. */
  release?: boolean;
  /** Not movable: why (mid-turn, uncommitted work, a build in flight, a timed run of its own...). */
  stays?: string;
}

export const movable = (o: Occupant) => !!o.move || !!o.release;

export interface LegInput {
  id: string;
  priority: WorkPriority;
  /** The platform it needs ('win32', 'darwin'), or undefined for any. */
  platform?: string;
  places: readonly Computer[];
  prefs?: PlacementPrefs;
  /** The workers holding a sandbox on each computer, by machine id. */
  occupants: Readonly<Record<string, readonly Occupant[]>>;
  now: number;
  /** How long an offline computer still counts as up (a daemon's blip). */
  blipMs: number;
  /** w9287: explicit machine exclusions from the leg's brief/constraints (machine id -> reason). */
  exclude?: Readonly<Record<string, string>>;
  /** w10795: what the leg takes of its computer: a game sandbox and its Unity editor ('game', the default), or an agent seat. */
  kind?: LegKind;
  /** w10795: it builds FFU, so it takes an ffu build slot. */
  ffu?: boolean;
}

export type LegKind = 'game' | 'agent';

export type LegStep =
  | { start: string; why: string }
  | { preempt: string; moves: Occupant[]; why: string }
  | { widen: string[]; why: string }
  /** `short` (w10795, a pinned leg): each condition its computer fails now, the measured value beside the needed one. */
  | { wait: string[]; why: string; short?: string[] };

/** Why `c` takes no timed leg at all, or undefined (w1861 never m5, w8509/w9287 noLoadTests/noBuildWork/noGpuWork, brief exclusion, held or avoided, no game sandbox, another platform). */
export function timedEligible(c: Computer, prefs: PlacementPrefs = {}, platform?: string, exclude?: Readonly<Record<string, string>>, kind: LegKind = 'game'): string | undefined {
  if (c.noTimedRuns) return `${c.id} takes no timed runs (${c.noTimedRuns})`;
  if (c.noLoadTests) return `${c.id} takes no load tests (${c.noLoadTests})`;
  if (c.noBuildWork) return `${c.id} takes no build or test work (${c.noBuildWork})`;
  if (kind === 'game' && c.noGpuWork) return `${c.id} takes no GPU work (${c.noGpuWork})`;
  const ex = exclude?.[c.id];
  if (ex) return `${c.id} is excluded (${ex})`;
  if (platform && c.platform !== platform) return `${c.id} is not on ${platform}`;
  const hold = holdOf(prefs).get(c.id);
  if (hold) return `${c.id} is held (${hold})`;
  const avoid = avoidOf(prefs).get(c.id);
  if (avoid) return `${c.id} is avoided (${avoid})`;
  if (kind === 'game' && (c.maxSandboxes <= 0 || c.maxEditors === 0)) return `${c.id} has no game sandbox`;
  return undefined;
}

/**
 * Why `c` is not idle, or undefined when it is (w2055, lothsahn: "Doing no other work"): online, no agent live there, no
 * editor or Unity run but those left open in sandboxes no worker holds (idleEditors), no timed run holding or queued on its
 * bench, no released worker waiting to come back to it, no leg the ledger holds for it, and a sandbox to start in.
 */
export function notIdle(c: Computer): string | undefined {
  if (!c.online) return `${c.id} is offline`;
  if (c.live > 0 || c.midTurn > 0) return `${c.id} runs other work (${Math.max(c.live, c.midTurn)} agent${Math.max(c.live, c.midTurn) === 1 ? '' : 's'} live)`;
  const editors = (c.editors ?? 0) - (c.idleEditors ?? 0);
  if (editors > 0) return `${c.id} runs other work (${editors} Unity process${editors === 1 ? '' : 'es'} in use)`;
  if (c.benchLock) return `a timed run holds ${c.id}'s bench lock (${c.benchLock.owner})`;
  if (c.benchQueue?.timed) return `${c.benchQueue.timed} timed run(s) wait on ${c.id}'s bench`;
  if (c.resumesWaiting) return `${c.resumesWaiting} released worker(s) wait to come back to ${c.id}`;
  if (c.legs?.length) return `the ledger holds ${c.legs.map((l) => l.id).join(', ')} for ${c.id}`;
  const busy = busyReasons(c);
  if (busy.length) return `${c.id}: ${busy.join('; ')}`;
  return undefined;
}

/** Smallest class first, then fewer slots, a lower editor limit, the id. */
export const bySize = (a: Computer, b: Computer) => classRank(a) - classRank(b) || a.maxAgents - b.maxAgents || (a.maxEditors ?? 0) - (b.maxEditors ?? 0) || a.id.localeCompare(b.id);

/** Up for the timing order: online, or offline shorter than the blip window. */
export function upNow(c: Computer, now: number, blipMs: number): boolean {
  if (c.online) return true;
  const since = Date.parse(c.offlineSince ?? '');
  return Number.isFinite(since) && now - since < blipMs;
}

/** The smallest class with a computer up that takes timed work, and its computers (smallest first). */
export function baseClass(places: readonly Computer[], prefs: PlacementPrefs, platform: string | undefined, now: number, blipMs: number, exclude?: Readonly<Record<string, string>>): { cls?: SizeClass; ids: string[]; skipped: string[] } {
  const ok = places.filter((c) => !timedEligible(c, prefs, platform, exclude)).sort(bySize);
  const skipped: string[] = [];
  for (const cls of SIZE_CLASSES) {
    const all = ok.filter((c) => classOf(c) === cls);
    if (!all.length) continue;
    const up = all.filter((c) => upNow(c, now, blipMs));
    if (up.length) return { cls, ids: up.map((c) => c.id), skipped };
    skipped.push(`every ${cls} computer is offline (${all.map((c) => c.id).join(', ')})`);
  }
  return { ids: [], skipped };
}

/** Why `c`'s workers can or cannot all leave it now; undefined when they all can (and there is one to move). */
function preemptWhy(c: Computer, occ: readonly Occupant[]): string | undefined {
  if (!c.online) return `${c.id} is offline`;
  if (c.benchLock) return `a timed run holds ${c.id}'s bench lock`;
  if (c.benchQueue?.timed) return `${c.benchQueue.timed} timed run(s) wait on ${c.id}'s bench`;
  if (c.resumesWaiting) return `released workers wait to come back to ${c.id}`;
  if (c.legs?.length) return `the ledger holds ${c.legs.map((l) => l.id).join(', ')} for ${c.id}`;
  if (!occ.length) return `${c.id} has no worker to move (${notIdle(c) ?? 'idle'})`;
  if (c.live > occ.length) return `${c.id} runs agents outside its sandboxes`;
  const stuck = occ.filter((o) => !movable(o));
  if (stuck.length) return stuck.map((o) => `worker ${o.session.slice(0, 8)} on ${c.id} (${o.requests.join(', ') || 'no request'}) stays: ${o.stays}`).join('; ');
  return undefined;
}

/** The next step for a Queued timed leg (w2055): see the file's comment for the order. */
export function timedLegStep(a: LegInput): LegStep {
  const prefs = a.prefs ?? {};
  const os = a.platform === 'win32' ? ' on Windows' : a.platform === 'darwin' ? ' on macOS' : '';
  const ok = a.places.filter((c) => !timedEligible(c, prefs, a.platform, a.exclude)).sort(bySize);
  // 1. An idle computer of any class, small first.
  const idle = ok.find((c) => !notIdle(c));
  const busy = ok.filter((c) => c.online && notIdle(c)).map((c) => notIdle(c)!);
  if (idle) return { start: idle.id, why: `${classText(idle)} is idle (no other work on it), the first idle computer${os} by size, small first (w2055)${busy.length ? `; not idle: ${busy.join('; ')}` : ''}` };
  const base = baseClass(a.places, prefs, a.platform, a.now, a.blipMs, a.exclude);
  const skipped = base.skipped.length ? `; ${base.skipped.join('; ')}, so the next class is used (w2055: "If all small machines are offline, don't wait for them")` : '';
  if (!base.cls) return { wait: [], why: `no computer${os} that takes timed runs is up (never m5)${skipped}: it waits Queued until one comes back` };
  // 2. Pre-empt movable work off a computer of the base class.
  const why: string[] = [];
  for (const c of ok.filter((x) => base.ids.includes(x.id))) {
    const occ = a.occupants[c.id] ?? [];
    const no = preemptWhy(c, occ);
    if (no) {
      why.push(no);
      continue;
    }
    const moves = [...occ];
    return {
      preempt: c.id,
      moves,
      why: `no computer${os} that takes timed runs is idle; ${classText(c)} is the first ${base.cls} one whose work can move: ${moves.map((o) => `worker ${o.session.slice(0, 8)} (${o.requests.join(', ') || 'no open request'}) ${o.move ? `moves to ${o.move}` : 'is released (it serves no open request)'}`).join('; ')} (w2055)${skipped}`,
    };
  }
  const freed = why.length ? `; none can be freed: ${why.join('; ')}` : '';
  // 3. High, urgent or frantic: the big computers' fallback at once (w2048); normal or low: wait on the base class.
  if (atLeast(a.priority, 'high')) {
    const all = ok.filter((c) => upNow(c, a.now, a.blipMs)).map((c) => c.id);
    return { widen: all, why: `it is ${a.priority} priority and no computer${os} that takes timed runs is idle or can be freed${freed}${skipped}: it may go to any computer that takes timed runs, big ones included (w2048 fallback): ${all.join(' > ')}` };
  }
  return { wait: base.ids, why: `no computer${os} that takes timed runs is idle or can be freed${freed}${skipped}: at ${a.priority} priority it waits Queued on the ${base.cls} computers (${base.ids.join(', ')}), not on a busy shared one (w2055)` };
}

/** Whether a leg's needs reach past the timing classes (large or xlarge): its worker then times there as w2048's fallback. */
export const reachesBig = (ids: readonly string[], places: readonly Computer[]) => ids.some((id) => {
  const c = places.find((p) => p.id === id);
  return !!c && classRank(c) >= 2;
});

const osText = (platform?: string) => (platform === 'win32' ? ' on Windows' : platform === 'darwin' ? ' on macOS' : '');

/**
 * Why timed work may not start on `target` when it is first placed (w2168, lothsahn: "Please file a fix to understand and
 * fix why this got placed as ordinary work, as BEAST was about to start doing exclusive runs which really lowers our ability
 * to develop"): the timing order holds at start_agent too, not only for a Queued leg. While a computer that takes timed runs
 * is idle (notIdle), the first idle one by size gets it; `target` passes only when it is that one, or idle itself and of
 * the same class or smaller. With no idle computer the start goes on (a leg then waits Queued and pre-empts, w2055).
 */
export function timedStartProblem(id: string, target: string, places: readonly Computer[], prefs: PlacementPrefs = {}, platform?: string, exclude?: Readonly<Record<string, string>>): string | undefined {
  const ok = places.filter((c) => !timedEligible(c, prefs, platform, exclude)).sort(bySize);
  const idle = ok.find((c) => !notIdle(c));
  if (!idle || idle.id === target) return undefined;
  const here = ok.find((c) => c.id === target);
  if (here && !notIdle(here) && classRank(here) <= classRank(idle)) return undefined;
  const why = here ? (notIdle(here) ?? `${classText(here)} is bigger`) : `${target} takes no timed runs here`;
  return `${id} is timed work, and ${classText(idle)} is idle: the first idle computer${osText(platform)} that takes timed runs, by size, small first. Start it there (start_agent with machine "${idle.id}"), with its code work: not on ${target} (${why}). The timing order (w2055, w2168): an idle computer first, smallest class first; then pre-emption of movable work on a small one; then, for high or urgent work only, the big computers. lothsahn: "BEAST was about to start doing exclusive runs which really lowers our ability to develop".`;
}

/**
 * Where a started timed leg that only waits for its exclusive bench ticket on a big computer (large or xlarge) goes instead
 * (w2168): the first idle small or medium computer that takes timed runs, smallest first; undefined while none is idle. Its
 * worker is moved between turns only (Agents.timedLegRelocateFor checks that), never mid-turn, and the leg starts again there.
 */
export function timedRelocateStep(from: string, places: readonly Computer[], prefs: PlacementPrefs = {}, platform?: string, waits = 'for an exclusive bench ticket', exclude?: Readonly<Record<string, string>>): { to: string; why: string } | undefined {
  const here = places.find((c) => c.id === from);
  if (!here || classRank(here) < 2) return undefined;
  const idle = places.filter((c) => !timedEligible(c, prefs, platform, exclude) && classRank(c) <= 1 && !notIdle(c)).sort(bySize)[0];
  if (!idle) return undefined;
  return { to: idle.id, why: `${classText(idle)} became idle while it waited on ${classText(here)} ${waits}, which would idle every other slot there; a timed leg runs on the smallest idle computer${osText(platform)} (w2055, w2168)` };
}

/** The most of a computer's RAM a pinned game leg may ask to be free (w10795): a need above what a small computer ever has free never starts. */
const PINNED_MEM_SHARE = 0.6;

const freeMemGB = (c: Computer): number | undefined => (c.memTotalBytes && c.memUsedBytes !== undefined ? (c.memTotalBytes - c.memUsedBytes) / 1024 ** 3 : undefined);

/**
 * The free RAM (GB) a pinned game leg needs beside running CI jobs (w10795): its own Unity editor and the reserve. Ordinary
 * game work also reserves 10 GB for each running job (busyReasons, w10285); a timed leg opens its editor under its exclusive
 * bench ticket, which pauses the CI runners, and the daemon's launch gate (machine/unitySlots.ts unityMemBlockReason) still
 * holds that editor while a job runs. On biscuit (26.5 GB) the ordinary 24 GB was never free with a job running.
 */
export const pinnedMemNeedGB = (c: Pick<Computer, 'memTotalBytes'>): number =>
  Math.min(GAME_CI_MEM_UNITY_GB + GAME_CI_MEM_RESERVE_GB, c.memTotalBytes ? (PINNED_MEM_SHARE * c.memTotalBytes) / 1024 ** 3 : Infinity);

/**
 * What `c` lacks for a leg pinned to it, each with its measured value beside the needed one; [] when the leg can start
 * (w10795). The computer need not be idle, as it must be for a leg that could go elsewhere: the exclusive bench ticket the
 * leg times under makes it quiet, and a shared computer such as biscuit is never idle.
 */
export function pinnedShort(c: Computer, kind: LegKind = 'game', ffu = false): string[] {
  const out: string[] = [];
  if (kind === 'game') {
    out.push(...busyReasons({ ...c, ciBusy: 0 }));
    const free = freeMemGB(c);
    const need = pinnedMemNeedGB(c);
    if (c.ciBusy && free !== undefined && free < need) out.push(`${free.toFixed(1)} GB RAM free, ${need.toFixed(1)} GB needed for its Unity editor`);
    const back = c.resumesWaiting ?? 0;
    if (!c.freeSandboxes && c.sandboxes < c.maxSandboxes) out.push(`0 free sandboxes, 1 needed (${c.sandboxes} of ${c.maxSandboxes} made)`);
    else if (c.freeSandboxes && c.freeSandboxes <= back) out.push(`${c.freeSandboxes} free sandbox${c.freeSandboxes === 1 ? '' : 'es'}, ${back + 1} needed (${back} for released workers coming back)`);
  } else {
    out.push(...agentBusyReasons(c));
    if (!c.light && !c.freeSandboxes) out.push('0 free sandboxes and no light folders, 1 needed');
  }
  if (ffu) {
    if (c.cargoShort) out.push(c.cargoShort);
    // A worker that waits for disk holds up no slot that is free now: the take goes by priority (machine/ffuSlots.ts).
    if (c.ffuSlotsFull && !c.ffuSlotsFree) out.push(`0 free ffu build slots, 1 needed: ${c.ffuSlotsFull}`);
  }
  return out;
}

/** A Queued leg pinned to a computer, as pinnedLegHold reads it. */
export interface PinnedLeg {
  id: string;
  title: string;
  priority: WorkPriority;
  since: string;
  kind: LegKind;
  ffu: boolean;
}

/**
 * Why other work may not take a place on `c` now (w10795), or undefined: the pinned legs ahead of it (`legs`, the caller's
 * order) need what is left there. A pinned leg can go nowhere else, and w10612 (urgent) waited on biscuit while later, lower
 * work took each place that freed. Held is only what the legs use: a sandbox and an editor's RAM for a game leg, an ffu slot
 * for an FFU leg, an agent slot for each. No lapse (unlike LEG_HOLD_MS): FF Factory starts these legs itself.
 */
export function pinnedLegHold(c: Computer, legs: readonly PinnedLeg[], takes: { sandbox: boolean; game: boolean; ffu: boolean }): string | undefined {
  // Keeping work out frees no disk, so a leg that waits for disk holds nothing.
  const held = legs.filter((l) => !(l.ffu && c.cargoShort));
  const first = held[0];
  if (!first) return undefined;
  const games = held.filter((l) => l.kind === 'game').length;
  const ffus = held.filter((l) => l.ffu).length;
  // w10898: an FFU leg with no build slot to take waits for that slot, and holds no agent slot meanwhile.
  const seats = held.length - ffus + Math.min(ffus, c.ffuSlotsFree ?? ffus);
  const free = freeMemGB(c);
  const memFor = pinnedMemNeedGB(c) + games * GAME_CI_MEM_UNITY_GB;
  let what: string | undefined;
  if (takes.sandbox && games && c.freeSandboxes <= games) what = `next free sandbox (${c.freeSandboxes} free)`;
  else if (takes.ffu && ffus && c.ffuSlotsFree !== undefined && c.ffuSlotsFree <= ffus) what = `next free ffu build slot (${c.ffuSlotsFree} free)`;
  else if (takes.game && games && c.maxAgents - c.midTurn <= games) what = 'next agent slot';
  else if (seats && Math.min(c.maxAgents - c.midTurn, c.agentSeats ?? Infinity) <= seats) what = 'next agent slot';
  else if (takes.game && games && c.ciBusy && free !== undefined && free < memFor) what = `free RAM (${free.toFixed(1)} GB, ${memFor.toFixed(1)} GB needed for both)`;
  if (!what) return undefined;
  return `${c.id}'s ${what} is held for timed leg ${first.id} "${first.title.slice(0, 80)}" (${first.priority}, Queued since ${first.since.slice(11, 16)} UTC), which can run on no other computer${held.length > 1 ? ` (and ${held.length - 1} more pinned there)` : ''}: strict priority, then oldest first (w4620, w10795)`;
}

/**
 * A Queued timed leg pinned to its computers (w2521, server/machinePin.ts): it starts on one of those as soon as that one has
 * room for it (pinnedShort, w10795), else pre-empts as timedLegStep does, and never widens: with no room, or all offline, it
 * waits on them, however idle another computer is.
 */
export function pinnedLegStep(a: LegInput, pin: { ids: readonly string[]; why: string }): LegStep {
  const ids = pin.ids.map((id) => id.toLowerCase());
  const kind = a.kind ?? 'game';
  const places = a.places.filter((c) => ids.includes(c.id)).sort(bySize);
  const short: string[] = [];
  const room: Computer[] = [];
  for (const c of places) {
    const no = timedEligible(c, a.prefs, a.platform, a.exclude, kind);
    const lacks = no ? [no] : pinnedShort(c, kind, a.ffu).map((r) => `${c.id}: ${r}`);
    if (lacks.length) short.push(...lacks);
    else room.push(c);
  }
  const at = room.find((c) => !notIdle(c)) ?? room[0];
  const on = ids.join(' or ');
  if (at) return { start: at.id, why: `it must run on ${on} only (${pin.why}), and ${classText(at)} has room for it; its exclusive bench ticket makes the computer quiet for the timing (w2521, w10795)` };
  // Only workers between turns can move, which frees sandboxes: nothing an agent-seat leg waits for.
  const step = kind === 'game' ? timedLegStep({ ...a, places }) : undefined;
  if (step && 'preempt' in step) return step;
  if (!places.length) short.push(`${on} is not a computer FF Factory knows`);
  return { wait: [...ids], short, why: `it must run on ${on} only (${pin.why}): it waits Queued on ${on} and starts there by itself when ${ids.length > 1 ? 'one' : 'it'} can take it, never on another computer, however idle (w2521); ${short.join('; ')}` };
}
