// w11691: what a red pull request run says before its worker is woken for it (server/blockerWatch.ts readReds): the lines of
// its log that name the failures (shared/ciVerdict.ts), and whether it need wake anybody at all. A run whose every failure
// is not the pull request's, by ffu's own gate, waits for the open requests that fix those tests, and is run again on
// today's trunk once they merge. A failure nobody is fixing is never run again by itself: it wakes the worker (a flaky test
// gets its cause fixed; Ben's rule), and only a green run merges.
import { gatesOf } from '../shared/blockers.ts';
import { namesTestIn, namesWord } from '../shared/ciVerdict.ts';
import type { WorkBlocker, WorkItem } from '../shared/types.ts';
import type { Runner } from './githubTokens.ts';
import { jobLog, runJobs, runsOfHead, workflowOf, type RepoCi } from './repoCi.ts';

/** A pull request waits this long at most for a fix; then its worker looks. */
export const FIX_WAIT_MAX_MS = 24 * 60 * 60_000;
/** Failed jobs whose logs are read for one red run. */
const LOGS_MAX = 4;

/** The logs of a red head's failed jobs. `all`: every job that did not pass has its log here (none cancelled, unread or left out). */
export interface RedLogs {
  logs: string[];
  all: boolean;
}

const PASSED = new Set(['success', 'skipped', 'neutral']);

/** Reads a red head's failed jobs' logs: one call for its runs, one a failed run, one a failed job. */
export async function readRedLogs(gh: Runner, repo: string, head: string): Promise<RedLogs> {
  const c = { repo } as RepoCi; // the readers below use its name only
  const newest = new Map<string, Awaited<ReturnType<typeof runsOfHead>>[number]>();
  for (const r of await runsOfHead(gh, c, head)) {
    const k = `${workflowOf(r)} ${r.event ?? ''}`;
    if ((newest.get(k)?.id ?? 0) < r.id) newest.set(k, r);
  }
  const out: RedLogs = { logs: [], all: true };
  for (const run of newest.values()) {
    if (run.status !== 'completed') out.all = false;
    if (run.status !== 'completed' || PASSED.has(run.conclusion ?? '')) continue;
    const bad = (await runJobs(gh, c, run.id)).filter((j) => !PASSED.has(j.conclusion ?? ''));
    if (!bad.length) out.all = false;
    for (const j of bad) {
      // A cancelled or timed-out job failed for a reason of its own, which no test's verdict excuses.
      if (j.conclusion !== 'failure') out.all = false;
      if (j.conclusion !== 'failure' && j.conclusion !== 'timed_out') continue;
      if (out.logs.length >= LOGS_MAX) {
        out.all = false;
        continue;
      }
      const log = await jobLog(gh, c, j.id).catch(() => undefined);
      if (log === undefined) out.all = false;
      else out.logs.push(log);
    }
  }
  if (!out.logs.length) out.all = false;
  return out;
}

/** Open and under way or about to be: a stalled request, or one a person must answer first, fixes nothing by itself. */
const FIXING = new Set(['new', 'queued', 'blocked', 'active']);
/** A title about a test that fails, for a request that names the test only in its brief. */
const ABOUT_FAILING = /\b(flak\w*|intermittent\w*|time[sd]?[ -]?outs?|timing out|hangs?|failing|fails|failures?|fix(?:e[sd])?)\b/i;

/** How long a fix that closed as done may take to have its merge read. */
const CLOSING_MS = 30 * 60_000;

const prsOn = (w: WorkItem, repo: string) => (w.prs ?? []).filter((p) => p.repo.toLowerCase() === repo.toLowerCase());
const mergedOn = (w: WorkItem, repo: string) => prsOn(w, repo).filter((p) => p.state === 'merged').map((p) => p.number);

const keyed = (w: WorkItem, test: string) => !!w.keys?.some((k) => k.toLowerCase() === `test:${test.toLowerCase()}`);
/**
 * Whether `w` says it is about `test` ("ffu-client/ffu::near::tests::two_ships_dock"): by its key; the title of the request or
 * of its open pull request; or its brief, when its title is about a failure in the test's own module ("near.rs timeouts").
 */
export function namesTest(w: WorkItem, repo: string, test: string): boolean {
  if (keyed(w, test)) return true;
  const short = test.split('::').pop()!;
  // A short or one-word name ("new", "roundtrip") is in too many texts to tell a request by.
  if (short.length < 8 || !short.includes('_') || w.repo?.toLowerCase() !== repo.toLowerCase()) return false;
  if ([w.title, ...prsOn(w, repo).filter((p) => p.state === 'open').map((p) => p.title ?? '')].some((t) => ABOUT_FAILING.test(t ?? '') && namesTestIn(t ?? '', test))) return true;
  const modules = test.split('::').slice(1, -1).filter((m) => m !== 'tests' && m !== 'test');
  return ABOUT_FAILING.test(w.title ?? '') && modules.some((m) => namesWord(w.title, m)) && namesTestIn(w.brief ?? '', test);
}

/** Whether a request whose own pull request is red on `test` may itself be about it: told loosely, since it must then not wait for another. */
const mayBeAbout = (w: WorkItem, test: string) =>
  keyed(w, test) || [w.title, w.brief, ...(w.prs ?? []).map((p) => p.title)].some((t) => namesWord(t ?? '', test.split('::').pop()!));

/** Whether `from` waits, through any chain of open waits, on one of `on` (so waiting on `from` would never end). */
function waitsOnAny(from: WorkItem, on: ReadonlySet<string>, work: ReadonlyMap<string, WorkItem>): boolean {
  const seen = new Set<string>();
  const next = [from];
  while (next.length) {
    const w = next.pop()!;
    if (seen.has(w.id)) continue;
    seen.add(w.id);
    if (on.has(w.id)) return true;
    if (w.status !== 'blocked') continue;
    for (const g of [...gatesOf(w), ...(w.ciHeld?.gates ?? [])]) {
      const ids = [g.kind === 'request' ? g.ref : undefined, g.holder, ...(g.waitsFix?.fixes.map((f) => f.id) ?? [])];
      for (const id of ids) if (id && work.has(id.toLowerCase())) next.push(work.get(id.toLowerCase())!);
      if (g.kind === 'pr' && g.ref) for (const o of work.values()) if (o.prs?.some((p) => `${p.repo}#${p.number}`.toLowerCase() === g.ref!.toLowerCase())) next.push(o);
    }
  }
  return false;
}

/**
 * The open requests that fix every one of `tests`, for the requests `waiters` whose pull request is red on them; undefined
 * when one test has none, or a waiter is itself about one of them, or a fix waits on a waiter.
 */
export function openFixes(work: ReadonlyMap<string, WorkItem>, repo: string, tests: readonly string[], waiters: readonly WorkItem[]): { id: string; merged: number[] }[] | undefined {
  if (!tests.length || waiters.some((w) => tests.some((t) => mayBeAbout(w, t)))) return undefined;
  const mine = new Set(waiters.map((w) => w.id));
  const out = new Map<string, { id: string; merged: number[] }>();
  for (const t of tests) {
    // The request filed for the test itself first, then one that only names it.
    const fixes = [...work.values()].filter((w) => {
      if (!FIXING.has(w.status) || mine.has(w.id) || !namesTest(w, repo, t)) return false;
      // Its pull requests all merged and none is open: the fix is in, or is not coming from there.
      const prs = prsOn(w, repo);
      if (prs.length && !prs.some((p) => p.state === 'open')) return false;
      return !waitsOnAny(w, mine, work);
    });
    const fix = fixes.find((w) => keyed(w, t)) ?? fixes[0];
    if (!fix) return undefined;
    out.set(fix.id, { id: fix.id, merged: mergedOn(fix, repo) });
  }
  return [...out.values()];
}

/** How a wait on fixes stands now: still open, all merged, or why it ends without them. */
export function fixesState(work: ReadonlyMap<string, WorkItem>, repo: string, x: NonNullable<WorkBlocker['waitsFix']>, now: number): 'open' | 'merged' | { ended: string } {
  let open = false;
  for (const f of x.fixes) {
    const w = work.get(f.id);
    if (w && mergedOn(w, repo).some((n) => !f.merged.includes(n))) continue;
    // Closed as done a moment before its pull request reads as merged: wait for that reading.
    const closing = w?.status === 'done' && prsOn(w, repo).some((p) => p.state === 'open') && now - (Date.parse(w.updatedAt) || 0) < CLOSING_MS;
    if (!w || !(FIXING.has(w.status) || closing)) return { ended: `${f.id}, which was fixing it, is ${w?.status ?? 'gone'} with no new pull request merged` };
    open = true;
  }
  if (!open) return 'merged';
  if (now - (Date.parse(x.at) || 0) >= FIX_WAIT_MAX_MS) return { ended: `${x.fixes.map((f) => f.id).join(', ')} did not merge a fix in ${FIX_WAIT_MAX_MS / 3_600_000} h` };
  return 'open';
}

/** What a CI wait held for a fix reads. */
export const waitsFixText = (ref: string, x: NonNullable<WorkBlocker['waitsFix']>): string =>
  `CI on ${ref} is red only on ${x.tests.join(', ')}, not this pull request's by its gate; it waits for ${x.fixes.map((f) => f.id).join(', ')} to merge the fix, then FF Factory runs it again on today's trunk`;
