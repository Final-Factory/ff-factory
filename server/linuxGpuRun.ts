// Whether a run of ffu's main ran the Linux graphics card tests (w11800).
//
// biscuit is the only CI computer with a Linux graphics card. While it is offline, a run of ci.yml on main leaves out the job
// `check (Linux)` (ffu's linux_gpu.py) and can still conclude "success". The run's jobs tell: the portal keeps its green or red and
// shows beside it that those tests did not run. Judged from the jobs the collector stores anyway, so it costs no GitHub read.
import { linuxGpuText, type LinuxGpuGap, type MainRunState } from '../shared/ciMetrics.ts';
import { FULL_RUNS_WHERE, fullRunArgs } from './mergeCoverage.ts';
import { FFU_REPO, type ReadRows } from './testHistory.ts';

export const LINUX_GPU_JOB = 'check (Linux)';
/** Asks whether biscuit is online, and leaves only Windows in `check`'s matrix when it is not; with no answer it leaves both. */
const ASK_JOB = 'linux-gpu';
const OTHER_LEG = 'check (Windows)';
const LOOKBACK_MS = 14 * 86_400_000;

export interface JobSeen {
  name?: string | null;
  conclusion?: string | null;
}

export const isFfu = (repo: string) => repo.toLowerCase() === FFU_REPO.toLowerCase();

/**
 * What the jobs of a run of ffu's ci.yml on main say of `check (Linux)`. `ran`: it concluded, green or red. `unknown`: no jobs recorded,
 * or the run still goes and it may yet come. Offline is said only when the job that asks answered and the Windows leg alone was made:
 * a run cut off before `check` was made lacks the job too.
 */
export function linuxGpuOf(jobs: readonly JobSeen[], completed = true): 'ran' | 'unknown' | Pick<LinuxGpuGap, 'state' | 'offline'> {
  if (!jobs.length) return 'unknown';
  const mine = jobs.filter((j) => j.name === LINUX_GPU_JOB);
  if (mine.some((j) => j.conclusion === 'success' || j.conclusion === 'failure' || j.conclusion === 'timed_out')) return 'ran';
  if (mine.length) return completed ? { state: 'unfinished', offline: false } : 'unknown';
  if (jobs.some((j) => j.name === ASK_JOB && j.conclusion === 'success') && jobs.some((j) => j.name === OTHER_LEG)) return { state: 'not-run', offline: true };
  return completed ? { state: 'not-run', offline: false } : 'unknown';
}

/** When the last `check (Linux)` of main to conclude success or failure completed; null: none is recorded. */
export async function linuxGpuSince(read: ReadRows): Promise<string | null> {
  // The newest five runs that have one, since runs overlap and an older one can finish last.
  const rows = await read(
    `SELECT j.completed_at AS at
       FROM ci_runs r INDEXED BY ci_runs_reason CROSS JOIN ci_jobs j INDEXED BY ci_jobs_run ON j.repo = r.repo AND j.run_id = r.run_id AND j.attempt = r.attempt
      WHERE r.repo = ? AND r.reason = 'main-batch' AND r.workflow = 'ci.yml' AND j.name = ? AND j.conclusion IN ('success', 'failure') AND j.completed_at IS NOT NULL
      ORDER BY r.created_at DESC LIMIT 5`,
    FFU_REPO,
    LINUX_GPU_JOB,
  );
  return rows.reduce<string | null>((m, r) => (m === null || String(r.at) > m ? String(r.at) : m), null);
}

/** The line to show beside a run whose jobs were just read; undefined: nothing to say. A `since` that cannot be read is left out. */
export async function linuxGpuNote(repo: string, jobs: readonly JobSeen[], completed: boolean, since?: () => Promise<string | null>): Promise<string | undefined> {
  if (!isFfu(repo)) return undefined;
  const seen = linuxGpuOf(jobs, completed);
  if (typeof seen === 'string') return undefined;
  return linuxGpuText({ ...seen, since: (await since?.().catch(() => null)) ?? null });
}

/** ffu main's newest full run that finished green or red, and whether its Linux graphics card tests ran. */
export async function readMainRun(read: ReadRows, repo: string, nowMs: number): Promise<MainRunState | undefined> {
  if (!isFfu(repo)) return undefined;
  const run = (
    await read(
      `SELECT r.run_id, r.attempt, r.conclusion, r.completed_at FROM ci_runs r WHERE ${FULL_RUNS_WHERE} AND r.completed_at <= ? ORDER BY r.created_at DESC, r.attempt DESC LIMIT 1`,
      ...fullRunArgs(FFU_REPO, new Date(nowMs - LOOKBACK_MS).toISOString()),
      new Date(nowMs).toISOString(),
    )
  )[0];
  if (!run) return undefined;
  const jobs = await read('SELECT name, conclusion FROM ci_jobs INDEXED BY ci_jobs_run WHERE repo = ? AND run_id = ? AND attempt = ?', FFU_REPO, Number(run.run_id), Number(run.attempt));
  const seen = linuxGpuOf(jobs as JobSeen[]);
  return {
    runId: Number(run.run_id),
    green: run.conclusion === 'success',
    completedAt: String(run.completed_at),
    ...(typeof seen === 'string' ? {} : { linuxGpu: { ...seen, since: await linuxGpuSince(read) } }),
  };
}
