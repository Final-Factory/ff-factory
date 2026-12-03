// w3147: CI legs on runners that are away. Final-Factory/ffu's only macOS runners (ffu-m3, ffu-m3-2) live on the m3; while
// every ffu-macos runner is offline, an ffu pull request merges on green Linux and Windows legs (Ben's standing rule), so a
// macOS leg still queued neither holds nor fails CI's verdict. A leg that started, or finished red, counts as usual, and the
// workflow keeps its macOS jobs: they run once the m3 is back. Measured 2026-11-06 04:08Z: 56 ffu-macos jobs queued up to
// 274 min with both m3 runners offline, while Linux and Windows kept up, and every ffu CI wait sat "still running".
// Read by ff-pr (machine/prFlow.ts) and the portal's CI waits (server/blockerWatch.ts).

/** Runner labels, by repository, whose queued legs do not hold CI while every runner carrying the label is offline. */
// w7959: ffu's jobs pick an OS by GitHub's own runner label (Windows, Linux, macOS) beside ffu or ffu-gpu, and the old
// ffu-windows, ffu-linux and ffu-macos labels go, so a macOS leg is told by `macOS`. Every runner the lists below read that
// carries macOS is ffu's: the organization has no other macOS runner, and the game repository's own are not listed here.
export const AWAY_LABELS: Record<string, readonly string[]> = { 'Final-Factory/ffu': ['macOS'] };

/**
 * The FF Factory machine whose runners carry each away label. Listing a repository's self-hosted runners needs its
 * Administration: read permission, which the portal's fine-grained tokens lack (measured 2026-11-06 04:45Z: no ffu CI wait
 * settled after #829 deployed); FF Factory's own link to that machine stands in when the runner list cannot be read.
 */
export const AWAY_MACHINES: Record<string, string> = { macOS: 'm3' };

/** The labels of `labels` whose machine FF Factory sees offline (`online` answers false; undefined, an unknown machine, is not away). */
export function offlineByMachine(labels: readonly string[], online?: (machineId: string) => boolean | undefined): string[] {
  if (!online) return [];
  return labels.filter((l) => AWAY_MACHINES[l] !== undefined && online(AWAY_MACHINES[l]) === false);
}

export function awayLabelsOf(repo: string): readonly string[] {
  const k = Object.keys(AWAY_LABELS).find((r) => r.toLowerCase() === repo.toLowerCase());
  return k ? AWAY_LABELS[k] : [];
}

export interface Runner {
  id?: number;
  name?: string;
  status?: string;
  labels?: { name?: string }[];
}

/**
 * w6828: where the runners of `repo` are listed. w6824 moves the machines' ffu runners from the repository to the
 * organization's runner group ffu-machines, where `repos/.../actions/runners` no longer shows them (it lists only the
 * repository's own), so both lists are read and merged (mergeRunners). The organization list needs the token's
 * organization permission Self-hosted runners: read (shared/githubRequirements.ts).
 */
export function runnerListPaths(repo: string): { repo: string; org: string } {
  return { repo: `repos/${repo}/actions/runners`, org: `orgs/${repo.split('/')[0]}/actions/runners` };
}

/** How many pages of 100 runners a runner list is read to (a list longer than that is cut short). */
export const RUNNER_PAGES = 5;

/** The page after `page` of a runner list (per_page=100) whose page `page` answered `body`, or undefined at its end. */
export function nextRunnerPage(page: number, body: { runners?: Runner[]; total_count?: number }, seen: number): number | undefined {
  const n = body.runners?.length ?? 0;
  if (n < 100 || page >= RUNNER_PAGES) return undefined;
  return typeof body.total_count === 'number' && seen >= body.total_count ? undefined : page + 1;
}

/** The runners of several lists (the repository's, the organization's), each runner once (by id, else by name). */
export function mergeRunners(...bodies: ({ runners?: Runner[] } | undefined)[]): { runners: Runner[] } {
  const seen = new Set<string>();
  const runners: Runner[] = [];
  for (const r of bodies.flatMap((b) => b?.runners ?? [])) {
    const k = r.id !== undefined ? `id ${r.id}` : r.name !== undefined ? `name ${r.name}` : undefined;
    if (k !== undefined) {
      if (seen.has(k)) continue;
      seen.add(k);
      if (r.id !== undefined && r.name !== undefined) seen.add(`name ${r.name}`);
    }
    runners.push(r);
  }
  return { runners };
}

/** The labels of `labels` that some runner carries and every runner carrying them is offline (GET .../actions/runners). */
export function offlineLabels(body: { runners?: Runner[] }, labels: readonly string[]): string[] {
  const runners = body.runners ?? [];
  return labels.filter((l) => {
    const with_ = runners.filter((r) => (r.labels ?? []).some((x) => x.name === l));
    return with_.length > 0 && with_.every((r) => (r.status ?? '').toLowerCase() === 'offline');
  });
}

/**
 * w6828: the labels of `labels` that are away: those some runner in `body` carries, every one of them offline
 * (offlineLabels), and those no runner in it carries whose FF Factory machine is offline (offlineByMachine). A label no
 * listed runner carries says nothing of its runners (they moved where this list does not look, or were removed), so
 * FF Factory's own link to the machine answers for it instead of "not away".
 */
export function awayLabels(body: { runners?: Runner[] }, labels: readonly string[], online?: (machineId: string) => boolean | undefined): string[] {
  const runners = body.runners ?? [];
  const unlisted = labels.filter((l) => !runners.some((r) => (r.labels ?? []).some((x) => x.name === l)));
  const away = new Set([...offlineLabels(body, labels), ...offlineByMachine(unlisted, online)]);
  return labels.filter((l) => away.has(l));
}

export interface Leg {
  name?: string;
  status?: string;
  conclusion?: string | null;
  labels?: string[];
}

const QUEUED = new Set(['queued', 'pending', 'waiting', 'requested', 'expected']);
const GOOD = new Set(['success', 'skipped', 'neutral']);

/** A leg not yet started on one of the `away` labels (its runs-on labels, or a matrix name like "test (macOS)"). */
export function isAwayLeg(leg: Leg, away: readonly string[]): boolean {
  if (!away.length || !QUEUED.has((leg.status ?? '').toLowerCase())) return false;
  return away.some((l) => (leg.labels ?? []).includes(l) || (leg.name ?? '').endsWith(`(${l})`));
}

/**
 * A run's jobs (GET .../actions/runs/{id}/jobs) wait only on away legs: something is unfinished, all of it is an away leg,
 * and every finished job passed or was skipped. Such a run counts as green.
 */
export function awaitsOnlyAway(jobs: Leg[], away: readonly string[]): boolean {
  const open = jobs.filter((j) => (j.status ?? '').toLowerCase() !== 'completed');
  if (!open.length || !open.every((j) => isAwayLeg(j, away))) return false;
  return jobs.filter((j) => (j.status ?? '').toLowerCase() === 'completed').every((j) => GOOD.has((j.conclusion ?? '').toLowerCase()));
}

const BAD = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure', 'action_required']);

/** The finished legs of a run's jobs that failed (ffu's ci.yml has no continue-on-error, so each fails the run). */
export function failedLegs(jobs: Leg[]): Leg[] {
  return jobs.filter((j) => (j.status ?? '').toLowerCase() === 'completed' && BAD.has((j.conclusion ?? '').toLowerCase()));
}

/**
 * w3272: how an unfinished run's jobs settle CI's verdict before the run itself ends. A leg that failed ends it red at once:
 * ffu #318 (run 42254706033) had test (ffu-windows) fail at 16:46:56Z with both macOS legs queued, every m3 runner
 * offline, and its CI wait sat "still running" until the 6 h cut-off at 22:42Z, because only an all-green run was settled.
 * Else a run waiting only on away legs is green (w3147). Else undefined: still running.
 */
export function settleJobs(jobs: Leg[], away: readonly string[]): { conclusion: 'failure'; failed: string[] } | { conclusion: 'success'; legs: number } | undefined {
  const failed = failedLegs(jobs);
  if (failed.length) return { conclusion: 'failure', failed: failed.map((j) => j.name ?? '?') };
  if (awaitsOnlyAway(jobs, away)) return { conclusion: 'success', legs: jobs.filter((x) => isAwayLeg(x, away)).length };
  return undefined;
}

export const failedNote = (failed: string[]) => ` (${failed.slice(0, 3).join(', ')} failed${failed.length > 3 ? `, ${failed.length - 3} more` : ''}; the run's other legs not waited for, w3272)`;

export const awayNote = (n: number, away: readonly string[]) => `; ${n} ${away.join('/')} leg${n === 1 ? '' : 's'} still queued with every ${away.join('/')} runner offline, not waited for (w3147)`;
