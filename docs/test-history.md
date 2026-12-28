# The per-test history (w4922)

lothsahn, w4922: "This should be built as a query able database so that we can look at which tests false positive the
most and fix them. And we can look at which tests never catch real bugs to consider removing tests that don't provide any
real coverage." And: "it should be stored on the portal and something the workers must update as they run tests. Please
built it into the harness so it's not just a rule that workers may forget to do."

The portal keeps every run of the game repo's tests in one SQLite database, `<dataDir>/test-history.db`
(`server/testHistory.ts`). For each run it records which tests passed and failed, how long they took, and what each
failure turned out to be. No agent records a run: every run gets in by code alone (lothsahn, w4922: "I don't want ai
agents having to remember or do work to ensure the runs appear" and "the actual test executions should be ingested
deterministically with every work order"). Orchestrators and workers query it with the `test_history` tool, and may add a
label by hand, recorded as theirs. The game repo's side is `Documentation/Test-History.md` there.

Since w7904 it also keeps the Rust tests of Final Factory Universe (Final-Factory/ffu) beside the game's (lothsahn: "record
FFU's tests in the ledger too: every PR, main and local run, with times and flaky labels"). Every test row carries its
repository (`tests.repo`), and `repo: "ffu"` narrows any query to FFU's tests. See [FFU's tests](#ffus-tests-w7904) below.

## Where the runs come from

| Source (`runs.source`) | What | How it arrives |
|---|---|---|
| `pr-gate` | the merge gate's `Test in editmode` on a pull request: the selected EditMode tests | `server/testHistoryCi.ts` downloads the run's "Test results for editmode" artifact (`editmode-results.xml`) |
| `release` | the same job on a push to master (a version bump): the whole EditMode suite | the same artifact, on a `push` run |
| `ci-other` | that job on any other event (a dispatch) | the same |
| `master-batch` | `master-batch.yml`: the whole suite at the batch tip, and the PlayMode smoke test | the "Master batch results" artifact: `00-full.xml`, `00-full-smoke.xml`, `verdict.json`, `coverage.json` |
| `local` | any run of the Unity test runner on a worker machine (MCP `run_tests`, the Test Runner window, a batch `-runTests`, `MergeGateTestRunner`), in a sandbox or any other project | the game repo's `Assets/Editor/TestHistoryRecorder.cs` writes `$FF_TEST_HISTORY_DIR/*.json` (w5616: for a sandbox's agent and editor, `$FF_WORKER_ROOT/test-history/<sandbox>/`, which the daemon makes), else `$FF_WORKER_ROOT/test-history/*.json`, else the project's `Library/FFTestHistory/`; the daemon (`machine/testHistorySpool.ts`) sends each file as `test_history`, the portal tags it with its request (below), answers `test_history_ack`, and the daemon deletes the file |

- **The CI collector** reads every 5 minutes, with the system payer's GitHub token, as the master batch watch does.
  - Each look downloads at most 12 artifacts, newest first.
  - It goes back `testHistory.backfillDays` (21, at most 90; `set_app_config`).
  - It never reads an artifact twice (`ci_seen`) and gives one up after 3 failed tries.
  - It changes nothing in CI and needs no new credential or FFBox setting.
  - The only CI cost is `coverage.json` in the master batch, 1.2 to 5.3 s per batch (measured).
- **A local run is on disk from its start.** The recorder writes `<name>.running.json` when the run starts and rewrites
  it at most once a minute as tests finish; the finished run replaces it with `<name>.json`. A running file untouched for
  2 hours (`STALE_MS`: the editor crashed, was killed, or a batch run died) is sent as it is, and the run is recorded with
  `verdict` "incomplete: N of M tests finished", even with no test finished. A run's two files share one key, so it is
  recorded once.
- **Every local run carries its request, or says it has none** (`runs.tagged`, `localRunTags`):
  - `session`: the record names the worker session that started it (`FF_SESSION_ID` of a worker's shell, or its temp
    folder `ffa-<session>`), a batch run's case; tagged with that session's requests;
  - `sandbox`: an editor run in a sandbox with one live worker as the run started: that worker and its requests;
  - `shared`: several live workers in that sandbox: all of them and all their requests;
  - "as the run started": the daemon announces a running file at first sight (`test_history_started`, within a minute
    of the run's start) and the portal keeps the sandbox's workers then (`run_starts`, `noteStart`); the finished
    record uses them, so a run whose record comes after its worker left the sandbox (stopped on a wait for CI, moved to
    other work, an incomplete run sent two hours later) keeps its request. Without a start (an older daemon, a run
    shorter than the daemon's minute) the workers when the record comes count;
  - `none`: no worker known (a person's own run, a project outside any sandbox with no session). `{query: "local_runs",
    untagged: true}` lists them.

  The daemon names a record's sandbox from its `project` path when the file came from the machine's spool, and leaves it
  empty for a project outside every sandbox (a temp worktree).
- **A master batch keeps only its failures in `results`.** At about 22,000 cases, some 30 times a day, its passes live in
  `test_days` only.
- **Not included:** the routes below marked no.

### Every route a test can be run by

| Route | Recorded | How, and the tag |
|---|---|---|
| MCP `run_tests` in a sandbox's editor | yes | recorder, machine spool; tagged `sandbox` (or `shared`) |
| The Test Runner window in a sandbox's editor | yes | the same |
| A batch `-runTests` under `unity-slot run`, with or without `-testResults` | yes | recorder (TestRunnerApi callbacks fire in batch mode); tagged `session` from the worker shell's `FF_SESSION_ID` |
| `MergeGateTestRunner` (the gate's list, locally) | yes | the same, as an editor or batch run |
| An editor or batch run in a temp worktree or clone in `$TMPDIR` | yes | machine spool (`FF_WORKER_ROOT`), no sandbox; tagged `session` when a worker's shell started it, else `none` |
| A run cut short (crash, kill, a hung editor restarted) | yes, as incomplete | the running file, after 2 hours |
| The PR gate's `Test in editmode` | yes | its artifact (`pr-gate`) |
| The master batch, full suite and PlayMode smoke | yes | its artifact (`master-batch`) |
| A release push's EditMode run | yes | its artifact (`release`) |
| A person's own editor outside FF Factory (no `FF_WORKER_ROOT`, not in a sandbox) | no | its file stays in that project's `Library/FFTestHistory/`, which no daemon reads |
| The game repo's `scripts/tests` (Python unittest), locally or in CI | no | not a Unity run; a recorder is separate work |
| FF Factory's own `npm test` | no | separate work |
| ffu's PR gate, and main's `check`, `check-oracle` and Windows `test` legs | yes (w7904) | their `ffu-test-results-*` artifacts ([FFU's tests](#ffus-tests-w7904)) |
| `cargo test` or `tools/run_tests_parallel.py` in an ffu slot, by a worker | yes (w7904) | the slot's cargo runner or `run_tests_parallel.py` writes to `$FF_TEST_HISTORY_DIR`; tagged `session` |
| ffu's other CI jobs (crosscheck, lavapipe, benches, nightly fuzz) | no | they run no libtest suite through `run_tests_parallel.py`; to record one, give it an upload step |
| `cargo test` in an ffu checkout outside a slot, or in a person's shell | no | there is no runner, or no `FF_TEST_HISTORY_DIR` |
| The nightly e2e | no | its intake keeps only a night's failing and flaky scenarios (`server/nightlyRules.ts` `NightlyReport`), with no passes or times |

**Where the daemon reads (w5616).** The per-slot write fence lets a sandbox write only its own folders, so the daemon gives
each sandbox agent and each sandbox's Unity editor `FF_TEST_HISTORY_DIR=<root>/test-history/<sandbox>` (`testHistorySlotDir`,
`machine/testHistorySpool.ts`) and makes that folder (`ensureOwnDir`, `machine/ownDir.ts`: a symlink or file a worker planted
at that name is replaced by a real folder). The spool reads the top folder `<root>/test-history/` (a person's or temp
worktree's run, and a recorder from before this change), then every subfolder with a valid sandbox name (the folder's name
is the sandbox; a link is not followed), then each sandbox's `Library/FFTestHistory/`; the delete after the portal's answer
looks in all of them. The recorder side (it prefers `FF_TEST_HISTORY_DIR`) is a separate game repo change; until it lands,
the recorder keeps writing the top folder, which the daemon still reads.

### Local runs after the split (w11632)

Since H4 a machine runs two daemons on one worker root: the hub's, and its full-profile child, the Final Factory cell's. Both
read the same spool, so each run went to whichever looked first. The hub's got no request, as Final Factory's workers are the
cell's. Now:

- **The cell's daemon sends them.** The hub's daemon leaves the spool alone while a full-profile child runs
  (`testHistoryTick`, `machine/daemon.ts`).
- **What still reaches the hub goes on to the cell** (an older daemon, a machine without the cell's daemon): the signed
  `POST /internal/test-history-run` (`server/testHistoryLocal.ts`), also for a run's start. The cell tags and stores it.
- **A run that cannot be stored now gets no answer.** The daemon deletes a file on any answer, `ok: false` included, and sends
  it again after 30 minutes without one. So `ok: false` is only for a record nothing can read; a cell that is down or older,
  or a failed write, is answered with silence and a line in the portal's log.
- **The hub's runs from between the split and this change move once.** A minute after its start the hub sends them (tried
  again every 10 minutes) and then sets `local_runs_moved` in its `meta`. A run is added once per key. Before the first one the
  cell copies its database to `test-history.db.before-w11632`; without room for that copy nothing is written. The copy is
  removed at the cell's first start after two weeks. A moved run is tagged by its session, or by who was in the sandbox as it
  started, else it stays `none`.

## FFU's tests (w7904)

**Names.** An FFU test is named `<package>/<target>::<module path>::<test>`, for example
`ffu-sim/ffu_sim::belt::tests::moves`. Its class is everything before the last `::`. Sometimes a binary fails without
naming a failing test: a crash, an abort, or the OOM killer. Then it is recorded as one failing
`<package>/<target>::(binary)` entry, with its exit.

**Times.** libtest times each test only with `-Z unstable-options --report-time`. That option is unstable, so
`RUSTC_BOOTSTRAP=1` is set in the test binary's own environment only; the compiler and the build never see it. The flags
are left off in two cases:
- a `harness = false` target (ffu-crash's `monitor`, ffu-crash-receiver's `route`);
- a caller that set libtest's output itself (`--format`, `--list`, `-q`, `-Z`).

**CI.** The writer is ffu's `tools/test_results.py` (ffu PR #1587).
- `tools/run_tests_parallel.py` writes one record per run to `$RUNNER_TEMP/ffu-test-results`.
- ci.yml uploads it as `ffu-test-results-<job>-<os>-<index>-<attempt>` after each step that runs it: the PR `gate`, and
  main's `check`, `check-oracle` and Windows `test`. The upload keeps it 30 days, runs `if: always()`, and is
  `continue-on-error`.
- No test runs twice, and no job is added.
- The collector lists ffu's artifacts unfiltered, because their names differ by job, and picks the ones with this prefix.
  ffu has its own budget of 12 downloads and 5 pages per look, so the game's artifacts never wait on ffu's.
- Each job empties `$RUNNER_TEMP/ffu-test-results` before its tests (w8158, ffu PR #1711). Before that fix, the Windows
  runners did not always empty their temp folder between jobs. Later artifacts carried earlier jobs' records again: one
  gate-gpu artifact from ffu-lothdesktop-2 held 34 records, and 33 of them were old.
- One record file is one run wherever it is found (w8158). The table `ci_files` maps each file name to the run it counted.
  The oldest artifact that holds a file is the one that wrote it, and only that copy is kept: a later artifact's copy is
  skipped, and an older artifact read after a later one replaces it. Its run key stays `gh:<artifact>:<file>`.
- `dedupeCiFiles` ran once per database (meta `ci_files_deduped`) on the copies stored before `ci_files`, and logged
  what it dropped. As measured on 2026-12-04, that was 1,244 runs out of 1,619 from 375 files, with 2,089 of 2,345 ffu
  CI failures. A dropped copy's cases come out of `test_days` by the whole record. When every copy of a file is a main
  run's, only its failures are known, so its passes stay in the day counts (`inexact` in the log line).
- `runs.mode` is the job and OS (`gate-Linux`).
- The source comes from `ffuSourceOf`:
  - a pull request's run is `pr-gate`;
  - a push to main, or a dispatch on main (the culprit job's verify run), is `master-batch`;
  - a push of a `v*` tag is `release`;
  - anything else is `ci-other`.

**Locally.** In an ffu slot, every binary cargo runs starts through FF Factory's runner, `machine/ffuTestRunner.ts`.
- `writeSlotCargoConfig` copies the runner to `<slot>/.cargo/ffu-test-runner.ts` and names it, with the node that runs the
  daemon and its flags, as the `[target.'cfg(all())'] runner` in the slot's `.cargo/config.toml`. It does this on every take
  and on every slot report the daemon makes (`ffu-slot list --json`, every few minutes), so after an update a held slot
  gets the new node path within minutes.
- The runner records a binary only when it is a libtest binary in `deps/` and `FF_TEST_HISTORY_DIR` is set (a worker's
  shell), and the caller set no output of its own (`--format`, `--list`, `-q`, `-Z`, `--bench`) and asked for no
  `--exact` test (cargo-nextest runs each test that way, in parallel: not recorded).
- A recorded binary gets the timing flags, so each result line gains its time (`ok <0.130s>`). Its stdout comes through
  a pipe, so libtest prints no colour; all of it is passed on as it comes, and the binary's exit code or signal is kept.
  `RUSTC_BOOTSTRAP=1` is in the binary's environment, so the processes a test starts inherit it.
- One record per `cargo test`: the first binary writes `<stamp>-<8 hex>.running.json` owned by cargo's pid (the runner's
  parent, read as the runner starts) with the checkout's fingerprint, and each later binary adds its tests to it while cargo
  runs. The daemon's spool sends it once that pid has exited and the file was not written for 10 s (it reads only the
  file's first bytes for the owner), or after two hours without a write. A binary that ends after its cargo was killed
  writes a finished record of its own.
- Anything else runs untouched: `cargo run`, doctests, a person's shell, a binary that is not libtest.
- `FF_FFU_TEST_RUNNER=off` turns the record off.
- `run_tests_parallel.py` runs the binaries itself, not through cargo's runner, so it writes its own record there.
- If a record fails to write, the binary's output and exit stay the same.
- The daemon's spool sends both kinds of record like any local run, tagged `session` by `FF_SESSION_ID`.

**How far back, and the gaps.**
- ffu's artifacts are listed newest first, 5 pages (500 artifacts) per look, and every look starts again from the newest
  (nothing reads the backfill mark it sets). ffu's CI made about 100 artifacts of every kind in 9 hours (measured 2026-12-03),
  so a look reaches back about two days: plenty while the portal looks every few minutes, but a portal down for longer
  than that misses the results in between.
- The culprit job's verdict is read by `server/ffuPostMerge.ts`'s watch, for red main runs it sees from the time the portal
  runs w7904's code. A red run it had already handled before then has no verdict in `main_verdicts`; its failures become
  `unknown` a day later.

**Labels.** A gate or local failure is labelled the same way as the game repo's (below), using ffu's paths.
- Test files: anything under a crate's `tests/` or `benches/`, a `tests.rs`, a `*_test.rs` or `*_tests.rs`, `fuzz/`, and
  the expected outputs: `golden/` (hashes, traces), a crate's `golden/` (images) and `lavapipe-captures/` (images).
- Game code: the rest of `crates/`, the data the engine loads (`art/`, `looks/`: the part of ffu's `gate_select.py` `DATA_DIRS` the engine loads),
  `Cargo.toml`, `Cargo.lock` and the toolchain files.
- A pull request's diff is taken against `main`.

A failure on main is labelled by the culprit job's verdict on that red run (w7728). `server/ffuPostMerge.ts` reads the job's
`POSTMERGE_VERDICT` line and keeps it in `main_verdicts`.

| Verdict | Label |
|---|---|
| `not reproduced` (the failed checks passed again at the same commit) | `fp` |
| a culprit was bisected (`named`, `reverted`, `already reverted`, `would revert`) | `detect`, naming its pull request |
| any other verdict | `unknown` |
| no verdict at that commit a day later | `unknown` |

A `superseded` verdict (w8718: the bisect ran no check, a newer red's bisect covers it) is not kept, so a failure at that
commit is `unknown` a day later unless another run judged the commit. The newer run's verdict is kept at its own commit.

The job judges the whole run, not each test. So a flaky test that fails in the same red run as a culprit's failure is
labelled `detect` too.

The master-line streak rule (w5465) holds per repository. The merge-gate tuning ([gate-tuning.md](gate-tuning.md)) reads
only the game repo's tests.

**Backfill.** ffu kept no per-test results before #1587, so there is no older FFU history to read. CI history starts with
the first CI run after ffu PR #1587 merged, `run_tests_parallel.py`'s local records with an ffu checkout that has #1587, and
`cargo test`'s local records with the first run after the portal and the machine's daemon updated to w7904.

## Labels

Every failure gets one label (`failures.label`). The labeller (`labelFailures`) runs after every CI look. An automatic
label never replaces one a person or worker set.

- **`fp` (false positive):**
  - the test passed again with nothing changed: a re-run at the same commit, the master batch's confirm run (its
    `flaky` list), or a local re-run with the same files;
  - or it passed after only test files or files outside the game changed (`Assets/Tests`, `Assets/TestsSlow`,
    `Assets/Scripts/PlayModeTests`, any `/Tests/` folder, `scripts/`, `.github/`, docs);
  - and in CI nothing else can have fixed it (`ciVerdict`, w11789): the passing run is the same CI run run again, or main
    stood still between the starts of the two runs (a pull request's run tests GitHub's merge of its head into main).
- **`detect` (correct failure detection):**
  - the master batch's bisect named the merge that broke it (`culprits`);
  - or the test passed again after only game code changed (`Assets/` outside the test folders, `Packages/`,
    `ProjectSettings/`).
- **`unknown`:**
  - both tests and game code changed;
  - the batch could not pin the failure (`unresolved`), or named it in no list;
  - a local run's branch base moved (origin/master was merged in);
  - in CI, main moved between the two runs or was merged into the branch, and nothing in the branch's own commits says
    what fixed it; or the stored main commits (`ci_main_commits`, kept 30 days) do not cover both runs after 3 days;
  - the change cannot be determined: 300 files or more changed, or GitHub has not got one of the commits (a force push);
  - in ffu, the source file that holds the failing test changed (its test module is in the file with the code);
  - a local run where the failing test's own source file (`<Class>.cs`) was dirty in the run's changes, or differed
    between the failing and the passing run: the worker was writing or editing that test, so its pass says nothing about
    flakiness (w5457: one such run gave all 4 tests of PanelsHiddenHintTest a 1-of-32 "flake");
  - or the test did not pass again on its line within 7 days.

  A stalled run (a test minutes slower than its median) stays counted: lothsahn, w5467: "Flaky tests in local runs still
  matter! We want the gents to go faster." Only the authoring rule above discounts a local failure.

  Known gap (w5457): a local failure from stale state (an asset reverted without a re-import, a probe built before
  recompiling) changes no file, so it still reads as "nothing changed" and stays `fp`; the runs record nothing that tells
  it apart. A worker relabels such a failure by hand (`set_label`). Labels already written are not recomputed: the
  labeller only decides pending failures (`relabel` below recomputes them).

  **A streak on the master line is no flake** (`labelStreaks`, w5465): a test that failed in 3 or more master-line
  batches in a row (master batches and release runs on master; one batch is one sha and finish time) loses its
  automatic `fp` labels, whatever each confirm said. They become `detect` when game code changed between the last
  failing batch and the next batch that ran without the failure, and `unknown` when it is still failing, only tests or
  other files changed, or the diff cannot be read. This is the one pass that rewrites labels already written. w5455
  found 195 such `fp` rows: 13 tests that `MinimapProbeTest` broke in 15 batches (2026-11-03 19:34 to 2026-11-04 02:14
  UTC) and one release run, each passing alone in the confirm, until #3130 (w3006) fixed the polluter. The master
  batch's confirm now catches such a case itself (`polluted` in `verdict.json`).

  The labeller never guesses.
- **pending** (`label IS NULL`): not decided yet.

**Which failures a pass looks at** (w11790, `decidableApart`): up to 500 of those it may be able to decide, oldest first.
These are the failures whose test passed later on its line, those past the 7-day wait, and the main batches'. One that a pass
could not decide (GitHub did not answer, main's commits are not stored that far yet) goes behind those not tried yet. Until
then a pass took the 500 oldest pending failures. Of 11,867 pending on 2026-12-28, 5,951 had a later pass; the rest only
waited, filled every pass, and labels came days late.

**What "passed again" and "what changed" mean, by source:**

- **A pull request's line** is its branch. A later CI run of the same branch is the next run (master batches excluded).
  What changed is GitHub's compare of the two commits themselves when only plain commits lie between them. When main was
  merged in or the branch was rebased it is the difference between the PR's own diff against main at the two heads, file by
  file. A head that is already in main has no diff against it, so then the change is unknown. When GitHub does not answer,
  the failure stays pending and the next pass asks again.
  Until w11789 only the diffs against main were read. The labeller often decides days later, when the pull request is
  merged: both diffs were then empty, which read as "nothing changed", so `fp`. ffu PR #2925's 71 gate failures were called
  false though its next commit fixed them. Of the 1,273 such labels stored on 2026-12-28, 8 had truly identical files.
  Only a pass on the OS that failed counts (w11789), for ffu's runs, whose mode names the OS. An `ffu-lint` test reads the
  repository's own files, so a changed test file, workflow, tool or doc makes it `unknown`; so does a local run without its commit.
- **A local line** is one machine, sandbox and branch. What changed is the difference between the two runs'
  fingerprints. Each run records every path that differs from the merge base with origin/master, with its blob hash.
- **The master batch** labels its own failures from `verdict.json`.

## Off the portal's loop

Recording a full suite (about 22,000 cases) once held the portal's event loop 1 to 13 s (w6415, stall profiles of
2026-11-27). Now:

- Every run is recorded in one writer thread (`server/testHistoryWriter.ts`, `TestHistory.addRunApart`), on its own
  connection. It runs `addRun`'s own code, one run at a time in the order the runs came, each in one transaction: a reader
  sees none of a run or all of it, and a run that fails part way leaves no row. The prune runs there too (`pruneApart`).
- A local run is acknowledged to its daemon only once it is committed, so the daemon sends the file again if it is not.
- The loop's own small writes (labels, `ci_seen`, meta, coverage, a run's start tags, `set_label`) wait until the
  writer thread is idle (`TestHistory.idle`), so they never wait for its lock on the loop.
- The ready-made queries, the labeller's list of failures to decide and the master-line streak reads run in a worker thread on a
  read-only connection (`allApart`). The labeller lets the loop run every 40 ms of its own work.

Measured on a 64 MB copy built for it (LothDesktop, 2026-11-27): a 22,000-case run took 16.7 s with a cold cache on the
loop the old way. In the writer thread the loop was held at most 29 ms.

## The tables

- `tests(id, name, class, categories, performance, first_seen, last_seen, repo)`: `performance` = tagged
  `[Category("Performance")]`. The ready-made queries leave these tests out unless `performance: true`. `repo` is
  `Final-Factory/FinalFactory` or `Final-Factory/ffu` (w7904). A database made before w7904 fills it with the game repo's.
- `main_verdicts(repo, sha, verdict, culprit, pr, why, at)`: ffu's culprit job's verdict for each red main commit (w7904).
- `runs(id, source, key, repo, ci_run, attempt, sha, base, pr, branch, machine, sandbox, requests, sessions, tagged,
  started, finished, mode, tests, passed, failed, skipped, total_ms, verdict, changes, url, recorded)`: `requests` and
  `sessions` are comma lists; `tagged` is how a local run's request was found (above); `verdict` starts "incomplete" for
  a run that never finished.
- `results(run_id, test_id, outcome, ms)`: kept 60 days, longer for a run with pending failures; a master batch's
  failures only.
- `test_days(day, source, test_id, runs, passes, fails, total_ms, max_ms)`: the rollup the queries count, kept 365 days.
- `failures(id, run_id, test_id, message, label, reason, labelled_by, labelled_at)`: kept for good. `labelled_by` is
  `auto`, `worker:<session>` or `person:<name> (<role> <session>)`.
- `coverage(class, type)`: each test class and the production types its file names, from the newest master batch's
  `coverage.json` (`scripts/test_select.py`).
- `meta(k, v)`: `recorded_since`, `ci_oldest`, `coverage_sha`, and the gate tuning's `gate_tuning_baseline` and
  `gate_tuning_handled`.
- `gate_tuning(day, at, summary, json)`: the daily merge-gate tuning's result, one row a day ([gate-tuning.md](gate-tuning.md)).
- `ci_runs`, `ci_reason_changes` (w10868: a relabelled run's old reason), `ci_jobs`, `ci_steps`, `ci_prs`, `ci_markers`, `ci_metric_history` (w10240): automated CI run/job/step/PR telemetry, trend markers, and daily active-metric snapshots for `Final-Factory/ffu` and `Final-Factory/FinalFactory` ([ci-metrics.md](ci-metrics.md)). `ci_main_commits` (w10994) holds main's commits with their parents, kept 30 d. `ci_runs.compile_error` is a red main run's compile error from its logs, `ci_runs.reruns` its runner's rerun-alone verdicts (w10822), `ci_runs.environment` the tests that failed only for a full or hung graphics card (w11629) and `ci_prs.blames` the pull requests a fix names as the cause (JSON), both for `ci_breaks` (w10304). Retention: steps 60 d, jobs 180 d, runs/PRs/markers/history 365 d.

## Querying

Orchestrators (dispatcher, personal, remote) and workers have the `test_history` tool (group `ledger`). Every query reads
only; `set_label` is its one write.

| Call | Answers |
|---|---|
| `{query: "summary"}` | runs per repository and source, labels, since when |
| `{query: "slowest", repo: "ffu"}` | any query narrowed to one repository: `ffu`, `FinalFactory` or `owner/name` (w7904); without it, both |
| `{query: "slowest", limit: 10}` | slowest by average time |
| `{query: "false_positives", byRate: true, minRuns: 5, limit: 10}` | most false positives by rate (leave out byRate for count) |
| `{query: "detections", limit: 10}` | most correct detections |
| `{query: "never_caught", days: 30, limit: 20}` | tests with no `detect` in the window, ranked by total run time, with run count, first seen and the types their class covers |
| `{query: "failures", label: "pending"}` | failures, newest first, with machine, sandbox and request |
| `{query: "test", test: "BeltTest"}` | one test's runs per day and source |
| `{query: "local_runs", request: "w4922"}` | one request's local runs, with how each was tagged and any incomplete verdict; `untagged: true` for the runs with no request |
| `{query: "set_label", failureId: 123, label: "fp", reason: "passed on a re-run at the same commit"}` | a hand label (below) |
| `{query: "gate_tuning"}` | the daily merge-gate tuning's newest summary: tests the gate missed and what was filed to pull them in, and the always-run checks proposed to move out, with runs, span, time and the crown-jewel flag ([gate-tuning.md](gate-tuning.md)) |
| `{query: "ci_scoreboard", repo: "ffu"}` | CI metrics scoreboard (w10240): today (24 h) vs previous 7 d, change, top causes by runner-hours, PR speed split, optional `compareDate`/`comparePr` before/after, and trend markers ([ci-metrics.md](ci-metrics.md); registry in `shared/ciMetrics.ts`) |
| `{query: "ci_breaks", repo: "ffu", days: 7}` | distinct main-line break incidents classified into w10154's 4 classes with culprit PR, failing test/step, red hours, and runner-hours |
| `{query: "ci_mark", repo: "ffu", comparePr: 3006, reason: "..."}` | mark a merged change on the CI trend for before/after comparison (`ci_markers` lists them) |
| `{query: "sql", sql: "SELECT ..."}` | one read-only SELECT (or WITH), at most 200 rows, stopped after 10 s |

**On a portal-only hub (H4) every query and write goes to the Final Factory cell** (w11630, `server/testHistoryCell.ts`):
CI's runs and workers' local runs are recorded there, and the hub's own `test-history.db` stopped at the split. A cell that is
down or older than w11630 is an error, never an old answer. [How local runs get there](#local-runs-after-the-split-w11632).

`sources` limits any query to some sources (`["pr-gate", "master-batch"]`), and `days` sets the window (30).

**`never_caught` only suggests.** A test that caught nothing in a month may still guard something rare. Read
`first_seen`: a test recorded for a week has had little chance. Removing or changing a test is a person's decision.

Example SQL:

```sql
-- the false-positive rate per test class over the last 30 days, gate and batch only
SELECT t.class, sum(f.label = 'fp') AS fp, (SELECT sum(runs) FROM test_days d JOIN tests x ON x.id = d.test_id
  WHERE x.class = t.class AND d.day >= date('now', '-30 days')) AS runs
FROM failures f JOIN tests t ON t.id = f.test_id JOIN runs r ON r.id = f.run_id
WHERE r.finished >= date('now', '-30 days') AND r.source IN ('pr-gate', 'master-batch')
GROUP BY t.class ORDER BY fp DESC LIMIT 20

-- what one request's local runs ran
SELECT finished, sandbox, tests, passed, failed, total_ms FROM runs WHERE source = 'local' AND ',' || requests || ',' LIKE '%,w4922,%'

-- the merge gate's time per pull request
SELECT pr, count(*) AS runs, round(sum(total_ms) / 60000.0, 1) AS minutes FROM runs WHERE source = 'pr-gate' GROUP BY pr ORDER BY minutes DESC LIMIT 10
```

## Labels by hand

lothsahn, w4922: "I realize some notes and classifications may come workers." A worker or an orchestrator may label a
failure with `set_label` (`failureId` from `{query: "failures"}`, `label` fp, detect or unknown, and a `reason`). The
portal records who set it in `labelled_by`, from the caller, never from the arguments (`Agents.testHistoryText`):

- a worker: `worker:<session>`;
- an orchestrator: `person:<its person> (<role> <session>)`; the dispatcher, which has no one person, `person:unconfirmed
  (dispatcher <session>)`.

Ranks: the labeller (`auto`) < a worker < a person. A label replaces one of the same or a lower rank, so the labeller never
replaces a hand label and a worker never replaces a person's. `false_positives` and `detections` show `by_worker` and
`by_person`, the counts set by hand; `labelled_by = 'auto'` in SQL keeps only the labeller's.

`{query: "relabel", days: 30}` recomputes the labeller's own labels with today's rules: local `fp` (w5467), and CI labels
that a comparison with main decided (w11789). It reports how many change, from what to what, and the 7-day `fp` count before
and after. It is a dry run unless `dryRun: false`, which writes, logs each change in `relabel_log` and names its `batch`;
`{query: "relabel", batch, dryRun: false}` undoes that batch. Hand labels are never touched. A failure whose two commits
GitHub did not answer for keeps its label and is counted as unread; run it again for those.
