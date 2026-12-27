// A person's drain of a machine (w5878): "Hold new work on LothDesktop and let the running workers finish" (lothsahn,
// w5814). Before it, such a hold lived only in the dispatcher's notes, and the automatic moves (w2046) put four requests on
// LothDesktop in two hours (w5838, w5857, w5863, w5834), since every placement path reads holds from Agents.placement()
// and nothing there knew. A drain is kept on the machine's record and merged into placement() beside a coming build's
// and a person's game's holds: no new work, move or pair leg goes there, and the workers already there resume and finish
// (machineHold reads placement(false), which leaves it out).
import type { HoldScope, Machine, MachineDrain } from '../shared/types.ts';
import { holdLetsThrough } from '../shared/capacity.ts';

/** The drain in force on `m`, or undefined (none, or past its `until`). */
export function drainOf(m: Pick<Machine, 'drain'> | undefined, now = Date.now()): MachineDrain | undefined {
  const d = m?.drain;
  if (!d) return undefined;
  if (d.until && Date.parse(d.until) <= now) return undefined;
  return d;
}

/** Why `m` takes no new work: the hold text placement.hold carries for it (placement.ts holdReason prefixes the machine). */
export function drainHold(d: MachineDrain): string {
  return `drained: ${d.who}: "${d.words}" (set by ${d.by} at ${d.at.slice(11, 16)}Z${d.until ? `, until ${d.until.slice(0, 16).replace('T', ' ')}Z` : ''}; scope: ${scopeText(scopeOf(d))}; w5878)`;
}

/** w11510: what a drain holds: agents only, or everything (the default, and every drain set before the scope existed). */
export function scopeOf(d: Pick<MachineDrain, 'scope'>): HoldScope {
  return d.scope === 'agents' ? 'agents' : 'everything';
}

const scopeText = (s: HoldScope) => (s === 'agents' ? 'agents only' : 'everything');

/**
 * w11510: the hold that stops a machine's CI runners (Machines.runnerHoldFor), as its words, or undefined: a drain of
 * everything, else config placement.hold (always everything). A drain of agents only leaves the runners to ci_runners.
 */
export function runnerStopHold(d: MachineDrain | undefined, config: string | undefined): string | undefined {
  return d && scopeOf(d) === 'everything' ? drainHold(d) : config || undefined;
}

/** Every drained machine's hold, for Agents.placement(). */
export function drainHolds(machines: Iterable<Pick<Machine, 'id' | 'drain'>>, now = Date.now()): { hold: Record<string, string>; except: Record<string, string[]> } {
  const hold: Record<string, string> = {};
  const except: Record<string, string[]> = {};
  for (const m of machines) {
    const d = drainOf(m, now);
    if (!d) continue;
    hold[m.id] = drainHold(d);
    if (d.except?.length) except[m.id] = d.except;
  }
  return { hold, except };
}

/**
 * w11510: a hold's arguments with what the drain in force (`was`) keeps. A hold set again with no scope keeps the scope, so
 * adding an except never stops the runners. One that names a scope changes that alone: what it leaves out (except, resumes,
 * the end) stays as it is, so the agent hold goes on unchanged through the change.
 */
export function heldOver<A extends { hours?: number; except?: string[]; resumes?: 'running' | 'all'; scope?: HoldScope }>(a: A, was: MachineDrain | undefined): A & { until?: string } {
  if (!was) return a;
  if (!a.scope) return { ...a, ...(was.scope ? { scope: was.scope } : {}) };
  return { ...a, except: a.except ?? was.except, resumes: a.resumes ?? was.resumes ?? 'all', ...(a.hours || !was.until ? {} : { until: was.until }) };
}

/** How many requests and workers a hold's exceptions may name (w11621: a computer's workers let through one by one). */
export const EXCEPT_MAX = 60;

/** Whether an exception names a worker (its session id, w11621) or a request (w123). */
export const isWorkerId = (x: string) => /^[0-9a-f]{8}(-[0-9a-f-]+)?$/.test(x);
export const isExceptId = (x: string) => /^w\d{1,6}$/.test(x) || isWorkerId(x);

/** Why an exception list a tool was given is refused: an item that names neither a request nor a worker. */
export function exceptProblem(ids: readonly string[] | undefined): string | undefined {
  const bad = (ids ?? []).filter((x) => !isExceptId(x.trim().toLowerCase()));
  return bad.length ? `except: ${bad.join(', ').slice(0, 120)}: neither a request id (w123) nor a worker id (8 hex characters)` : undefined;
}

/** The request and worker ids of an exception list, as a drain keeps them. */
const exceptIds = (ids: readonly string[] | undefined) => [...new Set((ids ?? []).map((x) => x.trim().toLowerCase()).filter(isExceptId))];

/** w11585: whether two exception lists let the same requests and workers through, whatever their order. */
export function sameExcept(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const [x, y] = [new Set(exceptIds(a)), new Set(exceptIds(b))];
  return x.size === y.size && [...x].every((id) => y.has(id));
}

/** A drain from hold_machine's arguments, or why not. */
export function newDrain(a: { words?: string; who?: string; hours?: number; /** Its end, kept from the drain in force. */ until?: string; except?: string[]; resumes?: 'running' | 'all'; scope?: HoldScope; running?: readonly string[] }, by: string, now: Date): MachineDrain | string {
  const words = (a.words ?? '').trim().replace(/\s+/g, ' ');
  const who = (a.who ?? '').trim();
  if (words.length < 8) return "words: the person's own words asking for the hold, quoted (at least a few words): a drain is a person's, never the dispatcher's own idea";
  if (!who) return 'who: the person who said them';
  const until = a.hours ? new Date(now.getTime() + a.hours * 3_600_000).toISOString() : a.until;
  const except = exceptIds(a.except);
  const resumes = a.resumes ?? 'running';
  return { words: words.slice(0, 300), who: who.slice(0, 60), by, at: now.toISOString(), ...(until ? { until } : {}), ...(except.length ? { except } : {}), resumes, scope: scopeOf(a), ...(resumes === 'running' ? { running: [...(a.running ?? [])] } : {}) };
}

/** A worker on a held machine, as the read-back sees it live (w5895). */
export interface HeldWorker {
  id: string;
  /** Mid-turn now (its process runs a turn). */
  midTurn: boolean;
  /** Its process is stopped (a message or its check-in starts it again). */
  stopped: boolean;
  /** Its open requests (lower case). */
  works: string[];
  /** Its pending check-in (wake_me), ISO. */
  wake?: string;
  /** Marked "do not resume" (w11621): its reason. */
  noResume?: string;
  /** Messages kept for it (w11621). */
  waiting?: number;
  /** Why its next message would wait, from the rule every message goes through (Agents.machineHoldOf). */
  held?: string;
}

const hhmm = (iso: string) => `${iso.slice(11, 16)}Z`;
const nextResume = (s: HeldWorker) => (s.wake ? `will resume here at its check-in ${hhmm(s.wake)}` : 'resumes here at its next message');

/**
 * w5895: why a drain set to let only its running workers resume (resumes 'running') would hold this worker's resume, or
 * undefined. Warn-only for now: machineHold logs it and lets the resume go (a hold that strands work is lothsahn's lockout).
 */
export function drainWouldHold(d: MachineDrain | undefined, s: Pick<HeldWorker, 'id' | 'works'>): string | undefined {
  if (!d || d.resumes !== 'running') return undefined;
  if (d.running?.includes(s.id)) return undefined;
  if (holdLetsThrough(d.except, [...s.works, s.id])) return undefined;
  return `${d.who}'s drain lets only the workers running at ${hhmm(d.at)} finish ("${d.words}")`;
}

/**
 * w5895: the live state of a machine's hold, read back after every hold or setting change (lothsahn: "Maybe have a tool to
 * double check the status when you change settings and make sure you double check"): held or NOT held, and every excepted
 * request with no worker running there (w5475, w5586, w5656, w5796 were stopped and resumed during the 03:47 hold), and
 * every worker a drain lets resume. `hold`: placement()'s hold of it (undefined: none); `except`: the requests let through.
 */
export function holdReadback(name: string, hold: string | undefined, except: readonly string[], drain: MachineDrain | undefined, workers: readonly HeldWorker[], /** config placement.hold holds it. */ config = false): string {
  if (!hold) return [`${name}: NOT held (no hold or drain in force there: new work and resumes go there as usual).`, ...markedLines(workers)].join('\n');
  const lines = [`${name}: HELD (${hold})${except.length ? `, except ${except.join(', ')}` : ''}.`];
  // w11510: a pause, a coming build or a config hold shows in place of the drain in `hold`, and the drain outlives it: say both
  // (LothLaptop, 2026-12-25, held and then paused from its tray, read as only paused).
  if (drain && hold !== drainHold(drain)) lines.push(`  also HELD by a person's own hold, which stays when that one ends: ${drainHold(drain)}.`);
  // w11510: a drain says its scope; config placement.hold is always everything; a pause or a coming build has none
  if (drain || config) lines.push(drain && scopeOf(drain) === 'agents' && !config ? '  scope: agents only: no agent starts there; its CI runners go on at the ci_runners counts (w11510).' : '  scope: everything: its CI runners stop too, each once its job ends (w5916).');
  const live = workers.filter((s) => !s.stopped);
  for (const id of except) {
    const mine = workers.filter((s) => s.works.includes(id) || s.id === id);
    if (!mine.length && isWorkerId(id)) lines.push(`  ${id}: no such worker here, so it lets nobody through (w11621).`);
    else if (!mine.length) lines.push(`  ${id}: no worker of it here; a new one may start here (the hold lets it through).`);
    for (const s of mine) {
      if (s.midTurn) lines.push(`  ${id}: worker ${s.id} running.`);
      else if (s.noResume) lines.push(`  ${id}: worker ${s.id} stays stopped: marked "do not resume" (w11621).`);
      else lines.push(`  ${id}: worker ${s.id} ${s.stopped ? 'stopped' : 'between turns'}; ${nextResume(s)} (the hold lets it through).`);
    }
  }
  if (drain) {
    // A drain lets the workers already there resume (placement(false)); 'running' holds the rest (Agents.machineHold, w5937).
    for (const s of workers.filter((x) => !x.midTurn && !x.noResume && !except.includes(x.id) && !x.works.some((w) => except.includes(w)))) {
      const would = drainWouldHold(drain, s);
      lines.push(`  worker ${s.id}${s.works.length ? ` (${s.works.join(', ')})` : ''} ${s.stopped ? 'stopped' : 'between turns'}; ${nextResume(s)}${would ? ': the drain lets only its running workers finish, so this resume is HELD until the lift or resumes all (w5937)' : ' (a drain lets its own workers resume)'}.`);
    }
  } else if (live.length) {
    lines.push(`  ${live.filter((s) => s.midTurn).length} worker(s) mid-turn there finish their turn; the others' resumes wait for the lift.`);
  }
  return [...lines, ...mayStart(except, workers)].join('\n');
}

/**
 * w11621: who may start on a held computer and who may not, for a partial lift: only with an exception or a mark to tell
 * them apart, so a plain hold reads as before.
 */
function mayStart(except: readonly string[], workers: readonly HeldWorker[]): string[] {
  if (!except.length && !workers.some((s) => s.noResume)) return [];
  const said = (s: HeldWorker) => `${s.id}${s.works.length ? ` (${s.works.join(', ')})` : ''}${s.waiting ? `, ${s.waiting} message(s) waiting` : ''}`;
  const idle = workers.filter((s) => !s.midTurn);
  const list = (xs: readonly HeldWorker[]) => (xs.length ? xs.map(said).join('; ') : 'nobody');
  const free = idle.filter((s) => !s.noResume && !s.held);
  const held = idle.filter((s) => !s.noResume && s.held);
  return [`  MAY START here now: ${list(free)}.`, `  HELD until the lift: ${list(held)}.`, ...markedLines(workers)];
}

/** w11621: the workers marked "do not resume", which no lift starts. */
export function markedLines(workers: readonly HeldWorker[]): string[] {
  const marked = workers.filter((s) => s.noResume);
  return marked.length ? [`  DO NOT RESUME, a lift starts none of them (w11621): ${marked.map((s) => `${s.id} (${s.noResume})${s.waiting ? `, ${s.waiting} message(s) kept` : ''}`).join('; ')}.`] : [];
}
