import { WORK_PRIORITIES, type AgentIntegrity, type BenchLock, type BenchQueueReport, type PlayerCacheReport, type UnitySlotsReport, type WorkItem, type WorkPair, type WorkPriority } from '../shared/types.ts';
import type { SteamClient } from '../shared/steam.ts';
import { windowLacks, type DesktopSession } from '../shared/desktop.ts';
import { admitsPriority, ffuSlotsPass, holdLetsThrough, isFfuCargoWork, minPriorityText, MIN_PRIORITIES, reservedText, pairRoom, ROOM_STAND_MS, unfitWhy, legacyUnfitWhy, type MinPriority, type ReservedRoom, type RoomFit } from '../shared/capacity.ts';
import { AGENT_RAM_CRITICAL_PCT, ramPauseAt } from '../shared/agentBudget.ts';
import { unityMemShort } from '../shared/unityMemory.ts';

/**
 * Where new work has room (w416, Lothsahn: "make sure jobs are getting scheduled on LothDesktop", then "Game work should
 * be spread between LothDesktop and Beast, not just when BEAST is full"), and where it is preferred (w428, Ben: "favor
 * using lothdesktop and the m5 and m3 because beast is having issues with its processor and keeps crashing"). The
 * dispatcher picks the computer for each request itself (start_agent with a sandbox id; every worker runs in a sandbox,
 * w536); this module gives it each computer's room where it decides (list_sandboxes, system_status), which one the
 * next piece of game-repo work should go to, and a note when it places work elsewhere. It never moves or refuses
 * anything.
 */

/** One computer that can take a worker: a machine's pool of sandboxes (BEAST's own daemon's, LothDesktop's). */
export interface Computer {
  /** The machine id ("beast", "lothdesktop", "m5"). */
  id: string;
  online: boolean;
  /**
   * Why its worker fence failed (w5555), or undefined: its daemon refuses every sandbox worker's start so none runs
   * unfenced, so it takes no work of any kind until the fence is fixed or switched off on purpose.
   */
  fenceFailed?: string;
  /** w5965: its worker fence's state (Machine.fence.state): a pair run of a pre-w5297 player goes only where it is off. */
  fence?: 'off' | 'setting_up' | 'on' | 'failed';
  /** w6003: the integrity level its Windows sandbox agents were measured at (Machine.fence.agentIntegrity), and why not. */
  agentIntegrity?: AgentIntegrity;
  agentIntegrityWhy?: string;
  /** Agent processes up in its sandboxes; an idle one holds its memory too. */
  live: number;
  /**
   * Its seats taken, as its agent limit counts them for placement and the send check alike (MachineManager.seatsOn, w11131):
   * agents mid-turn (those waiting in a local queue too, w10894), turns sent and not yet reported, standing agents, other
   * projects' agents, and new workers whose first message is held.
   */
  midTurn: number;
  /** w11648: places counted in midTurn that are kept free for another project: they count against the agent limit, and are no load (workingOn). */
  kept?: number;
  /** The agents that count against its agent limit as its starts are held to it (Machines.runningOn, w10894): shown, not placed by. */
  running?: number;
  /** Its agent limit (server/machines.ts agentCap, w10894): every agent takes one slot. Also sets sizeClass and timedRank. */
  maxAgents: number;
  /** w9530: mid-turn agents currently waiting in a local resource queue (ffu-slot, bench, Unity slot), counted in midTurn. */
  queueWaiting?: number;
  sandboxes: number;
  maxSandboxes: number;
  /** Ready, labelled unused, no live agent. */
  freeSandboxes: number;
  memUsedBytes?: number;
  memTotalBytes?: number;
  /** Unity editors running (every Unity process its daemon counts, w469), and how many may. */
  editors?: number;
  maxEditors?: number;
  /** What they are: "1 interactive, 3 batch; 2 waiting (...)" (shared/fleet.ts unitySlotsLine). */
  editorsDetail?: string;
  /** VRAM its GPU Whisper for the portal's mic holds now (w615, machine/voice.ts), MiB: the editors share that GPU. */
  voiceVramMiB?: number;
  /** Workers that released their sandbox there while they waited and now wait to be placed again (w640): ahead of new work. */
  resumesWaiting?: number;
  /**
   * Agent seats left in its sandboxes (w1098): per sandbox, max_agents_per_sandbox less the agents mid-turn there, plus a
   * whole sandbox's worth for each sandbox it may still make. What work that needs no editor and no game sandbox (FF
   * Factory, FFBox, the plugin) takes; undefined when unknown, which counts as a seat.
   */
  agentSeats?: number;
  /**
   * w5924: its daemon makes light agent folders, so agent-only work needs no seat in a game sandbox (agentSeats unset): the
   * folders there now and how many hold a worker.
   */
  light?: { folders: number; inUse: number };
  /**
   * Whether work placed here may push a change to .github/workflows (w1463): its machine's gh login has the `workflow` scope
   * (true), lacks it (false), or nobody knows (undefined: no report, or a fine-grained login). For one person's work, a vault
   * GitHub token given there (machines.githubFromVault, docs/vault.md section 13) counts as true.
   */
  workflows?: boolean;
  /** Its gh login as the notes name it ("bryding (gist, read:org, repo)"; shared/ghLogin.ts ghLoginLabel). */
  gh?: string;
  /**
   * Its bench lock while a timed run holds it (w1600, MachineStats.benchLock): who holds it and since when. A Live view editor
   * started meanwhile would spoil that run's numbers, so a worker with Live view work waits for it before it starts one.
   */
  benchLock?: BenchLock;
  /** The timed legs in its bench queue, running or waiting (w1628, MachineStats.benchQueue): a release build goes elsewhere. */
  benchQueue?: BenchQueueReport;
  /** w1923: its timing calls of the last hour outside an exclusive ticket, in a line (shared/benchGlance.ts untimedText). */
  untimed?: string;
  /** Its platform (win32, darwin, linux): timed work that names one stays on it (w1628). */
  platform?: string;
  /** Its Steam client (w2459, Machine.steam): a pair run that needs Steam goes only where it is signed in. */
  steam?: SteamClient;
  /** Its desktop session (w2459, Machine.desktop): a pair run that clicks the game's menus goes only where it is unlocked. */
  desktop?: DesktopSession;
  /** The ready players its shared player cache holds (w4601, MachineStats.playerCache): a pair leg goes where its commit's is. */
  playerCache?: PlayerCacheReport;
  /** w3396 (shared/capacity.ts cargoShortOf): its sandbox drive is under the free space a new FFU (cargo) worker needs. */
  cargoShort?: string;
  /** w7548 (shared/capacity.ts ffuSlotsFullOf): every ffu build slot it may have is held, so a new FFU worker there waits for one. */
  ffuSlotsFull?: string;
  /** w7548 (ffuSlotFreeOf): its daemon reports an ffu build slot to take, or room to make one. */
  ffuSlotFree?: boolean;
  /** w7622 (ffuPlacedSince): FFU workers started here since its last ffu slot report that hold no slot yet; absent when none. */
  ffuPlaced?: number;
  /** w10073: ffu build slots still free to take (ffuSlotsToTake - ffuPlaced), and max ffu build slots reported by daemon. */
  ffuSlotsFree?: number;
  ffuSlotsMax?: number;
  /** w10073: count of CI runners currently running a job on this computer (from Machine.ciRunners); absent when 0/unknown. */
  ciBusy?: number;
  /**
   * w10901: memory claimed there and not held yet, GB, as its daemon counts it (UnitySlotsReport): by CI's steps, and by
   * Unity that still grows and workers' builds. Absent: none, or a daemon before w10901.
   */
  ciClaimGB?: number;
  claimedGB?: number;
  /** w11487: what its CI jobs may still grow by, as its daemon measured it. */
  ciGrow?: UnitySlotsReport['ciGrow'];
  /**
   * The legs requests hold for it in the ledger (w1863, WorkItem.legs), by priority then oldest: work already promised the
   * next place there, so they count as its queued timed work and the Capacity block names them.
   */
  legs?: { id: string; since: string }[];
  /**
   * Why it takes no timed runs (w1861, server/machines.ts noTimedRunsOf; m5 by default): timed work never goes there, not
   * even when no other computer has room, and its bench queue refuses every exclusive ticket.
   */
  noTimedRuns?: string;
  /** Why it runs no game players (w4621, server/machines.ts noPlayersOf; m3 by default): no pair-run leg goes there (its noTimedRuns says so for timed work). */
  noPlayers?: string;
  /**
   * Why it takes no build or test work (w8420; the noBuildWork setting, shared/workSettings.ts): it never has room for game
   * work (busyReasons), placement never picks it, unfitWhy keeps timed, window, Live view and player work off it, and no ffu
   * move is offered there. Read-only agent work still goes there when started there by name.
   */
  noBuildWork?: string;
  /** Why it takes no load tests (w8509; the noLoadTests setting): unfitWhy keeps load tests and timed runs off it. */
  noLoadTests?: string;
  /**
   * Why it takes no GPU work (w8509; the noGpuWork setting): it never has room for game work (busyReasons: a Unity editor),
   * and unfitWhy keeps pair runs, timed runs, Live view, player builds and window work off it. CPU agent and FFU work go there.
   */
  noGpuWork?: string;
  /**
   * Why it takes no new heavy work (w11267; the noNewHeavyWork setting): it never has room for game work (busyReasons), FFU
   * work passes it over (pickComputer) and unfitWhy keeps other heavy work off it. Work that needs only an agent slot goes there.
   */
  noNewHeavyWork?: string;
  /** When its daemon dropped, while it is offline (Machine.lastSeen, w2048): a short drop is a blip, a long one an outage. */
  offlineSince?: string;
  /**
   * Of `editors`, those open in a sandbox no worker holds (w2055): left by a worker that stopped, they run nothing, so they do
   * not make a computer busy for the timing order (lothlaptop at 08:38 MDT on 2026-10-24: 1 editor, 0 live).
   */
  idleEditors?: number;
  /** Its CPU use over the last minute, % (w2054, Machines.cpuOf): the mean of its daemon's 15 s reports; undefined when none came. */
  cpuPct?: number;
  /** w11648 (steadyFfu): it runs no FFU build, has a slot to take and its memory pressure is normal: its CPU alone bars no FFU work (forFirstFfu). */
  firstFfuBuild?: true;
  /** w11648: read for that build (forFirstFfu): swampedWhy says nothing. */
  cpuWaived?: true;
}


/**
 * A computer's size class by its agent slots (w2055, lothsahn, 2026-10-24: "let's stop calling them by machine name. Small:1
 * slot, medium:2-3 slots. Large:4-6 slots. Xlarge:7+"). The timing rules name classes, never machines (m5's no timed runs
 * and LothDesktop's play yield stay machine rules). The portal journal of 2026-10-24 reads lothlaptop 1 (small), biscuit 4
 * and beast 6 (large), lothdesktop 10 (xlarge).
 */
export type SizeClass = 'small' | 'medium' | 'large' | 'xlarge';
export const SIZE_CLASSES: readonly SizeClass[] = ['small', 'medium', 'large', 'xlarge'];
export const SMALL_MAX_SLOTS = 1;
export const MEDIUM_MAX_SLOTS = 3;
export const LARGE_MAX_SLOTS = 6;
export const sizeClass = (slots: number): SizeClass => (slots <= SMALL_MAX_SLOTS ? 'small' : slots <= MEDIUM_MAX_SLOTS ? 'medium' : slots <= LARGE_MAX_SLOTS ? 'large' : 'xlarge');
export const classOf = (c: Pick<Computer, 'maxAgents'>) => sizeClass(c.maxAgents);
/** Its place in SIZE_CLASSES: small 0 .. xlarge 3. */
export const classRank = (c: Pick<Computer, 'maxAgents'>) => SIZE_CLASSES.indexOf(classOf(c));
/** "biscuit (large, 5 agent slots)". */
export const classText = (c: Pick<Computer, 'id' | 'maxAgents'>) => `${c.id} (${classOf(c)}, ${c.maxAgents} agent slot${c.maxAgents === 1 ? '' : 's'})`;

/** config placement (w428): computers to try first, in order, and computers to keep work off, with why. */
export interface PlacementPrefs {
  /** Machine ids, first choice first. Those not named come after, spread by room. */
  prefer?: string[];
  /** Machine id to the reason: used only when no other computer has room. */
  avoid?: Record<string, string>;
  /**
   * Machine id to who holds it and why ("Ben testing, 2026-10-12", w1089): NO new work goes there, game or not, even when
   * every other computer is busy. It still shows its room, tagged HELD, and a request waiting while only held computers
   * have room is Queued with that said (not WRONG).
   */
  hold?: Record<string, string>;
  /**
   * The requests a hold lets through (w1863, lothsahn: "stop all work on LothDesktop except w1785 until it's done"): per held
   * computer, request ids whose workers there still resume (Agents.machineHold), and the hold's reason names them.
   */
  holdExcept?: Record<string, string[]>;
  /**
   * Where work that needs a Live view goes first (w1600), machine ids in order: config placement.live, else DEFAULT_LIVE.
   * Those without room, held or avoided are skipped, and the rest of the work's placement is the general one.
   */
  live?: string[];
  /**
   * Where game builds run first (w1606), machine ids in order: config placement.build, else DEFAULT_BUILD. Work that builds
   * a player goes there first like Live view work, and a build declared coming there clears it (server/buildPlans.ts).
   */
  build?: string[];
  /**
   * Machine id to the lowest priority of work placed there (w1643, config placement.minPriority; lothsahn: "If normal (all
   * work), if high, high and urgent, if urgent, urgent only"). For work below it the computer is held (holdOf): never picked,
   * not even when nothing else has room, so that work waits Queued. The workers already there and their resumes are not
   * touched (holdReason reads only `hold`).
   */
  minPriority?: Record<string, MinPriority>;
  /**
   * The priority of the work being placed, as its request has it now (w1643): what minPriority is held against. Unset is
   * normal, which is also what the Capacity block's "Next" lines are for.
   */
  priority?: WorkPriority;
  /**
   * w7548: the work being placed is FFU work (shared/capacity.ts isCargoRepo): a computer whose ffu build slots are all held
   * (Computer.ffuSlotsFull) loses to one with room and a slot to take, before placement.prefer and the spread (forFfu).
   */
  ffu?: boolean;
  /**
   * The load, %, at which a computer counts as full for the first pass of placement (w2054, config placement.spillAtPercent,
   * default SPILL_AT_PCT): new work goes to the first one in placement.prefer under it, then to the overflow computers under
   * it, and only when every one is at it or over to placement.prefer's order up to real capacity. 100 turns the tiers off.
   */
  spillAtPercent?: number;
  /**
   * w6754: what the minute audit does with a machine exclusion that cites no live reason (server/exclusionAudit.ts): 'warn'
   * logs it (the default), 'enforce' drops it and re-queues the request, 'off' does nothing. Config placement.exclusions.
   */
  exclusions?: ExclusionMode;
}

/** w6754: config placement.exclusions. */
export const EXCLUSION_MODES = ['warn', 'enforce', 'off'] as const;
export type ExclusionMode = (typeof EXCLUSION_MODES)[number];

const ORDER: readonly WorkPriority[] = WORK_PRIORITIES;

/** The lowest priority among `work` (what a move must let in, w1643), or undefined for none. */
export const lowestPriority = (work: readonly { priority: WorkPriority }[]): WorkPriority | undefined =>
  work.reduce<WorkPriority | undefined>((a, w) => (a === undefined || ORDER.indexOf(w.priority) < ORDER.indexOf(a) ? w.priority : a), undefined);

/** The placement settings for work of `priority` (w1643): the same, with the priority minPriority is read against. */
export const forPriority = (prefs: PlacementPrefs, priority: WorkPriority | undefined): PlacementPrefs => (priority ? { ...prefs, priority } : prefs);

/** `prefs` for placing FFU work (w7548, PlacementPrefs.ffu), when `ffu`. */
export const forFfu = (prefs: PlacementPrefs, ffu: boolean): PlacementPrefs => (ffu ? { ...prefs, ffu: true } : prefs);

/**
 * `prefs` for placing a worker of `ids` (w6876): without the holds whose exceptions let one of them through (holdLetsThrough),
 * as holdReason reads them, so pickComputer, holdOf and the timed placement may pick that computer for it and for nothing else.
 */
export function forWork(prefs: PlacementPrefs, ids: string | readonly string[] | undefined): PlacementPrefs {
  const lifted = Object.keys(prefs.hold ?? {}).filter((k) => holdLetsThrough(exceptOf(prefs, k), ids));
  if (!lifted.length) return prefs;
  return { ...prefs, hold: Object.fromEntries(Object.entries(prefs.hold!).filter(([k]) => !lifted.includes(k))) };
}

/** The computers reserved for higher work (placement.minPriority above normal), id to its lowest priority. */
export const minOf = (prefs: PlacementPrefs) =>
  new Map(Object.entries(prefs.minPriority ?? {}).filter(([, v]) => MIN_PRIORITIES.includes(v) && v !== 'normal').map(([k, v]) => [placeId(k), v]));

/** "reserved for urgent work only (placement.minPriority urgent; this work is normal)": why `id` takes no work of `priority`, or undefined. */
export function reservedReason(id: string, prefs: PlacementPrefs, priority = prefs.priority): string | undefined {
  const min = minOf(prefs).get(placeId(id));
  if (!min || admitsPriority(min, priority)) return undefined;
  return `reserved for ${minPriorityText(min)} (placement.minPriority ${min}; this work is ${priority ?? 'normal'})`;
}

/**
 * Where Live view work goes when config placement.live is not set (w1600). Ben, 2026-10-19: "can you prioritize beast for
 * stuff that needs live view? live view is often too slow" (the w1466 Siege Carapace view ran at about 3 fps on lothdesktop).
 */
export const DEFAULT_LIVE = ['beast'];

/** The computers Live view work tries first, in order (placement.live, else DEFAULT_LIVE). */
export const liveOf = (prefs: PlacementPrefs): string[] => (prefs.live?.length ? prefs.live : DEFAULT_LIVE).map(placeId);

/**
 * Where an urgent release builds when config placement.build is not set (w1606; w1639). Ben, 2026-10-20: "when you know
 * builds are coming up, we also prioritize using beast for builds because its faster"; lothsahn, 2026-10-20 (w1639): "a
 * quick or urgent release (beast, if offline, LothDesktop)". The first ONLINE one in order: an offline computer is
 * skipped, a busy one is cleared for it (build_plan), never passed over.
 */
export const DEFAULT_BUILD = ['beast', 'lothdesktop'];

/** The computers builds try first, in order (placement.build, else DEFAULT_BUILD). */
export const buildOf = (prefs: PlacementPrefs): string[] => (prefs.build?.length ? prefs.build : DEFAULT_BUILD).map(placeId);

/** Timed work (w1628, shared/capacity.ts needsTimed): on any platform, or on the one its words name. */
export type TimedKind = 'timed' | 'timed:win32' | 'timed:darwin';

/** Work placed on a first list before the general placement: a Live view (w1600), a release build (w1606), timed work (w1628). */
export type FirstKind = 'live' | 'build' | TimedKind;

const FIRST: Record<'live' | 'build', { of: (p: PlacementPrefs) => string[]; key: string; label: string; why: string }> = {
  live: { of: liveOf, key: 'placement.live', label: 'Live view work', why: 'w1600: Live views stream fastest there' },
  build: { of: buildOf, key: 'placement.build', label: 'Urgent release work', why: 'w1639: "beast, if offline, LothDesktop"' },
};

/**
 * Where timed or exclusive-lock work goes (w1628, w1872). An exclusive bench turn idles every other slot of its computer, so
 * locking a big one wastes the most work. lothsahn, 2026-10-20: "We should also prefer boxes with a small number of slots
 * and players for timed runs, not beast since it's big"; 2026-10-23 (w1872): "favors placing jobs that need an exclusive
 * lock or timing runs on machines that have a smaller number of editors or slots. This is to avoid locking out work
 * because a machine that can handle a bunch of things but is locked down to one is less efficient". Among the computers
 * with room (online, under their limits), not held (a paused one is held) or avoided, that take timed runs (w1861: not
 * m5) and on the platform its words name, ranked by `timedRank`: the fewest agent slots, then the lowest editor limit,
 * then the fewest live agents (the workers its turn would pause), then the fewest timed legs queued, then
 * placement.prefer's order. BEAST, the biggest, comes last. A one-worker computer (agent cap 1) ranks first: its bench
 * queue never limits or pre-empts a turn there (w1832). A timed A/B compares its legs on one computer, so a slower one
 * gives as good an answer; work whose absolute numbers must come from one computer names it, and the dispatcher keeps it
 * there. Undefined when none has room: the general placement then (never a computer that takes no timed runs).
 */
export function pickTimed(places: readonly Computer[], prefs: PlacementPrefs, t: TimedKind): { pick: Computer; why: string } | undefined {
  const platform = t === 'timed' ? undefined : t.slice(6);
  const sorted = timedRank(places, prefs, platform);
  if (!sorted.length) return undefined;
  const p = sorted[0];
  const ranked = sorted.map(timedSize).join(' > ');
  const legs = p.legs?.length ? `; ${legsText(p.legs)}: start ${p.legs.length > 1 ? 'those' : 'that'} there first` : '';
  // The online ones without room now, smallest first, so the line shows the whole ranking (w1872: "lothdesktop (…); never m5").
  const full = places
    .filter((x) => x.online && !x.noTimedRuns && (!platform || x.platform === platform) && !sorted.includes(x) && !holdOf(prefs).has(x.id) && !avoidOf(prefs).has(x.id))
    .sort((a, b) => a.maxAgents - b.maxAgents || (a.maxEditors ?? 0) - (b.maxEditors ?? 0) || a.id.localeCompare(b.id));
  const later = full.length ? `; no room now: ${full.map((x) => classText(x)).join(', ')}` : '';
  return { pick: p, why: `timed or exclusive-lock work goes to the smallest computer with room${platform ? ` on ${platform}` : ''} (w1872, lothsahn: "machines that have a smaller number of editors or slots"): ${ranked}${later}${legs}${noTimedNote(places)}` };
}

// Its bench queue's timed legs, and the ledger's legs held for it (w1863: w1789's and w1785's m5 legs went unnamed here).
const queuedTimed = (p: Computer) => (p.benchQueue?.timed ?? 0) + (p.legs?.length ?? 0);

/**
 * The refusal for timed or exclusive-lock work pinned to a computer that takes none (w1861, w1872), else undefined. A pin
 * wins over timedRank everywhere else (lothsahn: "If a worker requests a specific machine for a reason, it does need to
 * follow the workers request or the orchestrator's request for that placement. In absence of any preference, it should
 * use this list"), but not here: "that should go back to the orchestrator or worker ... The orchestrator worker then can
 * pick a new machine or escalate to an operator if it is unable to pick a new machine". So nothing starts and nothing is
 * moved: the caller gets why and the computers that do take it, ranked (with room first). Since w2147 the escalation is
 * never a question for a person: when none of them is online or has room the work is queued with needs naming them.
 */
export function timedPinRefusal(target: string, places: readonly Computer[], prefs: PlacementPrefs, t: TimedKind): string | undefined {
  const here = places.find((p) => p.id === placeId(target));
  if (!here?.noTimedRuns) return undefined;
  const platform = t === 'timed' ? undefined : t.slice(6);
  const ranked = timedRank(places, prefs, platform);
  const rest = places.filter((p) => p.online && !p.noTimedRuns && (!platform || p.platform === platform) && !ranked.includes(p)).map((p) => `${p.id} (no room now)`);
  const list = [...ranked.map(timedSize), ...rest];
  return `${here.id} takes no timed or exclusive-lock work (${here.noTimedRuns}; w1861): this timed work was not started or moved. Pick another computer${platform ? ` on ${platform}` : ''} and start it there: ${list.length ? list.join(' > ') : 'none is online'} ("Next timed work" ranks them, w1872). If none of them is online or has room, queue it with needs naming them: it starts by itself on the first that comes online or frees up (w2055 order); never ask a person for a computer (w2147).`;
}

/** needsTimed's answer (shared/capacity.ts) as a placement kind (w1628). */
export const timedKindOf = (t: false | 'any' | 'win32' | 'darwin'): TimedKind | false => (t === false ? false : t === 'any' ? 'timed' : `timed:${t}`);

/** The computers that take no timed runs, with why, and those that take `t`, best first (w1872): what the ledger re-places a wait by. */
export interface TimedFacts {
  noTimed: Record<string, string>;
  takes: string[];
}

/**
 * TimedFacts for the ledger (w1872, lothsahn: "Have the dispatcher replace anything waiting on timing on m5"): `takes` is
 * timedRank's order (with room), then the other computers on the platform that take timed runs, online and small first.
 */
export function timedFacts(places: readonly Computer[], prefs: PlacementPrefs, t: TimedKind): TimedFacts {
  const platform = t === 'timed' ? undefined : t.slice(6);
  const ranked = timedRank(places, prefs, platform);
  const rest = places
    .filter((p) => !p.noTimedRuns && (!platform || p.platform === platform) && !ranked.includes(p))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.maxAgents - b.maxAgents || a.id.localeCompare(b.id));
  return { noTimed: Object.fromEntries(places.filter((p) => p.noTimedRuns).map((p) => [p.id, p.noTimedRuns as string])), takes: [...ranked, ...rest].map((p) => p.id) };
}

/** "m3 (2 agent slots, 1 editor, 0 live)" (w1872): what timedRank compares. */
const timedSize = (p: Computer) => `${p.id} (${classOf(p)}, ${p.maxAgents} agent slot${p.maxAgents === 1 ? '' : 's'}, ${p.maxEditors ?? '?'} editor${p.maxEditors === 1 ? '' : 's'}, ${p.live} live${queuedTimed(p) ? `, ${queuedTimed(p)} timed queued` : ''})`;

/**
 * The computers timed or exclusive-lock work may go to, best first (w1872, pickTimed's rule): with room, not held or
 * avoided, taking timed runs, on `platform` when given. Exported for tests.
 */
export function timedRank(places: readonly Computer[], prefs: PlacementPrefs = {}, platform?: string): Computer[] {
  const hold = holdOf(prefs);
  const avoid = avoidOf(prefs);
  const prefer = (prefs.prefer ?? []).map(placeId);
  const preferAt = (p: Computer) => (prefer.includes(p.id) ? prefer.indexOf(p.id) : prefer.length);
  const ok = places.filter((p) => hasRoom(p) && !hold.has(p.id) && !avoid.has(p.id) && !p.noTimedRuns && (!platform || p.platform === platform));
  const key = (p: Computer) => [p.maxAgents, p.maxEditors ?? Number.MAX_SAFE_INTEGER, p.live, queuedTimed(p), preferAt(p)];
  return [...ok].sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return a.id.localeCompare(b.id);
  });
}

/**
 * RAM in use at which a computer counts as busy. A judgment set from w416's numbers: BEAST at 55 of 64 GB (86%) with 7
 * agents was overloaded, LothDesktop at 30 of 64 GB (47%) had room; one more Unity editor takes 8-12 GB (the dispatcher
 * brief), about 15% of 64 GB.
 */
export const RAM_BUSY_PCT = 85;

/**
 * Room scores closer than this count as even: the next piece of work goes to the one with fewer live agents, then to
 * the one that did not take the last. A judgment: ten points is one agent of ten slots, or about 6 GB of 64.
 */
export const EVEN_MARGIN = 0.1;

/** A computer's `voiceVramMiB` from its GPU Whisper's status (w615): only while the model is loaded. */
export const voiceVram = (s: { state: string; vramMiB?: number } | undefined): Pick<Computer, 'voiceVramMiB'> => (s?.state === 'ready' && s.vramMiB ? { voiceVramMiB: s.vramMiB } : {});

/** A computer's id as placement compares it: machine ids are lower-case. */
export const placeId = (id: string) => id.trim().toLowerCase();

export const memPct = (p: Pick<Computer, 'memUsedBytes' | 'memTotalBytes'>): number | undefined =>
  p.memTotalBytes && p.memUsedBytes !== undefined ? Math.round((100 * p.memUsedBytes) / p.memTotalBytes) : undefined;

/**
 * Why a computer is busy (its agent cap reached, RAM high, no sandbox to use or make), or [] when it is not. The agent cap
 * counts the agents mid-turn, as start_agent's gate does (machines.ts capFull, w384), not the idle ones between turns
 * (w1983, lothsahn: "we have 20 queued runs, why are we not scheduling them on stuff?": at 03:50Z BEAST read BUSY at "9 live
 * agents of 6" with beast/slot4 free and 3 of them mid-turn, so no queued work, pair runs included, saw room there).
 */
/** CPU over the last minute, %, at which a computer counts as swamped once half its agents are mid-turn (w10397). */
export const CPU_FULL_PCT = 95;

/** w11648: the agents mid-turn that load a computer: midTurn without the places kept free there. */
const workingOn = (p: Pick<Computer, 'midTurn' | 'kept'>): number => p.midTurn - (p.kept ?? 0);

/**
 * w10397: why a computer is swamped, or undefined: its CPU has been at CPU_FULL_PCT or more over the last minute AND at least
 * half its agent cap is mid-turn. More work there only slows what runs: on 2026-12-23 placement took lothdesktop from 6 to 21
 * agents mid-turn in 40 minutes at 100% CPU, and its daemon stalled up to 25.7 s. CPU alone is no reason: one cargo build fills
 * every core, and a computer with few agents still takes work then (w10073, lothsahn: speed is the measure).
 */
export function swampedWhy(p: Pick<Computer, 'cpuPct' | 'midTurn' | 'kept' | 'maxAgents' | 'cpuWaived'>): string | undefined {
  if (p.cpuWaived) return undefined;
  const cap = p.maxAgents;
  if (p.cpuPct === undefined || p.cpuPct < CPU_FULL_PCT || workingOn(p) < Math.max(1, Math.ceil(cap / 2))) return undefined;
  return `CPU ${p.cpuPct}% over the last minute with ${workingOn(p)} of ${cap} agents mid-turn: new work waits until it eases (w10397)`;
}

/**
 * w10901: why a new Unity editor does not fit in a computer's memory, by the rule its daemon starts one with
 * (shared/unityMemory.ts), or undefined: it fits, an editor is up in a free sandbox, or the computer reports no memory. With
 * `least`, only what no start there goes under however long it waits: a computer short of that has no room for game work.
 * One short of the whole need only comes last (pickComputer): its daemon queues the editor until it fits.
 */
export function editorMemShort(p: Pick<Computer, 'memTotalBytes' | 'memUsedBytes' | 'ciBusy' | 'ciClaimGB' | 'ciGrow' | 'claimedGB' | 'idleEditors'>, least = false): string | undefined {
  if (!p.memTotalBytes || p.memUsedBytes === undefined) return undefined;
  if (!least && (p.idleEditors ?? 0) > 0) return undefined;
  const totalGB = p.memTotalBytes / 1024 ** 3;
  return unityMemShort({ freeGB: totalGB - p.memUsedBytes / 1024 ** 3, totalGB, ciJobs: p.ciBusy, ciClaimGB: p.ciClaimGB, ciGrow: p.ciGrow, otherClaimGB: p.claimedGB, waitedLong: least });
}

export function busyReasons(p: Computer): string[] {
  const out: string[] = [];
  if (!p.online) out.push('offline');
  if (p.fenceFailed) out.push(`worker fence failed: ${p.fenceFailed}`);
  // w8420: game work is build and test work (a game sandbox, its Unity editor)
  if (p.noBuildWork) out.push(`it takes no build or test work (${p.noBuildWork})`);
  // w8509: and GPU work (its Unity editor)
  else if (p.noGpuWork) out.push(`it takes no GPU work, and game work runs a Unity editor (${p.noGpuWork})`);
  // w11267: nor new heavy work, which game work is
  else if (p.noNewHeavyWork) out.push(`it takes no new heavy work (${p.noNewHeavyWork})`);
  if (p.midTurn >= p.maxAgents) out.push(`${p.midTurn} agents mid-turn of ${p.maxAgents}`);
  else {
    const swamped = swampedWhy(p);
    if (swamped) out.push(swamped);
  }
  const pct = memPct(p);
  if (pct !== undefined && pct >= RAM_BUSY_PCT) out.push(`RAM ${pct}% used`);
  else {
    const short = editorMemShort(p, true);
    if (short) out.push(`${short}: no room for a Unity editor`);
  }
  if (!p.freeSandboxes && p.sandboxes >= p.maxSandboxes) out.push(`no free sandbox (${p.sandboxes} of ${p.maxSandboxes} made, all in use)`);
  const editors = editorsFull(p);
  if (editors) out.push(editors);
  return out;
}

/**
 * Why a computer has no Unity editor for new game work (w4775), or undefined: its editors (every Unity process its daemon
 * counts, slots granted but not started included) at or over its limit, and no free sandbox with an editor already up for
 * the new worker to take. Its daemon grants no more there until one stops, so a worker placed there cannot compile or test
 * (2026-11-19 11:30Z: w4773 started on lothdesktop at "Unity editors 4 of 3" and its editor start was refused at 11:41Z).
 * A worker that already holds its sandbox's editor resumes there as before: resumes and messages do not read room.
 */
export function editorsFull(p: Pick<Computer, 'editors' | 'maxEditors' | 'idleEditors'>): string | undefined {
  if (!p.maxEditors || (p.editors ?? 0) < p.maxEditors || (p.idleEditors ?? 0) > 0) return undefined;
  return `Unity editors ${p.editors} of ${p.maxEditors}${p.editors! > p.maxEditors ? ', over its limit' : ''}: no editor for new game work`;
}

/** Room for one more worker: online, under its agent limit and the RAM line, with a free sandbox or room to make one. */
export const hasRoom = (p: Computer) => busyReasons(p).length === 0;

/**
 * Why a computer has no agent slot for work that needs no Unity editor and no game sandbox (w1098, lothsahn: "FFBox and FF
 * Factory updates don't need unity editors"): offline, its agent cap reached (the agents mid-turn, which is what
 * start_agent's queue counts, machines.ts capFull), or no seat in any sandbox. Editors, RAM for Unity and a free game
 * sandbox do not count. [] when it has one.
 */
export function agentBusyReasons(p: Computer): string[] {
  const out: string[] = [];
  if (!p.online) out.push('offline');
  if (p.fenceFailed) out.push(`worker fence failed: ${p.fenceFailed}`);
  const cap = p.maxAgents;
  if (p.midTurn >= cap) out.push(`${p.midTurn} agents mid-turn of ${cap}`);
  else {
    const swamped = swampedWhy(p);
    if (swamped) out.push(swamped);
  }
  const pct = memPct(p);
  if (pct !== undefined && pct >= AGENT_RAM_CRITICAL_PCT) out.push(`RAM ${pct}% used`);
  else if (pct !== undefined && pct >= RAM_BUSY_PCT && workingOn(p) >= ramPauseAt(p.maxAgents)) out.push(`RAM ${pct}% used with ${workingOn(p)} of ${p.maxAgents} agents mid-turn`);
  if (p.agentSeats !== undefined && p.agentSeats <= 0) out.push('no agent seat in any sandbox');
  return out;
}

/**
 * w11648: `p` as FFU work reads it. The one FFU build of a computer with steadyFfu does not wait for the CPU other agents' test
 * runs fill: on m3 CPU at 95% or more with half its cap mid-turn was 6% of two days. Every other reason stands.
 */
export const forFirstFfu = (p: Computer): Computer => (p.firstFfuBuild && !p.cpuWaived ? { ...p, cpuWaived: true } : p);

/** An agent slot for work that needs no editor (w1098). */
export const hasAgentRoom = (p: Computer) => agentBusyReasons(p).length === 0;

/** What a request needs of a computer (WorkItem.needs): a game sandbox with an editor, or only an agent slot. */
export type NeedKind = 'game' | 'agent';

/** Whether a computer has room for `kind` of work: the one test every room check goes through. */
export const hasRoomFor = (p: Computer, kind: NeedKind) => (kind === 'game' ? hasRoom(p) : hasAgentRoom(p));

/**
 * Room now, the one answer behind the Capacity block's ROOM/BUSY, decide_work queue's refusal, the Queued WRONG flag and
 * the page (w1089: the dispatcher saw "lothdesktop has room" beside a BUSY line because each had its own count). `game`:
 * computers with room for game work that are not held; `agent`: the same for work that needs only an agent slot; `held`:
 * computers with room that a hold keeps work off, with who and why.
 */
export interface RoomNow {
  game: string[];
  agent: string[];
  /** w11648: computers with an agent place for FFU work alone (forFirstFfu): only their CPU bars the rest. */
  ffuAgent?: string[];
  /** `except` (w6876): the requests the hold lets through (holdLetsThrough); for them that computer is room (roomIds). */
  held: { id: string; why: string; for: NeedKind[]; except?: string[] }[];
  /**
   * Computers with room that placement.minPriority reserves for higher work (w1643), with their lowest priority: not in `game`
   * or `agent`, which are for low and normal work; roomIds adds those a request's priority reaches.
   */
  reserved?: ReservedRoom[];
  /** Each computer with room, id to its numbers at this moment: a log line of a flag explains itself when it is read hours later. */
  detail?: Record<string, string>;
  /** Each computer with room, id to what decides which work can run there (w1944, shared/capacity.ts unfitWhy). */
  fit?: Record<string, RoomFit>;
  /**
   * Since when each computer has had room without a break, `${kind}:${id}` to epoch ms (w1944, Agents.roomFacts): room that
   * freed a minute ago is not yet a wrong Queued, since the capacity ping takes its quiet spell and a dispatcher turn to act.
   */
  since?: Record<string, number>;
  /**
   * How many more workers each computer with room takes now, `${kind}:${id}` to a count (w1944, lothsahn: "Why does the
   * dispatcher say biscuit has room when it's full?"): one free sandbox is room for the first queued request that fits there,
   * not for every one, so the rest are not WRONG and decide_work queue does not refuse them (shared/workState.ts roomShares).
   */
  slots?: Record<string, number>;
}

/** The holds a person or FF Factory set (placement.hold, paused machines, coming builds): they also stop resumes there. */
const holdOnly = (prefs: PlacementPrefs) => new Map(Object.entries(prefs.hold ?? {}).map(([k, v]) => [placeId(k), `${v}${exceptText(exceptOf(prefs, k))}`]));

/** The requests the hold of computer `id` lets through (w1863), lower case. */
export const exceptOf = (prefs: PlacementPrefs, id: string): string[] => {
  const key = Object.keys(prefs.holdExcept ?? {}).find((k) => placeId(k) === placeId(id));
  return key ? prefs.holdExcept![key].map((x) => x.trim().toLowerCase()) : [];
};
const exceptText = (ids: readonly string[]) => (ids.length ? `; except ${ids.join(', ')}` : '');

/**
 * The computers new work of prefs.priority may not go to, id to why: the holds, and those placement.minPriority reserves for
 * higher work (w1643). A reservation is a hold for the work below it, not an avoid: it never overflows when nothing else has
 * room, since a reservation that overflows reserves nothing.
 */
export const holdOf = (prefs: PlacementPrefs) => {
  const out = holdOnly(prefs);
  for (const id of minOf(prefs).keys()) {
    const why = out.has(id) ? undefined : reservedReason(id, prefs);
    if (why) out.set(id, why);
  }
  return out;
};

/**
 * How many more workers of `kind` a computer with room takes now (w1944, RoomNow.slots): game work, its free sandboxes and
 * those it may still make, up to its agent limit; agent-slot work, its free seats up to its agent cap. At least 1, since
 * hasRoomFor said it has room.
 */
export function slotsOf(p: Computer, kind: NeedKind): number {
  const totalLeft = p.maxAgents - p.midTurn;
  const n = kind === 'game' ? Math.min(p.freeSandboxes + Math.max(0, p.maxSandboxes - p.sandboxes), totalLeft) : Math.min(p.agentSeats ?? totalLeft, totalLeft);
  return Math.max(1, n);
}

/** What decides which work can run on `p` (RoomNow.fit, shared/capacity.ts unfitWhy). */
export const fitOf = (p: Computer): RoomFit => ({ ...(p.platform ? { platform: p.platform } : {}), ...(p.noTimedRuns ? { noTimedRuns: p.noTimedRuns } : {}), ...(p.noPlayers ? { noPlayers: p.noPlayers } : {}), ...(p.noBuildWork ? { noBuildWork: p.noBuildWork } : {}), ...(p.noNewHeavyWork ? { noNewHeavyWork: p.noNewHeavyWork } : {}), ...(p.noLoadTests ? { noLoadTests: p.noLoadTests } : {}), ...(p.noGpuWork ? { noGpuWork: p.noGpuWork } : {}), ...(p.steam ? { steam: p.steam } : {}), ...(p.desktop ? { desktop: p.desktop } : {}), ...(p.cargoShort ? { cargoShort: p.cargoShort } : {}), ...(p.ffuSlotsFull ? { ffuSlotsFull: p.ffuSlotsFull } : {}), ...(p.ffuSlotFree && !p.noBuildWork && !p.noNewHeavyWork ? { ffuSlotFree: true } : {}), ...(p.ffuSlotsFree !== undefined ? { ffuSlotsFree: p.ffuSlotsFree } : {}), ...(p.playerCache?.entries.length ? { playerCache: p.playerCache } : {}), ...(p.fence ? { fence: p.fence } : {}), ...(p.agentIntegrity ? { agentIntegrity: p.agentIntegrity } : {}), ...(p.agentIntegrityWhy ? { agentIntegrityWhy: p.agentIntegrityWhy } : {}) });

/**
 * Whether pair run `w` could ever get all its legs at once (w3530): pairRoom over every computer that is online and not held
 * or paused (placement.hold, a tray pause), busy or not, that unfitWhy lets one of its legs on. One that cannot holds no
 * computer while it waits: after #878 went live (2026-11-08 03:17Z) biscuit was held for w3347, urgent, timed and kept off
 * beast and lothdesktop, whose only other computers were m3 (offline 51 h) and lothlaptop (paused by hand), so the one waiting
 * pair could never start and w3467 and w3469, which any two computers fit, held nothing for an hour.
 */
export function pairCanFinish(places: readonly Computer[], prefs: PlacementPrefs, w: Pick<WorkItem, 'needs' | 'title' | 'brief' | 'notes' | 'pair'>, needs?: readonly string[]): boolean {
  const hold = holdOnly(prefs);
  const want = needs?.map((n) => n.toLowerCase());
  const up = places.filter((p) => p.online && !hold.has(p.id) && (!want?.length || want.includes(p.id.toLowerCase())));
  const fit = Object.fromEntries(up.map((p) => [p.id, fitOf(p)]));
  return !pairRoom(w, up.map((p) => p.id).filter((id) => !unfitWhy(w, id, fit, needs)), fit).short;
}

/**
 * w6003: which computers can take a leg of a pre-w5297 pair run (WorkPair.legacyData), by the measured integrity level
 * of their sandbox agents (shared/capacity.ts legacyUnfitWhy), and a line that names each other computer and why. When
 * fewer fit than its legs, the line says "no computer fits", and plainly so when no Windows sandbox measures Medium.
 * Read at request_pair (a refusal, nothing filed), at start_agent (a leg's refusal) and in the Stalled line.
 */
export function legacyFit(places: readonly Computer[], w: { pair: Pick<WorkPair, 'legacyData' | 'legs'> }): { fits: string[]; short: boolean; line: string } {
  const fits: string[] = [];
  const why: string[] = [];
  for (const p of places) {
    const r = !p.online ? `${p.id} is offline` : legacyUnfitWhy(w.pair, p.id, fitOf(p));
    if (r) why.push(r);
    else fits.push(p.id);
  }
  const legs = w.pair.legs ?? 1;
  const short = fits.length < legs;
  const noMedium = !places.some((p) => p.platform === 'win32' && fits.includes(p.id));
  const head = short
    ? `no computer fits ${legs > 1 ? `all ${legs} legs of ` : ''}a pair run of a pre-w5297 player (${w.pair.legacyData}): ${fits.length ? `only ${fits.join(', ')} ${fits.length > 1 ? 'fit' : 'fits'}` : 'none fits'}${noMedium ? ', and no Windows sandbox agent has been measured at Medium integrity, so none can run it on Windows now' : ''}`
    : `computers that fit a pre-w5297 pair run: ${fits.join(', ')}`;
  return { fits, short, line: why.length ? `${head}; ${why.join('; ')}` : head };
}

/**
 * Why Queued pair run `w` has no placement at all now (w4468), or undefined when one exists: pairRoom over every computer that
 * is online, not held (a hold that lets `w` through, placement.holdExcept, does not count) and that unfitWhy lets a leg on,
 * busy or not, with each other computer's reason. w4441, w4334, w4460 and w4207 showed Queued for hours while no placement
 * was possible (their avoid lists, the Mac rule, BEAST held, LothLaptop paused or offline), so nobody saw that only a person
 * or a fix could move them. A Steam pair is left to its Steam gate (w2459), which already says so.
 */
export function pairNoPlacement(places: readonly Computer[], prefs: PlacementPrefs, w: Pick<WorkItem, 'id' | 'needs' | 'title' | 'brief' | 'notes' | 'pair'>): string | undefined {
  if (!w.pair || w.pair.started || w.pair.steam) return undefined;
  const hold = holdOnly(prefs);
  const fit = Object.fromEntries(places.map((p) => [p.id, fitOf(p)]));
  const ok: string[] = [];
  const out: string[] = [];
  for (const p of places) {
    const held = hold.get(p.id);
    const why = !p.online ? 'offline' : held !== undefined && !holdLetsThrough(exceptOf(prefs, p.id), w.id) ? `held (${held})` : unfitWhy(w, p.id, fit, undefined);
    if (why) out.push(`${p.id}: ${why}`);
    else ok.push(p.id);
  }
  const short = pairRoom(w, ok, fit).short;
  // A fleet too small with nothing excluded for a reason stays Queued: a computer may still join.
  if (!short || !out.length) return undefined;
  return `no placement possible: ${w.pair.legs} legs need ${w.pair.legs} computers it may run on, and ${ok.length ? `only ${ok.join(', ')} ${ok.length > 1 ? 'qualify' : 'qualifies'}` : 'none qualifies'}; ${out.join('; ')}`;
}

export function roomNow(places: readonly Computer[], prefs: PlacementPrefs = {}): RoomNow {
  const hold = holdOnly(prefs);
  const min = minOf(prefs);
  const out: RoomNow = { game: [], agent: [], held: [], reserved: [], detail: {}, fit: {}, slots: {} };
  for (const p of places) {
    const kinds = (['game', 'agent'] as const).filter((k) => hasRoomFor(p, k));
    if (!kinds.length) {
      if (p.firstFfuBuild && !p.noBuildWork && !p.noNewHeavyWork && !hold.has(p.id) && !min.has(p.id) && hasAgentRoom(forFirstFfu(p))) {
        (out.ffuAgent ??= []).push(p.id);
        out.slots![`agent:${p.id}`] = 1;
        out.fit![p.id] = fitOf(p);
        continue;
      }
      // w10898: no room for want of memory alone: a Queued FFU request says so (ffuMissingText)
      const busy = agentBusyReasons(p);
      if (busy.length && busy.every((b) => b.startsWith('RAM '))) out.fit![p.id] = { ...fitOf(p), memShort: busy[0] };
      continue;
    }
    for (const k of kinds) out.slots![`${k}:${p.id}`] = slotsOf(p, k);
    out.detail![p.id] = `${p.freeSandboxes} of ${p.maxSandboxes} sandboxes free, ${p.midTurn} agents mid-turn of ${p.maxAgents} (${p.live} live${p.queueWaiting ? `, ${p.queueWaiting} waiting in queue` : ''}), ${memPct(p) !== undefined ? `RAM ${memPct(p)}%` : 'RAM unknown'}`;
    out.fit![p.id] = fitOf(p);
    // w8420: a computer that takes no build or test work is never offered as room (a ledger ping, a queue refusal, the
    // "queued while room" flag), held, reserved or not, the same as pickComputer: read-only work goes there only when
    // started there by name.
    if (p.noBuildWork) continue;
    const why = hold.get(p.id);
    if (why !== undefined) {
      const except = exceptOf(prefs, p.id);
      out.held.push({ id: p.id, why, for: kinds, ...(except.length ? { except } : {}) });
      continue;
    }
    const m = min.get(p.id);
    if (m) {
      out.reserved!.push({ id: p.id, min: m, for: kinds });
      continue;
    }
    for (const k of kinds) out[k].push(p.id);
  }
  return out;
}

/**
 * Why the computer `id` takes no work now: its hold (prefs.hold, w1089) with who and why, or undefined. For a message to an
 * agent already on it (w1376): a hold also stops resumes there, not only new placements.
 */
export function holdReason(id: string, prefs: PlacementPrefs = {}, requests: readonly string[] = []): string | undefined {
  // Not placement.minPriority (w1643): a worker already there goes on, whatever its request's priority.
  const why = holdOnly(prefs).get(placeId(id));
  if (why === undefined) return undefined;
  // w1863: a worker on a request the hold lets through resumes (w1785's own worker, held at 15:15 by the hold kept for it).
  if (holdLetsThrough(exceptOf(prefs, id), requests)) return undefined;
  // A machine paused from its tray app (w1532, server/machinePause.ts) is held the same way until it runs again.
  // w4673: the hold names only the routes that release it (machinePause.ts pauseHold), never a blanket "90 minutes without input".
  if (why.startsWith('paused from its tray app')) return `${id} is ${why.includes('; it runs again ') ? why.replace('; it runs again ', ': nothing resumes there until it runs again, ') : `${why}: nothing resumes there until it runs again`}`;
  // w5878: a person's drain (hold_machine) holds new work and moves only; the workers already there finish.
  if (why.startsWith('drained: ')) return `${id} is ${why}: no new work, move or pair leg goes there while its own workers finish (hold_machine lift ends it)`;
  return `${id} is on hold (${why}): nothing resumes there until the hold is lifted (placement.hold)`;
}

/** "m5 has room but is held (Ben testing)": how a Queued reason says a computer with room is not usable (by `work`, w6876). */
export const heldText = (held: RoomNow['held'], kind?: NeedKind, work?: string) => held.filter((h) => (!kind || h.for.includes(kind)) && !holdLetsThrough(h.except, work)).map((h) => `${h.id} has room but is held (${h.why})`).join('; ');

/**
 * How much room a computer has relative to its own limits, 0 to 1: the mean of its free shares of agent slots, sandboxes
 * (free plus those it may still make), RAM and editors (each one it has and reports). 0 when it is busy. The mean, not
 * the smallest share, so work spreads by overall load; a hard limit already makes it busy.
 */
export function roomOf(p: Computer): number {
  if (!hasRoom(p)) return 0;
  const shares = [1 - p.live / p.maxAgents];
  shares.push((p.freeSandboxes + Math.max(0, p.maxSandboxes - p.sandboxes)) / p.maxSandboxes);
  const pct = memPct(p);
  if (pct !== undefined) shares.push(1 - pct / 100);
  if (p.maxEditors) shares.push(Math.max(0, 1 - (p.editors ?? 0) / p.maxEditors));
  return Math.max(0, Math.min(1, shares.reduce((a, b) => a + b, 0) / shares.length));
}

/** How much agent room a computer has for work that needs no editor (w1098): its free share of agent slots, 0 when it has none. */
export const agentRoomOf = (p: Computer) => (hasAgentRoom(p) ? Math.max(0, Math.min(1, 1 - p.midTurn / p.maxAgents)) : 0);

const roomFor = (p: Computer, kind: NeedKind) => (kind === 'game' ? roomOf(p) : agentRoomOf(p));

const pctOf = (r: number) => `${Math.round(r * 100)}%`;

/**
 * The load at which a computer counts as full when config placement.spillAtPercent is not set (w2054). lothsahn, 2026-10-24:
 * "If a priority machine is over 50% full it should send work later down the list for any machine less than 50% full ...
 * Modern machines have slower efficiency cores and hyper threading and boost clocks so they lose a lot of speed above 50%
 * usage."
 */
export const SPILL_AT_PCT = 50;

export const spillOf = (prefs: PlacementPrefs): number => {
  const n = prefs.spillAtPercent;
  return typeof n === 'number' && Number.isFinite(n) && n >= 1 && n <= 100 ? n : SPILL_AT_PCT;
};

/**
 * Each busy CI runner job adds this much to a computer's effective load % (w10073): CI jobs saturate CPU, disk and RAM
 * (and trigger ci_first throttling of local agent builds), so placement routes new local work away from CI-busy computers
 * before CPU spikes.
 */
export const CI_BUSY_LOAD_PCT = 25;

/**
 * RAM utilization % at or above which RAM pressure enters loadOf (w10073): prevents piling work onto a RAM-bound machine
 * (e.g. 18 GB m3 at 75% RAM) when its CPU happens to be low, before it hits the 85% hard busy wall.
 */
export const RAM_LOAD_FLOOR_PCT = 70;

/**
 * How full a computer is for the spill tiers and load-balancing (w2054, w10073), %: the largest of:
 * - its agents mid-turn over its agent cap plus CI_BUSY_LOAD_PCT per busy CI job (capped at 100),
 * - its CPU use over the last minute,
 * - its RAM % when >= RAM_LOAD_FLOOR_PCT (70%).
 */
export function loadOf(p: Pick<Computer, 'cpuPct' | 'midTurn' | 'kept' | 'maxAgents' | 'ciBusy' | 'memUsedBytes' | 'memTotalBytes'>): number {
  const cap = p.maxAgents;
  const agents = cap > 0 ? Math.round((100 * workingOn(p)) / cap) : 100;
  const ci = (p.ciBusy ?? 0) * CI_BUSY_LOAD_PCT;
  const ram = memPct(p);
  const ramLoad = ram !== undefined && ram >= RAM_LOAD_FLOOR_PCT ? ram : 0;
  return Math.min(100, Math.max(agents + ci, p.cpuPct ?? 0, ramLoad));
}

/**
 * Effective load for FFU work (w10073): factors FFU build-slot utilization (used / max) into loadOf so new FFU builds
 * spread across computers with free FFU slots before any box saturates its slots and Rust compiler CPU/RAM.
 */
export function ffuLoadOf(p: Pick<Computer, 'cpuPct' | 'midTurn' | 'kept' | 'maxAgents' | 'ciBusy' | 'memUsedBytes' | 'memTotalBytes' | 'ffuSlotsFree' | 'ffuSlotsMax'>): number {
  const base = loadOf(p);
  if (!p.ffuSlotsMax || p.ffuSlotsMax <= 0 || p.ffuSlotsFree === undefined) return base;
  const used = Math.max(0, p.ffuSlotsMax - p.ffuSlotsFree);
  const slotPct = Math.min(100, Math.round((100 * used) / p.ffuSlotsMax));
  return Math.max(base, slotPct);
}

/** "beast 62% (CPU 62%, 2 of 6 agents mid-turn)": a computer's load as the spill tiers read it (w2054, w10073), for the notes and the log. */
export const loadText = (p: Computer) => `${p.id} ${loadOf(p)}% (CPU ${p.cpuPct !== undefined ? `${p.cpuPct}%` : 'unknown'}, ${p.midTurn} of ${p.maxAgents} agents mid-turn${p.ciBusy ? `, ${p.ciBusy} CI job${p.ciBusy === 1 ? '' : 's'}` : ''})`;

/**
 * Load margin (%) within which game-work placement prefers a computer that already has a warm idle Unity editor
 * (`idleEditors > 0`) over a slightly less-loaded cold computer (w10073), saving 2-5 min of Unity cold startup.
 */
export const WARM_EDITOR_MARGIN_PCT = 10;

/**
 * Pick a free game sandbox on a computer (w10073): prefers a free sandbox whose Unity editor is already warm
 * (`running` or `starting`) over a cold sandbox, avoiding unnecessary cold starts and leaving fewer idle editors.
 */
export function pickFreeGameSandbox<T extends { unity: { state: string } }>(sandboxes: readonly T[], isFree: (sb: T) => boolean): T | undefined {
  let fallback: T | undefined;
  for (const sb of sandboxes) {
    if (!isFree(sb)) continue;
    if (sb.unity.state === 'running' || sb.unity.state === 'starting') return sb;
    fallback ??= sb;
  }
  return fallback;
}

/**
 * Pick the least-loaded computer among `cs` (already ordered by placement.prefer): lowest load, breaking ties by fewer
 * midTurn agents, then placement.prefer order (w10073). When `preferWarmGame` is true (game work), prefers computers
 * with an existing free sandbox (`freeSandboxes > 0`) over cold sandbox creation, and within `WARM_EDITOR_MARGIN_PCT`
 * of the lowest load prefers a computer with a warm idle Unity editor (`idleEditors > 0`).
 */
function pickLeastLoaded(cs: readonly Computer[], loadFn: (p: Computer) => number = loadOf, preferWarmGame = false): Computer {
  let pool: readonly Computer[] = cs;
  if (preferWarmGame) {
    const withFree = pool.filter((c) => c.freeSandboxes > 0);
    if (withFree.length) pool = withFree;
    let minLoad = Infinity;
    for (const c of pool) {
      const l = loadFn(c);
      if (l < minLoad) minLoad = l;
    }
    const warm = pool.filter((c) => (c.idleEditors ?? 0) > 0 && loadFn(c) <= minLoad + WARM_EDITOR_MARGIN_PCT);
    if (warm.length) pool = warm;
  }
  let best = pool[0]!;
  let bestLoad = loadFn(best);
  for (let i = 1; i < pool.length; i++) {
    const c = pool[i]!;
    const l = loadFn(c);
    if (l < bestLoad || (l === bestLoad && c.midTurn < best.midTurn)) {
      best = c;
      bestLoad = l;
    }
  }
  return best;
}

/** The w416 spread among `open` (all with room): most room; within EVEN_MARGIN, fewer live agents, then taking turns. */
function spread(open: Computer[], last: string | undefined, kind: NeedKind): { pick: Computer; why: string } {
  const score = (p: Computer) => roomFor(p, kind);
  const sorted = [...open].sort((a, b) => score(b) - score(a));
  if (sorted.length === 1) return { pick: sorted[0], why: 'the only one with room' };
  const [a, b] = sorted;
  if (score(a) - score(b) >= EVEN_MARGIN) return { pick: a, why: `most room (${pctOf(score(a))} vs ${pctOf(score(b))} on ${b.id})` };
  const even = `room about even (${a.id} ${pctOf(score(a))}, ${b.id} ${pctOf(score(b))})`;
  if (a.live !== b.live) {
    const [fewer, more] = a.live < b.live ? [a, b] : [b, a];
    return { pick: fewer, why: `${even}; fewer live agents (${fewer.live} vs ${more.live})` };
  }
  const next = last === a.id ? b : a;
  const other = next === a ? b : a;
  return { pick: next, why: `${even}, the same live agents; ${last === other.id ? `${other.id} took the last one` : 'taking turns'}` };
}

/**
 * Where the next piece of new work goes, and why. In order: the first computer in prefs.prefer with room; then the
 * others not avoided, spread by room (w416); then, only when nothing else has room, an avoided one. A held computer
 * (prefs.hold, w1089) is never picked. `kind`: game work needs a game sandbox and an editor's worth of RAM, other work
 * (w1098) only an agent slot; both go through hasRoomFor.
 */
export function pickComputer(places: readonly Computer[], last?: string, prefs: PlacementPrefs = {}, kind: NeedKind = 'game', workflows = false, live: boolean | FirstKind = false): { pick: Computer; why: string } | undefined {
  if (kind === 'agent' || prefs.ffu) {
    // w8420: placement never picks a computer that takes no build or test work (its noBuildWork setting, w8509), for any work: most agent work
    // runs a repo's tests, and a move or a lost worker's restart does not know whether its work is read-only. Read-only
    // agent work goes there only when it is started there by name (start_agent with its sandbox); game work never has room.
    const never = places.filter((p) => p.noBuildWork);
    if (never.length) {
      const p = pickComputer(places.filter((x) => !x.noBuildWork), last, prefs, kind, workflows, live);
      return p && { pick: p.pick, why: `${p.why}; ${never.length} computer(s) that take no build or test work left out (w8420)` };
    }
  }
  if (prefs.ffu) {
    if (kind === 'agent') places = places.map(forFirstFfu); // w11648
    // w11267: nor FFU work on one that takes no new heavy work; other agent work still goes there.
    const no = places.filter((p) => p.noNewHeavyWork);
    if (no.length) {
      const p = pickComputer(places.filter((x) => !x.noNewHeavyWork), last, prefs, kind, workflows, live);
      return p && { pick: p.pick, why: `${p.why}; ${no.map((x) => x.id).join(', ')} left out: no new heavy work there (w11267)` };
    }
    // w7548/w10073: count free ffu build slots (and disk admission) as capacity before placing FFU work.
    // A computer whose ffu build slots are all held or blocked on disk admission (ffuSlotsFull) is excluded
    // so new FFU work queues instead of starting workers that idle waiting for a slot. Unknown (no report) stays.
    const full = places.filter((p) => p.ffuSlotsFull || p.cargoShort);
    if (full.length) {
      const avail = places.filter((x) => !x.ffuSlotsFull && !x.cargoShort);
      const p = avail.length ? pickComputer(avail, last, prefs, kind, workflows, live) : undefined;
      if (!p) return undefined;
      const hold = holdOf(prefs);
      const avoid = avoidOf(prefs);
      const usableFull = full.filter((x) => hasRoomFor(x, kind) && !hold.has(x.id) && !avoid.has(x.id));
      if (usableFull.length) {
        return { pick: p.pick, why: `FFU work, and ${usableFull.map((x) => `${x.id}: ${x.ffuSlotsFull ?? x.cargoShort}`).join('; ')}: passed over for a computer with an ffu slot to take; ${p.why}` };
      }
      return p;
    }
  }
  const firstKind: FirstKind | undefined = live === true ? 'live' : live || undefined;
  if (firstKind?.startsWith('timed') && kind === 'game') {
    const t = pickTimed(places, prefs, firstKind as TimedKind);
    if (t) return t;
    // Never on a computer that takes no timed runs (w1861): with none other open the work waits.
    const rest = pickComputer(places.filter((p) => !p.noTimedRuns), last, prefs, kind, workflows);
    return rest && { pick: rest.pick, why: `timed work, but no computer${firstKind === 'timed' ? '' : ` on ${firstKind.slice(6)}`} has room; so the general placement: ${rest.why}${noTimedNote(places)}${timedSkipped(places, prefs, firstKind === 'timed' ? undefined : firstKind.slice(6))}` };
  }
  if ((firstKind === 'live' || firstKind === 'build') && kind === 'game') {
    // Work that needs a Live view (w1600) or builds a player (w1606): the first computer in its list with room, else the general placement.
    const f = FIRST[firstKind];
    const first = f.of(prefs);
    const hold = holdOf(prefs);
    const avoid = avoidOf(prefs);
    const skipped: string[] = [];
    // An urgent release is never passed over for a timed leg in a bench queue (w1639; w1628 sent release builds elsewhere
    // meanwhile): its exclusive tickets at the request's urgent priority go first, after the leg running now.
    for (const id of first) {
      const p = places.find((x) => x.id === id);
      if (!p) skipped.push(`${id} is not a computer here`);
      else if (hold.has(id)) skipped.push(`${id} is held (${hold.get(id)})`);
      else if (avoid.has(id)) skipped.push(`${id} is avoided (${avoid.get(id)})`);
      else if (!hasRoom(p)) skipped.push(`${id} is busy (${busyReasons(p).join('; ')})${firstKind === 'build' && p.online ? ': an urgent release clears it first (build_plan coming with its work_id), then goes there' : ''}`);
      else return { pick: p, why: `${f.label} goes to the first with room in ${f.key} (${first.join(' > ')}; ${f.why})${p.benchQueue && firstKind === 'build' ? `; it ${timedText(p.benchQueue)}: the release's exclusive tickets go first after the leg running now` : ''}${p.benchLock ? `; ${benchText(p.benchLock)}: its worker waits for it before it starts its ${firstKind === 'live' ? 'editor' : 'build'}` : ''}` };
    }
    const rest = pickComputer(places, last, prefs, kind, workflows);
    return rest && { pick: rest.pick, why: `${f.label}, but ${skipped.join(', ')}; so the general placement: ${rest.why}` };
  }
  if (workflows) {
    // Work that changes .github/workflows (w1463): first among the computers whose gh may push it, then as any other work.
    const able = places.filter((p) => p.workflows === true);
    const p = pickComputer(able, last, prefs, kind);
    if (p) return { pick: p.pick, why: `its gh token may push .github/workflows (w1463); ${p.why}` };
    const rest = pickComputer(places, last, prefs, kind);
    if (!rest) return undefined;
    const none = able.length ? `every computer whose gh may push .github/workflows (${able.map((x) => x.id).join(', ')}) is busy or held` : 'no computer reports a gh token with the workflow scope';
    return { pick: rest.pick, why: `${none}, so its workflow push must go from elsewhere; ${rest.why}` };
  }
  const hold = holdOf(prefs);
  const avoid = avoidOf(prefs);
  const roomy = places.filter((p) => hasRoomFor(p, kind) && !hold.has(p.id));
  // w10901: game work opens an editor, so a computer whose memory does not hold one now comes only after those that do.
  const holds = kind === 'game' ? roomy.filter((p) => !avoid.has(p.id) && !editorMemShort(p)) : [];
  const open = holds.length ? roomy.filter((p) => avoid.has(p.id) || holds.includes(p)) : roomy;
  if (!open.length) return undefined;
  const busy = places.filter((p) => !hasRoomFor(p, kind)).map((p) => `${p.id} is busy`);
  busy.push(...places.filter((p) => hasRoomFor(p, kind) && hold.has(p.id)).map((p) => `${p.id} is held (${hold.get(p.id)})`));
  busy.push(...roomy.filter((p) => !open.includes(p)).map((p) => `${p.id} has no memory for an editor now (${editorMemShort(p)}; w10901)`));
  const tail = busy.length ? `; ${busy.join(', ')}` : '';
  const prefer = (prefs.prefer ?? []).map(placeId);
  const usable = open.filter((p) => !avoid.has(p.id));
  // The spill tiers (w2054): the first preferred computer under spillAtPercent load, then the overflow ones under it, then
  // (all at it or over) placement.prefer's order up to real capacity, then the overflow spread by room, as before w2054.
  // Without a placement.prefer list there are no tiers: the w416 spread by room already evens the load.
  const spill = spillOf(prefs);
  const tiers = spill < 100 && prefer.length > 0;
  const preferred = prefer.map((id) => usable.find((x) => x.id === id)).filter((p): p is Computer => !!p);
  const overflow = usable.filter((p) => !prefer.includes(p.id));
  const load = (p: Computer) => (prefs.ffu ? ffuLoadOf(p) : loadOf(p));
  const under = (p: Computer) => tiers && load(p) < spill;
  const loads = tiers ? `; loads: ${usable.map(loadText).join(', ')}` : '';
  const order = prefer.length ? ` (${prefer.join(' > ')})` : '';
  const underPreferred = preferred.filter(under);
  if (underPreferred.length) {
    const chosen = pickLeastLoaded(underPreferred, load, kind === 'game');
    const idx = preferred.indexOf(chosen);
    const past = preferred.slice(0, idx);
    const allPastOver = past.length > 0 && past.every((p) => !under(p));
    const why =
      idx === 0
        ? `first with room in placement.prefer${order}${tiers ? `, under ${spill}% load (w2054)` : ''}`
        : allPastOver
          ? `spilled past ${past.map((p) => p.id).join(', ')} (at ${spill}% load or more) to the least loaded in placement.prefer under ${spill}%${order} (w10073, placement.spillAtPercent)`
          : `least loaded in placement.prefer${order}, under ${spill}% load (w10073)`;
    return { pick: chosen, why: `${why}${loads}${tail}` };
  }
  const lightAll = overflow.filter(under);
  const lightWithFree = kind === 'game' ? lightAll.filter((p) => p.freeSandboxes > 0) : [];
  const light = lightWithFree.length ? lightWithFree : lightAll;
  if (light.length) {
    const s = spread(light, last, kind);
    const head = preferred.length ? `every computer in placement.prefer with room is at ${spill}% load or more (${preferred.map((p) => p.id).join(', ')}), so the overflow under ${spill}% (w2054, placement.spillAtPercent)` : `none in placement.prefer has room; the overflow under ${spill}% load first (w2054)`;
    return { pick: s.pick, why: `${head}: ${light.length === 1 ? `${s.pick.id} the only one under it` : s.why}${loads}${tail}` };
  }
  const full = tiers ? `every computer with room is at ${spill}% load or more, so ${preferred.length ? 'least loaded in placement.prefer up to capacity (w10073)' : 'the overflow spread by room (w2054)'}: ` : '';
  if (preferred.length) {
    const chosen = tiers ? pickLeastLoaded(preferred, load, kind === 'game') : preferred[0]!;
    return { pick: chosen, why: `${full}${chosen === preferred[0] ? `first with room in placement.prefer${order}` : `least loaded in placement.prefer${order}`}${loads}${tail}` };
  }
  if (usable.length) {
    const s = spread(usable, last, kind);
    const why = prefer.length ? `none in placement.prefer has room; ${s.why}` : s.why;
    return { pick: s.pick, why: `${full}${why}${loads}${tail}` };
  }
  const s = spread(open, last, kind);
  return { pick: s.pick, why: `only avoided computers have room (${s.pick.id}: ${avoid.get(s.pick.id)}); ${s.why}${tail}` };
}

/** "; never m5 (it takes no timed runs: ...)" (w1861), or "" when every computer takes them. */
/**
 * "; waits on lothlaptop: paused from its tray app: paused by hand (w1532), m3: offline" (w2234): every computer timed work
 * passed over and why (held with its reason, avoided, offline, busy), so a wait does not read as generic. Reports only.
 */
export function timedSkipped(places: readonly Computer[], prefs: PlacementPrefs = {}, platform?: string): string {
  const hold = holdOf(prefs);
  const avoid = avoidOf(prefs);
  const out: string[] = [];
  for (const p of places) {
    if (p.noTimedRuns || (platform && p.platform !== platform)) continue;
    if (hold.has(p.id)) out.push(`${p.id}: ${hold.get(p.id)!.startsWith('paused from its tray app') ? hold.get(p.id) : `held (${hold.get(p.id)})`}`);
    else if (avoid.has(p.id)) out.push(`${p.id}: avoided (${avoid.get(p.id)})`);
    else if (!hasRoom(p)) out.push(`${p.id}: ${p.online ? `busy (${busyReasons(p).join('; ')})` : 'offline'}`);
  }
  return out.length ? `; waits on ${out.join(', ')}` : '';
}

const noTimedNote = (places: readonly Computer[]) => {
  const no = places.filter((p) => p.noTimedRuns);
  return no.length ? `; never ${no.map((p) => `${p.id} (it takes no timed runs: ${p.noTimedRuns})`).join(', ')}` : '';
};

export const avoidOf = (prefs: PlacementPrefs) => new Map(Object.entries(prefs.avoid ?? {}).map(([k, v]) => [placeId(k), v]));

const loadPart = (p: Computer) => {
  const pct = memPct(p);
  const ram = pct !== undefined ? `; RAM ${pct}% used` : '';
  const cap = p.maxAgents;
  const waiting = p.queueWaiting ? `, ${p.queueWaiting} waiting in queue` : '';
  const ciNote = p.ciBusy ? `; ${p.ciBusy} CI job${p.ciBusy === 1 ? '' : 's'} running` : '';
  return `load ${loadOf(p)}% (CPU ${p.cpuPct !== undefined ? `${p.cpuPct}%` : 'unknown'} over the last minute; w2054); ${p.running ?? p.midTurn} of ${cap} agents (${p.live} live${waiting})${ciNote}; ${p.freeSandboxes} of ${p.maxSandboxes} sandboxes free${p.sandboxes < p.maxSandboxes ? ` (${p.maxSandboxes - p.sandboxes} more can be made)` : ''}${ram}${p.maxEditors ? `; editors ${p.editors ?? 0} of ${p.maxEditors}${p.editorsDetail ? `: ${p.editorsDetail}` : ''}` : ''}${p.voiceVramMiB ? `; Whisper holds ~${(p.voiceVramMiB / 1024).toFixed(1)} GB VRAM (unloaded for the editors when VRAM runs short)` : ''}${p.resumesWaiting ? `; ${p.resumesWaiting} released worker(s) wait to resume there and take the next sandbox that frees` : ''}${p.benchLock ? `; ${benchText(p.benchLock)}` : ''}${p.noTimedRuns ? '; no timed runs (w1861)' : ''}${p.untimed ? `; ${p.untimed} (w1923)` : ''}${p.legs?.length ? `; ${legsText(p.legs)}` : ''}`;
};

/** "the ledger holds legs for it: w1789 (since 06:45Z), w1785 (since 06:46Z)" (w1863). */
export const legsText = (legs: readonly { id: string; since: string }[]) => `the ledger holds ${legs.length > 1 ? 'legs' : 'a leg'} for it: ${legs.map((l) => `${l.id} (since ${l.since.slice(11, 16)}Z)`).join(', ')}`;

/** "has 2 timed runs in its bench queue (the first: probe A round 3)" (w1628). */
export const timedText = (q: BenchQueueReport) => `has ${q.timed} timed run${q.timed === 1 ? '' : 's'} in its bench queue, running or waiting${q.first ? ` (the first: ${q.first})` : ''}`;

/** "its bench lock is held since 21:04Z (beast pid 4121 ... probe A round 2)": a timed run there (w1600). */
export const benchText = (b: BenchLock) => `its bench lock is held since ${b.since.slice(11, 16)}Z (${b.owner.slice(0, 160)}): a timed run`;

/** Where the next piece of game-repo work should go, in a line, or undefined with fewer than two computers. */
export function preferLine(places: readonly Computer[], last?: string, prefs: PlacementPrefs = {}): string | undefined {
  if (places.length < 2) return undefined;
  const p = pickComputer(places, last, prefs);
  if (!p) return `No computer has room for new work now${heldNote(places, prefs, 'game')}.`;
  return `Next new game-repo work: ${p.pick.id} (${p.why}).`;
}

/** " (m5 has room but is held (Ben testing))": the computers with room that a hold keeps off. */
function heldNote(places: readonly Computer[], prefs: PlacementPrefs, kind: NeedKind): string {
  const r = roomNow(places, prefs);
  const text = [heldText(r.held, kind), reservedText(r.reserved, kind, prefs.priority)].filter(Boolean).join('; ');
  return text ? ` (${text})` : '';
}

/**
 * Where the next piece of work that needs no Unity editor and no game sandbox goes (w1098, lothsahn: "FFBox and FF
 * Factory updates don't need unity editors"): FF Factory, FFBox, the ff-agents plugin and any other non-Unity repo. Placed
 * by agent-slot room alone, still skipping held computers and last on avoided ones. Always said, even with one computer.
 */
export function nonGameLine(places: readonly Computer[], last?: string, prefs: PlacementPrefs = {}): string {
  const p = pickComputer(places, last, prefs, 'agent');
  if (!p) return `No computer has an agent slot for non-game work now${heldNote(places, prefs, 'agent')}.`;
  return `Next non-game work (needs only an agent slot, no editor, no free game sandbox): ${p.pick.id} (${p.why}).`;
}

/**
 * Where the next piece of work that needs a Live view goes (w1600): game work whose worker streams its sandbox editor's game
 * to a person (docs/live-view.md), first on placement.live (DEFAULT_LIVE), else as other game work. Undefined with fewer
 * than two computers, like preferLine.
 */
export function liveLine(places: readonly Computer[], last?: string, prefs: PlacementPrefs = {}): string | undefined {
  if (places.length < 2) return undefined;
  const p = pickComputer(places, last, prefs, 'game', false, true);
  if (!p) return `No computer has room for Live view work now${heldNote(places, prefs, 'game')}.`;
  return `Next Live view work (game work whose worker streams a Live view, w1600): ${p.pick.id} (${p.why}).`;
}

/**
 * Where the next piece of work that builds a player goes (w1606): first on placement.build (DEFAULT_BUILD), else as other
 * game work. Undefined with fewer than two computers, like preferLine.
 */
/** Where the next timed work goes (w1628), or undefined with fewer than two computers. */
export function timedLine(places: readonly Computer[], last?: string, prefs: PlacementPrefs = {}): string | undefined {
  if (places.length < 2) return undefined;
  const p = pickComputer(places, last, prefs, 'game', false, 'timed');
  // w1863: legs promised a named computer come before new timed work there, and are said whichever computer is next.
  const hold = holdOf(prefs);
  const legs = places
    .filter((x) => x.legs?.length)
    .map((x) => `${x.id}: ${legsText(x.legs!).replace(/^the ledger holds (legs|a leg) for it: /, '')}${hasRoom(x) && !hold.has(x.id) ? ` (${x.id} has ROOM: start ${x.legs!.length > 1 ? 'them' : 'it'} now, start_agent with its work_id in a FREE sandbox there)` : ''}${x.noTimedRuns ? ` (${x.id} takes no timed runs, w1861: a timed leg there goes elsewhere; drop_leg it and queue it for another)` : ''}`);
  const held = legs.length ? ` Legs the ledger holds for a named computer (w1863, decide_work queue with needs beside the request's own worker): ${legs.join('; ')}.` : '';
  if (!p) {
    // w1872: still say where it goes when one frees, smallest first, so a busy fleet does not read as "anywhere" (or m5).
    const next = places
      .filter((x) => x.online && !x.noTimedRuns && !hold.has(x.id) && !avoidOf(prefs).has(x.id))
      .sort((a, b) => a.maxAgents - b.maxAgents || (a.maxEditors ?? 0) - (b.maxEditors ?? 0) || a.id.localeCompare(b.id));
    const order = next.length ? ` When one frees, timed work goes to the first of: ${next.map((x) => classText(x)).join(' > ')} (w1872)${noTimedNote(places)}.` : '';
    return `No computer has room for timed work now${heldNote(places, prefs, 'game')}${timedSkipped(places, prefs)}.${order}${held}`;
  }
  return `Next timed work (benchmarks, perf A/Bs and probes; on the platform it names, w1628): ${p.pick.id} (${p.why}).${held}`;
}

export function buildLine(places: readonly Computer[], last?: string, prefs: PlacementPrefs = {}): string | undefined {
  if (places.length < 2) return undefined;
  const p = pickComputer(places, last, prefs, 'game', false, 'build');
  if (!p) return `No computer has room for urgent release work now${heldNote(places, prefs, 'game')}.`;
  return `Next urgent release work (a quick or urgent release, w1639; a normal release is FFBox's and needs none): ${p.pick.id} (${p.why}); its build runs in ${p.pick.id}/slot1 (w1668): start it there when FREE, else anywhere there and build_plan moves it in.`;
}

/**
 * Where the next piece of work that changes .github/workflows goes (w1463: four pushes of a workflow file were refused for a
 * machine's gh token without the `workflow` scope), and each computer's gh login; undefined when no daemon reported one yet.
 * Such work needs no editor, so it is placed by agent slot; a game request that also changes a workflow file is noted at start_agent.
 */
export function workflowLine(places: readonly Computer[], last?: string, prefs: PlacementPrefs = {}): string | undefined {
  if (!places.some((p) => p.gh)) return undefined;
  const p = pickComputer(places, last, prefs, 'agent', true);
  const each = places.map((x) => `${x.id} ${x.gh ?? 'not reported'}: ${x.workflows === true ? 'yes' : x.workflows === false ? 'no' : 'unknown'}`).join('; ');
  return `Next work that changes .github/workflows (its push needs a gh token with the workflow scope, w1463): ${p ? `${p.pick.id} (${p.why})` : 'no computer has an agent slot now'}. Each computer's gh login may push it: ${each}. A person's vault GitHub token, where machines.githubFromVault is on, takes the login's place for their work.`;
}

/**
 * Where the next work that draws a window goes (w4868: a capture, a screenshot, play mode, the FFU client's window), only
 * while some computer reports a locked screen: such work goes only where the screen is unlocked, and headless work still goes
 * to the locked one. Undefined when no screen is locked.
 */
export function windowLine(places: readonly Computer[], last?: string, prefs: PlacementPrefs = {}): string | undefined {
  const locked = places.filter((p) => p.online && windowLacks(p.id, p.desktop));
  if (!locked.length) return undefined;
  const p = pickComputer(places.filter((x) => !windowLacks(x.id, x.desktop)), last, prefs);
  const why = locked.map((x) => windowLacks(x.id, x.desktop)).join(', ');
  return `Next work that draws a window (a capture, a screenshot, play mode, the FFU client's window; decide_work window true or false says it outright): ${p ? `${p.pick.id} (${p.why})` : 'no computer with an unlocked screen has room now: it waits Queued'}. Never on ${locked.map((x) => x.id).join(', ')} (${why}): a window there draws no frames. Headless work (batchmode, EditMode tests, code) still goes there, and a locked screen is never a person's ask.`;
}

/**
 * Where the next FFU work goes (w7548), only while some online computer has every ffu build slot held: such work goes to a
 * computer with a slot to take when one has room. Undefined when no computer's slots are all held.
 */
export function ffuLine(places: readonly Computer[], last?: string, prefs: PlacementPrefs = {}): string | undefined {
  const full = places.filter((p) => p.online && p.ffuSlotsFull);
  if (!full.length) return undefined;
  const p = pickComputer(places, last, forFfu(prefs, true), 'agent');
  return `Next FFU work (w7548): ${p ? `${p.pick.id} (${p.why})` : 'no computer has room now'}. ${full.map((x) => `${x.id}: ${x.ffuSlotsFull}`).join('; ')}: FFU work goes to a computer with room and an ffu slot to take, and queues when none has one.`;
}

/** The capacity block list_sandboxes and system_status start with: one line per computer, then where the next goes. */
export function capacityLines(places: readonly Computer[], last?: string, prefs: PlacementPrefs = {}): string[] {
  if (!places.length) return [];
  const avoid = avoidOf(prefs);
  const hold = holdOnly(prefs);
  const min = minOf(prefs);
  const prefer = (prefs.prefer ?? []).map(placeId);
  const lines = places.map((p) => {
    const why = busyReasons(p);
    const m = min.get(p.id);
    const tags = [...(prefer.includes(p.id) ? [`preferred #${prefer.indexOf(p.id) + 1}`] : []), ...(avoid.has(p.id) ? [`avoided: ${avoid.get(p.id)}`] : []), ...(hold.has(p.id) ? [`held: ${hold.get(p.id)}`] : []), ...(m ? [`reserved: ${minPriorityText(m)}`] : [])];
    // A reservation (w1643) after a hold: a held computer takes nothing, whatever its level.
    const reserved = m ? ` but RESERVED for ${minPriorityText(m)} (placement.minPriority ${m}): ${m === 'urgent' ? 'low, normal and high' : 'low and normal'} work does not go there` : '';
    const verdict = why.length ? `BUSY (${why.join('; ')})` : hold.has(p.id) ? `ROOM ${pctOf(roomOf(p))} but HELD (${hold.get(p.id)}): no new work goes there` : `ROOM ${pctOf(roomOf(p))}${reserved}`;
    // Agent room for non-game work (w1098), beside the game verdict: the dispatcher reads both from the one line.
    const cap = p.maxAgents;
    const agent = hasAgentRoom(p) ? (hold.has(p.id) ? 'agent slot: free but held' : `agent slot: free (${p.midTurn} of ${cap} mid-turn)${m ? `, ${minPriorityText(m)}` : ''}`) : `agent slot: none (${agentBusyReasons(p).join('; ')})`;
    // w5924: agent-only work starts there in a new light folder, whatever its game sandboxes hold.
    const light = p.light ? `; light folders: ${p.light.folders - p.light.inUse} free of ${p.light.folders}, a new one made per agent-only start` : '';
    return `- ${p.id}${tags.length ? ` [${tags.join('; ')}]` : ''}: ${verdict}: ${loadPart(p)}; ${agent}${light}`;
  });
  // The "Next" lines are for low and normal work (prefs.priority unset); reservedLine says where higher work goes.
  const base = { ...prefs, priority: undefined };
  const next = preferLine(places, last, base);
  const how = prefer.length || avoid.size || hold.size || min.size ? `placement.prefer first${prefer.length && spillOf(prefs) < 100 ? `, spilling to the next under ${spillOf(prefs)}% load (placement.spillAtPercent, w2054)` : ''}, avoided last${hold.size ? ', held never' : ''}${min.size ? ', reserved only for the work they take' : ''}, the rest spread by room` : 'game-repo work is spread by room';
  const wf = workflowLine(places, last, base);
  const live = liveLine(places, last, base);
  const build = buildLine(places, last, base);
  const timed = timedLine(places, last, base);
  const reserved = reservedLine(places, last, base);
  const window = windowLine(places, last, base);
  const ffu = ffuLine(places, last, base);
  return [`## Capacity (${how}; docs/machines.md, "Placing work")`, ...lines, ...(next ? [next] : []), ...(live ? [live] : []), ...(build ? [build] : []), ...(timed ? [timed] : []), nonGameLine(places, last, base), ...(window ? [window] : []), ...(ffu ? [ffu] : []), ...(wf ? [wf] : []), ...(reserved ? [reserved] : [])];
}

/**
 * Where higher work goes while placement.minPriority reserves computers for it (w1643), or undefined when none is: the Next
 * lines above it are for low and normal work. One part per level a reservation lets in, game and non-game.
 */
export function reservedLine(places: readonly Computer[], last?: string, prefs: PlacementPrefs = {}): string | undefined {
  const min = minOf(prefs);
  if (!min.size) return undefined;
  const who = [...min].map(([id, m]) => `${id} ${minPriorityText(m)}`).join(', ');
  const levels = (['high', 'urgent'] as const).filter((lv) => [...min.values()].some((m) => admitsPriority(m, lv)));
  const at = (lv: WorkPriority, kind: NeedKind) => {
    const p = pickComputer(places, last, forPriority(prefs, lv), kind);
    return p ? `${p.pick.id} (${p.why})` : 'no computer has room now';
  };
  const parts = levels.map((lv) => `${lv} work: game ${at(lv, 'game')}; non-game ${at(lv, 'agent')}`);
  return `Reserved by priority (placement.minPriority, w1643): ${who}. The Next lines above are for low and normal work; work below a computer's level waits Queued rather than go there, and a request raised to the level may go at once. Next ${parts.join('. Next ')}.`;
}

/**
 * What may keep new work on a computer that is not the next one (w467, change 13: no longer BEAST's own paths, which
 * the portal VM does not have). `reviewRoot`: the review folder where the portal runs.
 */
export const pinnedWork = (reviewRoot?: string) =>
  `the review folder${reviewRoot ? ` (${reviewRoot})` : ''}, a brief that pins it`;

/**
 * A note for start_agent or create_sandbox when the computer it places new work on is not the one pickComputer names,
 * or undefined. A soft hint: the work may need this computer (pinnedWork), and a worker
 * going on in its own sandbox stays there.
 */
export function placementHint(target: string, places: readonly Computer[], last?: string, prefs: PlacementPrefs = {}, reviewRoot?: string, kind: NeedKind = 'game', workflows = false, live: boolean | FirstKind = false): string | undefined {
  const here = places.find((p) => p.id === target);
  if (!here) return undefined;
  const p = pickComputer(places, last, prefs, kind, workflows, live);
  // Work that changes .github/workflows on a computer whose gh may not push it (w1463): said even when nothing better has room.
  if (workflows && here.workflows !== true) {
    const lacks = here.workflows === false ? 'lacks the workflow scope, so GitHub will refuse its push of a workflow file' : 'may not be able to push a workflow file (its scopes are unknown)';
    const better = p && p.pick.id !== target && p.pick.workflows === true ? `; ${p.pick.id}'s gh may push it (${p.pick.gh ?? '?'}; ${p.why}): put this work there unless it needs ${target}` : '; no computer whose gh may push it has room now: the worker pushes the rest and hands the workflow file on (its brief says so)';
    return ` Note: this work changes .github/workflows, and ${target}'s gh token (${here.gh ?? 'not reported yet'}) ${lacks}${better}.`;
  }
  if (!p || p.pick.id === target) return undefined;
  const avoided = avoidOf(prefs).get(target);
  const held = holdOf(prefs).get(target);
  const busy = (kind === 'game' ? busyReasons(here) : agentBusyReasons(here)).filter((w) => w !== 'offline');
  const state = held ? `${target} is held (${held})` : avoided ? `${target} is avoided (${avoided})` : busy.length ? `${target} is busy (${busy.join('; ')})` : `${target} has ${pctOf(roomFor(here, kind))} room`;
  return ` Note: ${state}; the next new ${live && kind === 'game' ? (live === 'build' ? 'urgent release' : live === true || live === 'live' ? 'Live view' : 'timed') : kind === 'game' ? 'game-repo' : 'non-game'} work goes to ${p.pick.id} (${p.why}; ${loadPart(p.pick)}). Unless this work needs ${target} (${pinnedWork(reviewRoot)}, or a worker going on in its own sandbox), put it there.`;
}

/**
 * The computers with room for `kind` of work in a RoomNow: the one place the two kinds are told apart. `work` (w6876): the
 * request it is for, whose held computers that let it through (RoomNow.held except) are room for it too.
 */
export const roomIds = (r: RoomNow, kind: NeedKind, priority?: WorkPriority, work?: string): string[] => [
  ...(kind === 'game' ? r.game : r.agent),
  ...r.held.filter((h) => h.for.includes(kind) && holdLetsThrough(h.except, work)).map((h) => h.id),
  // The reserved computers (w1643) the request's priority now reaches.
  ...(r.reserved ?? []).filter((x) => x.for.includes(kind) && admitsPriority(x.min, priority)).map((x) => x.id),
];

/** The computers with room that `w` can take (w1944): roomIds for its kind and priority, within `needs`, less those it cannot run on, each with why. */
export function roomForWork(r: RoomNow, w: Pick<WorkItem, 'needs' | 'title' | 'brief' | 'notes' | 'priority' | 'pair'> & Partial<Pick<WorkItem, 'repo'>> & { id?: string }, needs?: readonly string[], share?: { ffuPassed?: readonly { id: string; why: string }[]; eachLeg?: boolean }): { ids: string[]; unfit: { id: string; why: string }[]; short?: string } {
  const want = needs?.map((n) => n.toLowerCase());
  const ids: string[] = [];
  const unfit: { id: string; why: string }[] = [];
  const first = r.ffuAgent?.length && w.needs === 'agent' && !w.pair && isFfuCargoWork(w) ? r.ffuAgent : []; // w11648
  for (const id of [...roomIds(r, w.needs ?? 'game', w.priority, w.id), ...first]) {
    if (want?.length && !want.includes(id.toLowerCase())) continue;
    const why = unfitWhy(w, id, r.fit, needs);
    if (why) unfit.push({ id, why });
    else ids.push(id);
  }
  // w7548: FFU work leaves a computer whose ffu build slots are all held to one it fits with a slot to take (soft: only then).
  // Not a pair run, whose legs need computers at once. With its room share (shared/workState.ts roomShares), the pass that
  // made against the room older work leaves, so this names the computer its share does (the second of two FFU requests with
  // m5's one seat taken by the first gets lothdesktop, not m5).
  const ffu = w.pair ? { ids, passed: [] } : ffuSlotsPass(w, ids, r.fit, share?.ffuPassed ?? (share ? [] : undefined));
  if (ffu.passed.length) {
    unfit.push(...ffu.passed);
    ids.splice(0, ids.length, ...ffu.ids);
  }
  // w1945: a pair run has room only where enough computers it fits have room at once, one per leg; fewer are no room for it.
  // w11350: eachLeg returns every individual computer that fits a leg of w without mutating w.pair.legs to 1 (which would
  // trigger the 1-leg no-Mac rule on a 2-leg pair).
  const short = w.pair && !share?.eachLeg ? pairRoom(w, ids, r.fit).short : undefined;
  return short ? { ids: [], unfit, short } : { ids, unfit };
}

/** Of `ids` (room that has stood, roomStood), whether they still hold a pair run's legs at once (w1945); any one does for other work. */
export const roomEnough = (r: Pick<RoomNow, 'fit'>, w: Pick<WorkItem, 'pair'>, ids: readonly string[]): boolean => (w.pair ? !pairRoom(w, ids, r.fit).short : ids.length > 0);

export { ROOM_STAND_MS };

/** Of `ids`, those whose room has stood ROOM_STAND_MS (w1944); every one when nobody tracks since when (r.since absent). */
export const roomStood = (r: Pick<RoomNow, 'since'>, kind: NeedKind, ids: readonly string[], now: number): string[] =>
  r.since ? ids.filter((id) => now - (r.since![`${kind}:${id}`] ?? now) >= ROOM_STAND_MS) : [...ids];

/** The held and reserved computers with room that work of `kind` and `priority` may not use, as a Queued reason says them. */
export const unusableText = (r: RoomNow, kind: NeedKind, priority?: WorkPriority, work?: string): string =>
  [heldText(r.held, kind, work), reservedText(r.reserved, kind, priority, kind === 'agent' ? 'an agent slot' : 'room')].filter(Boolean).join('; ');
