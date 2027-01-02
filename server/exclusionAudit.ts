// w6687: every machine exclusion or pin a request carries must cite a reason the server can check, and one tied to a hold
// goes when the hold does. lothsahn: "Yes, file it: machine exclusions must cite a live hold and expire with it". For over a
// day every built-player job was kept off BEAST by a line "No game player on BEAST (crash hold)" that the dispatcher copied
// from brief to brief and workers copied into request_pair (avoid: ["beast"]), while the one real crash hold
// (server/crashHolds.ts, 2026-11-26 18:39Z, after a planned reboot for w6168) was gone 16 minutes after it was set (w6685).
//
// This file only judges. Stage 1 (warn-only, lothsahn's lockout rule) logged what enforcing would drop and dropped nothing.
// Stage 2 (w6754) acts on it through config placement.exclusions (Orchestrators.auditExclusions): warn (the default) logs,
// enforce drops the avoid or needs entry and re-queues the request, off does nothing. A pin is only ever logged.
//
// The reasons it accepts, each read from live state, never from a brief's words:
//   - crash-hold: a live crash hold on that machine, of this request or of the request its pair run is for (a crash hold
//     stops only its own request's game players there, w3740; the w6697 review, 5);
//   - machine-hold: the machine is paused, drained, held by a build or a person's game, or offline now;
//   - config: a config placement rule names it (placement.avoid or placement.hold, by key, as config holds it);
//   - failed-leg: a leg of the pair run this one retries failed there, as the server saw it (WorkPair.failedOn, w2041);
//   - subject: the work is about that machine (a pin its title or brief names, or one its worker set with timed_place);
//   - capability: a fact about the machine the server can check against the work (a Mac for a run with a client, a machine
//     that takes no players or no timed runs, a pre-w5297 player on a Windows sandbox not measured at Medium integrity);
//   - person: a person's own words name it (a pin set with pin_words, the request's constraints or a person's note).
import { liveCrashHolds } from './crashHolds.ts';
import { classRank, holdReason, placeId, type Computer, type ExclusionMode, type PlacementPrefs } from './placement.ts';
import { atLeast, type WorkItem } from '../shared/types.ts';
import { effectivePriority } from '../shared/effectivePriority.ts';
import { barredWorkOf, gpuWorkOf, isFfuCargoWork, loadWorkOf } from '../shared/capacity.ts';
import { workBarText } from '../shared/workSettings.ts';
import { exclusionText, namesMachine, textExclusions } from './machineWords.ts';

export type ExclusionReasonKind = 'crash-hold' | 'machine-hold' | 'config' | 'capability' | 'person' | 'failed-leg' | 'subject';

/** Where the exclusion lives on the request: request_pair's avoid, a machine pin, or decide_work queue's needs. */
export type ExclusionSource = 'pair.avoid' | 'machinePin' | 'queuedFor.needs';

/** One live crash hold, as the audit cites it: "w6168's crash hold on beast (18:39Z)". */
export interface LiveCrashHold {
  machine: string;
  request: string;
  at: string;
}

/** What the audit reads, all of it live (Agents wires it: Orchestrators deps exclusionFacts). */
export interface ExclusionFacts {
  /** Every live crash hold, from every open request (crashHolds.ts liveCrashHolds). */
  crashHolds: LiveCrashHold[];
  /** The placement settings in force (Agents.placement(): config plus pauses, drains, builds and play holds). */
  prefs: PlacementPrefs;
  /**
   * Config placement alone (w6754, the w6697 review, 4): a hold in `prefs` that config does not hold is a build's, a
   * person's game's, a drain's or a pause's, so it is a machine hold, not a config rule.
   */
  config?: PlacementPrefs;
  /** The computers as placement sees them (Agents.places()). */
  computers: Computer[];
}

export interface ExclusionVerdict {
  source: ExclusionSource;
  machine: string;
  /** True when a checkable reason holds now. */
  keep: boolean;
  kind?: ExclusionReasonKind;
  /** The reason that holds ("w6168's crash hold on beast (18:39Z)"), or why none does. */
  reason: string;
}

/** The live crash holds of every open request (the only list a crash-hold reason may cite). */
export function liveCrashHoldList(work: Iterable<Pick<WorkItem, 'id' | 'status' | 'crashHolds'>>): LiveCrashHold[] {
  const out: LiveCrashHold[] = [];
  for (const w of work) {
    if (w.status === 'done' || w.status === 'rejected' || w.status === 'cancelled') continue;
    for (const h of liveCrashHolds(w)) out.push({ machine: placeId(h.machine), request: w.id, at: h.at });
  }
  return out;
}

const hhmm = (iso: string) => `${iso.slice(11, 16)}Z`;

type Subject = Pick<WorkItem, 'id' | 'constraints' | 'notes' | 'needs' | 'pair'> & Partial<Pick<WorkItem, 'title' | 'brief' | 'timedLeg' | 'timedMark' | 'machinePin' | 'createdAt' | 'awayMove' | 'priority' | 'raised' | 'queuedFor'>>;

/** The pin's own why when a worker set it naming the machine (timed_place machine, same_machine, what or brief: agents.ts timedPinFor). */
const WORKER_PIN = /^its (?:worker named \S+ \(timed_place machine\)|same_machine: |what: |brief: )/;

/**
 * w6754 (a): why a pin to `machine` holds because the work is about that machine, or undefined. w5581 checks BEAST's
 * firewall rule, w6342 reads LothLaptop's event logs, w4851 needs LothLaptop's 240 Hz screen: the dispatcher pinned each
 * and said so in words the audit cannot trust, but the request's own title or brief names the machine. A pin a worker set
 * with timed_place (b) names it too.
 */
function pinSubject(w: Pick<WorkItem, 'id' | 'title' | 'brief'>, machine: string, why: string, known: readonly string[]): string | undefined {
  if (WORKER_PIN.test(why)) return `its worker set the pin (${why.slice(0, 120)})`;
  if (namesMachine(w.title, machine, known)) return `${w.id}'s title names ${machine} as what the work is about`;
  if (namesMachine(w.brief, machine, known)) return `${w.id}'s brief names ${machine} as what the work is about`;
  return undefined;
}

/** The person's words on the request that keep `machine` out (its constraints, or a person's note no later note lifts), or undefined. */
function personWords(w: Subject, machine: string, known: readonly string[], parent?: Subject): string | undefined {
  const e = textExclusions(w, parent, known, { briefs: false, crashHoldLines: true })[machine];
  if (!e) return undefined;
  return e.source === 'note' ? `${e.by}'s note on ${e.request} names ${machine}` : `${e.request}'s constraints name ${machine}`;
}

/**
 * The checkable reason that keeps `machine` out of work `w` now, or undefined. Shared by every source: a hold of any kind, a
 * config rule, then the capability facts that apply to the work (a pair run's, or game work's).
 */
export function exclusionReason(machine: string, w: Subject, facts: ExclusionFacts, parent?: Subject): { kind: ExclusionReasonKind; reason: string } | undefined {
  const id = placeId(machine);
  // w9287: a live machine pin (dispatcher or timed_place) excludes every other computer.
  const pinIds = (w.machinePin?.ids ?? []).map(placeId);
  if (pinIds.length && !pinIds.includes(id)) {
    return { kind: 'subject', reason: `${w.id} is pinned to ${pinIds.join(' or ')} (${w.machinePin!.why})` };
  }
  // w6754 (the w6697 review, 5): only this request's own hold, or that of the request its pair run is for.
  const crash = facts.crashHolds.find((h) => h.machine === id && (h.request === w.id || (!!w.pair?.for && h.request === w.pair.for)));
  if (crash) return { kind: 'crash-hold', reason: `${crash.request}'s crash hold on ${id} (${hhmm(crash.at)})` };
  const held = holdReason(id, facts.prefs);
  if (held) {
    const cfg = !/ is (?:paused|drained)\b/.test(held) && Object.keys(facts.config?.hold ?? {}).some((k) => placeId(k) === id);
    return cfg ? { kind: 'config', reason: `config placement.hold.${id}: ${held}` } : { kind: 'machine-hold', reason: held };
  }
  const avoid = facts.prefs.avoid?.[id];
  if (avoid !== undefined) return { kind: 'config', reason: `config placement.avoid.${id} (${avoid})` };
  const c = facts.computers.find((x) => placeId(x.id) === id);
  if (!c) return { kind: 'capability', reason: `${id} is no computer this portal has` };
  if (!c.online) return { kind: 'machine-hold', reason: `${id} is offline${c.offlineSince ? ` since ${hhmm(c.offlineSince)}` : ''}` };
  // w8420, w8509: a computer's work settings (noBuildWork, noGpuWork, noLoadTests) keep the work they name off it.
  const bar = barredWorkOf(c, { title: '', brief: '', ...w } as Parameters<typeof barredWorkOf>[1], '', id);
  if (bar) return { kind: 'capability', reason: workBarText(id, bar) };
  // w9287: a timed leg or timed work never goes on a computer that takes no timed runs (m5, w1861) or no load tests (BEAST, w8509).
  const isTimed = Boolean(w.timedLeg || w.pair?.timed || w.timedMark?.timed);
  if (isTimed && c.noTimedRuns) return { kind: 'capability', reason: `${id} takes no timed runs (${c.noTimedRuns})` };
  if (isTimed && c.noLoadTests) return { kind: 'capability', reason: `${id} takes no load tests (${c.noLoadTests})` };
  // A retry filed before w6754 has no failedOn: the cite the server itself wrote then stands for it (w6758, the w6756 review, 3).
  const legacy = w.pair?.retryOf && !w.pair.failedOn && w.pair.avoidWhy?.[id] === `an earlier leg of ${w.pair.retryOf} failed there (w2041)`;
  if (legacy) return { kind: 'failed-leg', reason: `a leg of ${w.pair!.retryOf} failed on ${id} (w2041, as the server cited it)` };
  if (w.pair?.failedOn?.map(placeId).includes(id)) return { kind: 'failed-leg', reason: `a leg of ${w.pair.retryOf ?? 'the run it retries'} failed on ${id} (w2041)` };
  if (w.pair) {
    // w3697: a Mac never runs a multiplayer client; only a split run's host leg may go on one (w4468).
    if (c.platform === 'darwin' && !w.pair.split) return { kind: 'capability', reason: `${id} is a Mac, and a Mac runs no multiplayer client (w3697)` };
    if (c.noPlayers) return { kind: 'capability', reason: `${id} takes no game players (${c.noPlayers})` };
    if (w.pair.timed && c.noTimedRuns) return { kind: 'capability', reason: `${id} takes no timed runs (${c.noTimedRuns})` };
    if (w.pair.legacyData && c.platform !== 'darwin' && (c.platform !== 'win32' || c.agentIntegrity !== 'medium'))
      return { kind: 'capability', reason: `${id} has no sandbox agent measured at Medium integrity for a pre-w5297 player (w5965)` };
  }
  if (w.needs === 'game' && c.maxEditors === 0) return { kind: 'capability', reason: `${id} runs no editor` };
  const known = facts.computers.map((x) => x.id);
  const words = personWords(w, id, known, parent);
  if (words) return { kind: 'person', reason: words };
  // w9287: explicit machine exclusions in a timed leg's brief (or its parent's brief), ignoring stale crash-hold lines.
  if (w.timedLeg) {
    const e = textExclusions(w, parent, known)[id];
    if (e) return { kind: 'person', reason: `${e.request}'s ${exclusionText(id, e)}` };
    if (w.timedLeg.platform && c.platform && c.platform !== w.timedLeg.platform)
      return { kind: 'capability', reason: `${id} is on ${c.platform}, and ${w.id} needs ${w.timedLeg.platform}` };
    // w11876, w11882: the timing order itself (w2055) keeps a timed leg off bigger computers until it is widened (high/urgent
    // fallback or every smaller class offline). A leg originally filed with big computers as fallback (e.g. while lothlaptop
    // was offline) still has them in `timedLeg.small` after w2055 narrows `queuedFor.needs` back to the smaller class and clears
    // `widened` — so respect the narrowing regardless of whether `id` was in `small`.
    if (w.timedLeg.small.length && !w.awayMove) {
      const rank = classRank(c);
      const queued = (w.queuedFor?.needs ?? []).map(placeId);
      const on = queued.length ? queued.join(' or ') : w.timedLeg.small.join(' or ');
      if (!w.timedLeg.widened && rank >= 2)
        return { kind: 'subject', reason: `${w.id} is a timed leg queued for ${on} and not widened to big computers (w2055)` };
      const prio = effectivePriority(w) ?? 'normal';
      if (!atLeast(prio, 'high') && queued.length) {
        const upNeeds = queued.map((n) => facts.computers.find((x) => placeId(x.id) === n)).filter((x): x is Computer => !!x && x.online);
        if (upNeeds.length) {
          const maxNeedRank = Math.max(...upNeeds.map(classRank));
          // Normal/low priority waits on the smallest online class (baseClass, w2055): exclude strictly larger classes.
          // When widened is set on a normal/low leg, w2055 only sets it if baseClass itself is big (maxNeedRank >= 2).
          if (rank > maxNeedRank && (!w.timedLeg.widened || maxNeedRank >= 2))
            return { kind: 'subject', reason: `${w.id} is a ${prio}-priority timed leg narrowed by w2055 to ${on} (smaller class than ${id})` };
        }
      }
    }
  }
  return undefined;
}

const NONE = 'nothing live names it (no crash hold, machine hold or pause, config placement rule, capability or person\'s words)';

/**
 * Every machine exclusion and pin `w` carries, each with the reason that keeps it now or why none does (w6687). Only marks that
 * still steer placement are judged: a pair run's avoid before its legs start, a pin, and the needs of a Queued request.
 */
export function auditExclusions(w: WorkItem, facts: ExclusionFacts, parent?: WorkItem): ExclusionVerdict[] {
  const out: ExclusionVerdict[] = [];
  if (w.pair && !w.pair.started) {
    for (const m of w.pair.avoid ?? []) {
      const r = exclusionReason(m, w, facts, parent);
      const cited = w.pair.avoidWhy?.[placeId(m)];
      out.push(r ? { source: 'pair.avoid', machine: placeId(m), keep: true, ...r } : { source: 'pair.avoid', machine: placeId(m), keep: false, reason: `${NONE}${cited ? ` (it cited: "${cited}")` : ''}` });
    }
  }
  const pinIds = (w.machinePin?.ids ?? []).map(placeId);
  if (w.machinePin && pinIds.length) {
    // A pin's own why says who set it: a person's words (pin_words, w2544) stand; so does a pin whose work is about that
    // machine (w6754 a, b). The dispatcher's other pins are logged, never dropped (only avoid and needs are enforced).
    const why = w.machinePin.why;
    const person = /^a person's words\b/.test(why) || /^its constraints\b/.test(why);
    for (const m of pinIds) {
      const subject = person ? undefined : pinSubject(w, m, why, facts.computers.map((c) => c.id));
      // w9287: if every other computer has a live exclusion reason (e.g. noLoadTests, noTimedRuns), the pin has a live basis.
      const others = facts.computers.filter((c) => !pinIds.includes(placeId(c.id)));
      const unpinned = { ...w, machinePin: undefined };
      const allOthersExcluded = !person && !subject && others.length > 0 && others.every((c) => !!exclusionReason(c.id, unpinned, facts, parent));
      out.push(
        person
          ? { source: 'machinePin', machine: m, keep: true, kind: 'person', reason: why }
          : subject
            ? { source: 'machinePin', machine: m, keep: true, kind: 'subject', reason: subject }
            : allOthersExcluded
              ? { source: 'machinePin', machine: m, keep: true, kind: 'capability', reason: `every other computer is excluded for a live reason (${why.slice(0, 120)})` }
              : { source: 'machinePin', machine: m, keep: false, reason: `a pin with no person's words (${why.slice(0, 160)})` },
      );
    }
  }
  const needs = w.status === 'queued' ? w.queuedFor?.needs : undefined;
  // w6754 (c): needs that only repeat the pin are judged as the pin, once, not once per computer they leave out.
  const echoesPin = !!needs?.length && pinIds.length > 0 && needs.every((n) => pinIds.includes(placeId(n)));
  if (needs?.length && !(w.pair && !w.pair.started) && !echoesPin) out.push(...needsUnreasoned(w, needs, facts, parent, true));
  return out;
}

/**
 * decide_work queue's needs ("only on X/Y", w6754): every computer the list leaves out, judged. With `all`, those that keep a
 * reason too; without, only those that do not (what decide_work queue refuses under enforce). An offline computer is kept
 * (a machine hold), so one that drops off and comes back is not a new verdict (w6754 e).
 */
export function needsUnreasoned(w: Subject, needs: readonly string[], facts: ExclusionFacts, parent?: Subject, all = false): ExclusionVerdict[] {
  const named = new Set(needs.map(placeId));
  const subject = w.queuedFor?.needs === needs ? w : { ...w, queuedFor: { at: w.queuedFor?.at ?? '', needs: [...needs] } };
  const out: ExclusionVerdict[] = [];
  for (const c of facts.computers) {
    const id = placeId(c.id);
    if (named.has(id)) continue;
    const r = exclusionReason(id, subject, facts, parent);
    if (r && all) out.push({ source: 'queuedFor.needs', machine: id, keep: true, ...r });
    else if (!r) out.push({ source: 'queuedFor.needs', machine: id, keep: false, reason: `left out of its needs (${[...named].join(', ')}): ${NONE}` });
  }
  return out;
}

/**
 * w11648: whether FFU work queued for other computers may go to `id`, whose ffu slots stand empty (Computer.emptyFfuSlot). The
 * `needs` of a queue entry are the computers the dispatcher said can take it, not the only ones that can: on 2026-12-28 m3's
 * slot stood empty for 45 to 83 minutes, four times, while such work waited for LothDesktop or started elsewhere. They bind
 * where anything says so: `needs_only`, a pin, words that name one of them, rule `id` out or speak of another system, a worker
 * that began it there (w2049) or a move to one of them, a leg, timing, GPU or load work, or a live reason that keeps it off `id`
 * (exclusionReason; but placement.avoid, which an empty slot passes as in emptySlotFirst).
 */
export function needsLetEmptySlot(w: WorkItem, id: string, needs: readonly string[], facts: ExclusionFacts): boolean {
  if (w.needs !== 'agent' || w.pair || w.legs?.length || w.timedLeg || w.timedMark?.timed || w.sessionIds?.length || w.resumeOn || w.machinePin) return false;
  const queue = [w.queuedFor, w.openPrHeld, w.groupHeld];
  const at = placeId(id);
  if (queue.some((q) => q?.only) || (w.handedBack?.to && placeId(w.handedBack.to) !== at)) return false;
  if (!isFfuCargoWork(w) || gpuWorkOf(w) || loadWorkOf(w)) return false;
  const known = facts.computers.map((c) => c.id);
  const words = [w.title, w.brief, w.constraints, ...(w.notes ?? []).map((n) => n.text)];
  if (needs.some((n) => words.some((t) => namesMachine(t, n, known)))) return false;
  if (textExclusions({ ...w, brief: `${w.title}\n${w.brief}` }, undefined, known)[at]) return false;
  const platform = facts.computers.find((c) => placeId(c.id) === at)?.platform;
  if (words.some((t, i) => otherSystem(t, platform, i === 0) || idRuledOut(t, at)) || queue.some((q) => noteTies(q?.why ?? '', needs, at, platform, known))) return false;
  const { [at]: _avoided, ...avoid } = facts.prefs.avoid ?? {};
  return !exclusionReason(id, w, { ...facts, prefs: { ...facts.prefs, avoid } });
}

/** What names a system, and words that belong to one alone. `windows` in small letters is also what a game's panels are called. */
const SYSTEMS: Record<string, { name: string; own?: RegExp }> = {
  win32: {
    name: String.raw`Windows|WINDOWS|windows(?=[- ](?:only|pc|computer|build|machine)\b)|PCs?|x64|x86(?:[-_]64)?|AVX\d*|NVIDIA|Nvidia`,
    own: /\b(?:[Ww]in(?:32|64)|[Mm][Ss][Vv][Cc]|[Vv]isual [Ss]tudio|[Dd]irect ?[Xx]|[Dd]3[Dd]1[12]|[Dd][Xx]1[12])\b|\.(?:dll|exe)\b|\bwindows[- ]only\b/,
  },
  linux: { name: '[Ll]inux|[Uu]buntu|WSL|wsl' },
  darwin: { name: String.raw`[Mm]acs?|[Mm]ac ?OS|OS ?X|[Dd]arwin|[Aa]rm64|ARM64|aarch64|[Aa]pple [Ss]ilicon` },
};
const NEEDS = String.raw`\b(?:[Nn]eeds?|[Rr]equires?|[Mm]ust|[Oo]nly)\b[^.;,\n]{0,25}?\b`;
const RULED_OUT = String.raw`\b(?:[Nn]ot|[Nn]ever|[Nn]o|[Cc]annot|[Cc]an't|[Ww]on't|[Dd]oesn't|[Ee]xcept|[Ww]ithout)(?: (?:be|do|run|runs|use|build|builds|built|work|works|start|tested|this|it|for|on|under|in|a|an|the|any))* `;
const NOT_ON = String.raw`\b(?:[Nn]ot|[Cc]annot|[Cc]an['’]t|[Dd]oesn['’]t|[Dd]on['’]t|[Ww]on['’]t)(?: (?!the\b)\w+){0,2} (?:on|for|under) (?:an? |the |any )?`;
const RUN_ON = String.raw`\b(?:(?:[Rr]un|[Tt]est|[Cc]heck|[Bb]uild|[Rr]eproduce|[Ss]tart|[Tt]ry|[Vv]erify|(?:has|have) to \w+)(?: \w+){0,2} (?:on|under)|[Uu]se) (?:an? |the )?`;
/** Part of a queue note that says who has no room now: it ends with the wait, so it ties nothing. */
const NO_ROOM = /\b(?:full|busy|taken|in use|not free|(?:no|has|have|without) (?:\w+ ){0,3}(?:room|slots?|places?))\b/i;

const ruledOut = (text: string, name: string): boolean => new RegExp(`(?:${RULED_OUT}|${NOT_ON})(?:${name})\\b`).test(text);
/** "cannot run on m3": the computer `id` itself ruled out, in small or capital letters. */
const idRuledOut = (text: string | undefined, id: string): boolean =>
  !!text && ruledOut(text, id.replace(/[^\w]/g, '\\$&').replace(/[a-z]/gi, (c) => `[${c.toUpperCase()}${c.toLowerCase()}]`));

/**
 * Whether `text` ties work to a system other than `platform`, or rules `platform` out (w11648). A system's name counts beside
 * a word of need, or alone in a `title`; "red on ubuntu" or "differs between Windows and Mac" ties nothing.
 */
function otherSystem(text: string | undefined, platform: string | undefined, title = false): boolean {
  if (!text) return false;
  return Object.entries(SYSTEMS).some(([p, { name, own }]) => {
    if (p === platform) return ruledOut(text, name);
    return new RegExp(`${NEEDS}(?:${name})\\b|${RUN_ON}(?:${name})\\b|\\b(?:${name})(?: (?:PC|computer|machine))? is (?:needed|required)\\b|\\b(?:${name})[- ]only\\b${title ? `|\\b(?:${name})\\b` : ''}`).test(text) || !!own?.test(text);
  });
}

/** Whether the notes work was queued with tie it to its `needs` or keep it off `id`; what they say of room now is left out. */
function noteTies(why: string, needs: readonly string[], id: string, platform: string | undefined, known: readonly string[]): boolean {
  // A note is about computers, never a game's panels: `windows` is the system there.
  if (otherSystem(why.replace(/\b(?:needs?|requires?|must|only|for|on) windows\b/gi, 'needs Windows'), platform)) return true;
  const lasting = why.split(/[.;,:\n]|\b(?:and|but|so)\b/).filter((c) => !NO_ROOM.test(c));
  return lasting.some((c) => (/\b(?:only|needs?|must|requires?)\b/i.test(c) && needs.some((n) => namesMachine(c, n, known))) || idRuledOut(c, id) || !!textExclusions({ brief: c } as WorkItem, undefined, known)[id]);
}

/** w6754: config placement.exclusions as the audit reads it (the settings in force); unset is warn. */
export const exclusionMode = (facts: ExclusionFacts | undefined): ExclusionMode => facts?.prefs.exclusions ?? 'warn';

const whereOf = (v: Pick<ExclusionVerdict, 'source'>) => (v.source === 'pair.avoid' ? 'its pair avoid' : v.source === 'machinePin' ? 'its pin' : 'its queue needs');

/** The text a log line carries for one verdict, by machine and mark: how a restart finds it already logged (w6754 d). */
export const markText = (v: Pick<ExclusionVerdict, 'source' | 'machine'>) => `${v.machine} from ${whereOf(v)}`;

/**
 * The request log line for one verdict that cites no live reason: "w6687 warn-only, nothing dropped: ..." under warn (and for
 * a pin, which is never dropped), "w6754 enforced: dropped ..." when enforce dropped it.
 */
export function warnLine(v: ExclusionVerdict, was?: ExclusionVerdict, mode: ExclusionMode = 'warn', dropped = false): string {
  const cleared = was?.keep && was.kind === 'crash-hold' ? `${was.reason} has cleared, so ${dropped ? 'it is re-queued' : mode === 'enforce' ? 'it may go there' : 'enforcing would re-queue it'} for ${v.machine}; ` : '';
  if (dropped) return v.source === 'queuedFor.needs' ? `w6754 enforced: added ${v.machine} to its queue needs: ${cleared}${v.reason}` : `w6754 enforced: dropped ${markText(v)}: ${cleared}${v.reason}`;
  // Under enforce only a pin reaches here: pins are only ever logged (w6758, the w6756 review, 2).
  if (mode === 'enforce') return `w6754 enforce, pins are only logged, nothing dropped: ${markText(v)}: ${cleared}${v.reason}`;
  return `w6687 warn-only, nothing dropped: enforcing would drop ${markText(v)}: ${cleared}${v.reason}`;
}

/**
 * The crash-hold line the dispatcher's capacity block carries (list_sandboxes, system_status): read from the live list each
 * time, so a hold that cleared is gone from what the dispatcher reads (w6687: "No game player on BEAST (crash hold)" was
 * copied from brief to brief for over a day after the hold had cleared).
 */
export function crashHoldsLine(holds: readonly LiveCrashHold[]): string {
  const now = holds.length ? holds.map((h) => `${h.machine} for ${h.request} (since ${hhmm(h.at)})`).join('; ') : 'none';
  return `Crash holds now (w3740, the live list; they stop only that request's game players there): ${now}. A hold an earlier brief or report names is no hold unless it is listed here or as HELD above (w6687).`;
}
