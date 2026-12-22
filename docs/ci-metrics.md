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
- `{ "query": "ci_breaks", "repo": "ffu", "days": 7 }` — distinct main-line break incidents classified into w10154's 4 classes (`gate did not run the test`, `clash with a newer merge`, `infrastructure`, `flaky`), with culprit PR, failing test/step, break->detect->fix time, red hours, and runner-hours.
- `{ "query": "ci_mark", "repo": "ffu", "comparePr": 3006, "reason": "w10154 fast recheck gate" }` — marks a merged change on the trend so its before/after impact can be checked in one click on the portal page or via `ci_scoreboard`.
- `{ "query": "ci_markers", "repo": "ffu" }` — lists saved trend markers.
- `{ "query": "sql", "sql": "SELECT ..." }` — ad-hoc read-only SQL over `ci_runs`, `ci_jobs`, `ci_steps`, `ci_prs`, `ci_markers`, `ci_metric_history` alongside `runs`, `failures`, `tests`, and `main_verdicts`.

## Where metrics are defined (add or retire in one place)

All scoreboard metrics are defined in one shared registry: **[`shared/ciMetrics.ts`](../shared/ciMetrics.ts)** (`CI_METRICS`).

Each metric documents:
- `goal`: the optimization goal it serves;
- `decision`: the concrete engineering or scheduling decision it informs (metrics that inform no decision are omitted);
- `status`: `'active'` or `'retired'` (with optional `retiredAt` and `retiredReason`).

To **add** a metric: add one entry to `CI_METRICS` in `shared/ciMetrics.ts` and populate its value in `deriveWindowSnapshot` (`server/ciMetrics.ts`).
To **retire** a metric: set `status: 'retired'` (with `retiredAt` and `retiredReason`) in `shared/ciMetrics.ts`. The daily job immediately stops collecting new snapshots of it and the scoreboard/portal UI stops displaying it, while its historical rows in `ci_metric_history` remain readable (via `includeRetired: true` or SQL) until normal 365-day retention clean-up.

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
