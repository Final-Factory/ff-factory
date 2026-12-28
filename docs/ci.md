# CI: what fails and how to measure it

The workflows are `.github/workflows/`: `ci.yml` (typecheck, unit tests, web build, Playwright, gitleaks, commit
identities), `windows.yml` (the Windows-only tests, w910), `vm-scripts.yml` (shellcheck and dry runs, then the nested-VM
end to end), `worker-update.yml` (Windows and macOS installer runs), `rerun-lost-runner.yml` (re-runs a job whose
runner was lost, once) and `ops-socket.yml` (the ops worker's socket, and the Antigravity CLI in its unit, under real systemd: only when
their units, scripts, tests, server code or the lockfiles change, and weekly; w1102, w11734).

**What runs where** (w925, lothsahn: "3B"): a pull request runs the whole suite. A push to `main` runs only the secret
scan and the identity check, each push in its own concurrency group so a later merge never cancels it, the way
FinalFactory's `master` works (w1137: its one trunk; `develop` is retired). There is no branch protection or ruleset; the
portal's `ci:` gate and CI-read health read pull-request heads (`server/blockerWatch.ts`, `server/ciReadHealth.ts`), and
`fffctl update` by hand builds `origin/main` without asking CI (`deploy/vm/guest/fff-update`). The one reader of `main`'s
CI is the portal's automatic deploy (w1634, [ops-worker.md](ops-worker.md) "Automatic deploys"): it deploys a commit only
once its push runs and its pull request's runs have finished green. Still on `main`: the nightly VM
run and the daily whole Windows suite (schedules; who is told when one stays red: "A scheduled workflow that stays red" below). The whole suite on `main` by hand: `gh workflow run ci.yml --ref
main` (likewise `vm-scripts.yml`, `windows.yml -f all=true`, `worker-update.yml`, `dev-drive.yml`).

**A scheduled workflow that stays red** (w11716): a schedule's run on a trunk belongs to no pull request, so its failure
shows nowhere (`windows.yml`'s daily suite was red from 2026-12-17 to 12-27 before a person saw it, the last run without
running a test). The portal (`server/scheduledRuns.ts`) reads the finished scheduled runs on the trunk of ff-factory, ffu and
FinalFactory every 15 minutes, every workflow with a `schedule:`, new ones too:

- **Red twice in a row files one high priority request**, approved, in that repo, on the system payer's account; the
  dispatcher gives it to a worker like any other. It names the workflow, the first and the newest red run, and the newest
  one's failing jobs, steps and tests. One red run files nothing. An open request that already names one of those runs (its
  number or link in the title, brief or log) is taken as the request, with a note, and none is filed.
- **While it is open there is no second one.** Once it is done, two red runs started after that file another. One a person
  declined or cancelled stays quiet until the workflow has been green again.
- **Green again** is noted on the request and told to its worker, or to the dispatcher when none is on it. The request stays
  open: whoever has it closes it.
- Cancelled and skipped runs count neither way. **A green `windows.yml` run whose logs count no test is red**
  (`RUNS_TESTS`; it reads node's `ℹ tests N` summary, so a reporter without that line needs `testsCounted` changed).
- Not here: FinalFactory's `master-batch.yml`, whose own watch files for it (intake.md, "Master batch reds"); a schedule
  that stops running; runs started by hand. State: `<dataDir>/scheduled-runs.json`. The portal's log says `scheduled runs:`.

**CI scripts and runner tooling run on every OS** (lothsahn, 2026-11-29, w6996): a change to a workflow's scripts, a
runner's tooling or a gate on the runners is built for the Windows, macOS and Linux runners together, an OS left out only
for a missing capability the PR shows, and a fix found on one runner goes into the shared scripts
([worker-install.md](worker-install.md#one-build-for-every-worker-and-every-os-w6996)).

## What failed, 2026-09-26..10-10 (w922, measured)

373 failed or timed-out jobs (concurrency cancels left out): 37% real bugs, 36% flaky tests, 6% runner or mirror hangs,
21% lint, secret-scan and identity rules. 28% of pull-request head commits had at least one red job on the first try,
against 9% in FinalFactory, which runs one real check per commit where this repo runs about eight. The full table and the
plan are in w922's report.

Known causes, so a future failure can be named at once:

- **Windows, `coverage file is empty`**: Node's coverage on Windows; fixed in w906.
- **Playwright shard at 20 minutes in "Install browser system libraries"**: the Ubuntu mirror hung `apt-get update`
  (log ends at `azure.archive.ubuntu.com ... InRelease`). Each try gets 4 minutes; a try cut off has its `apt-get`
  ended (it holds dpkg's lock) and the second goes to Ubuntu's own archive instead of Azure's mirror (w922; w1194's move back
  to GitHub's runners lost the limit and w1758 put it back: 3 WebKit jobs hung there on 2026-10-22).
  `scripts/e2e-legs.test.ts` fails a ci.yml whose browser install has no time limit, cleanup or second try. On
  2026-11-11 archive.ubuntu.com hung too (run 43057579193), so since w3942 the browsers and their `.debs` come from a
  cache with no apt call (`scripts/playwright-browsers.sh`; `playwright-cache.yml` fills main's every day, keyed on the
  runner image). A hang there now means a cache miss: a new runner image before the day's fill, or a new Playwright
  version; the log's "came from the cache" notice is missing. A miss's second try goes to kernel.org's Ubuntu mirror first.
- **A job shown "in progress" after it finished**: GitHub never marked it completed (5 times in 14 days, all "Commit
  identities are noreply"; on #294 the run sat 89 minutes until it was re-run). Re-run the run. On 2026-10-22 it held two
  pull requests' runs (CI of #532, 14 minutes; "Worker update end to end" of #533, 40) with every job completed green,
  and `ff-pr merge` waits on the run's status: when `gh api repos/<repo>/actions/runs/<id>/jobs` shows every job
  completed and green, `gh pr merge <n> --merge --match-head-commit <head>` (w1758).
- **"Commit identities are noreply" on a manual run**: it checked main's 11 non-noreply commits of 2026-10-05/06 again;
  a manual run now checks only `origin/main..HEAD` (w922).
- **Nested VM, `error: Domain is already active`** at "10/12" of the second host install (7 in 14 days, all on the
  ubuntu-26.04 zvol host): `dom_state` piped `virsh domstate` into `head -n 1`; virsh writes its blank line in a second
  write, died of SIGPIPE when head had gone, pipefail made the answer "running" and "missing", and install.sh started the
  running VM. Not leftover state: every job has a fresh runner. Fixed in w759 (7b8ec37); against a fake virsh the old
  `dom_state` misread a running VM 147 times in 500, the new one 0 in 500 (w926, measured).
- **Nested VM, `cannot destroy 'fffci/fff-vm/disk0': dataset is busy`** at uninstall's "3/6 the disk" (5): the zvol stays
  busy a moment after QEMU lets it go; uninstall.sh now settles udev and tries for a minute (w537, 9843221).
- **Unit tests that failed only on a slow or loaded runner**, all fixed by 2026-10-09 (w926 checked every failure's commit
  against its fix: none came after it):
  - `durable.test.ts` "a steady stream of changes cannot postpone the write", `a recent version (2 of 100)` (9, Windows): a
    fixed 700 ms read while a slow fsync held the write (w636, f700b15). `durable.test.ts` also runs it with a 500 ms fsync
    on Linux, where the old test failed 40 of 40.
  - `machines.test.ts` "a bad token is refused", `the portal is unreachable right now` (3, Windows): the token file's
    fsync held up the daemon's 101 (w568, 3d56a5b). "a daemon stopping on purpose ... not redeployed", `[ 'mx' ]` (3): a
    reconnect in flight ended the hold (w513, e538e3e). "a portal answering 502", `generated asynchronous activity after
    the test ended ... read ECONNRESET` shown against the whole file (6): the fake portal had no handler for the daemon's
    reset (w753, 9db5f79).
  - `unitySlots.test.ts` crashed holder, dropped waiter and the CLI run (12, Windows): a 200 ms stale limit or 150 ms head
    start that a runner's stall reached (w636, f700b15). The "goes over its limit" failure (2, Linux, w469's own branch)
    was a real bug fixed before it merged, not a flake.
- **Unit-test flakes of 2026-10-11..22** (w1758; each failing commit checked for its fix with `git merge-base`):
  - fixed before w1758, every failure on a commit without the fix: `agentState.test.ts` w613/w656 "until tomorrow HH:MM"
    from 23:30 UTC (e0a4f6d6); `attachments.test.ts` resume `10000 !== 15000` (306d14d6); `agentHost.test.ts` w1469
    `meta: undefined` (fc71f7af); `machineVoice.test.ts` w615 `ENOTEMPTY` (ecc9d927).
  - `attachmentFlow.test.ts` "pc/alpha is busy" (still 12 of 32 under load after w1628's c9f39ccc): the ledger's
    status question (`Orchestrators.askStatus`, 3 s after a worker's turn without a `DONE:` or still-open line) landed
    mid-test. The test sets `statusAskDelayMs` out of reach and finds messages by their words.
  - `leftovers.test.ts` w1219 `status=0 Terminated`: `ff-leftovers end` ended its own pipeline's `tail` (forked, not yet
    exec'd, so a shell with the session). A product bug: `ownLeftovers` spares what the command's shells run beside it.
  - `opsWorkerPool.test.ts` `ENOENT ... ops-worker.jsonl` "after the test ended": the folder went before the ops
    worker's turn ended; the test stops it first.
  - `test-watchdog.test.ts` "a hung run": two node starts outlasted the 3 s deadline; a run that had not reached its hang
    goes again with a longer one.
  - How they were reproduced on a 16-core PC: 12 to 16 copies of the test at once beside 24 busy-loop node processes.
- **Playwright flakes of 2026-10-13..22** (w1758, PRs #529 and #532; flaky = passed on Playwright's retry or a re-run of the
  same commit, over 246 WebKit and 253 Chromium job attempts):
  - `scrollKeep` "the orchestrator chat keeps its place" (82, WebKit): other files' messages in the owner's chat; its own
    login since #523 (w1745).
  - `scrollKeep` "a block above drawn smaller ..." (9) and `freshness` "a chat scrolled up ..." (35): two page bugs, found
    with a scroll log (below). At the bottom, a layout-driven scroll event moved the last row a few px and the chat stopped
    following 236-248 px short of the end; scrolled up in WebKit, pictures above loaded without a scroll event and the
    remembered place went stale by 136 px. `Transcript.tsx` now tells the layout from the reader by their wheel, touch,
    pointer and keys, and keeps the remembered place to what is on screen.
  - `replies` reaction take-back (12) and `freshness` open question (8): a tap on a moving chat missed ("element is not
    stable", then no request). Both run on logins of their own (`replier`, `reloader`, e2e/server.ts).
  - `visual` "orchestrator home" (10): another test's notice bar took 35 px (1160x865 against 900); `.gbars` is hidden.
  - `read ECONNRESET` / `socket hang up` from `route.fetch` and `page.request` (5): Node's server closes an idle keep-alive
    socket after 5 s and Playwright's agent keeps its own forever; the e2e server waits 65 s.
  - `Test timeout of 30000ms exceeded` (4): passing WebKit tests took up to 30.2 s; the timeout is 60 s.
  - The browser install hung on the Ubuntu mirror until the job's 20 minutes (3 on 2026-10-22): see the first item.
- **`waitingAttach` "a question of your orchestrator takes ... a picked file" timed out on WebKit waiting for the file
  chooser** (w3945, run 43065049689, once in 120 runs scanned): the click on Attach files had completed (a click still
  pending is reported as `locator.click` with its call log; this one was `page.waitForEvent`). `waitingCards.spec.ts` ran
  beside it and added and answered cards on the same owner's Waiting on input tab, above this file's card, so the
  paperclip moved under the click: a page that grows a block above a button on mousedown reproduces it every time
  (`pointerdown`/`mousedown` on the button, `mouseup` on the block, `click` on `body`, no chooser, and Playwright says
  "click action done"), and a local stress of both files lost a click on Send the same way once in 80. The file's owner-tab
  tests run on a login of their own (`attacher`, e2e/server.ts).
- **`scrollKeep` "the Requests list keeps its scroll position" (mobile-chrome) and `toastHides` "the menus are clear"
  (mobile-safari)** (w11659, runs 52070257121, 52066379268, 52072316183), read from the traces in the run's
  `playwright-report-*` artifact:
  - `scrollKeep` read 501 for 500: a page bug. The new request's cost came just after the list was put back, its mono font
    made the row 0.56 px taller, and Chromium's scroll anchoring moved the list by 2 device pixels (500.73). `.work-sub
    .mono` no longer adds height. A request another file filed at that moment moved it a whole row (57 px), so the test's
    page takes no `work` events.
  - `toastHides`: the toast was in place. The phone's back arrow opens the owner's chat, by then 350 messages of other
    files, and drawing it held WebKit for 3.3 s: the one check inside the 1 s limit answered "clear" too late. The test's
    page gets the chat's last 6 events.
  - A limit on what the page does (here 1 s) also counts what the page is busy with: keep other files' data out of it.
- **Traps of a new e2e test** (w1831, PR #550; w6863, PR #1595):
  - `page.goto('/#/x')` on a page already at `/` only changes the hash: no load, so a speech fake or any other
    `addInitScript` added since never runs (w1831: the mic found no fake voice). `page.reload()` after it.
  - Files run in parallel against one server, so a new file that messages the `tester` login from `teammate` sees the
    unread marks and transcript lines of `orchestrators.spec.ts` doing the same: put such a test in that file (its tests
    run in order), or give it logins of its own (e2e/server.ts), and match its own lines by a `uniq()` tag.
  - The server changes records by itself (w6863, PR #1595): the blocker watch's tick marked every `new` request
    `undecided` up to 60 s after it was filed, so a test that asserts a request is untouched raced it (reconnectParts on
    WebKit). Set such derived fields where the record is saved (Store.putWork), not on a later tick. And a fixture that
    copies a live session (fleet.spec.ts `worker()`) clears what other tests write on it: the fake orchestrator's
    `lastResult` echoes their messages, and one ending in `?` made a copied worker wait on a person (fleet:623, w1521).
- **The daily whole-suite Windows run was red every day 2026-10-11..22** (w1758, PR #533), never a flake: POSIX file modes
  and `/` paths asserted on Windows (`appConfig`, `configMigration`, `ask`: what BEAST's run showed), a `.cmd` encoder
  stand-in Node will not spawn (`videoPreview`), the runner's long temp path pushing a brief over its size budget
  (`coordinatorContext`), a bench-queue stand-in left polling after a failed assert (the 15-minute hang of 2026-10-22), and
  w1755's C:-install rule (`installFolderFence`). A pull request runs only `.github/windows-tests.txt`; run the whole suite
  on a branch that touches shared test helpers: `gh workflow run windows.yml --ref <branch> -f all=true`.
- **The daily whole-suite Windows run was red every day from 2026-12-17** (w11713). Until 12-24 it ran and one to a few
  tests failed: `\` paths compared with `/`, a fake that did not know Windows' git flags, a test binary without `.exe`.
  From 12-25 no shard started node ("Argument list too long", exit 126): the test files' names had outgrown Windows'
  32,767 characters for one command line. The step gives node quoted patterns now (`scripts/windows-tests.test.ts`).
  A red step may have run no test: look for the shard's `tests N` line before you read its failures.
  Six shards then hit the 20-minute watchdog, so the whole suite has ten; a pull request's listed files keep six. To try a
  fix on Windows in a few minutes, run only its files: `gh workflow run windows.yml --ref <branch> -f files="<file> <file>"`.
  What had piled up: an absolute path given to `import()` or `--test-reporter` without `pathToFileURL`, and test folders
  left in the temp folder. A test's `t.after` hooks run in the order they were added, so a daemon shut down in a later
  hook wrote its state after the folder went; `tmpDir` (`server/testTmp.ts`) removes that at exit now. A child process must
  have ended before its folder is removed.
- **A Linux unit run that stalled whole** (once in 291 runs, 2026-10-22, run 39839493504 on main): the watchdog ended it
  at 10 minutes (a run takes 220 s median, 283 s at most) listing nearly every file's tests in flight since about 176 s
  in, so no single test hung; the cause is unknown (a guess: the runner itself stalled). Re-run it; if it comes back,
  look at what the files in flight share, not at the first one named.
- **Linux unit runs past the 10-minute watchdog, 2026-11-25** (w5619): a test file whose process outlives its tests holds
  one of the runner's 3 test workers (`node --test` runs availableParallelism-1 files at once) until it exits.
  `attachmentFlow.test.ts` lived 282 s past its 3 s of tests (a daemon download's 4 tries of a 60 s idle timer, after the
  test stopped the portal under it) and `procsBroker.test.ts` 61 s (a real 60 s SIGKILL timer), on a suite whose run had
  grown from 376 s median (2026-11-01, 339 files) to about 550 s (489 files), measured. The spec output is ordered by file,
  so the watchdog's in-flight list shows many files "running" behind a slow one: read the "Test files' time" step
  instead. It lists the slowest files (wall, their tests, the time after their tests) and fails on more than 45 s after
  a file's tests (`scripts/test-file-times.ts --check`): close the handle in the test (`t.mock.timers`, or wait for what
  the test started). Raise the watchdog only when the honest run (no file over the limit) passes it.
  The margin stayed thin: on 18 pull-request runs after the fix (2026-11-25, 10:42-11:47Z) the step took 408-541 s, most
  519-537 s (measured). So since w5679 the unit run is two shards on two runners (`node --test --test-shard=i/2`, the
  `unit` job); each shard's lcov is added up by the `coverage` job (`scripts/lcov-merge.ts`). Its line coverage equals one run's
  (92.37% on PR #1225's run and on main's last single run); functions and branches are matched by line, since node numbers
  them by what each process ran (a first merge by node's numbers read branches 79% against 87%), and come within about
  half a point on 40 files (measured locally) and 1.3 points on the whole suite (85.25% branches and 86.17% functions
  against 86.55% and 85.18% on main's last single run, an older commit). On PR #1225's runs the shards took 207 s and
  323 s, then 227 s and 319 s (measured): node deals the
  files out in turn, not by time. The other route, `--test-concurrency=4` on one runner, saved 60-100 s (measured in
  w5619's experiment; 8 failed): not enough for 150 s of headroom. If a shard nears 400 s, go to three.
  It went to three in w8173: by 2026-12-04 (776 files) the two shards took 7-9.8 min each on 60 jobs (measured), and 8
  jobs from 12-02 to 12-04 hit the watchdog on either shard. Four of them read "no test file has a process left": the
  run was not hung but at its end, 5-6 s after its last test line, where node's runner merges every file's coverage
  (20 s alone on 4 CPUs, against 4 s without coverage, measured locally) before it prints and exits; the job's runner had
  been about 20% slower than a passing one all the way through. The in-flight list then named 380 files "running": node
  24 sends a file's own entry no `test:pass`, only `test:complete`, which the reporter now reads too. If a shard nears
  400 s again, add a fourth.
  It went to four in w8987 and to five in w11267: on 2026-12-25 the four jobs took 338-624 s each over 16 runs in an
  hour (measured), and shard 2 of run 51704080924 hit the watchdog with no test failing. Its in-flight list named a
  `procsBroker.test.ts` test as running for 317 s, but that file's process had already ended: the test after it
  replaces `process.stdout.write`, which node also reports through, so the end of the one before was lost.
  It went to six in w11484: on 2026-12-26 the five jobs took 335-601 s each over 7 runs (measured), and run 51878726880
  hit the watchdog twice on shard 3 with no test failing.
  **The unit-test shards** (w11543): `scripts/test-shards.ts` deals the files out by the times recorded in
  `.github/unit-test-times.json`. Node's `--test-shard` dealt them in turn: in run 51883625217 (six shards) one shard got
  708 s of file time and another 1097 s, and the jobs took 278-398 s (measured). One file's time differs by up to half from run to run (measured), so take the
  times from three runs or more. A new file needs no entry; the coverage job
  fails on a test file no shard ran and warns when the shards have grown uneven. Then record the times again from a few
  green runs: each shard's times are its `unit-times-<shard>` artifact, one folder per run.

      gh run download <run> -R Final-Factory/ff-factory -p 'unit-times-*' -D "$TMPDIR/times-<run>"
      node scripts/test-shards.ts --record "$TMPDIR/times-<run>" ... -- server/*.test.ts scripts/*.test.ts scripts/worker/*.test.ts machine/*.test.ts

  The coverage merge at the end is not the cost: 3-5 s a shard (measured, same run). Node's compile cache
  (`NODE_COMPILE_CACHE`) saved 14% CPU on 59 files, but line coverage read 52.5% instead of 54.5%, so it is not used.
  What is used instead is `scripts/stripCache.ts` (`FF_STRIP_CACHE`): every test file is a process of its own, and one that
  loads the portal's code strips the types of about 640 files; a shard now does that once and the others read the result.
  50 short test files took 25 s of CPU instead of 40 s, with the same coverage but for the noise between two runs
  (measured). The text must be the one node makes itself, `sourceURL` line included, or the merge counts every line as run.
  Look at the slowest files first: `liveIdleDaemon` waited for two 30 s ticks (62 s, 7 s with the tick called), and
  `prepush` ran shellcheck over every script twice (measured).
  A file that alone takes most of a shard is split by topic, since node shards whole files (w5826): orchestrators.test.ts
  (481.7 s on Windows) became nine `server/orchestrators*.test.ts` of 44-110 s and machineSandboxes.test.ts (199.2 s) three
  of 75-91 s (measured, Windows run 45700790046). The helpers go to an exported `*TestKit.ts`, which, as a non-test file,
  needs its os.tmpdir use in `server/outsideWrites.test.ts`'s KNOWN list, and a Windows-listed file's pieces go into
  `.github/windows-tests.txt` and windows.yml's paths (`scripts/windows-tests.test.ts` checks both).
- **gitleaks `generic-api-key` in a test or doc**: every one in the window was a fake key in a fixture; add it to
  `.gitleaksignore` or make the fixture not look like a key.

## Before you push

`npm run prepush` (`scripts/prepush.ts`, w924) runs the typecheck, `deploy/vm/test/lint.sh --shellcheck-only`, gitleaks
on `origin/main..HEAD` and `scripts/check-identity.ts origin/main..HEAD`: 13.5 s on biscuit (measured). A missing
shellcheck or gitleaks (or bash, on Windows) skips that step with a `SKIPPED` line instead of failing; install them
(the package manager, or the release binaries) to
get the whole check. No git hook is installed: a sandbox is a worktree, so a hook would land in the hooks folder every
worktree and the person's own clone share, and would run on pushes nobody asked it for. `scripts/prepush.test.ts` plants a
shellcheck finding, a fake key and a personal email, and fails if the check misses any.

### No new synchronous call on the daemon's loop (w10397)

`scripts/check-sync-calls.ts` runs in CI's checks job on every pull request, and in `prepush`. It counts the `...Sync(` calls
in the changed files that `machine/daemon.ts` loads and fails when the branch adds more than it takes away: each one stops
the whole daemon while the disk is slow (LothDesktop: up to 62.9 s). Use `fs.promises`, or a check on a thread
(`startCheck` in `server/startChecks.ts`, `offLoop` in `server/fsChecks.ts`) when several calls must be one step. Where a
synchronous call is right (a thread, a helper process, start-up, a step nothing may come between), write why on its line or
the line above, `// sync-ok: <why>`, or once for a file that never runs on the loop, `// sync-ok-file: <why>`. It compares with
main as it is, not with a kept list, so main itself cannot fail it.

## npm audit

The `Secret scan and commit identities` job runs `node scripts/audit-gate.ts` on every pull request and every push to
main (w5519, finding 13 of the w5452 security audit; lothsahn: "npm audit fix plus an audit step in CI"). It runs
`npm audit --omit=dev --audit-level=high --json` in the repo root (the server) and in `web/`, from the lockfiles, and
fails on any high or critical advisory in a production dependency. An advisory's own severity counts: a package npm marks
high only because it depends on a vulnerable one is reported once, under the advisory itself. Dev dependencies are not
gated. Run it locally with `node scripts/audit-gate.ts`.

**When npm's audit service is down** (a 5xx from the registry, or no answer at all), the gate tries that project again
after 10, 30 and 60 seconds. If it is still down, the project is reported `NOT CHECKED` with a WARNING line and a
`::warning` annotation on the run, and the step passes (w7083): an outage on npm's side is not a finding about our
dependencies, and a red check there would hold every pull request, since a rerun of the job is refused. The next pull
request or push to main audits the whole tree again, so a skipped check is caught there. Any other npm error (a 4xx, no
lockfile, output it cannot parse) still fails the step.

When it fails, fix the dependency: `npm audit fix` in that folder, or bump the package by hand when the fix is a new
major (`npm install <pkg>@^<fixed>`), then run the tests the package touches. A transitive one that its parent pins
needs the parent bumped, or an `overrides` entry in that `package.json`.

**When no fix exists yet**, allow that one advisory in `.github/npm-audit-allow.json`:

```json
{
  "allow": [
    {
      "advisory": "GHSA-xxxx-xxxx-xxxx",
      "package": "lodash-es",
      "project": "web",
      "reason": "No fixed version yet; we never call _.template, the vulnerable function.",
      "request": "w1234",
      "until": "2027-01-31"
    }
  ]
}
```

An entry allows one advisory in one package in one project (`.` or `web`), nothing wider: there are no wildcards and no
severity switch. `reason` says why it is safe to wait, `request` names the request that allowed it, and `until` is at
most 90 days away. The gate fails on an expired entry (fix it, or renew it with a new reason) and on one that matches
nothing any more (the fix landed: delete it), so the file lists only what is still open. The person who allows one
says so in the pull request. `scripts/audit-gate.test.ts` holds these rules.

## Ports in tests

`node --test` runs the test files in parallel, so a port one test frees goes to the next one that asks. A server a test
starts listens on port 0 and reads its port back (`server.address()`); a portal it spawns does the same with `port: 0` in
its config and says the port in its log ("on http://127.0.0.1:<port> ", `server/index.ts`). A port that must be known
before the process starts, or kept across its restarts, comes from `reservePort` (`server/testPorts.ts`): below the OS's
ephemeral range, locked per process, checked free. Never listen on 0, close, and hand the number on: that is how
`crashRecovery.test.ts` died with EADDRINUSE on PR #335 (w1095). `server/testPorts.test.ts` fails on that pattern.

## Measuring

- The runs list caps a search at 1,000 results: `actions/runs?created=>=DATE` silently stops there (it reached back only
  4 of 14 days). Query one day at a time (`created=2026-10-06`) and page each.
- `runs/<id>/jobs?filter=all` gives every attempt's jobs, with the failing step's name.
- Before calling a failure a live flake, check its commit holds the newest fix to that test or script:
  `git merge-base --is-ancestor <fix> <failing sha>` (fetch `refs/pull/*/head` for deleted branches). w922's 14-day
  counts for machines, durable, unitySlots and the VM harness were all from commits before their fixes (w926).
- The REST budget is 5,000 calls an hour, shared by every agent on the account: w926's census (each day's runs, then
  `jobs` and `logs` for each) spent all of it in about 20 minutes and refused everyone's calls until the hour turned. Fetch
  only the runs you need (`?status=failure`, one workflow), keep the results in a file, and check
  `gh api -i repos/<repo> | grep -i x-ratelimit-remaining` (the `rate_limit` endpoint itself can read 5000 while it is 0).
- A failure that passed on the same commit and the same job name is flaky; a cancelled job whose run has a newer run on
  the same branch was cancelled by `concurrency` (on `main` too: 68 of 310 main commits never got a finished CI run).
- A job killed at its timeout keeps its log unless its runner was lost (`rerun-lost-runner.yml` tells the two apart).
- Count Playwright's own retries too: a job that passed can hold a test that failed once ("N flaky" in the list reporter's
  summary), and the job fails only when both tries do. The per-test census is in the logs, not in the job conclusions.
- **An e2e flake that only CI shows: instrument it on a draft pull request, don't guess** (w1758). PR #527 kept a ring
  buffer of the chat's scroll decisions in `Transcript.tsx`, printed it with the rows' positions when a test failed, and
  added `-rep` projects to playwright.config.ts (the same port and server, `testMatch` the spec, `repeatEach: 4`) so the
  spec ran 5 times beside the normal suite: one run showed both causes. Keep the log across a reload in sessionStorage when
  the test reloads. Close the draft unmerged.
