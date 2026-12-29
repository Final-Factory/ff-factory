# CI Metrics, Scoreboard, and Daily Regression Check (w10240)

The portal automatically collects every completed GitHub Actions workflow run's jobs, steps, and PR metadata for both **`Final-Factory/ffu`** and **`Final-Factory/FinalFactory`** into the existing per-test SQLite database (`<dataDir>/test-history.db`, [test-history.md](test-history.md)). No agent or model turn is needed to record runs.

**After the split (H4) the numbers live in the Final Factory cell (w11630).** The collector runs where the project
features run: on a portal-only hub that is the `final-factory` cell, whose `test-history.db` it fills. The hub's
`test_history` tool asks that cell (`POST /internal/test-history`, `server/testHistoryCell.ts`) and the hub's
`/api/ci-metrics/*` go on to it (`server/h4Forward.ts`). If the cell does not answer, the tool says so; it never shows the
hub's old copy, which ends at the split.

## One-line query for orchestrators and workers

Use the existing `test_history` tool:

```json
{ "query": "ci_scoreboard", "repo": "ffu" }
```

This single cheap query returns:
- **Today (last 24 h)** vs **previous 7 days**, with absolute/percent change and status (`better` / `worse` / `flat`);
- **Top causes by runner-hours** (main-break causes, cancellations, repeats, flaky reruns, broken-main failures, and step categories);
- **PR speed breakdown** (median & p90 opened -> merged, split into runner wait, held back, build, tests, reruns, and red-main wait). Held back is the time with no
  gate going after one was cancelled: the CI queue holding the pull request back, or its worker not having pushed yet (w10941);
- **Before / after comparison** when `compareDate: "2026-12-22"` or `comparePr: 3006` (plus optional `days: 3` for `±3d`) is passed;
- **Recent trend markers** and (when `includeRetired: true`) retained history of retired metrics.

Companion queries on `test_history`:
- `{ "query": "ci_breaks", "repo": "ffu", "days": 7 }` — distinct main-line break incidents classified into 6 classes (`gate did not run the test`, `clash with a newer merge`, `compiles on one OS only`, `infrastructure`, `flaky`, `ran out of time`), with culprit PR, failing test/step, break->detect->fix time, red hours, and runner-hours ([how a break is counted](#how-a-main-break-is-counted-and-whose-it-is-w10304)).
- `{ "query": "ci_mark", "repo": "ffu", "comparePr": 3006, "reason": "w10154 fast recheck gate" }` — marks a merged change on the trend so its before/after impact can be checked in one click on the portal page or via `ci_scoreboard`.
- `{ "query": "ci_markers", "repo": "ffu" }` — lists saved trend markers.
- `{ "query": "sql", "sql": "SELECT ..." }` — ad-hoc read-only SQL over `ci_runs`, `ci_jobs`, `ci_steps`, `ci_prs`, `ci_markers`, `ci_metric_history` alongside `runs`, `failures`, `tests`, and `main_verdicts`.

## How a main break is counted and whose it is (w10304)

`server/mainBreaks.ts` derives the breaks from the recorded main batches, each workflow on its own (ffu's hash check goes
green on every merge while the full batch stays red):

- **One break** is a test that goes red and stays red until a batch runs it green, however many batches that takes. It
  belongs to the first red batch. A red batch without the test ends the break only if it ran as many test legs of that size
  as the batch that failed; one cut short does not. Tests that go red in the same batch are one break unless a fix blames
  different pull requests for them. A compile error is always a break of its own, and overlapping breaks of one established
  pull request are joined. So this is not one break per cause: two unrelated tests that first go red in one batch are one
  break until a fix blames another pull request for one of them.
- **Whose it is**, first that applies: the pull request a merged fix or revert of that test names as the cause (its title,
  first lines, or under a "Cause" heading; of two that clash, the last merged; `ci_prs.blames`); the one pull request new in
  the first red batch that a fix merged meanwhile blames; the culprit job's verdict on the first red commit. With none of
  these it reads `not established` (w10822): the merge at the head of the batch is never named as the culprit. So a row can change once the fix merges. Write "since #N" or a `## Cause` naming it in a fix.
- **A cancelled main-batch run with at least one failed or timed-out job counts as red** (w11824). When a main batch already had a failing or timed-out job and was later cancelled (for example while another job waited for an offline runner), `server/mainBreaks.ts` counts it as red for the break list and cause attribution, and `server/testHistory.ts` (`unreadRedMainRuns`) reads its failed/timed-out and green job logs. A cancelled run with no failed or timed-out job stays ignored, a cancelled run never counts as green or as covering merges, and its cancelled jobs never count as red. Stored daily snapshots in `ci_metric_history` are recounted once so old and new windows compare alike.
- **A run without ffu's `check (Linux)` says nothing about the Linux graphics card tests** (w11800, `server/linuxGpuRun.ts`).
  While biscuit, the only CI computer with a Linux graphics card, is offline, ffu's `ci.yml` leaves that job out on main
  (ffu#3942) and the run can still pass. Such a run never repairs a break that was red on that job only, so that break stays
  open until the job runs green again, and the missing job is never a break. A test that was red on another system too is
  repaired as before.
- **A compile error on main is a clash with a newer merge (unless it compiled on another OS, below); an OOM / SIGKILL machine kill with no failed test is infrastructure.**
  The collector reads the failed jobs' logs of each red main run of the last 14 days once (`ci_runs.compile_error` and
  `ci_runs.machine_kill`: null = not read yet, empty = none) and the row shows the error or classifies it as infrastructure.
- **False-positive flakes do not hijack a mixed break.** When a red batch has both `fp`-labelled failures and non-`fp`
  failures, `failedTestsOf` puts the real failures first so an `fp` flake does not replace the headline test or gate check.
- **A failure that passed again alone and blocked nothing is not a break** (w11782). ffu's runner writes `FFU-FLAKY {json}` for
  each test it ran again; one with `"blocks": false` and a verdict other than `broken` failed no job. The collector keeps those
  apart (`nonBlocking` in `ci_runs.reruns`, JSON), and they are in neither break count: `ci_breaks` lists them as
  `flaky (blocked nothing)`, one row per batch they began in with no red hours or runner-hours, and the scoreboard counts them
  in the flaky figures only. Every leg the test failed on must say so. A failure with no such line, one cut short or one
  without `blocks` counts as a break. Before 2026-12-28 these counted in the any-cause figure, so do not compare that figure
  across the change. (Runs read before it kept only `passed`, which stands in for `nonBlocking` there.)
- **When only such flakes failed by name**, the row shows what else made the batch red: a machine kill, or the step that failed.
- **A test that failed again alone is flaky only** when it was red in one batch and another main batch within 14 days failed it
  and still went green (w10822). That one stays in the any-cause count.
- **A compile error does not hide the flakes beside it** (w11782). ffu's logs are read for reruns past a compile error, the
  green test jobs' too. Runs of the last 14 days that were read before are read once more.
- **Code that compiles on one OS only is its own cause** (`compiles on one OS only`, w11782), not a clash: main did not compile
  in a job on one OS (`check (Linux)`) while the same job on another OS ran its tests. The gate ran on one OS and could not have
  seen it. It counts as caused by a merge. In run 52235013354 (2026-12-28) a constant used only on Windows failed the Linux
  build after the gate of ffu #3873 had run on Windows alone.
- **Gate missed or clash** (w11155). A clash with a newer merge needs main not compiling (a compile error, or a build step
  that failed, not timed out, with no failed test), or an established culprit whose own green gate ran the test (or was stale
  and recorded no tests). An established culprit with a green gate is one too when a build step failed beside the tests. With
  no culprit any other row reads `gate did not run the test`: a default, not a finding; the gate of the merge at the head of
  the batch is not looked at. A culprit's gate that ran the test only on another OS than main is red on did not run it, unless
  the test failed on the gate's OS too between the merge and the fix (then the code clashes, not the OS). The OS is the end of
  the leg's `runs.mode` (`gate-linux-Linux`); a leg that names none changes nothing. Skipped tests do not count, nor do
  failures labelled `fp`, except the automatic label of a pull request's gate that passed the test again only after the fix
  merged (red because of main, no flake; with no known fix, after the last red batch began). It can be wrong both ways: a
  clash behind a Linux-only gate reads as missed when main is red on Windows alone and no Linux run repeats it before the fix,
  and another pull request that broke the test on the gate's OS meanwhile makes it a clash.
- **"Not reproduced" does not make a test flaky that failed again alone** (w11155): neither the verdict nor the `fp` label the
  labeller sets from it counts for a run whose own rerun failed (an `fp` a person or worker set does). The culprit job runs on
  another runner, so a test that fails for what one job's machine lacks passes there. `limited_checks` (2026-12-24) needed a
  `python3` that pull request gates put on PATH and main's `test` job did not.
- **A step time-limit hit is its own cause (`ran out of time`), excluded from caused-by-a-merge** (w11419). The collector reads the runner's or GitHub Actions' own time-limit message (`ci_runs.step_timeout`, JSON: never from duration alone), along with the test programs/tests still running when cut off. Consecutive red runs with the same step and same cause collapse into one break unless a green full run lies between them (even when another job had a test that failed and then passed alone). A true hang caused by a merge is not hidden: if the same test or program is cut off in two consecutive runs, or a named test failed before the limit, it stays a real break.
- **A cause is read from the step that failed, never from a test that passed** (w11744, `shared/ciLog.ts`). Tests print faults
  on purpose ("ffu: the GPU is out of memory", a planted golden difference), so what a test program printed counts for nothing
  once it says `test result: ok`, and only the failed step's lines count when the job's step times or the log's exit code mark
  say which one failed. ffu's temp leak check (`tools/check_temp_leaks.sh`) is a cause of its own, with the entries it named
  (`ci_runs.temp_leak`: null = not read yet, empty = none). When no line tells, the cause is said to be not known.
- **A full or hung graphics card is infrastructure** (w11629). ffu's test runner writes `FFU_ENVIRONMENT_FAILURE gpu-out-of-memory:`
  or `gpu-hung-on-a-full-card:` under a GPU test program that failed for its machine. The collector keeps which tests failed only
  in such programs (`ci_runs.environment`, JSON: null = not read yet, empty = none). Those tests are not blamed, and a red run
  with nothing else failing is infrastructure. It stays a code break when the same test also failed without the marker in another
  job, or when the job has another failure the marker does not explain (another test program, doctests, a second failed step);
  the break then names that failure. The suite's own time limit beside the marker is not another failure: the hang used up the
  time. A compile error counts whatever the marker says. A test only the card failed neither starts nor ends a break, so one that
  was broken before stays one break. If a log of the run cannot be read, the result is the one without this rule and the row says
  `log not readable`. This changes blame only: main still counts as red, and no merge gate, hold or alert reads the cause.
- **Two counts, side by side** (w10822, w11419): `breaks_per_merged_pr_pct` counts every red cause except flakes that blocked nothing (w11782);
  `merge_breaks_per_merged_pr_pct` leaves out flaky tests, infrastructure, and step time-limit hits. The second is lower because of how it counts, not
  because main got better: compare each only with itself.
- **Covered merges** (w10994): both rates above divide by every merge of the window, also those main was not tested with yet, so
  they read low while a batch is still running. The lines "Over covered merges only" give the same break counts over the
  **covered** merges. A merge is covered when the head of a **full main run that finished green or red** has it as an ancestor
  (its merge commit, by the commits' parents, never by times). What covers nothing: a cancelled run; a run of another workflow
  (ffu's `mainhash.yml` and `batch.yml`); a run of the full workflow that only decided there was nothing to run (under 600
  runner-seconds: those took 19 to 121, real batches 1,224 and more, 2026-12-10 to 12-24). The full workflows are ffu's `ci.yml`
  and the game's `master-batch.yml`. Beside the rates: how many merges are not covered yet, how long ago the oldest of them
  merged, and the median and p90 minutes from a merge to the end of the first run that covered it (covered merges only, so the
  ones still waiting are not in it). Only merges into main (the game's master) count, so the game's total can be below its
  merged PRs, which include pre-1.0. "Prev 7d" is judged by what is known now. Before/after comparisons, the daily trend and the
  metric history have the old rates only. The code is `server/mergeCoverage.ts`.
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

Above the scoreboard it says whether ffu main's newest full run was green or red (w11800). If that run had no result of
`check (Linux)`, the line adds "Linux graphics card tests not run (biscuit offline) since <time>": the time the last
`check (Linux)` that passed or failed completed, from `ci_jobs`. It names biscuit only when the run's own `linux-gpu` job
passed and `check (Windows)` is there; otherwise it says the reason is not known. The text scoreboard, `ci_breaks`, the
daily regression brief, the trunk hold's messages and the `[ffu main RED]` message say the same. All of it comes from job
data the collector already stores, or from at most one read of a run's jobs when a hold is decided, never from a page view.

## How w10223, w10073, and the daily FFU test-suite audit use it

- **w10223 (w10154 48h after-check):** run `test_history {query: "ci_scoreboard", repo: "ffu", comparePr: 3038, days: 2}` and `test_history {query: "ci_breaks", repo: "ffu", days: 3}`, plus the SQL and the baseline in "Repeat runs of an ffu pull request" below.
- **w10073 (dispatcher throughput & token efficiency):** run `test_history {query: "ci_scoreboard", repo: "ffu", compareDate: "2026-12-22", days: 2}` (and `repo: "FinalFactory"`) for PR opened->merged median/p90, queue wait, and agent CI turns/tokens per merged PR.
- **Daily FFU test-suite audit (e.g. w10143):** run `test_history {query: "ci_scoreboard", repo: "ffu"}` and `test_history {query: "ci_breaks", repo: "ffu", days: 2}` alongside `slowest` and `false_positives` to link test runtime and flakes directly to runner-hours and main breaks.

## Repeat runs of an ffu pull request (w10400, for w10223)

**What the fields mean.** `ci_runs.reason = 'recheck'`: this change (the same `green_key`) had already passed on this pull
request. It does not say the gate took its quick mode. Until w10400 it also held every run whose head commit was
"Merge branch 'main'". w10868 relabelled those rows `pr-gate` once, by the present rule, from the stored jobs, steps and keys
(`relabelRechecks`), so `reason` compares across that day; figures by reason read before it differ. Each changed row's old reason
is in `ci_reason_changes` (`repo, run_id, attempt, old_reason, new_reason, why, at`); the rows left undecided are in the portal's
log. No value in `ci_metric_history` moved: every daily metric counts `pr-gate` and `recheck` together. `ci_jobs.cache_hit` is not null when the earlier green's mark was found.
Rows from before w10400 hold 0 for that, because actions/cache answers `cache-hit: false` for a restore by key prefix, the only
kind ffu does: the scoreboard's 0 % was wrong. A mark the API recovered shows only in runs with the `mark=` step (ffu's w10400
pull request), so in older ones it counts as a miss.

**The mode of a run** is in a step's name, `green_reuse.py said mode=<reuse|quick|full> mark=<cache|api|none>`:

```sql
SELECT s.name, j.conclusion, count(*) AS runs, round(sum(j.run_s) / 3600.0, 1) AS runner_h, round(avg(j.run_s) / 60.0, 1) AS mean_min
  FROM ci_runs r CROSS JOIN ci_jobs j INDEXED BY ci_jobs_run ON j.repo = r.repo AND j.run_id = r.run_id AND j.attempt = r.attempt
  CROSS JOIN ci_steps s INDEXED BY ci_steps_run ON s.repo = r.repo AND s.run_id = r.run_id AND s.attempt = r.attempt
 WHERE r.repo = 'Final-Factory/ffu' AND r.created_at >= '<from>' AND j.name = 'gate' AND s.name LIKE 'green_reuse.py said mode=%'
 GROUP BY s.name, j.conclusion
```

**Finished gate runs labelled `recheck`, by cause** (measured, 2026-12-21 10:30Z to 12-23 about 10:40Z, 238 runs, about 57 runner-hours;
"before" means a finished run inside that window):

| Cause | Green | Failed | Runner-hours | Mode |
|---|---|---|---|---|
| No finished run before: a first gate, mislabelled | 53 | 30 | 20.4 | full |
| New change after a failure (the author's fix) | 37 | 13 | 12.1 | full |
| New change after a green | 19 | 2 | 4.9 | full |
| Same change after a failure | 11 | 3 | 3.0 | full |
| Same change after a green | 66 | 4 | 17.0 | quick |

**Before, same change after a green** (measured, 2026-12-22 15:15Z to 12-23 07:05Z, 73 runs, another query of the same table):
median 12.8 min, mean 14.6 min, 17.7 runner-hours in 16 h. Medians by computer: FFBox (loth2400) 14.6 (31 runs), biscuit 4.8 (10),
LothLaptop 11.7 (19), BEAST 17.5 (13). The mark was restored in 56 of 73; 14 of the 17 others ran on FFBox, whose container could
not unpack a mark saved on Windows (file owner), so the API recovered it.

**Why they were slow.** Quick mode narrowed the tests only: it built and linted all 27 crates, about two thirds of the job. Of 62
quick runs replayed from their logs through the new rule (build only what both the pull request and main's move reach), 1 needs
no build, 14 need 1 to 3 crates, 21 need 4 to 11, 20 need 12 to 20 and 6 need all. The 4 that failed keep the crate that was red.

**After, 24 hours** (measured, w10400's check for w10223: runs created 2026-12-23 13:50Z, when ffu#3164 merged, to 12-24 13:50Z;
finished `gate` jobs of pull requests, sorted by an earlier green or failed run with the same `green_key`, not by `reason`; the 73 runs
before, sorted the same way, are all true repeats):

| Same change after a green | Before: runs | Median min | Runner-h per run | After: runs | Median min | Runner-h per run |
|---|---|---|---|---|---|---|
| All | 73 | 12.8 | 0.243 | 105 | 9.3 | 0.194 |
| FFBox (loth2400) | 31 | 14.6 | 0.251 | 47 | 9.2 | 0.161 |
| LothLaptop | 19 | 11.7 | 0.229 | 28 | 8.0 | 0.164 |
| BEAST | 13 | 17.5 | 0.350 | 18 | 18.9 | 0.377 |
| biscuit | 10 | 4.8 | 0.106 | 12 | 5.9 | 0.122 |

- The control: all other gates of pull requests went from a median 14.9 min (125 runs, 0.279 h each) to 13.6 (269, 0.266 h). Other build
  changes landed in the same days (ffu#3126 and w10332's later work), so not all of the repeat runs' gain is ffu#3164's.
- BEAST and biscuit show no gain. Two of BEAST's 18 (runs 51517867949 and 51560959092, 1.75 h) hung after their build in a check beside
  it until the 50-minute limit; ffu#3403 (w10979) fixed that. Without them all repeats cost 0.181 h each.
- All 105 took quick mode with `mark=cache`: no miss, no API fallback, no full reuse. FFBox restores marks saved on Windows.

| Cause, after | Green | Failed | Runner-hours | Mode |
|---|---|---|---|---|
| Same change after a green | 99 | 6 | 20.4 | quick |
| Same change after a failure | 3 | 1 | 1.2 | full |
| New change after a green | 24 | 7 | 9.0 | full (1 grouped) |
| New change after a failure, no green yet | 37 | 10 | 14.3 | full |
| First gate | 132 | 55 | 47.1 | full |
| Grouped check of two pull requests (`pr` null) | 13 | 1 | 4.0 | quick |

**Did quick mode let anything through?** None found. Of its 6 failures 4 were a test or a compile error in a crate it still builds, 2 the
hang above. The one main break in the window blamed on a merge (ffu#3107, a clash with a newer merge) had a full gate last.

### Where a repeat run's build time goes (w11143)

Source: the job logs of the repeat runs created 2026-12-23T14:56Z to 12-24T21:17Z that finished their build. Build is cargo's own
"Finished" time, median seconds (longest). "Cold" means 30 or more outside crates compiled, the sign of an empty or useless `target/`.
Single-PR repeats only; the 28 grouped ones are left out.

| Computer | Before ffu#3166 (12-24T15:10Z): runs | Build | Cold | After: runs | Build | Cold |
|---|---|---|---|---|---|---|
| FFBox (loth2400) | 52 | 396 (816) | 0 | 5 | 870 (941) | 5 |
| LothLaptop | 29 | 353 (539) | 1 | 9 | 503 (549) | 1 |
| BEAST | 18 | 764 (1201) | 1 | 5 | 934 (999) | 1 |
| biscuit | 13 | 237 (364) | 0 | 0 | | |

- **Warm runs are slow because main moves `ffu-sim`.** 109 of 114 warm single-PR repeats compiled it again, and nearly every crate
  waits for it. Main had 138 versions of the three `ffu-sim*` crates in 358 merges (12-22T10:00Z to 12-24T22:10Z).
- **FFBox was cold after ffu#3166.** That change altered the linker flags, and FFBox refused to save the rebuilt check-oracle cache at
  17:03Z, so its gates kept restoring one that no longer matched. The likely cause (inferred: the refusals fit the identity check's
  120 s limit) is that the check did not look at runs GitHub lists as `pending`. ffbox#117, merged 12-24T22:06Z, makes it look.
- **Building fewer crates would not shorten the chain.** 94 of the 109 test `ffu-client`, the end of the chain. Repeats that built 3
  crates took a median 334 s on FFBox and 308 s on LothLaptop, against 438 s and 448 s for 17 crates (few runs, different PRs). The
  crates left out would still need a type check, or a clash like run 51416084454's gets through.
- **Reusing main's own `ffu-sim` build would not move the median.** In 73 of the 133 warm repeats that compiled `ffu-sim` (grouped ones
  included) the PR had not changed it. Main's commit is known for 54: no finished batch of main had built that version, and at most 19
  had a batch that began 20 minutes or more before. FFBox's `ffcompilecache` cannot supply it today either: it lets only a `push` to main
  write, and main's batch has been a `workflow_dispatch` since w8666.

**After the repair (24-hour check, read 12-26T18:00Z).** Source: `ci_steps`, the gate's test build step, successful single-PR repeats
by job start. Median seconds of the step, and median minutes of the whole job. FFBox's cache was replaced at 12-24T22:50Z.

| Computer | Before ffu#3166: runs | Build | Job | Cold cache (15:10Z to 22:50Z): runs | Build | Job | After repair: runs | Build | Job |
|---|---|---|---|---|---|---|---|---|---|
| FFBox (loth2400) | 51 | 397 | 9.7 | 8 | 805 | 17.1 | 52 | 422 | 10.3 |
| LothLaptop | 30 | 365 | 8.0 | 13 | 506 | 11.0 | 55 | 527 | 10.9 |
| BEAST | 17 | 764 | 17.6 | 7 | 958 | 36.5 | 48 | 435 | 10.0 |
| biscuit | 13 | 240 | 5.9 | 0 | | | 18 | 224 | 4.4 |
| LothDesktop | 0 | | | 0 | | | 19 | 470 | 9.6 |
| All | 111 | 396 | 9.7 | 28 | 655 | 14.8 | 192 | 443 | 10.1 |

- **The repair ended the cold builds, and did not take repeats below their earlier level.** The logs of 80 of the 192 (the slowest of
  each computer, and most of LothLaptop's) show 2 cold builds: one on biscuit (947 s), and the first gate job of the new runner
  `ffu-lothlaptop-2` (564 s). None was on FFBox. All 80 compiled `ffu-sim` again.
- **FFBox has accepted every cache save since ffbox#117:** 8 of 8 in the rebuilds of 12-25 and 12-26.
- **LothLaptop is slower partly because its gates now share it.** Before 12-24T15:10Z every repeat built there alone (356 s). A second
  runner took its first job at 12-24T16:24Z: since then a repeat that shared the computer for at least a quarter of its build took
  about 525 to 560 s (57 runs), and one that did not took 429 s (15 runs). The rest of the rise is not explained.
- **BEAST's fall is not this change.** Its cause was not measured. ffu#3671 (build gate admission) and ffu#3703 (wide repeats also on
  Linux) merged on 12-25.

## Collection, retention, and daily regression check

- **Collector (`server/ciMetricsCollect.ts`):** runs every 5 min with conditional ETag requests (`ghGet`), backs off below `GH_LOW_REMAINING` (500), reads the newest 100 completed runs of the trunk apart from the newest 100 of the repository (a main batch of two hours is past the latter before it completes), uses day-sliced backfill (`created=YYYY-MM-DD`) to avoid GitHub's 1,000-result pagination cap, reads slices of six hours of the past again on every look for the runs those pages never show (w10272: a run that completed, or was run again, after 100 newer ones; the last two days about every 20 min, the rest of the backfill window about every 10 h, with the earlier attempts of a run that was run again), and writes off-loop through `server/testHistoryWriter.ts`.
- **Main's commits (`ci_main_commits`, w10994):** when a finished full run is new, the collector reads the commits up to its head, back to the first one already kept: a page or two of 100 for each such run, about 12 a day in ffu, and once about 10 days of them (about 70 pages for ffu, 80 at most). The scoreboard itself asks GitHub nothing.
- **Bounded storage (`TestHistory.prune`):** `ci_main_commits` 30 days, `ci_steps` 60 days, `ci_jobs` 180 days, `ci_runs` / `ci_reason_changes` / `ci_prs` / `ci_markers` / `ci_metric_history` 365 days.
- **Daily check (`server/ciMetricsDaily.ts`):** runs once a day (default 09:00 UTC), snapshots active metrics into `ci_metric_history`, and compares the last 24 h against the previous 7 days. Silent on normal days; files at most 1 de-duplicated fix request per repo per day (capped at 2/day total) with measured evidence when a metric clearly worsens or a single break cause exceeds threshold. Never auto-changes gates, runners, or tests.

### Agent turns per merged PR (w11699)

`agent_ci_turns_per_pr` and `agent_ci_tokens_per_pr` take a request's worker turns times its after-push share
([spend.md](spend.md), "The phase split"): the work on each pull request after its own push, up to its merge.
`agent_other_turns_per_pr` is the rest after a session's first push: work after a merge, and building the next pull request.
A request's turns are shared by all its merged pull requests; before w11699 each of them counted the whole request.
Both changes lower the after-push figures without any saving, so read them only between dates on the same side of the marker.
