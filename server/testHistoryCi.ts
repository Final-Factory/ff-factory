// The CI side of the per-test history (w4922, docs/test-history.md): every few minutes, the game repo's newest test
// artifacts go into the database (server/testHistory.ts), newest first, then back to config testHistory.backfillDays.
// - "Test results for editmode" (main.yml, every Test in editmode job): editmode-results.xml, the merge gate's selection on a
//   pull request, the whole suite on a release's push;
// - "Master batch results" (master-batch.yml): 00-full.xml and 00-full-smoke.xml at the batch tip, verdict.json (which
//   labels its failures) and coverage.json (each test class and the types it names, from test_select.py).
// CI itself does nothing new for this: the artifacts were there already (the master batch's coverage.json costs it 1 to 5 s).
// Reads use the system payer's GitHub token, as the master batch watch does (the portal's own login has no "Actions: read").
// Then the labeller runs (labelFailures), with GitHub's compare for what a pull request changed between two heads.
// w7904: and ffu's (Final-Factory/ffu) `ffu-test-results-<job>-<os>-<index>-<attempt>` artifacts, which its ci.yml uploads
// after every step that runs tools/run_tests_parallel.py (the PR gate, main's check, check-oracle and Windows test legs):
// one JSON record per run, the local record's format. ffu's artifacts are listed unfiltered (their names differ per job) and
// picked by that prefix, with their own download budget.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from './config.ts';
import type { Identity } from './identity.ts';
import type { RunResult } from './proc.ts';
import { ghRunner } from './githubTokens.ts';
import { FFU_REPO, labelFailures, mainBranchOf, parseLocalRecord, type RunInfo, type Source, type PrDiff, type TestHistory } from './testHistory.ts';

type Runner = (cmd: string, args: string[], opts?: { timeoutMs?: number; cwd?: string }) => Promise<RunResult>;

export const EDITMODE_ARTIFACT = 'Test results for editmode';
export const BATCH_ARTIFACT = 'Master batch results';
/** ffu's per-run test records (w7904): this prefix, then the job, the runner's OS, the matrix index and the attempt. */
export const FFU_ARTIFACT_PREFIX = 'ffu-test-results-';
const EVERY_MS = 5 * 60_000;
/** Downloads per look: a backfill moves on a few at a time and never takes the portal's time or GitHub's budget. */
const DOWNLOADS_PER_LOOK = 12;
const PAGES_PER_LOOK = 10;
/** ffu's artifacts are listed unfiltered (w7904: about 300 a day of other kinds beside its test records): a day and a half of them per look. */
const FFU_PAGES_PER_LOOK = 5;
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export interface TestHistorySettings {
  enabled: boolean;
  repo: string;
  /** w7904: ffu's repository, whose `ffu-test-results-*` artifacts are read too; '' reads none. */
  ffuRepo: string;
  backfillDays: number;
}

export function testHistorySettings(cfg: Pick<Config, 'testHistory'>): TestHistorySettings {
  const t = cfg.testHistory ?? {};
  const days = t.backfillDays;
  return {
    enabled: t.enabled !== false,
    repo: typeof t.repo === 'string' && REPO.test(t.repo) ? t.repo : 'Final-Factory/FinalFactory',
    // on or off only: ffu's labels, master line and gate-tuning exclusions are keyed to FFU_REPO
    ffuRepo: t.ffuRepo === '' ? '' : FFU_REPO,
    backfillDays: typeof days === 'number' && Number.isFinite(days) ? Math.min(90, Math.max(0, Math.round(days))) : 21,
  };
}

export interface ArtifactRef {
  id: number;
  name: string;
  created: string;
  expired: boolean;
  runId: number;
  sha: string;
  branch: string;
}

export interface RunMeta {
  event: string;
  attempt: number;
  prs: number[];
  url: string;
  status: string;
}

export interface TestHistoryGh {
  /** One page of a repository's artifacts, newest first: those named name, or every one when name is ''. */
  artifacts(repo: string, name: string, page: number): Promise<ArtifactRef[]>;
  run(repo: string, runId: number): Promise<RunMeta>;
  /** Download and unpack one artifact of a run into dir. */
  download(repo: string, runId: number, name: string, dir: string): Promise<void>;
  /** A ref's own diff against its repository's main line (master; ffu's main): each changed file's blob sha ("" when deleted), or undefined past GitHub's 300 files or once main has it. */
  diff(repo: string, sha: string): Promise<Map<string, string> | undefined>;
  /** The files that differ from one commit to a later one built on it, and whether only plain commits (no merge) lie between; undefined when the later one is not built on it or GitHub lists them not all. */
  between(repo: string, a: string, b: string): Promise<{ files: string[]; linear: boolean } | undefined>;
}

const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined);
const said = (r: RunResult) => (r.stderr || r.stdout || `exit ${r.code}`).trim().split('\n')[0]!.slice(0, 200);

export function ghTestHistory(runnerFor: (what: string) => Runner): TestHistoryGh {
  const api = async (what: string, p: string, timeoutMs = 30_000) => {
    const r = await runnerFor(what)('gh', ['api', p], { timeoutMs });
    if (r.code !== 0) throw new Error(`gh api ${p}: ${said(r)}`);
    return JSON.parse(r.stdout) as unknown;
  };
  /** GitHub's compare of two commits, or undefined when it does not have one of them (a force push's old head, dropped). */
  const compared = async (repo: string, a: string, b: string) => {
    let raw: unknown;
    try {
      raw = await api(`what changed from ${a.slice(0, 9)} to ${b.slice(0, 9)} in ${repo}`, `repos/${repo}/compare/${a}...${b}`, 60_000);
    } catch (e) {
      if (/HTTP (404|422)/.test((e as Error).message)) return undefined;
      throw e;
    }
    const j = obj(raw);
    const commits = Array.isArray(j?.commits) ? j.commits.map(obj) : [];
    const files = (Array.isArray(j?.files) ? j.files.map(obj) : []).flatMap((f) =>
      typeof f?.filename === 'string' ? [{ path: f.filename, blob: f.status === 'removed' ? '' : String(f.sha ?? ''), ...(typeof f.previous_filename === 'string' ? { from: f.previous_filename } : {}) }] : [],
    );
    const ahead = Number(j?.ahead_by ?? 0);
    // A compare lists the first 250 commits only; more than it lists may hold a merge.
    const linear = commits.length === ahead && commits.every((c) => Array.isArray(c?.parents) && c.parents.length === 1);
    return { ahead, behind: Number(j?.behind_by ?? 0), files, linear };
  };
  return {
    artifacts: async (repo, name, page) => {
      const j = obj(await api(`the ${name || 'test'} artifacts of ${repo}`, `repos/${repo}/actions/artifacts?per_page=100&page=${page}${name ? `&name=${encodeURIComponent(name)}` : ''}`));
      const list = Array.isArray(j?.artifacts) ? j.artifacts : [];
      return list.map(obj).flatMap((a) => {
        const run = obj(a?.workflow_run);
        if (!a || typeof a.id !== 'number' || typeof run?.id !== 'number') return [];
        return [{ id: a.id, name: String(a.name), created: String(a.created_at), expired: a.expired === true, runId: run.id, sha: String(run.head_sha ?? ''), branch: String(run.head_branch ?? '') }];
      });
    },
    run: async (repo, runId) => {
      const j = obj(await api(`run ${runId} of ${repo}`, `repos/${repo}/actions/runs/${runId}`));
      const prs = (Array.isArray(j?.pull_requests) ? j.pull_requests : []).map((p) => obj(p)?.number).filter((n): n is number => typeof n === 'number');
      return { event: String(j?.event ?? ''), attempt: Number(j?.run_attempt ?? 1) || 1, prs, url: String(j?.html_url ?? ''), status: String(j?.status ?? '') };
    },
    download: async (repo, runId, name, dir) => {
      const r = await runnerFor(`the ${name} artifact of run ${runId} of ${repo}`)('gh', ['run', 'download', String(runId), '-R', repo, '-n', name, '-D', dir], { timeoutMs: 180_000 });
      if (r.code !== 0) throw new Error(`gh run download ${runId}: ${said(r)}`);
    },
    diff: async (repo, sha) => {
      const j = await compared(repo, mainBranchOf(repo), sha);
      // w11789: a head main already has differs from it in nothing, whatever it changed.
      if (!j || !j.ahead || j.files.length >= COMPARE_FILES) return undefined;
      return new Map(j.files.map((f) => [f.path, f.blob]));
    },
    between: async (repo, a, b) => {
      const j = await compared(repo, a, b);
      if (!j || j.behind || j.files.length >= COMPARE_FILES) return undefined;
      return { files: j.files.flatMap((f) => (f.from ? [f.from, f.path] : [f.path])), linear: j.linear };
    },
  };
}

/** GitHub's compare lists at most this many files. */
const COMPARE_FILES = 300;

/**
 * What changed between two commits (w11789). First the two themselves: a branch that only got commits of its own (or the main
 * line) differs in exactly those files. Where main was merged in, or the branch was rebased, the two heads' own diffs against
 * main, file by file; they say nothing once a head is in main. Before w11789 only those were read, so two heads of a merged
 * pull request always looked the same.
 */
export function prDiffFrom(gh: Pick<TestHistoryGh, 'diff' | 'between'>): PrDiff {
  const cache = new Map<string, Promise<unknown>>();
  const once = <T>(k: string, ask: () => Promise<T>): Promise<T> => {
    let p = cache.get(k) as Promise<T> | undefined;
    if (!p) {
      p = ask();
      cache.set(k, p);
      p.catch(() => cache.delete(k));
      if (cache.size > CACHED_COMPARES) cache.delete(cache.keys().next().value!);
    }
    return p;
  };
  return async (repo, a, b, o = {}) => {
    const direct = await once(`${repo}@${a}..${b}`, () => gh.between(repo, a, b));
    if (direct && (o.mainLine || direct.linear)) return { files: [...new Set(direct.files)].sort(), mainMoved: false };
    if (o.mainLine || o.exactOnly) return undefined;
    const [da, db] = await Promise.all([a, b].map((sha) => once(`${repo}@${sha}`, () => gh.diff(repo, sha))));
    if (!da || !db) return undefined;
    const out = new Set<string>();
    for (const [f, s] of da) if (db.get(f) !== s) out.add(f);
    for (const f of db.keys()) if (!da.has(f)) out.add(f);
    return { files: [...out].sort(), mainMoved: true };
  };
}

/** Compares kept in memory: enough that a relabel's write asks nothing its dry run asked. */
const CACHED_COMPARES = 1000;

/** The source of an editmode artifact's run: a pull request's merge gate, a release's push to master, or something else. */
export function sourceOf(event: string, branch: string): Source {
  if (event === 'pull_request' || event === 'pull_request_target') return 'pr-gate';
  if (event === 'push' && branch === 'master') return 'release';
  return 'ci-other';
}

/**
 * The source of an ffu run (w7904): a pull request's gate; a push to main, or main's dispatch (the culprit job's verify
 * run), is the main line, kept as master-batch (its failures only, labelled by the culprit job's verdict); a v* tag's push a
 * release; anything else (a branch's dispatched run) ci-other.
 */
export function ffuSourceOf(event: string, branch: string): Source {
  if (event === 'pull_request' || event === 'pull_request_target') return 'pr-gate';
  if ((event === 'push' || event === 'workflow_dispatch') && branch === 'main') return 'master-batch';
  if (event === 'push' && /^v\d/.test(branch)) return 'release';
  return 'ci-other';
}

/** The JSON records of a downloaded ffu artifact folder, by file name (the upload keeps the folder flat). */
function ffuRecords(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

const readIf = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : undefined);

/**
 * Ingest one downloaded artifact folder; answers how many test cases it brought. Its runs are recorded in the writer thread
 * (addRunApart, w6415), each whole in one transaction; the small writes after them wait until that thread is idle.
 */
export async function ingestArtifact(h: TestHistory, repo: string, a: ArtifactRef, meta: RunMeta, dir: string): Promise<number> {
  const base: Omit<RunInfo, 'source' | 'key' | 'mode'> = {
    repo, ciRun: a.runId, attempt: meta.attempt, sha: a.sha, branch: a.branch, finished: new Date(a.created).toISOString(), url: meta.url,
    ...(meta.prs.length ? { pr: meta.prs[0] } : {}),
  };
  if (a.name.startsWith(FFU_ARTIFACT_PREFIX)) {
    let n = 0;
    for (const file of ffuRecords(dir)) {
      const rec = parseLocalRecord(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (!rec?.tests.length) continue;
      const job = a.name.slice(FFU_ARTIFACT_PREFIX.length).replace(/-\d+-\d+$/, '');
      const got = await h.addRunApart(
        { ...base, source: ffuSourceOf(meta.event, a.branch), key: `gh:${a.id}:${file}`, ciFile: { file, artifact: a.id }, mode: job.slice(0, 20), finished: rec.info.finished, ...(rec.info.started ? { started: rec.info.started } : {}), ...(rec.machineName ? { machine: rec.machineName } : {}) },
        rec.tests,
      );
      if (got.added) n += rec.tests.length;
    }
    return n;
  }
  if (a.name === EDITMODE_ARTIFACT) {
    return (await h.addNunitApart({ ...base, source: sourceOf(meta.event, a.branch), key: `gh:${a.id}`, mode: 'EditMode' }, path.join(dir, 'editmode-results.xml'))).tests;
  }
  // The master batch: its tip's full run, the smoke PlayMode test, its verdict and the coverage map.
  let verdict: Record<string, unknown> | undefined;
  try {
    verdict = obj(JSON.parse(readIf(path.join(dir, 'verdict.json')) ?? 'null'));
  } catch {
    verdict = undefined;
  }
  const tip = typeof verdict?.tip === 'string' ? verdict.tip : a.sha;
  let n = 0;
  for (const [file, mode] of [['00-full.xml', 'EditMode'], ['00-full-smoke.xml', 'PlayMode']] as const) {
    if (!fs.existsSync(path.join(dir, file))) continue;
    const got = await h.addNunitApart({ ...base, sha: tip, source: 'master-batch', key: `gh:${a.id}:${file}`, mode, ...(typeof verdict?.verdict === 'string' ? { verdict: verdict.verdict } : {}) }, path.join(dir, file));
    const runId = got.runId;
    if (verdict && runId !== undefined) {
      await h.idle();
      h.applyBatchVerdict(runId, verdict);
    }
    n += got.tests;
  }
  try {
    const cov = obj(JSON.parse(readIf(path.join(dir, 'coverage.json')) ?? 'null'));
    // The newest coverage wins; an older batch's (a backfill) never replaces it.
    if (cov && typeof cov.sha === 'string' && obj(cov.classes) && a.created >= (h.meta('coverage_created') ?? '')) {
      await h.idle();
      h.setCoverage(cov.sha, obj(cov.classes)!);
      h.setMeta('coverage_created', a.created);
    }
  } catch {
    /* an unreadable coverage.json leaves the last one */
  }
  return n;
}

export interface TestHistoryCiDeps {
  cfg: Pick<Config, 'dataDir' | 'testHistory'>;
  history: TestHistory;
  identity?: Pick<Identity, 'systemPayer'>;
  gh?: TestHistoryGh;
  now?: () => number;
  log?: (line: string) => void;
}

export class TestHistoryCi {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private readonly d: TestHistoryCiDeps;
  private readonly gh: TestHistoryGh;
  /** What changed between two commits; the relabel asks through it too, so both share its cache. */
  readonly prDiff: PrDiff;
  private lastError = '';

  constructor(d: TestHistoryCiDeps) {
    this.d = d;
    this.gh = d.gh ?? ghTestHistory((what) => ghRunner(d.identity?.systemPayer().userId, what) as Runner);
    this.prDiff = prDiffFrom(this.gh);
  }

  start() {
    this.timer = setInterval(() => void this.look(), EVERY_MS);
    this.timer.unref?.();
    setTimeout(() => void this.look(), 30_000).unref?.();
    return this;
  }

  close() {
    if (this.timer) clearInterval(this.timer);
  }

  /** One look: new and backfill artifacts (a few), then the labeller. Answers what it did, for the log and tests. */
  async look(): Promise<{ ingested: number; tests: number; labelled: number } | undefined> {
    const s = testHistorySettings(this.d.cfg);
    if (!s.enabled || this.busy) return undefined;
    this.busy = true;
    const now = (this.d.now ?? Date.now)();
    const h = this.d.history;
    let ingested = 0;
    let tests = 0;
    let labelled = 0;
    try {
      // w8165 review: a clean-up that throws is logged and tried at the next look; it never holds up the reading.
      try {
        const deduped = await h.dedupeCiFilesApart();
        if (deduped) this.d.log?.(`test history: w8158: ${deduped.dropped} runs counted again from ${deduped.files} ffu record files dropped, with ${deduped.failures} failures (${deduped.inexact} whose passes stay in the day counts)`);
      } catch (e) {
        this.d.log?.(`test history: w8158: the ffu record file clean-up failed, tried again next look: ${(e as Error).message}`);
      }
      const cutoff = new Date(now - s.backfillDays * 86_400_000).toISOString();
      let budget = DOWNLOADS_PER_LOOK;
      // w7904: ffu's artifacts have downloads of their own, so the game's never wait on them.
      const streams = [
        { repo: s.repo, name: BATCH_ARTIFACT, prefix: '' },
        { repo: s.repo, name: EDITMODE_ARTIFACT, prefix: '' },
        ...(s.ffuRepo ? [{ repo: s.ffuRepo, name: '', prefix: FFU_ARTIFACT_PREFIX }] : []),
      ];
      for (const st of streams) {
        const name = st.name || st.prefix;
        if (st.prefix) budget = DOWNLOADS_PER_LOOK;
        // Half the downloads each, so a backfill of one never starves the other's new runs.
        let mine = name === BATCH_ARTIFACT ? Math.ceil(budget / 2) : budget;
        for (let page = 1; page <= (st.prefix ? FFU_PAGES_PER_LOOK : PAGES_PER_LOOK) && mine > 0; page++) {
          const list = await this.gh.artifacts(st.repo, st.name, page);
          if (!list.length) break;
          let older = false;
          for (const a of list) {
            if (a.created < cutoff) {
              older = true;
              break;
            }
            if (st.prefix && !a.name.startsWith(st.prefix)) continue;
            if (a.expired || h.ciSeen(a.id)) continue;
            if (mine <= 0) break;
            mine--;
            budget--;
            const got = await this.one(st.repo, a);
            if (got !== undefined) {
              ingested++;
              tests += got;
            }
          }
          if (older) {
            await h.idle();
            if (!h.meta(`ci_oldest_done:${name}`)) h.setMeta(`ci_oldest_done:${name}`, cutoff);
            break;
          }
        }
      }
      const oldest = (await h.allApart("SELECT min(finished) AS f FROM runs WHERE source <> 'local'"))[0]?.f;
      await h.idle();
      if (typeof oldest === 'string') h.setMeta('ci_oldest', oldest);
      labelled = await labelFailures(h, this.prDiff, now);
      await h.pruneApart();
      if (ingested || labelled) this.d.log?.(`test history: ${ingested} CI artifacts (${tests} test results), ${labelled} failures labelled`);
      this.lastError = '';
      return { ingested, tests, labelled };
    } catch (e) {
      const msg = (e as Error).message;
      if (msg !== this.lastError) this.d.log?.(`test history: CI read failed: ${msg}`);
      this.lastError = msg;
      return { ingested, tests, labelled };
    } finally {
      this.busy = false;
    }
  }

  /** Download, ingest and forget one artifact; undefined (and marked, so it is not tried for ever) when it could not be read. */
  private async one(repo: string, a: ArtifactRef): Promise<number | undefined> {
    const h = this.d.history;
    const dir = fs.mkdtempSync(path.join(fs.existsSync(this.d.cfg.dataDir) ? this.d.cfg.dataDir : os.tmpdir(), 'test-history-dl-'));
    try {
      const meta = await this.gh.run(repo, a.runId);
      await this.gh.download(repo, a.runId, a.name, dir);
      const n = await ingestArtifact(h, repo, a, meta, dir);
      await h.idle();
      h.markCiSeen(a.id, n ? 'ok' : 'empty');
      return n;
    } catch (e) {
      await h.idle();
      const tries = h.ciTries(a.id) + 1;
      h.markCiSeen(a.id, tries >= 3 ? `failed: ${(e as Error).message.slice(0, 200)}` : undefined, tries);
      this.d.log?.(`test history: artifact ${a.id} (run ${a.runId}) not read (try ${tries}): ${(e as Error).message}`);
      return undefined;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
