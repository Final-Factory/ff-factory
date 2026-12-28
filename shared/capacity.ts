// Capacity waits and what work needs of a computer (w1089, w1098). Pure, shared by the server and the page.
//
// w1089 (lothsahn: "I see a number of items that are blocked waiting on sandboxes, but they're all in use. These should be in
// a queued state, not blocked."): on 2026-10-12 the dispatcher put w1084 to w1088 into "blocked on 04:35/04:40/04:45/04:50/
// 04:55 UTC (a free sandbox: all in use except the m5's (Ben testing))", a made-up time for a wait that is only capacity.
// Capacity is Queued, never Blocked (docs/orchestrators.md, "Waiting, Queued, Blocked"): capacityWaitIn recognises such a
// wait in the words a blocker is given, so the server refuses the block and says to queue it.
//
// w1098 (lothsahn, 2026-10-12: "FFBox and FF Factory updates don't need unity editors"): work on a repository that is not
// the game's needs only an agent slot, not a free game sandbox, an editor or RAM for Unity. needsOf says which a request is.
import { desktopLacks, needsWindow, pairDrivesMenus, windowLacks, type DesktopSession } from './desktop.ts';
import { steamAccountText, steamLacks, steamSignedIn, type SteamClient } from './steam.ts';
import { FFU_WAITER_ACTIVE_MS } from './agentBudget.ts';
import { FFU_MOVE_AFTER_MS, FFU_WAITER_GONE_MS } from './ffuSlots.ts';
import { slotsToHandOut, slotsToMake } from './ffuSlotCount.ts';
import { affirmedMention, ownWords } from './mentions.ts';
import { heavyPauseOf, workBarText, workSettingOf, type WorkBar, type WorkBars } from './workSettings.ts';
import type { AgentIntegrity, FfuSlotsReport, PairPlayer, PlayerCacheReport, WorkItem, WorkPair } from './types.ts';

/**
 * Words that say a request waits for room: "a free sandbox", "all in use", "no free slot", "waiting for an editor",
 * "RAM below 85%", "until capacity frees". Deliberately about the wait, not the nouns alone: a request named "sandbox
 * cleanup" or "w633's editor fix" is not a capacity wait.
 */
const NOUN = '(?:sandbox(?:es)?|slots?|editors?|agent slots?|agent (?:cap|limit)|capacity|room|ram|memory|machines?|computers?|places?)';
const CAPACITY_WAIT: readonly RegExp[] = [
  new RegExp(`\\b(?:free|open|empty|spare|available|vacant)\\s+${NOUN}\\b`, 'i'),
  new RegExp(`\\b(?:no|any|until|when|once|while)\\s+(?:a\\s+|an\\s+|the\\s+|more\\s+)?(?:\\w+\\s+)?${NOUN}\\s+(?:is|are|becomes?|frees?|free up|frees up|opens?|available|free|full|busy)\\b`, 'i'),
  new RegExp(`\\b(?:wait(?:s|ing)?|queue[ds]?|held|blocked)\\s+(?:for|on|until)\\s+(?:a\\s+|an\\s+|the\\s+|any\\s+)?(?:free\\s+)?${NOUN}\\b`, 'i'),
  /\b(?:all|every)\s+(?:\w+\s+){0,3}(?:in use|busy|taken|occupied|full)\b/i,
  /\bno\s+(?:free|room|capacity|place|seat)\b/i,
  /\bagent (?:cap|limit)\b/i,
  /\bram\b.{0,30}(?:\b\d{2}\s?%|\b(?:above|over|below|under|drops?|high)\b)/i,
];

/** Whether `text` says the request waits for capacity (a free sandbox, slot, editor, RAM or computer). */
export function capacityWaitIn(text: string | undefined): boolean {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  return !!t && CAPACITY_WAIT.some((re) => re.test(t));
}

/**
 * Why a blocker cannot be a capacity wait, or undefined. The same words for decide_work block and a worker's blocked_on, so
 * neither can put Queued work into Blocked. \`who\` says what to do instead.
 */
export function capacityBlockProblem(text: string | undefined, who: 'dispatcher' | 'worker'): string | undefined {
  if (!capacityWaitIn(text)) return undefined;
  return who === 'dispatcher'
    ? `"${(text ?? '').trim().slice(0, 120)}" is a wait for capacity (a free sandbox, slot, editor, RAM or computer), and that is Queued, never Blocked on a time or a thing: use decide_work queue (needs: the computers that can take it, when only some can). The queue places it on the first place that frees, in order; it is not a time you can guess. A computer with room that is held for someone (config placement.hold) is named in the Queued reason by itself.`
    : `"${(text ?? '').trim().slice(0, 120)}" is a wait for capacity (a free sandbox, slot, editor or RAM). That is Queued, not Blocked, and FF Factory queues it by itself: a message to you waits in the send queue for a free place and the ledger shows Queued. Do not call blocked_on for it, and do not poll with wake_me: end your turn with your report. blocked_on is for other requests, pull requests and deploys, and with ffu_slot: true for an ffu build slot.`;
}

/** Whether `repo` ("owner/name" or a github.com link) is the game's repository, by its name. */
export function isGameRepo(repo: string, gameRepo: string | undefined): boolean {
  const norm = (x: string) => x.trim().toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
  // No GitHub slug for the game repo (a local path in a test or a new install): the game's own name still counts.
  return gameRepo ? norm(repo) === norm(gameRepo) : /(^|\/)finalfactory$/.test(norm(repo));
}

const NON_GAME = /\bff-?factory\b|\bffbox\b|\bff-agents\b|\bfinal-factory-agents\b|\bfinalfactory-agent-kit\b|\bagent-kit\b/i;
const GAME = /\bFinalFactory\b|\bUnity\b|\.cs\b|\bprefabs?\b|\bshaders?\b|\bscenes?\b|\bplaytest|\bbuilt player\b|\bsimulation\b|\bDOTS\b|\bspecs?[ /]\d{3}/i;

/**
 * What a request needs (w1098): \`needs\` as given, else from \`repo\` (the game's repository: game; any other: agent), else a
 * guess from the title and the start of the brief: a non-game repository named and no game word (Unity, a scene, a shader,
 * the game repo, a spec) means agent; anything else game, the stricter. Decided once, when it is filed, and stored.
 */
export function resolveNeeds(o: { needs?: 'game' | 'agent'; repo?: string; title: string; brief: string }, gameRepo: string | undefined): { needs: 'game' | 'agent'; how: string } {
  if (o.needs) return { needs: o.needs, how: `needs ${o.needs} as filed` };
  if (o.repo) return isGameRepo(o.repo, gameRepo) ? { needs: 'game', how: `the game repo ${o.repo}` } : { needs: 'agent', how: `repo ${o.repo}, not the game's` };
  const text = `${o.title}\n${o.brief.slice(0, 400)}`;
  if (NON_GAME.test(text) && !GAME.test(text)) return { needs: 'agent', how: 'guessed from its title and brief: a non-game repository, no game word' };
  return { needs: 'game', how: 'no repo given: the game, the stricter default' };
}

/** What a request needs of a computer: its stored `needs`, game when absent. */
export const needsOf = (w: Pick<WorkItem, 'needs'>): 'game' | 'agent' => w.needs ?? 'game';

/** A Live view named in words (w1600): "Live view", "live-view", "liveview", any case. */
export const LIVE_VIEW_WORDS = /\blive[ -]?view\b/i;

/**
 * Whether a request needs a Live view (w1600, Ben: "can you prioritize beast for stuff that needs live view? live view is
 * often too slow"): game work (never work that needs only an agent slot) whose worker started one (`liveView`), or whose
 * title, brief or people's notes ask for one ("i want live view", w1468), or `text` does (a dispatcher's brief).
 */
export function needsLive(w: Pick<WorkItem, 'needs' | 'liveView' | 'title' | 'brief' | 'notes'> | undefined, text = ''): boolean {
  if (w && needsOf(w) === 'agent') return false;
  if (w?.liveView) return true;
  return LIVE_VIEW_WORDS.test(`${w ? `${w.title}\n${w.brief}\n${(w.notes ?? []).map((n) => n.text).join('\n')}\n` : ''}${text}`);
}

/**
 * UI-heavy work named in words (w4738): stills, screenshots, clips, play mode, a playtest, the UI gate's tools (ui_look,
 * ui_layout, the ui-critic, unity-ui), the HUD, "UI" in capitals. w4488's brief named stills, ui_look/ui_layout and the
 * ui-critic. A bare "ui" or "panel" is not (the portal's own work says them).
 */
export const UI_HEAVY_WORDS = /\b(?:stills?|screenshots?|clips?|play[- ]?mode|playtests?|ui[-_ ]?critic|ui_look|ui_layout|unity-ui|hud)\b/i;
/** "UI" in capitals (w4738): case matters, so a path or word with "ui" in it is not UI-heavy. */
const UI_CAPS = /\bUI\b/;

/**
 * Whether a request is UI-heavy (w4738): game work (never agent-slot work) that needs a Live view (needsLive), or whose title,
 * brief or people's notes name UI-heavy work (UI_HEAVY_WORDS), or `text` does. A room move does not take it to a computer with
 * one Unity slot while another fits (server/resumeMove.ts): its editor and a player build or a second editor share that slot.
 */
export function needsUi(w: Pick<WorkItem, 'needs' | 'liveView' | 'title' | 'brief' | 'notes'> | undefined, text = ''): boolean {
  if (w && needsOf(w) === 'agent') return false;
  if (needsLive(w, text)) return true;
  const words = `${w ? `${w.title}\n${w.brief}\n${(w.notes ?? []).map((n) => n.text).join('\n')}\n` : ''}${text}`;
  return UI_HEAVY_WORDS.test(words) || UI_CAPS.test(words);
}

/**
 * An URGENT release named in words (w1639): "quick release", "urgent release", "urgent build", the urgent release lane or
 * its script. lothsahn, 2026-10-20: "Release builds should be handed by ffbox. We should update the version and just let
 * ffbox build it ... If we need an urgent build, we should be able to ask beast or Lothdesktop to build it for us ...
 * Then Ben and I can ask for a release (ffbox) or a quick or urgent release (beast, if offline, LothDesktop)". So a
 * normal release ("release build", "ci-release") is FFBox's and builds nothing on these computers: it is not build work
 * here, and only the urgent lane's is. (Until w1639, w1606 and w1628 placed every named release build here; a worker's
 * own player build, a fix, a clip, a playtest or MP check, never was: w1628.)
 */
export const URGENT_RELEASE_WORDS = /\b(?:quick|urgent)\s+(?:dev\s+)?(?:release|build)s?\b|\burgent[- ]release\b|\burgent_release\.py\b/i;
/** Build work's words: since w1639 the urgent release's only (above). */
export const BUILD_WORDS = URGENT_RELEASE_WORDS;

/**
 * Whether a request makes a release build on an FF Factory computer (w1606, Ben: "when you know builds are coming up, we
 * also prioritize using beast for builds because its faster"; release builds only since w1628; the urgent lane's only since
 * w1639): game work whose worker declared a release build (`build`), or whose title, brief or people's notes ask for a quick
 * or urgent release, or `text` does (a dispatcher's brief).
 */
export function needsBuild(w: Pick<WorkItem, 'needs' | 'build' | 'title' | 'brief' | 'notes'> | undefined, text = ''): boolean {
  if (w && needsOf(w) === 'agent') return false;
  if (w?.build) return true;
  return BUILD_WORDS.test(`${w ? `${w.title}\n${w.brief}\n${(w.notes ?? []).map((n) => n.text).join('\n')}\n` : ''}${text}`);
}

/**
 * Timed work named in words (w1628): a benchmark, a perf A/B or probe, a timed run or leg, frame times. Not "fps" alone
 * (60 fps clips are visual work) and not a bare "performance".
 */
// w2277: profiling, p99 frames and FPS drops or before/after are timed work too (w2257 and w2265 were p99 and FPS-drop profiling).
export const TIMED_WORDS = /\b(?:bench(?:mark)?(?:s|ed|ing)?|perf (?:a\/b|probe|test|run|fix|regression)s?|performance (?:a\/b|probe|test|run|regression|fix)s?|timed (?:runs?|legs?|a\/b)|timing (?:runs?|legs?)|exclusive (?:bench )?(?:locks?|tickets?)|probe_ab\w*|frame ?times?|a\/b (?:runs?|test|legs?)|profil(?:ing|er captures?)|profile (?:it|and fix|the (?:save|frames?|fps))|p(?:95|99)s?(?: frames?)?|fps (?:drops?|regressions?|before\/after|a\/b|probes?)|drops? (?:the )?fps|before\/after (?:fps|frames?|timings?))\b/i;

// A clause's last words that rule the timed word after them out ("no bench lock", "without a benchmark", "not a timed run").
const NEGATED_BEFORE = /(?:\b(?:no|without|never|nor|none)\b(?:\s+\S+){0,3}|\bnot(?:\s+(?:a|an|any|the))?)\s*$/i;
// Words after it that do ("bench lock not needed", "a benchmark isn't required").
const NEGATED_AFTER = /^[^.;:,!?\n]{0,25}?(?:\bnot|n't)\s+(?:needed|required|necessary|wanted)\b/i;

/**
 * Whether `text` names timed work (TIMED_WORDS) other than to rule it out (w1872): w1900's "Constraints: no timing work,
 * so no bench lock needed" kept a correctness hunt off the free m5. A mention counts unless its own clause (back to a
 * comma or a stop) negates it just before, or says it is not needed just after.
 */
export function timedMention(text: string): boolean {
  for (const m of text.matchAll(new RegExp(TIMED_WORDS.source, 'gi'))) {
    const at = m.index ?? 0;
    const before = text.slice(Math.max(0, at - 60), at).split(/[.;:,!?\n(]/).pop() ?? '';
    const after = text.slice(at + m[0].length, at + m[0].length + 60);
    if (!NEGATED_BEFORE.test(before) && !NEGATED_AFTER.test(after)) return true;
  }
  return false;
}

/**
 * Words that say THIS work is not timed (w3720): "not a timing run", "isn't timed work", "not timed", "needs no bench lock",
 * "no timing", "doesn't need exclusive use", "no exclusive lock". Distinct from a negated mention (timedMention skips "no
 * bench lock" but goes on reading the rest): a denial is the requester's verdict, and the newest one wins over older words.
 */
export const TIMED_DENIAL = /\b(?:isn't|not|never)\s+(?:a\s+|an\s+)?(?:timed|timing)(?:\s+(?:runs?|work|legs?|tests?|measurements?|a\/b))?\b|\b(?:needs?|takes?|wants?|requires?)\s+no\s+(?:bench(?:\s+lock|\s+ticket)?|timing|exclusive)\b|\bdoes(?:n't|\s+not)\s+need\s+(?:a\s+|an\s+)?(?:exclusive|bench|timing)\b|\bno\s+(?:timing|timed)\s+(?:work|runs?|measurements?|needed)\b/i;

/** Whether `text` says the work it is about is not timed (TIMED_DENIAL). */
export const timedDenial = (text: string): boolean => TIMED_DENIAL.test(text);

/**
 * Whether a request runs timed legs (w1628), and on what platform when its words name one: 'win32' ("Windows", "win
 * player", "probe_ab_win"), 'darwin' ("Mac"), else 'any'; false for no timed work. lothsahn, 2026-10-20: "We should also
 * prefer boxes with a small number of slots and players for timed runs, not beast since it's big" (server/placement.ts
 * pickTimed).
 */
export function needsTimed(w: (Pick<WorkItem, 'needs' | 'title' | 'brief' | 'notes'> & Partial<Pick<WorkItem, 'timedBrief' | 'timedMark'>> & { pair?: Pick<WorkPair, 'timed'> }) | undefined, text = ''): false | 'any' | 'win32' | 'darwin' {
  if (w && needsOf(w) === 'agent') return false;
  // w3720: an explicit mark beats every word. decide_work timed false (or true) says it outright; a pair run is timed only
  // when request_pair or decide_work said so (WorkPair.timed), never by its words: w3705, a determinism pair run, read as
  // timed work on darwin from two notes saying it was NOT a timing run ("LothLaptop, whose bench lock is held by w3639's
  // vSync timed run"; "m5 ... may be the host as a Mac"), so m5 refused it as timed and biscuit as not a Mac, and it sat
  // Queued beside free room while it gated the 1.0 release.
  if (w?.timedMark?.timed === false) return false;
  if (w?.pair && !w.timedMark?.timed) return w.pair.timed ? 'any' : false;
  if (w?.pair) return 'any';
  // Oldest first: the title and brief as filed, then people's notes in order, then `text` (a dispatcher's brief).
  // w2358: the brief start_agent was refused for (WorkItem.timedBrief) reads as a note of its time.
  const later = [...(w?.notes ?? []), ...(w?.timedBrief ? [w.timedBrief] : [])].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));
  const parts = [...(w ? [w.title, w.brief, ...later.map((n) => n.text)] : []), text].filter(Boolean);
  if (!w?.timedMark?.timed) {
    if (!timedMention(parts.join('\n'))) return false;
    // w3720: the newest words that speak to timing win: a note that says the work is not timed ("it's a determinism check,
    // not a timing run", "it needs no bench lock and isn't timed work") clears every mention before it, and its own.
    for (const part of [...parts].reverse()) {
      if (timedDenial(part)) return false;
      if (timedMention(part)) break;
    }
  }
  // w2358: a requester's "any OS" clears what was implied before it, when nothing newer names an OS again (w2346's brief
  // cited data "Measured by w2332 on m3"; its note said "any OS. m3 is not required."). A mention that rules an OS out
  // ("m3 is not required") names none.
  for (const part of [...parts].reverse()) {
    if (ANY_OS.test(part)) return 'any';
    if (osMention(part, WIN_WORDS) || osMention(part, MAC_WORDS)) break;
  }
  const win = parts.some((p) => osMention(p, WIN_WORDS));
  const mac = parts.some((p) => osMention(p, MAC_WORDS));
  return win === mac ? 'any' : win ? 'win32' : 'darwin';
}

// w2358: words that say the timed work runs on any OS ("any OS", "whichever computer takes the timed run").
const ANY_OS = /\bany (?:os|platform|operating system)\b|\b(?:either|both) (?:os(?:es)?|platforms?)\b|\bwhichever (?:computer|machine|box)\b|\bos(?:-| )(?:agnostic|independent)\b/i;
// w2415: OS words only, never a computer's name. A name says where a worker ran or what an earlier run measured on ("Worker
// 8b4357c9 is on m3, which is offline"), not what the work needs: w2320 and w2336 read as Mac work from such notes and sat
// held 6 h beside an idle biscuit (w1789's m5 and w2358's m3 were the same mistake). A computer the work must run on is a pin
// (decide_work queue with needs), which unfitWhy honours.
const WIN_WORDS = /\bwindows\b|\bwin(?:64)? (?:player|build)\b|probe_ab_win/gi;
const MAC_WORDS = /\bmac(?:os)?\b/gi;

/** Whether `text` names an OS by `words` other than to rule it out ("m3 is not required", "not on the Mac"), as timedMention. */
function osMention(text: string, words: RegExp): boolean {
  for (const m of text.matchAll(words)) {
    const at = m.index ?? 0;
    const before = text.slice(Math.max(0, at - 60), at).split(/[.;:,!?\n(]/).pop() ?? '';
    const after = text.slice(at + m[0].length, at + m[0].length + 60);
    if (!NEGATED_BEFORE.test(before) && !NEGATED_AFTER.test(after)) return true;
  }
  return false;
}

/**
 * The lowest priority of work a computer takes (w1643, config placement.minPriority). lothsahn, 2026-10-20: "Instead of a
 * single setting, let's make the setting the minimum priority work that can go to a machine. If normal (all work), if high,
 * high and urgent, if urgent, urgent only". normal is the default and takes low work too.
 */
export type MinPriority = 'normal' | 'high' | 'urgent';
export const MIN_PRIORITIES: readonly MinPriority[] = ['normal', 'high', 'urgent'];

/** low and normal are one level here: a computer at normal takes all work, low included. */
const LEVEL: Record<string, number> = { low: 0, normal: 0, high: 1, urgent: 2, frantic: 3, release: 3 }; // release: frantic's name before w4710

/** Whether a computer whose lowest priority is `min` takes work of `priority` (a request's priority now; unknown is normal). */
/**
 * Whether a hold's exceptions (placement.holdExcept w1863, a drain's except w5878; lower-case request ids) let a worker for
 * one of `ids` through (w6876): the one test behind holdReason, list_machines' hold view, placement, the room a request
 * fits, the capacity ping and the Queued WRONG flag. Before w6876 only holdReason and the hold view read the list, so
 * lothlaptop, drained except for w6665, w5403, w5603 and w6342, started none of them by itself.
 */
export const holdLetsThrough = (except: readonly string[] | undefined, ids: string | readonly string[] | undefined): boolean =>
  !!except?.length && (typeof ids === 'string' ? [ids] : ids ?? []).some((id) => except.includes(id.trim().toLowerCase()));

export const admitsPriority = (min: MinPriority | undefined, priority: string | undefined): boolean => (LEVEL[priority ?? 'normal'] ?? 0) >= (LEVEL[min ?? 'normal'] ?? 0);

/** "high and urgent work only", "urgent work only": what a reserved computer takes. */
export const minPriorityText = (min: MinPriority): string => (min === 'urgent' ? 'urgent and frantic work only' : min === 'high' ? 'high, urgent and frantic work only' : 'all work');

/** A computer with room reserved for higher work (RoomNow.reserved, AppState.reservedRoom): its lowest priority and the kinds it has room for. */
export interface ReservedRoom {
  id: string;
  min: MinPriority;
  for: readonly ('game' | 'agent')[];
}

/** "beast has room but takes urgent work only (placement.minPriority; this is normal)": how a Queued reason names one. */
export const reservedText = (reserved: readonly ReservedRoom[] | undefined, kind: 'game' | 'agent' | undefined, priority: string | undefined, slot = 'room'): string =>
  (reserved ?? [])
    .filter((r) => (!kind || r.for.includes(kind)) && !admitsPriority(r.min, priority))
    .map((r) => `${r.id} has ${slot} but takes ${minPriorityText(r.min)} (placement.minPriority; this is ${priority ?? 'normal'})`)
    .join('; ');

/**
 * Multiplayer work that runs every peer on one computer (w1944): a nightly MP scenario ("MP-W1020-camps-settle-join",
 * "MP-tutorial-e2e-loth") reproduced with ffnightly.py starts a host and its clients side by side. A Mac refuses a
 * multiplayer client (the game repo's scripts/nightly/player_slots.py require_mac_client_ok: w665's GPU page fault hangs the
 * whole Mac), so such work cannot run on a Mac. Game work only, as needsTimed: a portal request that names a scenario does not.
 */
export const MP_SCENARIO_WORDS = /\bMP-[A-Za-z0-9][\w-]*\w/;
export function needsMpPeers(w: Pick<WorkItem, 'needs' | 'title' | 'brief' | 'notes'> | undefined, text = ''): boolean {
  if (w && needsOf(w) === 'agent') return false;
  return MP_SCENARIO_WORDS.test(`${w ? `${w.title}\n${w.brief}\n${(w.notes ?? []).map((n) => n.text).join('\n')}\n` : ''}${text}`);
}

/**
 * The override the game repo's guard reads (scripts/nightly/player_slots.py require_mac_client_ok): FF_MAC_GPU_HANG_OK set to
 * a request id lets a Mac start a multiplayer client (a w665 repro whose Mac's person agreed to unlock it afterwards).
 */
export const MAC_CLIENT_OK_WORDS = /\bFF_MAC_GPU_HANG_OK=w\d+/i;
/**
 * A pair run whose peers are spread over its computers, leg 1 the host and the others its clients: a pair lab
 * (scripts/nightly/lab.pair-m5-beast.json) or the pair relay (scripts/nightly/pair_relay.py; the game repo's
 * Determinism-Test-Strategy.md, "A pair with no ssh"). Its host leg starts no client, so a Mac may take it.
 */
export const SPLIT_PEER_WORDS =
  /\blab\.pair-[\w.-]+|\bpair[_ ]relay\b|\b(?:pair|relay|two-computer pair) lab\b|\ba Mac(?: \([^)\n]{0,60}\))? (?:may|can) host\b/i;
/** Why a Mac takes no leg of a pair run whose legs each start an MP scenario's host and client (w3697). */
export const MAC_REFUSES_SCENARIO =
  "a Mac refuses a multiplayer client (the game repo's scripts/nightly/player_slots.py require_mac_client_ok, w665; w3697). A pair lab or the relay (leg 1 hosts, the others join), a cross-OS pair or FF_MAC_GPU_HANG_OK=<request> in its words lets a Mac host";
/**
 * The words the Mac rule reads (w3697): title, brief and notes, without FF Factory's own w3697 sentence. request_pair wrote
 * "No leg goes on a Mac (w3697): ... A pair lab or the relay ... lets a Mac host" into every MP-scenario pair's brief, which
 * names a pair lab itself, so it is cut before SPLIT_PEER_WORDS reads them (w4468).
 */
export function macRuleWords(w: Pick<WorkItem, 'title' | 'brief' | 'notes'>): string {
  return `${w.title}\n${w.brief}\n${(w.notes ?? []).map((n) => n.text).join('\n')}`
    .split(MAC_REFUSES_SCENARIO)
    .join('')
    .replace(/No leg goes on a Mac \(w3697\):[^\n]*?its own computer, and \.?/g, '');
}

/**
 * The MP scenario a Mac would have to start a client of (w3697), or undefined when a Mac may take the work. ffnightly.py
 * starts every peer of an MP scenario on the computer it runs on unless a pair lab or the relay spreads them, so work that
 * names one starts a client wherever it runs, and the guard refuses that on a Mac. A pair run is no exception: w3669 (the
 * pair run for PR #3433, MP-W1587-gatling-tiers: "The scenario runs both peers, host and client, on one computer") put leg 1
 * on m5 at 17:51 UTC on 2026-11-08, and its 3 runs each ended 'env' in about 20 s at the guard after a 10-minute Mac build.
 * A pair's host leg starts no client only when its peers are spread: a cross-OS pair (its client is on the other OS) or one
 * whose words name a pair lab or the relay. Unsure is a refusal: a Windows or Linux leg costs nothing, a Mac leg that hits
 * the guard costs a build and a worker. FF_MAC_GPU_HANG_OK=<request> in its words lifts it, as it lifts the guard.
 * A pair marked split (request_pair split, decide_work pair_split; w4468) spreads its peers by its own word: w4460 ("a
 * two-computer pair lab") and w4334 (lothsahn: "A Mac may host leg 1") sat Queued for hours because the words were missed.
 */
export function macRefusedScenario(w: Pick<WorkItem, 'needs' | 'title' | 'brief' | 'notes'> & { pair?: WorkPair }): string | undefined {
  if (!needsMpPeers(w)) return undefined;
  const words = macRuleWords(w);
  if (MAC_CLIENT_OK_WORDS.test(words)) return undefined;
  if (w.pair && (w.pair.crossOs || w.pair.split || SPLIT_PEER_WORDS.test(words))) return undefined;
  return MP_SCENARIO_WORDS.exec(words)?.[0];
}

/**
 * w11350: whether a 1-leg pair run is refused on a Mac. A 1-leg pair run runs both the host and the multiplayer client on
 * the same computer, and a Mac refuses a multiplayer client (the game repo's scripts/nightly/player_slots.py
 * require_mac_client_ok, w665). On 2026-12-25 w11348 (a 1-leg MP pair run whose brief named no literal MP-* scenario id)
 * was placed on m5/slot1, refused at preflight, and closed without running. Only FF_MAC_GPU_HANG_OK=<request> lifts it.
 */
export function macRefusedOneLeg(w: Pick<WorkItem, 'title' | 'brief' | 'notes'> & { pair?: Pick<WorkPair, 'legs'> }): boolean {
  if (w.pair?.legs !== 1) return false;
  return !MAC_CLIENT_OK_WORDS.test(macRuleWords(w));
}

/**
 * w11350: phrases in a pair run's report saying the check itself did not run (platform blocker, preflight refusal, wrong
 * computer, 0 scenarios run). Deliberately excludes a skipped build step during a real run ("build did not run",
 * "did not run build_player.sh").
 */
const PAIR_NO_RUN_PATTERNS: readonly RegExp[] = [
  /\bnot\s+run\s*\/\s*failed\b/i,
  /\b(?:as|status|verdict)\s*:?\s*(?:\*\*)?not\s+run\b/i,
  /(?:^|\n)\s*(?:[*_>-]\s*)*For\s+w\d+\s*:\s*(?:\*\*)?not\s+run\b/i,
  /\b0\s+(?:scenarios?|runs?|checks?|pair\s+runs?)\s+(?:run|ran)\b/i,
  /\bno\s+(?:scenarios?|checks?|pair\s+runs?)\s+(?:ran|were\s+run)\b/i,
  /\bnothing\s+(?:ran|was\s+run|was\s+compared)\b/i,
  /\b(?:the\s+)?(?:check|scenario|pair\s+run|mp\s+scenario|multiplayer\s+(?:check|scenario|run))\s+(?:did\s+not|didn['’]t|could\s+not|couldn['’]t|never)\s+run\b/i,
  /\b(?:could\s+not|couldn['’]t|unable\s+to)\s+run\s+(?:the\s+|any\s+|a\s+)?(?:check|scenario|pair\s+run|mp\s+scenario|host|client|single-machine)\b/i,
  /\bpreflight\s+refused\b|\brefused\s+launching\s+a\s+multiplayer\s+client\b|\bplatform\s+blocker\b/i,
  /\bthis\s+computer\s+was\s+the\s+wrong\s+one\b/i,
];

/** Whether a pair run's report text says the check did not run (w11350). */
export function pairReportDidNotRun(text: string | undefined): boolean {
  const t = (text ?? '').trim();
  if (!t) return false;
  return PAIR_NO_RUN_PATTERNS.some((re) => re.test(t));
}

/** Whether pair run `w` closed without having run the check (w11350), so it must not count as a pair-run result. */
export function pairDidNotRun(w: Pick<WorkItem, 'pair' | 'outcome' | 'done'> | undefined): boolean {
  if (!w?.pair) return false;
  if (w.pair.didNotRun) return true;
  const texts = [w.outcome, ...Object.values(w.done ?? {}).map((d) => d.text ?? d.report)];
  return texts.some((t) => pairReportDidNotRun(t));
}

/**
 * How long a computer must have had room before a request still Queued beside it is WRONG (w1944; a judgment): the capacity
 * ping waits a 30 s quiet spell and up to its 2-minute gap, then the dispatcher needs a turn. At 22:13:31 UTC on 2026-10-23
 * three sandboxes freed and list_work flagged 21 requests WRONG within seconds; the dispatcher had started three by 22:15.
 */
export const ROOM_STAND_MS = 5 * 60_000;

/**
 * How long a computer's last free sandbox stays held for the Queued pair run that still waits for its other legs (w1983,
 * w3530): from when that computer's room began or the pair was Queued, whichever is later. 20 min at first (w1983:
 * lothlaptop/slot1 sat free 02:50Z to 03:52Z on 2026-10-24, held for w1970 and then w1981, while lothsahn's w1789 waited for
 * it). w3530: on 2026-11-08 a second computer freed 23 and 37 min after the first (biscuit/slot3 00:38Z, beast/slot1 01:01Z,
 * m5/slot2 01:38Z), so each 20 min hold lapsed before its partner came and pairs waited 5 to 17 h. A judgment: 45 min covers
 * those gaps, and since w3530 only one waiting pair holds (Agents.pairPlan), at most its legs less one sandboxes at a time.
 */
export const PAIR_HOLD_MS = 45 * 60_000;

/**
 * How long a small computer's last free sandbox stays held for Queued timed work that has not started there (w1995), from
 * when that computer's room began: 20 min, so a hold the dispatcher does not act on never keeps a sandbox idle long.
 * Timed work fits one sandbox, so it can start the moment the hold begins; the bound only covers a dispatcher that does not.
 */
export const TIMED_HOLD_MS = 20 * 60_000;

/**
 * How long a computer's free place stays held for an older or higher leg (w1863's WorkItem.legs) that nobody started there
 * (w5860), from when that computer's room began. A leg fits one place, so it can start the moment the hold begins; the bound
 * only covers a dispatcher that does not: the WRONG flag tells it after 10 min (flagQueuedWithRoom), and 30 min leaves it two
 * capacity pings to act. A judgment, not a measurement.
 */
export const LEG_HOLD_MS = 30 * 60_000;

/** What a computer with room is, for whether a request can run there (w1944, RoomNow.fit): its platform, and w1861's no-timed-runs reason. */
export interface RoomFit {
  /** Computer.emptyFfuSlot (w11648). */
  emptyFfuSlot?: true;
  platform?: string;
  noTimedRuns?: string;
  /** Why it runs no game players (w4621, Machine.noPlayers; m3 by default): a pair run, whose every leg runs one, never goes there. */
  noPlayers?: string;
  /** Why it takes no build or test work (w8420; the noBuildWork setting, shared/workSettings.ts): only read-only agent work goes there. */
  noBuildWork?: string;
  /** Why it takes no load tests (w8509; the noLoadTests setting): no load, stress or soak test and no timed run goes there. */
  noLoadTests?: string;
  /** Why it takes no GPU work (w8509; the noGpuWork setting): no editor, player, pair leg, player build, window or timed run. */
  noGpuWork?: string;
  /** w11267: why it takes no new heavy work (the noNewHeavyWork setting): only work that needs just an agent slot (heavyWorkOf). */
  noNewHeavyWork?: string;
  /** Its Steam client as its daemon reported it (w2459); absent: not reported, which no pair that needs Steam fits. */
  steam?: SteamClient;
  /** Its desktop session (w2459, shared/desktop.ts): a pair run that clicks the game's menus goes only where it is unlocked. */
  desktop?: DesktopSession;
  /** w3396: why its sandbox drive is too low for a new Rust (cargo) worker, under CARGO_MIN_FREE_GB free; absent when it has room or nobody knows. */
  cargoShort?: string;
  /** w7548 (ffuSlotsFullOf): every ffu build slot it may have is held, so a new FFU worker there waits for one; absent: one is free, or nobody knows. */
  ffuSlotsFull?: string;
  /** w7548 (ffuSlotFreeOf): its daemon reports an ffu build slot to take, or room to make one. */
  ffuSlotFree?: boolean;
  /** w11318: ffu build slots still free to take (ffuSlotsToTake - ffuPlaced), or 0 while awaiting first slot report after daemon link. */
  ffuSlotsFree?: number;
  /** w10898: its memory alone keeps new agents off it ("RAM 96% used"); such a computer is in no list of room. */
  memShort?: string;
  /** w4601: the ready players its shared player cache holds (machine/playerCache.ts); a pair leg prefers the computer with its commit's. */
  playerCache?: PlayerCacheReport;
  /** w5965: its worker fence's state (Machine.fence); absent: not reported. A pair run of a pre-w5297 player goes only where it is off. */
  fence?: 'off' | 'setting_up' | 'on' | 'failed';
  /** w6003: the integrity level its Windows sandbox agents were measured at (Machine.fence.agentIntegrity); absent: not measured. */
  agentIntegrity?: AgentIntegrity;
  /** Why it could not be measured. */
  agentIntegrityWhy?: string;
}

/** The player cache's build target for a platform (scripts/nightly/player_cache.py TARGETS), or undefined. */
const CACHE_TARGET: Record<string, string> = { win32: 'win', darwin: 'mac', linux: 'linux' };

/**
 * The cached player of `commit` that the computer with `fit` holds for its own OS (w4601): the cache entry and the player
 * folder ffnightly.py --player takes, or undefined. `commit` may be short (7 to 40 hex, as request_pair takes it); a narrowed
 * Burst build (-burstN, the nightly's) never counts, since build_player.sh's default key for that commit is the plain one.
 */
export function cachedPlayerOf(commit: string | undefined, fit: RoomFit | undefined): { entry: string; player: string } | undefined {
  const c = commit?.trim().toLowerCase();
  const target = fit?.platform ? CACHE_TARGET[fit.platform] : undefined;
  if (!c || !/^[0-9a-f]{7,40}$/.test(c) || !target || !fit?.playerCache) return undefined;
  const hit = fit.playerCache.entries.find((e) => e.key.endsWith(`-${target}`) && e.key.split('-')[0].startsWith(c));
  if (!hit) return undefined;
  const root = fit.playerCache.root.replace(/[\\/]+$/, '');
  const sep = fit.platform === 'win32' ? '\\' : '/';
  const entry = `${root}${sep}${hit.key}`;
  return { entry, player: `${entry}${sep}player` };
}

/**
 * The line a pair leg's first message carries when its computer's player cache already holds the pair's commit (w4601,
 * server/agents.ts startPairLegs), or ''. It names the player's path and tells the leg to skip the sandbox build.
 */
export function cachedPlayerNote(commit: string | undefined, fit: RoomFit | undefined): string {
  const hit = cachedPlayerOf(commit, fit);
  if (!hit) return '';
  const target = CACHE_TARGET[fit!.platform!];
  return `\n\n## A player of this commit is already built here (w4601)\nThis computer's shared player cache holds a ${target} player of ${commit!.slice(0, 10)}: \`${hit.player}\` (cache entry \`${hit.entry}\`). Use it and skip the sandbox build: pass \`--player ${hit.player}\` to \`ffnightly.py run\` (or run \`build_player.sh\` for that commit and ${target} as usual: it finds the entry, prints "cached: ... build skipped" and logs the hit, with no checkout of the commit needed). Check first that the commit you run is ${commit!.slice(0, 10)}; build only if it is not, or if the entry is gone. Never start the player where it lies: \`player_slots.py launch\` (or ffnightly.py) runs it from a slot.`;
}

/**
 * w4613: the line a pair leg's first message carries when its pair has a published player (request_pair player) of the OS
 * of the leg's computer, which does not hold that commit's player yet (cachedPlayerNote is '' there), or ''. A leg on another
 * OS gets nothing and builds as before.
 */
export function fetchPlayerNote(commit: string | undefined, player: PairPlayer | undefined, fit: RoomFit | undefined): string {
  const target = fit?.platform ? CACHE_TARGET[fit.platform] : undefined;
  if (!player || !target || player.os !== target) return '';
  const sha = player.key.slice(0, 40);
  const mb = Math.round(player.size / (1024 * 1024));
  return `\n\n## Fetch the requester's player instead of building it (w4613)\nThe worker that asked for this run published its ${target} player of ${sha.slice(0, 10)}${commit && !sha.startsWith(commit) ? ` (the run's commit is ${commit.slice(0, 10)}: if it is not ${sha.slice(0, 10)}, build instead)` : ''}: attachment ${player.id}, ${mb} MB packed. Call fetch_attachment with id ${player.id} before anything else: it downloads it, unpacks it into this computer's shared player cache (checking its build-manifest.json says ok for that commit) and answers the player's path and how long it took. Then pass \`--player <that path>\` to \`ffnightly.py run\` (or run \`build_player.sh\` for that commit as usual: it finds the entry and skips the build) and skip the sandbox build. Build as usual only if the fetch fails, and say why in your report. Put the fetch time it answers in your report. Never start the player where it lies: \`player_slots.py launch\` (or ffnightly.py) runs it from a slot.`;
}

/**
 * The free space a computer's sandbox drive needs before it takes a new FFU (Rust, cargo) worker (w3396). One clean debug
 * test build of ffu's workspace wrote 14.1 GB of target on BEAST before w3396's profile change (measured, 2026-11-07), and
 * LothDesktop's 300 GB V: ran out three times that day under running workers' targets: below this line such work queues.
 */
export const CARGO_MIN_FREE_GB = 30;
/** What a cold ffu build writes, in GB: machine/ffuSlotAdmission.ts FFU_COLD_BUILD_GB, where it was measured. */
export const FFU_COLD_BUILD_GB = 14;
/** The most a computer's measured builds may make it reserve for one (w10337): machine/ffuSlotAdmission.ts FFU_LONG_SESSION_GB. */
export const FFU_BUILD_MAX_GB = 24;
/**
 * w10337: the disk one more FFU build is given on a computer, in whole GB: a cold build, or what its own slots' builds measured
 * when that is more (FfuSlotsReport.buildGB). The clean-up's floor goes by it, and so do placement and `ffu-slot take` while another
 * build there still writes; with none, both let a build in by the 14 GB rule (judgeAdmission).
 */
export const ffuBuildGB = (measured?: number): number => (measured && measured > FFU_COLD_BUILD_GB ? Math.min(FFU_BUILD_MAX_GB, Math.ceil(measured)) : FFU_COLD_BUILD_GB);

/** Whether a request's repo is FFU (Final-Factory/ffu), whose workers build Rust with cargo (w3396). */
export function isCargoRepo(repo: string | undefined): boolean {
  if (!repo) return false;
  const n = repo.trim().toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
  return n === 'final-factory/ffu' || n === 'ffu';
}

/**
 * w10073: whether a request is FFU (Rust/cargo) work for ffu-slot placement, disk admission and in-flight counting.
 * Matches explicit `Final-Factory/ffu` repos (isCargoRepo) and agent-seat requests filed without `repo` whose title
 * or brief clearly targets FFU (e.g. "FFU: ...", "Repo Final-Factory/ffu", `crates/ffu-`), while excluding explicit
 * non-FFU repos, game-sandbox (Unity) requests, and portal/ffbox/ff-agents/skill requests that merely mention FFU.
 */
export function isFfuCargoWork(
  w: Partial<Pick<WorkItem, 'repo' | 'needs' | 'title' | 'brief' | 'ffuBuildMark' | 'diskCleanup'>> | undefined,
  text = '',
): boolean {
  if (!w) return false;
  // w10337: work that builds no FFU checkout takes neither an ffu slot nor the disk a cold cargo build needs.
  if (w.ffuBuildMark) return w.ffuBuildMark.build;
  // w11636: a disk clean-up names the FFU slots it empties and builds in none of them.
  if (w.diskCleanup) return false;
  // Notes are not read: a worker's "waiting on CI, uses no ffu slot" is about that hour, and its next turn builds again.
  if (saysNoFfuBuild(w.title, w.brief, text)) return false;
  return readsAsFfuWork(w, text);
}

/** FFU work by its repo and words alone (w10337): what a computer barred from build work goes by (buildWorkOf), whatever is said of its checkout. */
export function readsAsFfuWork(w: Partial<Pick<WorkItem, 'repo' | 'needs' | 'title' | 'brief'>>, text = ''): boolean {
  if (isCargoRepo(w.repo)) return true;
  if (w.repo?.trim()) return false;
  if (w.needs === 'game') return false;
  const title = w.title ?? '';
  if (NON_GAME.test(title) || /\bff\s+factory\b|\bskill\b/i.test(title)) return false;
  if (/\bffu\b/i.test(title)) return true;
  const body = [w.brief, text].filter((t): t is string => !!t);
  return body.some((t) => /\bfinal-factory\/ffu\b|\bcrates\/ffu-|\bffu-slot\b/i.test(t));
}

/**
 * w10337: whether words say outright that the work needs no FFU build slot or checkout ("this needs no ffu build slot and no ffu
 * checkout": said of w10329, a 268 KB standalone Vulkan program that waited hours for 30 GB). Only a statement about what
 * the work needs, uses or builds counts: "no ffu build slot free" is the state of a computer, and reads as nothing.
 */
export function saysNoFfuBuild(...texts: (string | undefined)[]): boolean {
  const thing = String.raw`ffu(?:[ -](?:rust|cargo))?[ -](?:build[ -]slot|slot|checkout|build(?![ -]slot))s?\b(?!\s+(?:is |are )?(?:free|available|yet|now)\b)`;
  const no = new RegExp(String.raw`\b(?:needs?|requires?|uses?|takes?|builds?)\s+no\s+${thing}`, 'i');
  const not = new RegExp(String.raw`\b(?:does|do|will)(?:n['’]t|\s+not)\s+(?:need|require|use|take|build)\s+(?:an?\s+|any\s+|the\s+)?${thing}`, 'i');
  return texts.some((t) => !!t && (no.test(t) || not.test(t)));
}

/** The free space (GB) a drive needs before a new FFU worker is placed there: one build (ffuBuildGB) on top of the pool's warn line (w3396, w10073). */
export const cargoFloorGB = (warnGB?: number, buildGB?: number): number => (warnGB !== undefined ? Math.max(CARGO_MIN_FREE_GB, warnGB + ffuBuildGB(buildGB)) : CARGO_MIN_FREE_GB);

/**
 * w11648: the free space (GB) a new FFU worker needs on a computer with `steadyFfu`, in place of cargoFloorGB's 30 and never more: its
 * warning line and what a take there is charged on another branch (machine/ffuSlotAdmission.ts judgeAdmission) in the fullest of its
 * free warm slots, else a cold build. With every slot held and no more to be made, a new worker gets one of those once it is given back,
 * so the smallest of them counts (one of unknown size is cold). With no other build writing the take asks no more than the fixed figures (its `alone`), so neither does this.
 */
export const steadyFloorGB = (warnGB: number, r?: FfuSlotsReport): number => Math.min(cargoFloorGB(warnGB), steadyNeedGB(warnGB, r, !!r?.pendingGB));
/** The same uncapped; `beside` other builds that still write, the take charges what was measured, however much that is. */
function steadyNeedGB(warnGB: number, r: FfuSlotsReport | undefined, beside: boolean): number {
  const sizes = (free: boolean) => (r?.slots ?? []).filter((s) => !free || s.free).map((s) => (s.targetBytes ?? 0) / 1024 ** 3);
  // m3, 2026-12-27: starts were refused under 24 GB, a cold build's, while its takes were charged 7 or 9 GB. A held slot still refuses them (ffuSlotsFullOf), by its own name.
  const allHeld = !!r && r.slots.length > 0 && slotsToMake(r.slots, r.max) === 0 && !r.slots.some((s) => s.free);
  const warm = allHeld ? Math.min(...sizes(false)) : Math.max(0, ...sizes(true));
  const isWarm = warm >= FFU_WARM_TARGET_GB;
  const lacks = FFU_COLD_BUILD_GB - warm;
  const measured = isWarm ? Math.max(r?.warmGB ?? 10, lacks) : ffuBuildGB(r?.buildGB);
  const fixed = isWarm ? Math.max(10, lacks) : FFU_COLD_BUILD_GB;
  return Math.ceil(warnGB + (beside ? measured : Math.min(measured, fixed)));
}
/** A target under this is cold (machine/ffuSlotAdmission.ts FFU_WARM_TARGET_MIN_GB; w11648SteadyFfu.test.ts holds them equal). */
export const FFU_WARM_TARGET_GB = 3.5;

/** Whether a computer was ruled out by cargoShortOf, that is for disk space alone (w10337): unfitWhy puts the computer's id before it. */
export const isCargoShortWhy = (why: string): boolean => /\bits sandbox drive has [\d.]+ GB free, under the \d+ GB a new FFU \(cargo\) worker needs\b/.test(why);

/** The cargoShort reason for a drive with `freeBytes` free (w3396/w10073), or undefined when it has room. */
export function cargoShortOf(freeBytes: number | undefined, warnGB?: number, floorGB?: number): string | undefined {
  if (freeBytes === undefined) return undefined;
  // w10073: count FFU disk admission (warnGB + 14 GB) so machines whose ffu-slot take would refuse on disk admission stay Queued.
  const minGB = floorGB ?? cargoFloorGB(warnGB);
  if (freeBytes >= minGB * 1024 ** 3) return undefined;
  return `its sandbox drive has ${(freeBytes / 1024 ** 3).toFixed(1)} GB free, under the ${minGB} GB a new FFU (cargo) worker needs (w3396; work that builds no FFU checkout: decide_work ffu_build false)`;
}

/**
 * w7548: why a computer's ffu build slots take no new FFU worker now, or undefined. Full means none is free to take (released,
 * or a stale hold the next take frees: FfuSlotView.free) and it may make no more (as many as its max). No report: unknown,
 * which is not full. On the evening of 2026-12-01 about 9 FFU workers on lothdesktop waited 30 to 60 minutes each on its 4
 * held slots while m5 had slot3 free: placement never read the slots. `placed` (the review's P2-2): the FFU workers started
 * there since that report that hold no slot in it. The report comes every 2 minutes (machine/daemon.ts FFU_REPORT_MS), so
 * without them a burst of FFU work all went to the one computer with a free slot; once they use up its slots to take, it
 * counts as full too.
 */
/** Minimum free disk (GB) required to create a new ffu slot (matches machine/ffuSlots.ts FFU_NEW_SLOT_MIN_FREE_GB). */
export const FFU_NEW_SLOT_MIN_FREE_GB = 40;

/**
 * w10073: whether a worker was asking for a slot the disk could not hold (w8726) when report `r` was made. w10337: only one seen
 * within FFU_WAITER_ACTIVE_MS of the report, as the slot line itself counts them (machine/ffuSlots.ts waitersAhead): a waiter
 * keeps its place 30 minutes after it last asked, and on 2026-12-23 such rows kept m3 from new FFU work with 4 slots and 47 GB free.
 */
export const ffuWaiterAsking = (r: FfuSlotsReport, w: { seen: string }): boolean => Date.parse(r.at) - (Date.parse(w.seen) || 0) < FFU_WAITER_ACTIVE_MS;
const diskWaiterAsking = (r: FfuSlotsReport): boolean => !!r.waiters?.some((w) => w.disk && ffuWaiterAsking(r, w));

/**
 * w10337: why the FFU builds already started on a computer leave no room for one more, or undefined: its free space less what
 * the holders' builds still have to write (FfuSlotsReport.pendingGB) and a build (ffuBuildGB) for each of the `placed` workers that hold
 * no slot yet is under the floor (cargoFloorGB). Free space alone is cargoShortOf's. On m3, 2026-12-24 03:20Z, three workers were
 * placed within 6 seconds on the same 39 GB, and their builds took it to 8 GB. w11648: `steady` (a computer with `steadyFfu`) takes steadyNeedGB beside those builds.
 */
function startedBuildsShortOf(r: FfuSlotsReport, placed: number, freeBytes?: number, warnGB?: number, steady = false): string | undefined {
  const pending = r.pendingGB ?? 0;
  const reserved = pending + placed * ffuBuildGB(r.buildGB);
  if (freeBytes === undefined || !reserved) return undefined;
  const free = freeBytes / 1024 ** 3;
  const floorGB = steady && warnGB !== undefined ? steadyNeedGB(warnGB, r, true) : cargoFloorGB(warnGB, r.buildGB);
  if (free - reserved >= floorGB) return undefined;
  return `its ${free.toFixed(1)} GB free less ${reserved.toFixed(1)} GB for the FFU builds already started there (${pending.toFixed(1)} GB still to write in held slots, ${placed} worker${placed === 1 ? '' : 's'} with no slot yet) is under the ${floorGB} GB a new FFU worker needs, so it waits for them (w10337)`;
}

/** Whether a computer was ruled out by startedBuildsShortOf, that is for disk kept for builds already started (w10337). */
export const isStartedBuildsWhy = (why: string): boolean => /\bGB for the FFU builds already started there\b/.test(why);

/** w11318: reason used when a daemon that reports ffu build slots has just linked and has not sent its first slot report yet. */
export const FFU_SLOTS_UNKNOWN_WHY = 'its daemon has not reported its ffu build slots since it linked, so they count as held until the first report arrives (w11318)';

export function ffuSlotsFullOf(r: FfuSlotsReport | undefined, placed = 0, freeBytes?: number, warnGB?: number, unknownAsFull = false, floorGB?: number): string | undefined {
  if (!r) return unknownAsFull ? FFU_SLOTS_UNKNOWN_WHY : undefined;
  // w10073: if a live waiter is already blocked on w8726 disk admission, new FFU workers placed here would wait on disk too.
  if (diskWaiterAsking(r)) return `a worker there is already waiting on FFU disk admission (w8726), so a new FFU worker there would wait too (w10073)`;
  const take = ffuSlotsToTake(r, freeBytes);
  if (take > placed) return startedBuildsShortOf(r, placed, freeBytes, warnGB, floorGB !== undefined);
  if (!take) {
    if (slotsToMake(r.slots, r.max) > 0 && freeBytes !== undefined && freeBytes < FFU_NEW_SLOT_MIN_FREE_GB * 1024 ** 3) {
      return `all ${r.slots.length} of its ffu build slots are held (cannot make slot ${r.slots.length + 1} with ${(freeBytes / 1024 ** 3).toFixed(1)} GB free, under ${FFU_NEW_SLOT_MIN_FREE_GB} GB), so a new FFU worker there waits for one (w10073)`;
    }
    // w10899: a lower count left slots above it: they are nobody's, so what is held is said against the count.
    if (r.slots.some((s) => s.over)) return `${r.slots.filter((s) => s.holder).length} of its ffu build slots are held and its count is ${r.max}, so a new FFU worker there waits for one (w7548, w10899)`;
    return `all ${r.slots.length} of its ffu build slots are held (up to ${r.max}), so a new FFU worker there waits for one (w7548)`;
  }
  return `its ${take} ffu build slot${take === 1 ? '' : 's'} to take ${take === 1 ? 'goes' : 'go'} to the ${placed} FFU worker${placed === 1 ? '' : 's'} there that hold none yet (slot report of ${r.at.slice(11, 16)} UTC), so a new FFU worker there waits for one (w7548)`;
}

/** w7548/w10073: the ffu build slots a computer's report shows a new FFU worker can take now: free ones, and those it may still make (when free disk >= FFU_NEW_SLOT_MIN_FREE_GB). */
export const ffuSlotsToTake = (r: FfuSlotsReport, freeBytes?: number): number => {
  const canMake = freeBytes === undefined || freeBytes >= FFU_NEW_SLOT_MIN_FREE_GB * 1024 ** 3;
  const free = r.slots.filter((s) => s.free);
  // w10899: a slot held above a lowered count uses up one of the count, so fewer are made than the count has room for.
  const make = Math.min(slotsToMake(r.slots, r.max), slotsToHandOut(r.slots, r.max) - free.filter((s) => !s.holder).length);
  return free.length + (canMake ? Math.max(0, make) : 0);
};

/**
 * w10397: how long before a slot report a worker may have started and still count as about to take a slot. Measured on
 * lothdesktop, 2026-12-23 09:24 to 10:04Z: its new FFU workers first asked for one 2 to 26 minutes after they started.
 */
export const FFU_PLACED_GRACE_MS = 30 * 60_000;

/** w10397: how old a slot report may be and still stand in for one the daemon could not make (Machines, the stats message). */
export const FFU_REPORT_KEEP_MS = 30 * 60_000;

/** w10397: the report to keep when a daemon's stats bring none (its listing failed, or it just restarted): the last, unless too old. */
export const keptFfuReport = (now: FfuSlotsReport | undefined, last: FfuSlotsReport | undefined, at: number): FfuSlotsReport | undefined =>
  now ?? (last && at - Date.parse(last.at) < FFU_REPORT_KEEP_MS ? last : undefined);

/**
 * w7548: of the FFU `workers` placed on a computer (its sandbox workers on open FFU requests), how many will take one of the
 * slots its report `r` still shows (P2-2): those that hold no slot in it and started after it, or less than
 * FFU_PLACED_GRACE_MS before it (w10397: counting only those after it forgot each one at the next report, 2 minutes later,
 * so 17 workers were sent to lothdesktop's 4 slots in 20 minutes), and those asking for one in it.
 *
 * w10337: not one that gave its slot back since it started (`released`), nor one in line that stopped asking (ffuWaiterAsking).
 * The daemon asks for a slot for each ffu worker it starts, so one resumed only to read its CI and refused then stayed in line,
 * and counted here, for 30 minutes: on m3, 2026-12-24 06:47Z, 14 GB was kept for one that had finished at 06:27Z.
 */
export function ffuComing(r: FfuSlotsReport | undefined, workers: readonly { id: string; createdAt: string }[]): string[] {
  if (!r) return [];
  const from = Date.parse(r.at) - FFU_PLACED_GRACE_MS;
  const holders = new Set(r.slots.map((s) => s.holder).filter(Boolean));
  const gaveBack = new Set(r.released ?? []);
  const coming = new Set([
    ...workers.filter((w) => Date.parse(w.createdAt) > from && !gaveBack.has(w.id)).map((w) => w.id),
    ...(r.waiters ?? []).filter((w) => ffuWaiterAsking(r, w)).map((w) => w.session),
  ]);
  return [...coming].filter((id) => !holders.has(id));
}
/** How many ffuComing names. */
export const ffuPlacedSince = (r: FfuSlotsReport | undefined, workers: readonly { id: string; createdAt: string }[]): number => ffuComing(r, workers).length;

/**
 * w7548: whether a computer's report shows an ffu build slot a new FFU worker can take now, or room to make one, that the
 * `placed` FFU workers started there since that report have not taken yet; false when unknown. w10898: and false under the
 * disk floor a new FFU worker needs (cargoShortOf), as start_agent refuses it: m3's free slot woke the dispatcher for FFU work
 * that start_agent then refused for the disk.
 */
export const ffuSlotFreeOf = (r: FfuSlotsReport | undefined, placed = 0, freeBytes?: number, warnGB?: number, floorGB?: number): boolean =>
  !!r && !cargoShortOf(freeBytes, warnGB, floorGB) && !ffuSlotsFullOf(r, placed, freeBytes, warnGB, false, floorGB);

/**
 * w10898: how many of `legs` FFU legs waiting for a computer could start there now: no more than its ffu build slots to take,
 * none while its disk or its slots take no new FFU worker. One that cannot start waits for a build slot, not for an agent
 * place, so it holds none against other work. A computer that reports no slots: all of them.
 */
export const ffuLegsStartable = (c: { cargoShort?: string; ffuSlotsFull?: string; ffuSlotsFree?: number }, legs: number): number =>
  c.cargoShort || c.ffuSlotsFull ? 0 : Math.min(legs, c.ffuSlotsFree ?? legs);

/** w7581: a worker that has waited long for an ffu slot on `from`, and the computers that have one to take now (`to`). */
export interface FfuMoveOffer {
  session: string;
  from: string;
  since: string;
  branch?: string;
  to: string[];
  /** w11596: it is asleep in a line that is kept: no new slot is handed out there for now. */
  paused?: true;
}

/**
 * w7581: the waiters to offer a move: in line on a computer for FFU_MOVE_AFTER_MS or more, still asking (seen within
 * FFU_WAITER_GONE_MS), holding no slot on any computer, while another online computer with room shows a slot to take
 * (Computer.ffuSlotFree, which counts the FFU workers placed there since its report). Each computer's report is its daemon's
 * `ffu-slot list --json` (every 2 min). Every computer that reports slots runs ffu with the toolchain ffu-slot pins (Rust
 * 1.94.0), so any of them can build it. `to` goes most slots to take first. w11596: `paused`, the workers asleep in a line that
 * hands out nothing for now (SlotWait.paused), the first in line first: offered at once and before the rest, seen lately or not.
 */
export function ffuMoveOffers(places: readonly { id: string; online: boolean; room: boolean; ffuSlotFree?: boolean; report?: FfuSlotsReport; paused?: readonly { session: string; since: string }[] }[], now: number): FfuMoveOffer[] {
  const holders = new Set(places.flatMap((p) => p.report?.slots.map((s) => s.holder).filter((h): h is string => !!h) ?? []));
  const open = places.filter((p) => p.online && p.room && p.ffuSlotFree && p.report).sort((a, b) => ffuSlotsToTake(b.report!) - ffuSlotsToTake(a.report!));
  const out: FfuMoveOffer[] = [];
  for (const p of places) {
    const to = open.filter((x) => x.id !== p.id).map((x) => x.id);
    if (!to.length) continue;
    for (const w of p.paused ?? []) {
      if (holders.has(w.session) || out.some((o) => o.session === w.session)) continue;
      const line = p.report?.waiters?.find((x) => x.session === w.session);
      out.push({ session: w.session, from: p.id, since: line?.since ?? w.since, ...(line?.branch ? { branch: line.branch } : {}), to, paused: true });
    }
  }
  for (const p of places) {
    for (const w of p.report?.waiters ?? []) {
      if (holders.has(w.session) || out.some((o) => o.session === w.session)) continue;
      if (now - (Date.parse(w.since) || now) < FFU_MOVE_AFTER_MS || now - (Date.parse(w.seen) || 0) >= FFU_WAITER_GONE_MS) continue;
      const to = open.filter((x) => x.id !== p.id).map((x) => x.id);
      if (to.length) out.push({ session: w.session, from: p.id, since: w.since, ...(w.branch ? { branch: w.branch } : {}), to });
    }
  }
  return out;
}

/**
 * w7548: of `ids`, the computers with room that FFU work `w` fits, those it should go to: a computer whose ffu build slots
 * are all held (RoomFit.ffuSlotsFull) loses to one whose report shows a slot to take (RoomFit.ffuSlotFree). Soft: when none
 * of `ids` is known to have one, or none is known to be full, or `w` is not FFU work, every one stays (a computer with no
 * report is neither). `passed`: the full ones left out, each with why. `given`: that pass already made (roomShares), used instead.
 */
export function ffuSlotsPass(w: Partial<Pick<WorkItem, 'repo' | 'needs' | 'title' | 'brief'>>, ids: readonly string[], fit: Readonly<Record<string, RoomFit>> | undefined, given?: readonly { id: string; why: string }[]): { ids: string[]; passed: { id: string; why: string }[] } {
  if (!isFfuCargoWork(w)) return { ids: [...ids], passed: [] };
  // The pass the room shares made for it against the room older work leaves (RoomShare.ffuPassed): the Queued line, the WRONG
  // flag and decide_work queue read that one, so they name the computer its share names.
  if (given) return { ids: ids.filter((id) => !given.some((g) => g.id === id)), passed: given.filter((g) => ids.includes(g.id)) };
  const full = ids.filter((id) => fit?.[id]?.ffuSlotsFull);
  if (!full.length) return { ids: [...ids], passed: [] };
  const open = ids.filter((id) => fit?.[id]?.ffuSlotFree);
  const openNote = open.length ? `; ${open.join(', ')} ${open.length === 1 ? 'has' : 'have'} room and an ffu slot to take` : '';
  return { ids: ids.filter((id) => !fit?.[id]?.ffuSlotsFull), passed: full.map((id) => ({ id, why: `${id}: ${fit![id]!.ffuSlotsFull}${openNote}` })) };
}

/** Whether ffuSlotsFullOf's reason is the disk's, not that every build slot is held. */
export const isFfuDiskWhy = (why: string): boolean => /\bGB\b|disk admission/.test(why);

/**
 * w10898: what FFU work `w` lacks, in a few plain words, or '': " (it needs a free build slot on biscuit or m3, or disk space
 * on beast)". By computer, of `needs` when it names some; `held`: computers a person or a run holds, whose own line says why.
 */
export function ffuMissingText(w: Partial<Pick<WorkItem, 'repo' | 'needs' | 'title' | 'brief'>>, fit: Readonly<Record<string, RoomFit>> | undefined, needs?: readonly string[], held: readonly string[] = []): string {
  if (!fit || !isFfuCargoWork(w)) return '';
  const on = { 'a free build slot': [] as string[], 'disk space': [] as string[], memory: [] as string[] };
  for (const [id, f] of Object.entries(fit)) {
    if (f.noBuildWork || f.noNewHeavyWork || held.includes(id) || (needs?.length && !needs.includes(id.toLowerCase()))) continue;
    if (f.memShort) on.memory.push(id);
    else if (f.cargoShort || (f.ffuSlotsFull && isFfuDiskWhy(f.ffuSlotsFull))) on['disk space'].push(id);
    else if (f.ffuSlotsFull) on['a free build slot'].push(id);
  }
  const parts = Object.entries(on).flatMap(([what, ids]) => (ids.length ? [`${what} on ${ids.sort().join(' or ')}`] : []));
  return parts.length ? ` (it needs ${parts.join(', or ')})` : '';
}

/**
 * Why a computer cannot take a leg of a pair run of a pre-w5297 player (WorkPair.legacyData), or undefined. That player
 * writes the owner's own data folder, which is Medium on Windows (w5944, w5966), so on Windows a leg goes only where a
 * sandbox agent was MEASURED at Medium or above (WorkerFenceReport.agentIntegrity, machine/agentIntegrity.ts, w6003):
 * not by the fence setting, since w6002 went on lothdesktop/slot5 and its worker measured itself at Low. An unmeasured
 * level is refused. On a Mac the fence must be off; Linux has no pre-1.0 multiplayer build. `f` undefined: nothing
 * reported, refused.
 */
export function legacyUnfitWhy(pair: Pick<WorkPair, 'legacyData'>, id: string, f: RoomFit | undefined): string | undefined {
  const old = `this pair run's player predates w5297 (${pair.legacyData})`;
  if (!f) return `${id} has reported nothing placement reads (platform, worker fence), and ${old}: it goes only where a sandbox agent was measured at Medium integrity (w6003)`;
  if (f.platform === 'linux') return `${id} is on Linux, and ${old}: pre-1.0 has no Linux multiplayer build (w5965)`;
  if (f.platform === 'win32') {
    const lvl = f.agentIntegrity;
    if (lvl === 'medium' || lvl === 'high' || lvl === 'system') return undefined;
    const seen = lvl ? `its sandbox agents were measured at ${lvl[0].toUpperCase()}${lvl.slice(1)} integrity${lvl === 'low' ? ' (S-1-16-4096)' : ''}` : `its sandbox agents' integrity level has not been measured${f.agentIntegrityWhy ? ` (${f.agentIntegrityWhy})` : ' (its daemon predates w6003 or has not reported)'}`;
    return `${id}: ${seen}, and ${old}: it writes the owner's own data folder, which only a Medium agent can write (w5944, w6003)`;
  }
  if (!f.platform && !f.fence) return `${id} has not reported its platform or worker fence, and ${old}: it goes only where a sandbox agent was measured at Medium integrity (w6003)`;
  if (f.fence && f.fence !== 'off') return `${id}'s worker fence is ${f.fence === 'setting_up' ? 'setting up' : f.fence}, and ${old}: it writes the owner's own data folder, which a fenced worker cannot write (w5944, w5965); it goes on a computer whose fence is off`;
  return undefined;
}

/**
 * w8420: what makes `w` build or test work, which a computer with the noBuildWork setting (shared/workSettings.ts) never
 * gets; undefined for read-only agent work (an agent slot, not FFU, no player, no timing, no window), which still goes there.
 * `text`: the start's prompt, read with the request's words.
 */
export function buildWorkOf(w: (Pick<WorkItem, 'needs' | 'title' | 'brief' | 'notes'> & Partial<Pick<WorkItem, 'timedBrief' | 'timedMark' | 'timedLeg' | 'repo' | 'ffuBuildMark' | 'windowMark' | 'liveView' | 'build'>> & { pair?: unknown }) | undefined, text = ''): string | undefined {
  if (!w) return 'game-repo work (a game sandbox and its Unity editor)';
  if (needsOf(w) === 'game') return 'game-repo work (a game sandbox and its Unity editor)';
  if (w.ffuBuildMark?.build || readsAsFfuWork(w, text)) return FFU_WORK;
  return otherBuildWorkOf(w, text);
}

const FFU_WORK = 'FFU work (an ffu build slot, cargo builds and tests)';

/** buildWorkOf for agent work, FFU builds aside. */
function otherBuildWorkOf(w: NonNullable<Parameters<typeof buildWorkOf>[0]>, text: string): string | undefined {
  if (w.pair) return 'a pair run (game players on two computers)';
  if (w.timedLeg || needsTimed(w as Parameters<typeof needsTimed>[0], text)) return 'timed work (a benchmark, a perf A/B or a probe)';
  if (needsLive(w, text)) return 'Live view work (an editor with a window)';
  if (needsBuild(w, text)) return 'a player build';
  if (needsWindow(w, text)) return 'work that draws a window';
  return undefined;
}

/** The one refusal line for build or test work on a computer that takes none (w8420). */
export const noBuildWorkText = (id: string, why: string, what: string) => workBarText(id, { key: 'noBuildWork', why, what });

/**
 * w8539: FFU words that render on the GPU without a window (WINDOW_WORDS in shared/desktop.ts covers windows, screenshots and
 * recorded clips): an offscreen render or still, or taking, capturing or rendering stills or a still or clip. Narrow on
 * purpose (review of w8539): "takes a while still" or "take the clip planes out" is no render.
 */
const FFU_RENDER_WORDS: readonly RegExp[] = [
  /\boffscreen\s+(?:renders?|stills?|captures?|frames?)\b/i,
  /\b(?:take|takes|taking|capture|captures|capturing|render|renders|rendering)\s+(?:an?|the|some|two|three|\d+)\s+(?:stills?|clips?)\b(?![-\w]|\s+planes?)/i,
  /\b(?:take|takes|taking|capture|captures|capturing|render|renders|rendering)\s+stills\b/i,
];
/**
 * w8539: FFU timing words that measure the renderer: a frame-time or frame-rate (fps) A/B, comparison, probe, run or drop
 * ("frame-time A/B of the Dyson Bot", w8527, which TIMED_WORDS misses for its hyphen), GPU time, or a timed run or leg.
 * Narrow on purpose (review of w8539): a bare "A/B" (an sccache build A/B), "frame-rate independent", "perf fix", "bench" or
 * "profiling" is CPU work; a CPU benchmark of FFU code is noLoadTests' (BENCH_WORDS), not GPU work.
 */
const FFU_TIMED_WORDS = /\b(?:(?:frame[- ]?times?|frame[- ]?rates?|fps)\s+(?:a\/b|before\/after|comparisons?|probes?|runs?|legs?|drops?|regressions?|hitch(?:es)?)|(?:compare|compares|comparing|measure|measures|measuring)\s+(?:the\s+)?(?:p\d\d\s+|mean\s+)?frame[- ]?times?\s+(?:before|after|of)|gpu[- ]tim(?:e|es|ing)|timed\s+(?:runs?|legs?|a\/b)|timing\s+(?:runs?|legs?)|timed_place|offscreen\b[^.;:,!?\n]{0,30}\ba\/b)\b/i;

// w8539 second review: a clause that rules the timing word after it out ("don't run", "skip the", "leave any ... for later")
// or after it ("is not needed", "is a separate request (w8540)", "was done on BEAST already", "is split out as w8541").
const FFU_OUT_BEFORE = /(?:\b(?:no|without|never|nor|none|not|neither|skip|skips|skipping|leave|leaves|leaving|drop|avoid|avoids)\b|n['’]t\b|\bcannot\b)(?:\s+\S+){0,3}\s*$|\bnon-\s*$/i;
const FFU_OUT_AFTER = /^[^.;:!?\n]{0,50}?(?:\b(?:is|are|was|were)\s+(?:not\b|n't|already|done|a separate|separate|split|another|covered|out of scope)|\bnot\s+(?:needed|required|necessary|wanted)\b|n't\s+(?:needed|required)\b|\bfor later\b|\bsplit out\b|\bseparate request\b|\balready\b|\b(?:as|in) w\d+)/i;
const FFU_CLAUSE_START = /[.;:,!?\n()]|\bbut\b|\bthen\b/i;

/** A mention of `re` in `text` that its own clause does not rule out, before it or after it. */
function heldMention(text: string, re: RegExp): boolean {
  for (const m of text.matchAll(new RegExp(re.source, 'gi'))) {
    const at = m.index ?? 0;
    const before = text.slice(Math.max(0, at - 80), at).split(new RegExp(FFU_CLAUSE_START.source, 'gi')).pop() ?? '';
    const after = text.slice(at + m[0].length, at + m[0].length + 80);
    if (!FFU_OUT_BEFORE.test(before) && !FFU_OUT_AFTER.test(after)) return true;
  }
  return false;
}

/**
 * w8539: whether FFU (cargo-repo) work times its renderer, as needsTimed decides game work: decide_work's timed mark wins
 * (timed false clears it), then the newest words that speak to timing (a later "not timed work" note clears every mention
 * before it). Oldest first: title, brief, people's notes, then `text` (a start prompt or a message).
 */
function ffuTimesRenderer(w: NonNullable<Parameters<typeof buildWorkOf>[0]>, text: string): boolean {
  if (w.timedMark?.timed === false) return false;
  if (w.timedMark?.timed) return true;
  const notes = [...(w.notes ?? [])].sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));
  const parts = [w.title, w.brief, ...notes.map((n) => n.text), text].filter((t): t is string => !!t);
  for (const part of [...parts].reverse()) {
    if (TIMED_DENIAL.test(part)) return false;
    if (heldMention(part, FFU_TIMED_WORDS)) return true;
  }
  return false;
}
/**
 * w8539: FFU work: an ffu-repo request, or agent work with no repo whose words name ffu. The real w8527 ("frame-time A/B of the Dyson Bot
 * per-axis scale", brief "ffu PR #1893 ... Run an offscreen ... A/B") was filed with no repo and given an agent slot.
 */
function isFfuWork(w: NonNullable<Parameters<typeof buildWorkOf>[0]>, text: string): boolean {
  // w8539 second review: words count only when no repo was given; a portal request naming ffu is portal work
  return isCargoRepo(w.repo) || (!w.repo && [w.title, w.brief, ...(w.notes ?? []).map((n) => n.text), text].some((t) => !!t && /\bffu\b/i.test(t)));
}
function mentionsFfuRender(w: NonNullable<Parameters<typeof buildWorkOf>[0]>, text: string): boolean {
  return [w.title, w.brief, ...(w.notes ?? []).map((n) => n.text), text].some((t) => !!t && FFU_RENDER_WORDS.some((re) => heldMention(t, re)));
}

/**
 * w8509: what makes `w` GPU work, which a computer with the noGpuWork setting (LothLaptop by default: its integrated GPU)
 * never gets: game-repo work (a Unity editor), a pair run (game players), a timed run (built players), Live view, a player
 * build (Unity) or anything that draws a window or captures one. Undefined for CPU work: FFU cargo builds and tests, headless
 * agent work, reading.
 */
export function gpuWorkOf(w: Parameters<typeof buildWorkOf>[0], text = ''): string | undefined {
  if (!w || needsOf(w) === 'game') return 'game-repo work (a game sandbox and its Unity editor)';
  if (w.pair) return 'a pair run (game players on two computers)';
  if (w.timedLeg || needsTimed(w as Parameters<typeof needsTimed>[0], text)) return 'timed work (a benchmark, a perf A/B or a probe, on built players)';
  // w8539: needsTimed reads no agent work as timed (it runs no game player), but an FFU frame-time A/B renders FFU on the
  // GPU (w8527, "frame-time A/B of the Dyson Bot", was offered lothlaptop): its own narrow words, with needsTimed's denials
  if (isFfuWork(w, text) && ffuTimesRenderer(w, text)) return 'timed FFU work (a frame-time or frame-rate A/B, a GPU time or a timed run of the renderer)';
  if (isFfuWork(w, text) && mentionsFfuRender(w, text)) return 'FFU rendering (an offscreen still, a capture or a clip)';
  if (needsLive(w, text)) return 'Live view work (an editor with a window)';
  if (needsBuild(w, text)) return 'a player build';
  if (needsWindow(w, text)) return 'work that draws a window or captures one';
  return undefined;
}

/**
 * Words that name a load test (w8509): a stress, soak, saturation, burn-in or torture test, a load test (not a save or scene
 * load's test), CPU saturation, a full-core run, a busy loop or a CPU hog. The w8509 review found "benchmark", "load runs"
 * and a bare "load test" keeping ordinary game work (a save/load test, a BenchmarkRunner compile fix) off BEAST.
 */
const LOAD_WORDS: readonly RegExp[] = [
  /\b(stress|soak|saturation|burn-?in|torture) (test|tests|testing|run|runs)\b/gi,
  /\bload[- ](test|tests|testing)\b/gi,
  /\bcpu[- ]saturat\w*/gi,
  /\bfull[- ]core (load|run|runs|test)\b/gi,
  /\b(run|runs|running|start|starts|starting|launch|launches) (a |an |the )?(\w+ )?(busy[- ]loops?|cpu hogs?|hogs?)\b/gi,
];
/** w8509 second review: a benchmark of non-game work (cargo bench, criterion), which no timed mark catches. */
const BENCH_WORDS: readonly RegExp[] = [/\bcargo bench\b/gi, /\bcriterion\b/gi, /\b(run|runs|running) (the |a |an )?(\w+ )?bench(mark)?(s|es)?\b/gi];
/** A load test word that is a save, scene or asset load's test, not a load test. */
const NOT_LOAD_BEFORE = /\b(save|saves|saved|scene|asset|level|map|file|config|mod|world)s?\s*(\/|-|and)?\s*$/i;
/** A load test ruled out in its own clause: "avoid", "no", "never", "without", "not", "don't", or a short "no X, Y, or load-test" list. */
const RULED_OUT_BEFORE = /\b(avoid\w*|no|never|without|not|don['’]?t|do not|cannot|can['’]?t|mustn['’]?t|shouldn['’]?t|won['’]?t|instead of)\b([^.;:!?\n,]*$|(?:\s+[\w-]+){1,2}(?:,\s*[\w-]+(?:\s+[\w-]+)?){1,4},?\s+(?:or|nor)\s+$)/i;
/** Double negation between the ban word and the load-test word ("do not skip the load test", "not without a load test"): unclear, keep refusing. */
const DOUBLE_NEG = /\b(?:skip\w*|avoid\w*|omit\w*|forbid\w*|prohibit\w*|without|not)\b/i;
/** w11335: a load-test verb whose direct object is "nothing" ("change, restart, pause and load-test nothing"), with no exception ("nothing but ..."). */
const RULED_OUT_AFTER = /^\s+nothing(?:\s+(?:at all|here|there|on\s+[\w-]+))?(?=$|\s*[.;:!?\n,)\]])/i;

function namesLoadTest(t: string | undefined, words: readonly RegExp[] = LOAD_WORDS): boolean {
  const s = ownWords(t);
  if (!s) return false;
  for (const re of words) {
    for (const m of s.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      const before = s.slice(Math.max(0, start - 60), start);
      const after = s.slice(end, Math.min(s.length, end + 40));
      if (/^load/i.test(m[0]) && NOT_LOAD_BEFORE.test(before)) continue;
      if (RULED_OUT_AFTER.test(after)) continue;
      const neg = RULED_OUT_BEFORE.exec(before);
      if (neg) {
        if (DOUBLE_NEG.test(neg[2] ?? '')) return true;
        continue;
      }
      if (!affirmedMention(s.slice(Math.max(0, start - 80), end), new RegExp(re.source, 'i'))) continue;
      return true;
    }
  }
  return false;
}

/**
 * w8509: what makes `w` a load test, which a computer with the noLoadTests setting (LothLaptop and BEAST by default) never
 * gets: its title, brief, notes or the start's prompt name one (namesLoadTest). Undefined for ordinary builds and tests,
 * and for timed runs, which noGpuWork bars (a timed run times one game player).
 */
export function loadWorkOf(w: Parameters<typeof buildWorkOf>[0], text = ''): string | undefined {
  const words = [w?.title, w?.brief, ...(w?.notes ?? []).map((n) => n.text), text];
  if (words.some((t) => namesLoadTest(t))) return 'a load, stress, soak or CPU-saturation test';
  // a game-repo benchmark is timed work (noGpuWork); another repo's (cargo bench) pins the CPU like a load test
  if (w?.needs !== 'game' && words.some((t) => namesLoadTest(t, BENCH_WORDS))) return 'a benchmark run (cargo bench or the like)';
  return undefined;
}

type BarredWork = NonNullable<Parameters<typeof buildWorkOf>[0]> & Partial<Pick<WorkItem, 'id' | 'status' | 'loadTestYes' | 'heavyWorkYes' | 'diskCleanup'>>;

/** w11163: the owner's yes that lets request `w`'s load test onto computer `id`: recorded on this very request, for this computer, while it is open. */
export function loadTestYesOf(w: Partial<Pick<WorkItem, 'id' | 'status' | 'loadTestYes'>> | undefined, id: string | undefined): WorkItem['loadTestYes'] {
  return openYes(w, w?.loadTestYes, id);
}

/** w11267: the same for its heavy work under noNewHeavyWork. */
export const heavyWorkYesOf = (w: Partial<Pick<WorkItem, 'id' | 'status' | 'heavyWorkYes'>> | undefined, id: string | undefined): WorkItem['heavyWorkYes'] => openYes(w, w?.heavyWorkYes, id);

/** w11267: why computer `id` gives `w` no new build slot: its noNewHeavyWork is on, and no owner's yes lets this request past it. */
export const heavyBarredOn = (w: WorkItem, id: string): string | undefined => (heavyWorkYesOf(w, id) ? undefined : workSettingOf(id, 'noNewHeavyWork'));

/**
 * w11267: the same for a worker on the open requests `ws`: an owner's yes for any of them lets the worker take a slot there,
 * since a slot is the worker's and not a request's. The one rule of the portal's slot line, blocked_on and the daemon's bar.
 */
export const heavyBarredFor = (ws: readonly WorkItem[], id: string): string | undefined => (ws.some((w) => heavyWorkYesOf(w, id)) ? undefined : workSettingOf(id, 'noNewHeavyWork'));

/** w11596: with heavyBarredFor, why and until when the slot line of `id` keeps a worker on `ws` in its place; undefined: it is not barred, or it is released. */
export const heavyPausedFor = (ws: readonly WorkItem[], id: string, now: number): { why: string; ends: string } | undefined => (heavyBarredFor(ws, id) ? heavyPauseOf(id, now) : undefined);

/** w11267: `places` as work of `ws` may use them: a computer whose noNewHeavyWork an owner lifted for every heavy one of `ws` reads as without it. */
export const heavyLetIn = <P extends { id: string; noNewHeavyWork?: string }>(ws: readonly WorkItem[], places: readonly P[]): P[] =>
  places.map((p) => (p.noNewHeavyWork && ws.some((w) => heavyWorkYesOf(w, p.id)) && ws.every((w) => heavyWorkYesOf(w, p.id) || !heavyWorkOf(w, '', p.id)) ? { ...p, noNewHeavyWork: undefined } : p));

function openYes(w: Partial<Pick<WorkItem, 'id' | 'status'>> | undefined, yes: WorkItem['loadTestYes'], id: string | undefined): WorkItem['loadTestYes'] {
  if (!yes || !w || !id || !w.id || yes.request !== w.id || yes.machine.toLowerCase() !== id.trim().toLowerCase()) return undefined;
  return w.status === 'done' || w.status === 'cancelled' || w.status === 'merged' || w.status === 'rejected' ? undefined : yes;
}

/**
 * w11267: what makes `w` heavy work, which a computer with noNewHeavyWork on takes no more of, by the marks the other settings
 * read: build and test work (buildWorkOf: a game sandbox, an FFU checkout, a pair run, timed work, a player build, a window),
 * GPU work, a load test. A request with no mark is the game's (needsOf), so heavy; undefined for work that needs only an agent slot.
 * w11636: what was said outright beats the words. Agent work marked as building no FFU checkout (decide_work ffu_build false) is
 * no FFU build, whatever its repo; and a disk clean-up of computer `id` goes by its marks alone, since its words name what it
 * deletes. On 2026-12-27 biscuit, held because its disk was low, refused w100046, which was to empty two idle ffu slots there.
 * Neither gives its worker a build slot there (heavyBarredFor).
 */
export function heavyWorkOf(w: BarredWork | undefined, text = '', id?: string): string | undefined {
  if (!w || needsOf(w) === 'game') return buildWorkOf(w, text);
  if (cleansDiskOf(w, id)) return markedHeavyOf(w);
  const build = w.ffuBuildMark?.build === false ? otherBuildWorkOf(w, text) : buildWorkOf(w, text);
  return build ?? gpuWorkOf(w, text) ?? loadWorkOf(w, text);
}

/** Whether `w` is a disk clean-up of computer `id` (WorkItem.diskCleanup, w3328). */
const cleansDiskOf = (w: BarredWork, id: string | undefined): boolean => !!id && w.diskCleanup?.machine.toLowerCase() === id.trim().toLowerCase();

/** w11636: the heavy work agent work is marked as, with none of its words read. */
function markedHeavyOf(w: BarredWork): string | undefined {
  if (w.ffuBuildMark?.build) return FFU_WORK;
  if (w.pair) return 'a pair run (game players on two computers)';
  if (w.timedLeg || w.timedMark?.timed) return 'timed work (a benchmark, a perf A/B or a probe)';
  if (w.windowMark?.window) return 'work that draws a window';
  return undefined;
}

/** Who said the yes, when and in what words, for a log line or a read of the request. */
export const loadTestYesText = (y: NonNullable<WorkItem['loadTestYes']>) => `${y.by}'s own yes of ${y.saidAt.slice(0, 16).replace('T', ' ')} UTC ("${y.words}")`;

/**
 * w8509: the first setting of a computer's (`bars`) that bars `w`, or undefined when it may run there: noBuildWork bars
 * build and test work (buildWorkOf), noGpuWork GPU work (gpuWorkOf), noLoadTests load tests (loadWorkOf). `id`: the computer,
 * so an owner's recorded yes for this request there (w11163) lifts noLoadTests, and only that; without it no yes counts. noNewHeavyWork (w11267) bars heavy work (heavyWorkOf), and an owner's heavy-work yes lifts that one.
 */
export function barredWorkOf(bars: WorkBars | undefined, w: BarredWork | undefined, text = '', id?: string): WorkBar | undefined {
  if (!bars) return undefined;
  if (bars.noBuildWork) {
    const what = buildWorkOf(w, text);
    if (what) return { key: 'noBuildWork', why: bars.noBuildWork, what };
  }
  if (bars.noGpuWork) {
    const what = gpuWorkOf(w, text);
    if (what) return { key: 'noGpuWork', why: bars.noGpuWork, what };
  }
  if (bars.noLoadTests && !loadTestYesOf(w, id)) {
    const what = loadWorkOf(w, text);
    if (what) return { key: 'noLoadTests', why: bars.noLoadTests, what };
  }
  if (bars.noNewHeavyWork && !heavyWorkYesOf(w, id)) {
    const what = heavyWorkOf(w, text, id);
    if (what) return { key: 'noNewHeavyWork', why: bars.noNewHeavyWork, what };
  }
  return undefined;
}

/**
 * Why computer `id` cannot take `w` although it has room (w1944), or undefined when it can: timed work on a computer that
 * takes no timed runs (m5, w1861/w1872) or on another platform than the one its words name (w1628), and an MP scenario on a
 * Mac (needsMpPeers). w1944 (2026-10-23 22:13 UTC): list_work flagged w1941 and w1942, two urgent MP scenario fixes, "Queued
 * [WRONG: biscuit, m5 have room]" while the m5, a Mac that takes no timed runs, could never run them, and the capacity ping
 * listed them as fitting its room. Unknown facts fit: a computer whose platform nobody reported is not ruled out.
 */
export function unfitWhy(w: Pick<WorkItem, 'needs' | 'title' | 'brief' | 'notes'> & Partial<Pick<WorkItem, 'timedBrief' | 'timedLeg' | 'repo' | 'ffuBuildMark' | 'windowMark' | 'diskCleanup'>> & { pair?: WorkPair }, id: string, fit: Readonly<Record<string, RoomFit>> | undefined, named?: readonly string[]): string | undefined {
  // w2041: a retry of a pair run never goes back to a computer an earlier leg failed on.
  if (w.pair?.avoid?.includes(id)) return `${id} is where an earlier leg of this pair run failed (${w.pair.retryOf ?? 'its first run'}): a retry goes on other computers (w2041)`;
  const f = fit?.[id];
  // w6003: unknown facts fit, except for a pre-w5297 pair run, which goes only where Medium was measured.
  if (w.pair?.legacyData) {
    const why = legacyUnfitWhy(w.pair, id, f);
    if (why) return why;
  }
  if (!f) return undefined;
  // w8420, w8509: a computer's work settings (noBuildWork, noGpuWork, noLoadTests) bar the work they name.
  const bar = barredWorkOf(f, w, '', id);
  if (bar) return workBarText(id, bar);
  // w4621: every leg of a pair run runs a game player (or an FFU client), which a no-players computer (the m3) never runs.
  if (w.pair && f.noPlayers) return `${id} runs no game players (${f.noPlayers}), and every leg of a pair run runs one`;
  // w5965: a player from before w5297 (the 0.50 line) writes the owner's own data folder, which a fenced worker cannot
  // write (Windows: LocalLow, labelled Medium; SHGetKnownFolderPath ignores a child's USERPROFILE, so it cannot be moved).
  // w3396: an FFU worker's cargo target grows to many GB; a drive under the line takes none until the clean-up frees it.
  if (f.cargoShort && isFfuCargoWork(w)) return `${id}: ${f.cargoShort}`;
  // w2459: a pair run that needs Steam (lobbies, a Steam host or join) goes only where Steam is signed in.
  if (w.pair?.steam) {
    const lacks = steamLacks(id, f.steam);
    if (lacks) return `${lacks}, and its pair run needs Steam (${w.pair.steam})`;
  }
  // w2459 (w2460's rerun 2: m5's host leg, signed in to Steam, behind a locked screen): a pair run that clicks the game's
  // menus goes only where the desktop is unlocked; a locked Mac's menus take no clicks.
  if (pairDrivesMenus(w.pair)) {
    const lacks = desktopLacks(id, f.desktop);
    if (lacks) return `${lacks}, and its pair run clicks the game's menus (${w.pair!.steam ? 'its Steam lobby' : w.pair!.menus}), which take no clicks there`;
  }
  // w4868: work that draws a window (a capture, a screenshot, play mode, the FFU client's window) never goes where the
  // screen is locked: a window there draws no frames and a capture is black. Headless work still goes.
  if (needsWindow(w)) {
    const lacks = windowLacks(id, f.desktop);
    if (lacks) return `${lacks}: its work draws a window, which gets no frames there (w4868); it goes on a computer whose screen is unlocked`;
  }
  // w2358: a timed leg (w1969) is timed work whatever its title says, as start_agent's timed hold reads it.
  const timed = needsTimed(w) || (w.pair?.timed || w.timedLeg ? (w.timedLeg?.platform === 'win32' || w.timedLeg?.platform === 'darwin' ? w.timedLeg.platform : 'any') : false);
  if (timed && f.noTimedRuns) return `${id} takes no timed runs (${f.noTimedRuns})`;
  // w2415: an OS read from the words never rules out a computer the queue names (decide_work queue with needs): the list is
  // the dispatcher's own placement, the OS a guess. Only a timed leg's own platform (timed_place) still does.
  const pinned = !!named?.some((n) => n.toLowerCase() === id.toLowerCase()) && w.timedLeg?.platform !== timed;
  if ((timed === 'win32' || timed === 'darwin') && !pinned && f.platform && f.platform !== timed) return `${id} is not on ${timed === 'win32' ? 'Windows' : 'macOS'}, which its timed work names`;
  // w2282: a Mac fits a pair run, as its host only; pairRoom keeps the clients off Macs. w3697: unless every leg starts the
  // MP scenario's host and its client on its own computer (macRefusedScenario), as w3669's legs did. w11350: a 1-leg pair
  // run always runs both host and client on one computer, so it fits Windows and Linux only (never a Mac).
  const mp = f.platform === 'darwin' ? macRefusedScenario(w) : undefined;
  if (mp) return w.pair ? `${id} is a Mac, and each leg of this pair run starts ${mp}'s host and its client on its own computer: ${MAC_REFUSES_SCENARIO}` : `${id} is a Mac, which refuses the multiplayer client its MP scenario starts (w665)`;
  if (f.platform === 'darwin' && macRefusedOneLeg(w)) return `${id} is a Mac, and a 1-leg pair run runs both the host and the client on one computer: a Mac refuses a multiplayer client (the game repo's scripts/nightly/player_slots.py require_mac_client_ok, w665; w11350): run it on Windows or Linux (or split into 2 legs with a non-Mac client)`;
  return undefined;
}

/**
 * w5988: what the brief of a pair run whose player predates w5297 says about checking the level. Git Bash's `whoami` is
 * coreutils (no /groups), and Git Bash rewrites a bare `/groups` into a path (`V:/ffw/tools/git/groups`, measured on
 * lothdesktop 2026-11-26), so the check names Windows' own whoami.exe and turns that rewrite off.
 */
export const LEGACY_INTEGRITY_CHECK =
  "Its player predates w5297 and writes the owner's own data folder, which a Low-integrity worker cannot write (w5944, w5966): " +
  "on Windows, first check your level with `MSYS2_ARG_CONV_EXCL='*' \"$SYSTEMROOT/System32/whoami.exe\" /groups | grep \"Mandatory Level\"` " +
  "(Git Bash's own `whoami` is coreutils and has no /groups, and without MSYS2_ARG_CONV_EXCL Git Bash turns /groups into a path). " +
  '`Medium Mandatory Level` runs it; at `Low Mandatory Level` (S-1-16-4096) run nothing, and report that this computer was the wrong one (w5988).';

/** w5965: what pairText says of a pair run whose player predates w5297 (WorkPair.legacyData). */
export const PAIR_LEGACY = 'only on Windows computers whose sandbox agents were measured at Medium integrity (or a Mac whose fence is off), never Linux (its player predates w5297 and writes the owner\'s own data folder)';

/**
 * w5965: whether a pair run's words say its player predates w5297: a pre-1.0 build, the 0.50 line (0.50.x.y), or the words
 * themselves. A judgment from w5944's brief ("the 0.50 line at ac80d7b0", "pre-1.0"); request_pair legacy_data "none" says no.
 */
export const mentionsLegacyPlayer = (...texts: (string | undefined)[]): boolean => texts.some((t) => !!t && /\bpre-1\.0\b|\b0\.50\.\d|\b0\.50 line\b|predates w5297/i.test(t));

/** w5965: the mark a pair run gets when its words say its player predates w5297 (mentionsLegacyPlayer). */
export const LEGACY_READ = 'read from its words: pre-1.0 or the 0.50 line; request_pair legacy_data "none" says it does not';

/** The most computers one pair run takes at once (w1945; a judgment: the game's own pair scenarios use 2, the honest co-op 3). */
export const PAIR_MAX_LEGS = 4;

/**
 * Whether a pair run (w1945, WorkItem.pair) can start on the computers in `ids` (those with room that fit it, unfitWhy, in the
 * order placement prefers): `pick` names one computer per leg, leg 1 (the host) first; `short` says why not. Each leg needs its
 * own computer, at the same moment. Every pair takes at most one Mac, as the host (a Mac refuses a multiplayer client, w665;
 * w2282, lothsahn: "Not windows by default, any OS. Being particular about a machine or OS limits the fleet we can use."),
 * and a Mac with room hosts first, which leaves the other computers to work a Mac cannot take. A cross-OS pair also needs
 * its legs on at least two operating systems; a computer whose platform nobody reported counts toward the legs but not
 * toward a second operating system. Work that is no pair run fits on any one of them.
 */
export function pairRoom(w: { pair?: WorkPair; title?: string; brief?: string; notes?: WorkItem['notes'] }, ids: readonly string[], fit: Readonly<Record<string, RoomFit>> | undefined): { pick: string[]; short?: undefined } | { pick?: undefined; short: string } {
  const p = w.pair;
  if (!p) return ids.length ? { pick: [ids[0]] } : { short: 'no computer it fits has room' };
  // w2459: a pair that clicks the game's menus never takes a computer whose screen is locked (unfitWhy says why).
  if (pairDrivesMenus(p)) ids = ids.filter((id) => !desktopLacks(id, fit?.[id]?.desktop));
  // w2459: a pair that needs Steam takes one computer per Steam account (two legs on one account cannot both be in a lobby).
  if (p.steam) {
    const seen = new Set<number>();
    const twins: string[] = [];
    ids = ids.filter((id) => {
      const s = fit?.[id]?.steam;
      const a = steamSignedIn(s) ? s.accountId : undefined;
      if (a !== undefined && seen.has(a)) twins.push(id);
      if (a === undefined || seen.has(a)) return false;
      seen.add(a);
      return true;
    });
    if (ids.length < p.legs) {
      return { short: `a pair run of ${p.legs} legs that needs Steam needs ${p.legs} computers signed in to ${p.legs} different Steam accounts with room at once, and ${ids.length ? `only ${ids.map((id) => `${id} (${steamAccountText(fit![id]!.steam as SteamClient & { accountId: number })})`).join(', ')} ${ids.length > 1 ? 'have' : 'has'} room it fits` : 'no computer it fits has room'}${twins.length ? `; ${twins.join(', ')} ${twins.length > 1 ? 'are' : 'is'} signed in to an account another leg takes` : ''}` };
    }
  }
  // w4601: computers whose player cache holds the pair's commit for their OS come first (a stable sort, so placement's own
  // order rules among the rest): a leg there skips its 3 to 23 min build (w4596's timelines of 12 pair runs).
  // w4613: next come computers of the published player's OS (request_pair player): a leg there fetches it instead of building.
  // w4925: next the computers where its request's last pair run ran (WorkPair.warm): a sandbox there may still hold that run's
  // branch, whose Library builds the next commit faster.
  if (p.commit || p.player || p.warm?.legs.length) {
    const warmOn = new Set((p.warm?.legs ?? []).map(refMachine));
    const rank = (id: string) => (cachedPlayerOf(p.commit, fit?.[id]) ? 0 : p.player && fit?.[id]?.platform && CACHE_TARGET[fit[id]!.platform!] === p.player.os ? 1 : warmOn.has(id) ? 2 : 3);
    ids = [...ids].sort((a, b) => rank(a) - rank(b));
  }
  const os = (id: string) => fit?.[id]?.platform;
  const macs = ids.filter((id) => os(id) === 'darwin');
  const rest = ids.filter((id) => os(id) !== 'darwin');
  const have = ids.length ? `only ${ids.join(', ')} ${ids.length > 1 ? 'have' : 'has'} room it fits` : 'no computer it fits has room';
  const oneLegNoMac = p.legs === 1 && !MAC_CLIENT_OK_WORDS.test(macRuleWords({ title: w.title ?? '', brief: w.brief ?? '', notes: w.notes }));
  if (!p.crossOs) {
    const pick = (oneLegNoMac ? rest : [...macs.slice(0, 1), ...rest]).slice(0, p.legs);
    if (pick.length < p.legs) return { short: p.legs === 1 ? `a pair run of 1 leg needs 1 Windows or Linux computer with room (not a Mac: runs both host and client on one computer, w11350), and ${have}` : `a pair run of ${p.legs} legs needs ${p.legs} computers with room at once, at most one of them a Mac (the host), and ${have}` };
    return { pick };
  }
  // Cross-OS: a Mac host when one has room, else one computer of each operating system first.
  const byOs = new Map<string, string[]>();
  for (const id of rest) byOs.set(os(id) ?? '?', [...(byOs.get(os(id) ?? '?') ?? []), id]);
  const spread: string[] = [];
  for (let i = 0; spread.length < rest.length; i++) for (const list of byOs.values()) if (list[i]) spread.push(list[i]);
  const pick = [...macs.slice(0, 1), ...spread].slice(0, p.legs);
  const systems = new Set(pick.map(os).filter((x): x is string => !!x));
  if (pick.length < p.legs) return { short: `a cross-OS pair run of ${p.legs} legs needs ${p.legs} computers with room at once, at most one of them a Mac (the host), and ${have}` };
  if (systems.size < 2) return { short: `a cross-OS pair run (${p.crossOs}) needs its legs on two operating systems, and the computers with room it fits (${ids.join(', ')}) are all ${[...systems][0] ?? 'of unknown platform'}` };
  return { pick };
}

/** Where a pair run that needs Steam goes (w2459). */
export const PAIR_STEAM = 'only on computers signed in to Steam, a different Steam account on each leg, each screen unlocked';

/**
 * Why the whole fleet cannot hold a pair run that needs Steam (w2459), or undefined when it can: fewer computers than legs
 * (offline or busy ones counted: that much is capacity) are signed in to Steam with different accounts, at most one of them
 * a Mac (it only hosts, w665). The reason names each computer and what it lacks, so the request is Blocked on it, not Queued.
 */
export function steamPairShort(p: WorkPair, machines: readonly { id: string; platform?: string; steam?: SteamClient }[]): string | undefined {
  if (!p.steam) return undefined;
  const seen = new Map<number, string>();
  let macs = 0;
  const ok: string[] = [];
  const lacks: string[] = [];
  for (const m of [...machines].sort((a, b) => a.id.localeCompare(b.id))) {
    if (p.avoid?.includes(m.id)) {
      lacks.push(`${m.id} is where an earlier leg failed`);
      continue;
    }
    const why = steamLacks(m.id, m.steam);
    if (why || !steamSignedIn(m.steam)) {
      lacks.push(why ?? `${m.id}'s Steam client is not signed in`);
      continue;
    }
    if (seen.has(m.steam.accountId)) {
      lacks.push(`${m.id} is signed in to ${steamAccountText(m.steam)}, the account ${seen.get(m.steam.accountId)} takes`);
      continue;
    }
    if (m.platform === 'darwin' && (p.legs === 1 || macs >= 1)) {
      lacks.push(p.legs === 1 ? `${m.id} is a Mac (a 1-leg pair run runs host and client on one computer and a Mac refuses a multiplayer client, w665/w11350)` : `${m.id} is a second Mac (a Mac only hosts, w665)`);
      continue;
    }
    seen.set(m.steam.accountId, m.id);
    if (m.platform === 'darwin') macs++;
    ok.push(`${m.id} (${steamAccountText(m.steam)})`);
  }
  if (ok.length >= p.legs) return undefined;
  return `a pair run of ${p.legs} legs that needs Steam needs ${p.legs} computers signed in to different Steam accounts, and ${ok.length ? `only ${ok.join(', ')} ${ok.length > 1 ? 'are' : 'is'}` : 'none is'}: ${lacks.join('; ')}`;
}

/** The computers steamPairShort counts (w2459): every machine with a worker pool (server/machines.ts poolSettingsOf), online or not. */
export function steamFleetOf(machines: Iterable<{ id: string; platform?: string; steam?: SteamClient; sandboxRoot?: string; playOnly?: string }>): { id: string; platform?: string; steam?: SteamClient }[] {
  return [...machines].filter((m) => m.sandboxRoot && !m.playOnly?.trim()).map((m) => ({ id: m.id, ...(m.platform ? { platform: m.platform } : {}), ...(m.steam ? { steam: m.steam } : {}) }));
}

/** Why a Steam pair run's fleet is short now (steamPairShort over steamFleetOf), or undefined. */
export const steamShortIn = (machines: Iterable<Parameters<typeof steamFleetOf>[0] extends Iterable<infer M> ? M : never>) => (p: WorkPair) => steamPairShort(p, steamFleetOf(machines));

/** Where a multi-leg pair run that needs no cross-OS pair goes (w2282): any computers, a Mac only as the host. */
export const PAIR_ANY_OS = 'on any computers, any OS (a Mac only as the host, leg 1)';
/** Where a 1-leg pair run goes (w11350): Windows or Linux only, since its one computer runs both host and client (a Mac refuses a multiplayer client, w665). */
export const PAIR_ONE_LEG_OS = 'on Windows or Linux only (not a Mac: runs both host and client on one computer)';
/**
 * The computers a not-yet-started pair run avoids only because a w2304 re-queue put them there before w4468: a leg's computer
 * where a person played (w1894), that was paused (w2443) or offline. Each keeps its computer out only while it lasts (the play
 * hold, placement.hold, offline), so the avoid is dropped (server/store.ts, at load). Read from its log's re-queue lines
 * ("re-queued as a pair run (w2304, ...; its N legs start fresh together, not on X or Y): why"): such a computer ran a leg,
 * so no filing's avoid named it then. w4460 and w4207 kept lothdesktop out for hours after lothsahn's game there ended.
 */
export function transientPairAvoids(w: Pick<WorkItem, 'log'> & { pair?: WorkPair }): string[] {
  const avoid = w.pair?.avoid ?? [];
  if (!w.pair || w.pair.started || !avoid.length) return [];
  const named = new Set<string>();
  for (const line of w.log ?? []) {
    const m = /re-queued as a pair run \(w2304, [^;]*; its \d+ legs start fresh together, not on ([^)]*)\)/.exec(line);
    for (const id of m?.[1].split(' or ') ?? []) named.add(id.trim().toLowerCase());
  }
  return avoid.filter((id) => named.has(id.toLowerCase()));
}

/** What pairText said of one before w2282, still in the constraints and brief of pair runs filed then (repairText). */
const PAIR_NOT_MACS = 'on computers that are not Macs';

/**
 * A pair run filed before w2282 says its legs go "on computers that are not Macs" in its constraints and brief, which the
 * dispatcher reads: say the rule placement now follows instead (its pair mark never held the old rule, so placement needs no
 * change). Whether it changed anything.
 */
export function repairText(w: Pick<WorkItem, 'constraints' | 'brief'> & { pair?: WorkPair }): boolean {
  if (!w.pair || w.pair.crossOs) return false;
  const fix = (s: string | undefined) => s?.split(PAIR_NOT_MACS).join(w.pair?.legs === 1 ? PAIR_ONE_LEG_OS : PAIR_ANY_OS);
  const c = fix(w.constraints), b = fix(w.brief) ?? w.brief;
  if (c === w.constraints && b === w.brief) return false;
  if (c !== undefined) w.constraints = c;
  w.brief = b;
  return true;
}

/** "a pair run of 2 legs (1 leg: one computer runs host and client side by side), cross-OS: <why>, timed" (w1945): what a pair needs, as lines about it say it. */
/**
 * Why a pair run needs two or more computers at once (w4618), or undefined when one computer runs it: then its legs default
 * to 1 (request_pair) and a Queued run of more legs whose count was never asked for is cut to 1 (Orchestrators.cutDefaultPairs).
 * The reasons: cross_os, steam, timed, split, or words that name a pair lab or the relay (SPLIT_PEER_WORDS: lab.pair-...,
 * pair_relay), read without FF Factory's own w3697 sentence (macRuleWords). ffnightly.py's default lab (lab.win.json,
 * lab.linux.json) runs an MP scenario's host and client on the one computer it runs on, so a second leg only repeats the first:
 * w4595 (the pair run for w4571, two legs of ffnightly MP scenarios on the default lab) had not started 2 h 14 min after it was
 * filed, while w4609, one leg of the same commit, was done in 51 min (r287, w4596).
 */
export function pairComputersReason(w: Pick<WorkItem, 'title' | 'brief'> & { notes?: WorkItem['notes']; pair?: Pick<WorkPair, 'crossOs' | 'steam' | 'timed' | 'split'> }): string | undefined {
  const p = w.pair;
  if (p?.crossOs) return `cross_os (${p.crossOs})`;
  if (p?.steam) return `steam (${p.steam})`;
  if (p?.timed) return 'timed';
  if (p?.split) return `split (${p.split})`;
  const named = SPLIT_PEER_WORDS.exec(macRuleWords({ title: w.title, brief: w.brief, notes: w.notes }))?.[0];
  return named ? `its words name ${named}` : undefined;
}

/**
 * w4925: what a repeat pair run says of the sandboxes its request's last pair run used (WorkPair.warm): start there when
 * free, since one still on that run's branch builds the next commit's player faster. A preference only.
 */
export const warmText = (warm: NonNullable<WorkPair['warm']>): string =>
  `Its request's last pair run, ${warm.from}, ran in ${warm.legs.join(' and ')}: start ${warm.legs.length > 1 ? 'these legs there' : 'its leg there'} when ${warm.legs.length > 1 ? 'they are' : 'it is'} FREE (w4925: a sandbox still on that run's branch has a warm Library, and its next player build took 490 s median against about 800 s elsewhere, measured on lothdesktop), and never wait for ${warm.legs.length > 1 ? 'them' : 'it'}.`;

/** The computer of a sandbox ref ("machine/slotN"). */
const refMachine = (ref: string): string => ref.split('/')[0];

export const pairText = (p: WorkPair): string => `a pair run of ${p.legs} ${p.legs === 1 ? 'leg' : 'legs'}${p.crossOs ? `, cross-OS (${p.crossOs})` : `, ${p.legs === 1 ? PAIR_ONE_LEG_OS : PAIR_ANY_OS}`}${p.steam ? `, ${PAIR_STEAM} (${p.steam})` : ''}${p.menus && !p.steam ? `, only on computers whose screen is unlocked (it clicks the game's menus: ${p.menus})` : ''}${p.timed ? ', timed (exclusive tickets: not on a computer that takes no timed runs)' : ''}${p.split ? `, its peers spread (a Mac may host: ${p.split})` : ''}${p.legacyData ? `, ${PAIR_LEGACY} (${p.legacyData})` : ''}${p.avoid?.length ? `, not on ${p.avoid.join(' or ')}` : ''}`;

/**
 * w6931: a requester's note that says outright the work needs a game sandbox ("needs game", "re-mark it needs game",
 * "it needs a game sandbox", "needs the game sandbox lothlaptop/slot1"). Only this direction is read from words: game is
 * the stricter need, so a misread note costs a game sandbox, never an editor a worker cannot open. A plain "not" or "no"
 * just before it ("does not need a game sandbox") reads as nothing.
 */
const NOTE_NEEDS_GAME = /\b(?:needs?|requires?)\s+(?:a\s+|the\s+)?game(?:\s+sandbox)?\b/i;
const NOTE_NOT_GAME = /\b(?:not|no|never|doesn't|does\s+not|don't|do\s+not)\s+(?:\w+\s+)?(?:needs?|requires?)\s+(?:a\s+|the\s+)?game\b/i;
export const noteAsksGame = (text: string | undefined): boolean => !!text && NOTE_NEEDS_GAME.test(text) && !NOTE_NOT_GAME.test(text);
