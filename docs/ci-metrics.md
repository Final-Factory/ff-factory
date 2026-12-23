# CI Metrics, Scoreboard, and Daily Regression Check (w10240)

The portal automatically collects every completed GitHub Actions workflow run's jobs, steps, and PR metadata for both **`Final-Factory/ffu`** and **`Final-Factory/FinalFactory`** into the existing per-test SQLite database (`<dataDir>/test-history.db`, [test-history.md](test-history.md)). No agent or model turn is needed to record runs.

## One-line query for orchestrators and workers

Use the existing `test_history` tool:

```json
{ "query": "ci_scoreboard", "repo": "ffu" }
```

This single cheap query returns:
- **Today (last 24 h)** vs **previous 7 days**, with absolute/percent change and status (`better` / `worse` / `flat`);
- **Top causes by runner-hours** (main-break causes, cancellations, repeats, flaky reruns, broken-main failures, and step categories);
- **PR speed breakdown** (median & p90 opened -> merged, split into runner wait, build, tests, reruns, and red-main wait);
- **Before / after comparison** when `compareDate: "2026-12-22"` or `comparePr: 3006` (plus optional `days: 3` for `±3d`) is passed;
- **Recent trend markers** and (when `includeRetired: true`) retained history of retired metrics.

Companion queries on `test_history`:
- `{ "query": "ci_breaks", "repo": "ffu", "days": 7 }` — distinct main-line break incidents classified into w10154's 4 classes (`gate did not run the test`, `clash with a newer merge`, `infrastructure`, `flaky`), with culprit PR, failing test/step, break->detect->fix time, red hours, and runner-hours ([how a break is counted](#how-a-main-break-is-counted-and-whose-it-is-w10304)).
- `{ "query": "ci_mark", "repo": "ffu", "comparePr": 3006, "reason": "w10154 fast recheck gate" }` — marks a merged change on the trend so its before/after impact can be checked in one click on the portal page or via `ci_scoreboard`.
- `{ "query": "ci_markers", "repo": "ffu" }` — lists saved trend markers.
- `{ "query": "sql", "sql": "SELECT ..." }` — ad-hoc read-only SQL over `ci_runs`, `ci_jobs`, `ci_steps`, `ci_prs`, `ci_markers`, `ci_metric_history` alongside `runs`, `failures`, `tests`, and `main_verdicts`.

## How a main break is counted and whose it is (w10304)

`server/mainBreaks.ts` derives the breaks from the recorded main batches, each workflow on its own (ffu's hash check goes
green on every merge while the full batch stays red):

- **One break** is a test that goes red and stays red until a batch runs it green, however many batches that takes. It
  belongs to the first red batch. A red batch without the test ends the break only if it ran as many test legs of that size
  as the batch that failed; one cut short does not. Tests that go red in the same batch are one break unless a fix blames
  different pull requests for them.
- **Whose it is**, first that applies: the pull request a merged fix or revert of that test names as the cause (its title,
  first lines, or under a "Cause" heading; of two that clash, the last merged; `ci_prs.blames`); the one pull request new in
  the first red batch that a fix merged meanwhile blames; the culprit job's verdict on the first red commit; the pull request
  that commit merged. So a row can change once the fix merges. Write "since #N" or a `## Cause` naming it in a fix.
- **A compile error on main is a clash with a newer merge.** The collector reads the failed jobs' logs of each red main run
  of the last 14 days once (`ci_runs.compile_error`: null = not read yet, empty = none) and the row shows the error.
- A batch red for two breaks splits its runner-hours between them, and main's red hours count an overlap once. A break that
  began before the window (up to 3 days) is listed as "before the window" and not counted in the scoreboard's breaks.

The rules only change these reports: the gate's test choice, every threshold and the culprit job's reverts are as before.

## Where metrics are defined (add or retire in one place)

All scoreboard metrics are defined in one shared registry: **[`shared/ciMetrics.ts`](../shared/ciMetrics.ts)** (`CI_METRICS`).

Each metric documents:
- `goal`: the optimization goal it serves;
- `decision`: the concrete engineering or scheduling decision it informs (metrics that inform no decision are omitted);
- `status`: `'active'` or `'retired'` (with optional `retiredAt` and `retiredReason`).

To **add** a metric: add one entry to `CI_METRICS` in `shared/ciMetrics.ts` and populate its value in `deriveWindowSnapshot` (`server/ciMetrics.ts`).
To **retire** a metric: set `status: 'retired'` (with `retiredAt` and `retiredReason`) in `shared/ciMetrics.ts`. The daily job immediately stops collecting new snapshots of it and the scoreboard/portal UI stops displaying it, while its historical rows in `ci_metric_history` remain readable (via `includeRetired: true` or SQL) until normal 365-day retention clean-up.

## Keeping the scoreboard fast (w10318)

The history database has no planner statistics (`ANALYZE` is never run), so SQLite guesses, and for a run's jobs or steps it guesses the
primary key: it then reads all the repository's jobs once per run. A query that joins `ci_runs` to `ci_jobs` or `ci_steps` therefore says
`CROSS JOIN` (keep this order) and `INDEXED BY ci_jobs_run` / `ci_steps_run`. Look at a new query with `EXPLAIN QUERY PLAN` first:
`SEARCH ci_jobs ... (repo=?)` is the slow form. `server/ciScoreboardSpeed.test.ts` refuses it, and any whole-table scan, and checks that the
figures stay the same on the fixture of `server/ciScoreboardFixture.ts`. A change that means to move a figure updates the hashes there.

Each read's answer also waits for a turn of the portal's busy main thread (about 0.1 s live), so ask for everything that does not depend on
an earlier answer at once (`Promise.all`) and never loop over breaks or days with an `await` per read. The same test counts the turns.

## Portal page

Open **Dispatcher -> CI** (`web/src/components/CiMetrics.tsx`) for the compact scoreboard, daily trend bar charts with marked changes, before/after comparator by `#PR` or `YYYY-MM-DD`, top cost causes, and recent main breaks.

## How w10223, w10073, and the daily FFU test-suite audit use it

- **w10223 (w10154 48h after-check):** run `test_history {query: "ci_scoreboard", repo: "ffu", comparePr: 3038, days: 2}` and `test_history {query: "ci_breaks", repo: "ffu", days: 3}`, plus SQL on `ci_runs WHERE reason = 'recheck'` and `ci_jobs.cache_hit` for `.ffu-green` hit rates.
- **w10073 (dispatcher throughput & token efficiency):** run `test_history {query: "ci_scoreboard", repo: "ffu", compareDate: "2026-12-22", days: 2}` (and `repo: "FinalFactory"`) for PR opened->merged median/p90, queue wait, and agent CI turns/tokens per merged PR.
- **Daily FFU test-suite audit (e.g. w10143):** run `test_history {query: "ci_scoreboard", repo: "ffu"}` and `test_history {query: "ci_breaks", repo: "ffu", days: 2}` alongside `slowest` and `false_positives` to link test runtime and flakes directly to runner-hours and main breaks.

## Collection, retention, and daily regression check

- **Collector (`server/ciMetricsCollect.ts`):** runs every 5 min with conditional ETag requests (`ghGet`), backs off below `GH_LOW_REMAINING` (500), uses day-sliced backfill (`created=YYYY-MM-DD`) to avoid GitHub's 1,000-result pagination cap, and writes off-loop through `server/testHistoryWriter.ts`.
- **Bounded storage (`TestHistory.prune`):** `ci_steps` 60 days, `ci_jobs` 180 days, `ci_runs` / `ci_prs` / `ci_markers` / `ci_metric_history` 365 days.
- **Daily check (`server/ciMetricsDaily.ts`):** runs once a day (default 09:00 UTC), snapshots active metrics into `ci_metric_history`, and compares the last 24 h against the previous 7 days. Silent on normal days; files at most 1 de-duplicated fix request per repo per day (capped at 2/day total) with measured evidence when a metric clearly worsens or a single break cause exceeds threshold. Never auto-changes gates, runners, or tests.
