// A test history of the live portal's shape for the CI scoreboard's tests and timings (w10318), the same rows every time.
// At scale 1 it has the sizes measured on 2026-12-23: 22,650 runs (32 MB of `changes`), 27,000 failures, 12,700 ci_runs,
// 65,000 ci_jobs, 416,000 ci_steps and 3,000 pull requests over 30 days, with days of many lasting main breaks.
import { DatabaseSync } from 'node:sqlite';
import { FFU_REPO, GAME_REPO, TestHistory } from './testHistory.ts';

const DAY = 86_400_000;
export const FIXTURE_NOW = Date.parse('2026-12-23T07:00:00Z');
const FIXTURE_DAYS = 30;

type Cell = string | number | null;

/** A small seeded generator (mulberry32), so a fixture never differs between two runs. */
function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Per repo at scale 1: how many CI runs of each reason, how often they end how, and what one run holds. */
const SHAPES = [
  {
    repo: FFU_REPO,
    prs: 2400,
    jobs: 5,
    steps: 6.5,
    breakChance: 0.05,
    mix: [
      { reason: 'pr-gate', n: 2925, workflow: 'ci.yml', fail: 0.19, cancel: 0.23 },
      { reason: 'recheck', n: 1547, workflow: 'recheck.yml', fail: 0.18, cancel: 0.29 },
      { reason: 'main-batch', n: 2661, workflow: 'ci.yml', fail: 0, cancel: 0.5 },
      { reason: 'culprit', n: 342, workflow: 'culprit.yml', fail: 0.03, cancel: 0.25 },
      { reason: 'schedule', n: 1712, workflow: 'nightly.yml', fail: 0.01, cancel: 0.1 },
      { reason: 'other', n: 990, workflow: 'other.yml', fail: 0.11, cancel: 0.4 },
    ],
  },
  {
    repo: GAME_REPO,
    prs: 600,
    jobs: 5.5,
    steps: 6.2,
    breakChance: 0.015,
    mix: [
      { reason: 'pr-gate', n: 1156, workflow: 'tests.yml', fail: 0.08, cancel: 0.13 },
      { reason: 'main-batch', n: 528, workflow: 'tests.yml', fail: 0, cancel: 0.26 },
      { reason: 'release', n: 701, workflow: 'release.yml', fail: 0, cancel: 0 },
      { reason: 'other', n: 128, workflow: 'other.yml', fail: 0.24, cancel: 0.13 },
    ],
  },
] as const;

const STEP_KINDS = ['setup', 'checkout', 'cache', 'compile', 'test', 'inherited', 'upload', 'cleanup'] as const;
const TESTS = 4000;
const LOCAL_RUNS = 15_360;

/** Fills a new history in `dataDir` and gives it back, open. */
export function scoreboardFixture(dataDir: string, scale = 1): TestHistory {
  const h = new TestHistory({ dataDir, now: () => FIXTURE_NOW });
  const db = new DatabaseSync(h.file);
  db.exec('PRAGMA synchronous = OFF; BEGIN');
  const rnd = seeded(10318);
  const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
  const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
  /** Real days differ by ten times: the busy ones hold most of the runs. */
  const someTime = () => {
    const day = Math.floor(FIXTURE_DAYS * (rnd() < 0.5 ? rnd() : Math.floor(rnd() * 6) / 6 + 0.01));
    return Math.floor((FIXTURE_NOW - (day + rnd()) * DAY) / 1000) * 1000;
  };
  const insert = (table: string, cols: string) => {
    const st = db.prepare(`INSERT INTO ${table}(${cols}) VALUES(${cols.split(',').map(() => '?').join(',')})`);
    return (...v: Cell[]) => Number(st.run(...v).lastInsertRowid);
  };
  const addTest = insert('tests', 'id,name,class,first_seen,last_seen,repo');
  const addRun = insert('runs', 'source,key,repo,ci_run,attempt,sha,pr,branch,finished,tests,passed,failed,skipped,total_ms,changes,recorded');
  const addResult = insert('results', 'run_id,test_id,outcome,ms');
  const addFailure = insert('failures', 'run_id,test_id,message,label,reason');
  const addCiRun = insert('ci_runs', 'repo,run_id,attempt,workflow,event,reason,branch,sha,pr,status,conclusion,created_at,started_at,completed_at,queue_s,run_s,runner_s,recorded,compile_error,green_key');
  const addJob = insert('ci_jobs', 'repo,job_id,run_id,attempt,name,status,conclusion,created_at,started_at,completed_at,queue_s,run_s,cache_hit');
  const addStep = insert('ci_steps', 'repo,job_id,run_id,attempt,step_num,name,category,conclusion,started_at,completed_at,run_s');
  const addPr = insert('ci_prs', 'repo,pr,title,merge_sha,request,state,created_at,merged_at,updated_at,blames');
  const addCommit = insert('ci_main_commits', 'repo,sha,parents,at');
  const addVerdict = insert('main_verdicts', 'repo,sha,verdict,pr,at');

  for (let i = 1; i <= TESTS; i++) {
    addTest(i, i % 2 ? `ffu-sim::suite${i % 40}::case_${i}` : `Game.Tests.Suite${i % 40}.Case${i}`, `suite${i % 40}`, iso(FIXTURE_NOW - 40 * DAY), iso(FIXTURE_NOW), i % 2 ? FFU_REPO : GAME_REPO);
  }
  const testOf = (repo: string) => int(1, TESTS / 2) * 2 - (repo === FFU_REPO ? 1 : 0);
  const changes = 'crates/ffu-sim/src/belt.rs 0123456789abcdef\n'.repeat(75);

  let runId = 20_000_000_000;
  let jobId = 60_000_000_000;
  let key = 0;
  /** One recorded test run (a leg of a CI run, or a worker's local one) with its failures. */
  const record = (r: { source: string; repo: string | null; ciRun: number | null; attempt: number | null; sha: string; pr: number | null; at: number; tests: number; fails: Map<number, string | null> }) => {
    const id = addRun(r.source, `k${++key}`, r.repo, r.ciRun, r.attempt, r.sha, r.pr, 'b', iso(r.at), r.tests, r.tests - r.fails.size, r.fails.size, 0, r.tests * 5, changes.slice(0, int(0, 2870)), iso(r.at));
    for (const [t, label] of r.fails) {
      addFailure(id, t, `assertion failed ${'x'.repeat(150)}`, label, label === 'detect' ? 'fails on the change, passes without it' : null);
      addResult(id, t, 'fail', 5);
    }
    if (r.ciRun !== null) for (let k = 0; k < 20; k++) if (!r.fails.has(k * 7 + 1)) addResult(id, k * 7 + 1, 'pass', 5);
  };

  for (const shape of SHAPES) {
    const { repo } = shape;
    const prs = Array.from({ length: Math.round(shape.prs * scale) }, (_, i) => {
      const created = someTime();
      const merged = rnd() < 0.9 ? created + int(10, 60 * (rnd() < 0.1 ? 60 : 4)) * 60_000 : null;
      return { pr: i + 1, created, merged: merged !== null && merged < FIXTURE_NOW ? merged : null, sha: `${repo.slice(-3)}-m${i + 1}` };
    });
    const merges = prs.filter((p) => p.merged !== null).sort((a, b) => a.merged! - b.merged!);
    merges.forEach((m, i) => addCommit(repo, m.sha, merges[i - 1]?.sha ?? '', iso(m.merged!)));
    prs.forEach((p) => {
      const blamed = rnd() < 0.05 ? merges.filter((m) => m.merged! < p.created).slice(-int(1, 6))[0] : undefined;
      addPr(repo, p.pr, `PR ${p.pr}`, p.merged === null ? null : p.sha, `w${p.pr}`, p.merged === null ? 'open' : 'merged', iso(p.created), p.merged === null ? null : iso(p.merged), iso(p.merged ?? p.created), blamed ? JSON.stringify({ prs: [blamed.pr], tests: [], compile: rnd() < 0.2 }) : null);
    });

    const planned = shape.mix.flatMap((m) =>
      Array.from({ length: Math.round(m.n * scale) }, () => {
        const ofPr = m.reason === 'pr-gate' || m.reason === 'recheck' ? prs[int(0, prs.length - 1)]! : null;
        return { ...m, ofPr, at: ofPr ? ofPr.created + int(0, 90) * 60_000 : someTime() };
      }),
    );
    planned.sort((a, b) => a.at - b.at);

    /** The tests main is broken on, by the runs each stays red for. */
    const broken = new Map<number, number>();
    for (const p of planned) {
      if (p.at >= FIXTURE_NOW) continue;
      const main = p.reason === 'main-batch';
      const roll = rnd();
      let conclusion = roll < p.fail ? 'failure' : roll < p.fail + p.cancel ? 'cancelled' : 'success';
      let compile = false;
      if (main && conclusion === 'success') {
        for (const [t, left] of broken) left <= 1 ? broken.delete(t) : broken.set(t, left - 1);
        if (rnd() < shape.breakChance) for (let k = int(1, 4); k > 0; k--) broken.set(testOf(repo), int(1, 5));
        compile = rnd() < 0.004;
        if (broken.size || compile) conclusion = 'failure';
      }
      const sha = main ? (merges.findLast((m) => m.merged! <= p.at)?.sha ?? 'none') : p.ofPr ? `${repo.slice(-3)}-h${p.ofPr.pr}-${int(1, 2)}` : `s${runId}`;
      if (main && conclusion === 'failure' && rnd() < 0.3) {
        db.prepare('INSERT OR IGNORE INTO main_verdicts(repo, sha, verdict, pr, at) VALUES(?,?,?,?,?)').run(repo, sha, rnd() < 0.2 ? 'not reproduced' : 'culprit', merges.findLast((m) => m.merged! <= p.at)?.pr ?? null, iso(p.at));
      }
      const id = (runId += int(1, 50));
      const attempts = rnd() < 0.05 ? 2 : 1;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const at = p.at + (attempt - 1) * 20 * 60_000;
        const queue = int(0, 300);
        const ran = conclusion === 'cancelled' && rnd() < 0.5 ? 0 : int(60, 1800);
        const done = at + (queue + ran) * 1000;
        addCiRun(repo, id, attempt, p.workflow, main ? 'push' : 'pull_request', p.reason, main ? 'main' : 'b', sha, p.ofPr?.pr ?? null, 'completed', conclusion, iso(at), ran ? iso(at + queue * 1000) : null, iso(done), queue, ran, ran * 3, iso(done), compile ? 'error[E0308]: mismatched types' : null, !main && p.ofPr ? `key-${p.ofPr.pr}-${id % 2}` : null);
        const jobs = Math.max(1, Math.round(shape.jobs + int(-2, 2)));
        for (let j = 0; j < jobs; j++) {
          const jobRan = ran && int(Math.ceil(ran / 2), ran);
          const jid = ++jobId;
          const jobEnd = conclusion === 'failure' && j > 0 ? 'success' : conclusion;
          addJob(repo, jid, id, attempt, `${p.reason} job ${j}`, 'completed', jobEnd, iso(at), iso(at), iso(done), queue, jobRan, rnd() < 0.4 ? int(0, 1) : null);
          const steps = Math.round(shape.steps + int(-2, 2));
          for (let s = 0; s < steps; s++) {
            const category = STEP_KINDS[s % STEP_KINDS.length]!;
            addStep(repo, jid, id, attempt, s + 1, `step ${category}`, category, jobEnd === 'failure' && category === (compile ? 'compile' : 'test') ? 'failure' : 'success', iso(at), iso(done), jobRan && int(0, Math.ceil((2 * jobRan) / steps)));
          }
        }
        if (ran && (main || p.ofPr) && (conclusion === 'failure' || rnd() < 0.55)) {
          const fails = new Map<number, string | null>();
          if (conclusion === 'failure' && !compile) {
            if (main || rnd() < 0.2) for (const t of broken.keys()) fails.set(t, rnd() < 0.1 ? 'fp' : 'detect');
            if (!main) for (let k = int(1, 5); k > 0; k--) fails.set(testOf(repo), rnd() < 0.4 ? 'fp' : 'detect');
          }
          // Rows made before a run named its repository or its attempt have neither.
          const old = rnd() < 0.02;
          for (let leg = int(1, 2); leg > 0; leg--) {
            record({ source: main ? 'master-batch' : 'pr-gate', repo: old ? null : repo, ciRun: id, attempt: old ? null : attempt, sha, pr: p.ofPr?.pr ?? null, at: done, tests: leg === 1 ? 8700 : 200, fails: leg === 1 ? fails : new Map() });
          }
        }
      }
    }
    for (let i = Math.round((LOCAL_RUNS / 2) * scale); i > 0; i--) {
      const fails = new Map<number, string | null>();
      if (rnd() < 0.33) for (let k = int(1, 8); k > 0; k--) fails.set(testOf(repo), rnd() < 0.5 ? 'unknown' : null);
      record({ source: 'local', repo, ciRun: null, attempt: null, sha: 'local', pr: null, at: someTime(), tests: 50, fails });
    }
  }
  addVerdict(FFU_REPO, 'elsewhere', 'no culprit', null, iso(FIXTURE_NOW));
  db.exec('COMMIT');
  db.close();
  return h;
}
