# Contributing

Thanks for looking. This is a tool built for one team's workflow and shared as-is, so please open
an issue before a large change to check it fits.

## Development

```bash
npm ci && npm ci --prefix web
npm run typecheck && npm --prefix web run typecheck
npm --prefix web run build                 # the server serves web/dist
```

A throwaway `config.json` (set `FFSB_CONFIG` to its path) pointing `repo.url` at a local bare repo
and `unity.editorPath` at nothing is enough to run everything except Unity. See the Development
section of the README. Node 23.6 or newer runs the TypeScript directly; there is no build step for
the server.

On a worker machine with Node 22.6 to 23.5 (the worker install needs only 22.6+), `npm test` and `npm run prepush` fail with
`ERR_UNKNOWN_FILE_EXTENSION ".ts"`: add the flag yourself, `node --experimental-strip-types --no-warnings --test server/x.test.ts`
and `NODE_OPTIONS="--experimental-strip-types --no-warnings" node scripts/prepush.ts` (measured on lothdesktop, Node 22.17,
w1109). There, nine tests also fail on a clean `main` (file modes on Windows, the watchdog, agentHost, crashRecovery, the
prepush identity test): compare a failure with `main` before you chase it; CI on Linux is the judge. In a clone inside a game
sandbox, the sandbox's guard refuses `git checkout -b` while its Unity editor runs: make the branch with `git branch <name>` and
`git symbolic-ref HEAD refs/heads/<name>` (same commit), or `git worktree add <dir> -b <name> origin/main`.

**The tests never see a credential** (w1519, w1584). A worker's environment holds its person's vault token as `GH_TOKEN`; w1519's
first run printed it into the worker's transcript through a failing assertion. `npm test` and `npm run test:coverage` load
`scripts/testEnv.ts` first, which deletes every credential variable (by name, or by a token-shaped value), so they are safe to
run as they are. A single file run by hand gets the same with `node --import ./scripts/testEnv.ts --test server/x.test.ts`.
A test that needs a token sets a fake one (`ghp_` plus a repeated `FAKE`, built at run time so gitleaks passes it), and code
that would read `process.env` gets `env: {}` or fake values.

## Tests

CI runs everything below on every pull request to `main`; a push to `main` runs only the secret scan and the identity
check (w925)
([.github/workflows/ci.yml](.github/workflows/ci.yml)).

### Unit tests

```bash
npm test                  # node --test server/*.test.ts scripts/*.test.ts scripts/worker/*.test.ts machine/*.test.ts
npm run test:coverage     # the same, with a coverage table (node's built-in coverage)
node --import ./scripts/testEnv.ts --test server/guard.test.ts    # one file: never without the guard (w11783)
```

Tests live next to the code as `*.test.ts` and use `node:test`. CI runs every test on Linux (`ci.yml`; PowerShell 7
runs the scripts' tests that need no Windows, `server/testPowershell.ts`). The Windows job (`windows.yml`) runs only the
files in `.github/windows-tests.txt`, each with what it covers and why it needs Windows (PowerShell 5.1, CIM, scheduled
tasks, robocopy, taskkill, named pipes), and only when a pull request touches one of them or what they cover (w910). A
test that needs Windows goes in that list, with its files in `windows.yml`'s paths; `scripts/windows-tests.test.ts`
fails a Windows-only test left out, and a covered file missing from the paths. Prefer a test Linux can run: pass the
platform in, or run the script under pwsh. `server/agentSession.test.ts` shows how to test session behaviour without Claude: it swaps
the Agent SDK's `query()` for the scripted fake in `e2e/fakeAgent.ts` (`setQueryForTesting`).

A test that starts one of our programs (`unitySlots.ts`, `benchQueue.ts`, `evalCli.ts`, `agentHost.ts`) gives it
`testChildEnv({ ... })` (`server/testChildEnv.ts`), never `{ ...process.env }`: it takes this computer's daemon out of the
environment, and the program ends when the test run does, a stopped one included. A run without the guard is refused by
the daemon's client (`machine/daemonRpc.ts`, `bareTestRun`), with an error naming `npm test` (w11783).

The portal VM's shell tests (`deploy/vm/test/*.test.sh`, which `lint.sh` runs in CI) need bash, jq, GNU coreutils and
flock. On a Windows worker, run them in WSL (`wsl.exe -d Ubuntu -- bash <script>`, with `MSYS_NO_PATHCONV=1` from Git
Bash), from a clone with `core.autocrlf false`: Git for Windows' default CRLF checkout breaks every script. A WSL without
jq takes jq's release binary, checked against its `sha256sum.txt`, on `PATH` (w1420).

Tests with a machine (`server/testMachine.ts`, a real daemon with git worktrees) share two rules (w759):

- **A sandbox's git is what the daemon's git look reports**: set it with `TestMachine.gitLook(name, { branch, pr })` and
  wait for the portal to have it. Written straight into the portal's machine record, the daemon's next report of the
  sandbox takes it away again, whenever that comes (on Windows under load, often mid-test).
- **Nothing still runs in a folder that is being deleted.** `TestMachine.stop()` waits for the git the daemon's pool
  started (a `git -C <worktree>` sits in that folder, and Windows refuses to delete a folder a live process is in:
  `EPERM, Permission denied`). `rmSync`'s `maxRetries` does not cover it on Node before 24.21 / 26.8: those retry
  EBUSY, ENOTEMPTY and EPERM but not Windows' access-denied (`std::errc::permission_denied`), and wait 0 ms between tries
  (nodejs/node#64698). CI runs Node 24.21 or later; a Windows PC with an older Node shows the failures CI does not.

Two more rules from flakes (w858, corrected by w906):

- **A test and the code under it read one clock.** `ledgerSweep.test.ts` dated its requests against a fixed NOW and the
  ledger's own rules (`updateProblem`: no reopening a request closed more than 7 days ago) read the wall clock, so two
  tests failed on main from the day NOW was a week old. Pin the code's clock (`o.now = () => new Date(NOW)`) or date
  everything from `Date.now()`. Never write the month or year into an expected string that the code builds from `new Date()`.
  `SKEW_DAYS=30 node --import ./scripts/clock-skew.mjs --test server/<file>.test.ts` runs a file a month ahead.
- **A node process a test starts and then ends by force must not inherit `NODE_V8_COVERAGE`** (`node --test
  --experimental-test-coverage` sets it): its coverage file is left empty and node exits 1 with every test green
  ("coverage file is empty", Windows CI). Set it to `''` (`withoutCoverage()` in `machineDeployWin.test.ts`); a deleted
  one comes back, because node's spawn copies it into any env without the key (w906). A script a test runs ends its
  node too when it cuts the output short: PowerShell's `& node ... | Select-Object -First 1` ends node mid-exit; take
  `(& node ...) | Select-Object -First 1` (w906: the probe's `node -p` was every empty file).

One from `linuxCode.test.ts` (w7212):

- **A signal file a test waits on is new for each wait.** `readAcrossSwap` let its run go on once a `go` file existed, and
  wrote it in a folder two calls shared; the second call's run found the first call's file and read "after" before the
  swap, so the test passed only while node's swap beat the run's `cat` (CI failed once on #1751). Make the flag in a new
  folder per call (`fs.mkdtempSync`), or remove it before the run starts.

Three from the Windows supervisor (w6784):

- **On Windows a child left behind holds its parent's pipes open**: a test that waits on `'close'` for a script whose
  child outlives it waits until that child ends. Wait on `'exit'`, and end the children (the test's own pids) before
  removing the folder they run in (`server/supervisorWinRig.ts`).
- **Node's strip-only TypeScript refuses parameter properties** (`constructor(private n = 3)` is
  `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` at import; `npm run typecheck` catches it first as TS1294, since `tsconfig.json`
  sets `erasableSyntaxOnly`): declare the fields and assign them in the constructor (`machine/startStreak.ts`).
- **A back-off variable is not a "start now" flag.** The supervisor script run-daemon.ps1
  (`server/machineDeployWin.ts`) set `$delay = 0` to restart at once and so zeroed the back-off for every later exit
  (the Worker update end-to-end check caught it); keep what this exit waits (`$wait`) apart from the back-off it grows
  (`$delay`).

Two from a script a person runs (w1592):

- **A script run as `irm <url> | iex` never calls `exit`**: under `iex` it runs in the person's own PowerShell, and `exit`
  closes their window with the message unread. Return a code from a main function, and `exit` with it only when
  `$MyInvocation.MyCommand.Path` is set (run as a file: tests, `-File`). `scripts/worker/join.ps1` does this.
- **Without pwsh, shellcheck or gitleaks on a Mac** (m3 had none), the PowerShell script tests skip and prepush says SKIPPED.
  Each one's release binary works from your temp folder with no install: PowerShell's `powershell-<v>-osx-arm64.tar.gz`,
  shellcheck's `shellcheck-<v>.darwin.aarch64.tar.xz` and gitleaks' `gitleaks_<v>_darwin_arm64.tar.gz`, unpacked into
  `$TMPDIR/tools` and put first on `PATH` for `npm test` and `npm run prepush`. Then the tests run on this machine, not
  only in CI.

One from a process tree (w1196):

- **A fake process list has the real machine's shape.** The leftover reaper spared the daemon's parent with its whole tree;
  its tests ran the daemon under pid 1 and the orphans under a user's systemd (9212), so they passed, and the deployed
  reaper ended nothing on biscuit, where the daemon's parent IS that systemd (and on a Mac, launchd, pid 1). A test of
  anything that walks or spares process trees puts the daemon under the same parent its orphans are reparented to
  (`server/leftovers.test.ts` `machine()`), and runs once against the real process table before it is called done.

Two from a feature that adds to a person's orchestrator (w1397):

- **A new orchestrator tool or brief rule is measured against two budgets before it is written.** `server/coordinatorContext.test.ts`
  fails a personal brief over 26,000 characters and always-loaded tools over 24,000: `ask_person` first came in at 1,200 and
  1,350 characters over both, and was cut to a one-line brief rule and a shorter tool description, the long form living in
  docs/orchestrators.md. Run that test after the first draft of a brief line or tool description, not at the end.
- **An e2e test of a shared chat counts only what carries its own tag.** The desktop project's tests share one orchestrator
  chat and run in parallel: "no new event after a click" as a transcript length failed once another spec wrote to it
  (`e2e/ask.spec.ts`, "Chat more"). Filter the events by the test's unique tag (`uniq()`).

Three from the Playwright flakes (w1758):

- **An e2e test that taps a chat's buttons or measures where its rows sit runs on a login of its own** (`asLogin` and
  `signIn(page, user, password)` in `e2e/fixtures.ts`, the logins in `e2e/server.ts`). The owner's chat takes every other
  file's messages and pictures while a test runs: it scrolled under a tap ("element is not stable", then no request: the
  reaction and the question answer, 20 CI failures) and moved the rows a test had measured. Tagging what you count is not
  enough when the test touches the layout. The same holds for the owner's Waiting on input tab (w3945): other files' cards
  come and go above yours, and a click whose target moves between mousedown and mouseup reports done and does nothing
  (Playwright checks the target of the first pointer event only), so a `click()` that passes and is then followed by a
  timeout waiting for its effect is a layout shift until shown otherwise.
- **An element screenshot hides the global notice bars** (`.gbars { display: none }`): a parallel test raises one on the
  shared server and it takes 35 px off whatever the shot frames (`e2e/visual.spec.ts`).
- **A CI step's time limit and retry are part of the job and survive a move between runners**: w1194's move back to GitHub's
  runners dropped w922's, and three WebKit jobs sat on a hung Ubuntu mirror for 20 minutes. `scripts/e2e-legs.test.ts`
  checks the browser install's; give any new guard of a workflow a check like it.

Two from the Windows whole-suite run (w1758):

- **node:test runs a test's after-hooks in order, and one that throws skips the rest.** Removing a folder throws on Windows
  while a process still runs from it, so the hook that would have ended the process never ran and the file hung for 15
  minutes. End and await the processes first, in the same hook, then remove the folder (`machineDeployWin.test.ts`).
- **A stand-in process a test drives waits for the test, not a timer, and ends when its folder goes.** The bench queue's
  stand-in granted after 300 ms and the test read after 50 ms; Node starts slower on Windows, the assert failed, and the
  stand-in polled forever with its pipe holding the test file open (`benchQueue.test.ts`). And Node spawns no `.cmd`
  without a shell: run a node script as `[process.execPath, script]`.

One from a temp folder that filled up (w6476):

- **A test's temp folder comes from `tmpDir(prefix, t?)` (`server/testTmp.ts`), never a bare `mkdtempSync`.** One Windows
  run of the suite left 547 entries in `os.tmpdir()`, and a worker's temp folder held 12,899 after a dozen runs. Factories made
  a folder per call and never removed it. Removals ran inside the test body and were skipped when an assert threw. A teardown
  removed the folder, and then a late async write made it again: a provider manager's save, or a session's transcript seal.
  With a test context the folder goes in `t.after`. Without one it goes when the file's process exits, after every hook. A
  removal that fails there fails the file and names the folder, so close what holds it (a sqlite database, a child process).
  A child that writes its own temp files (npm's compile cache, PowerShell's `Add-Type`) gets `TEMP`/`TMP`/`TMPDIR` inside
  the test's folder, or is turned off in `scripts/testEnv.ts`.

Two from replacing a page's cards (w1597):

- **Grep every e2e spec for each test id and text a replaced component gave.** The Intake tab's rows (`work-<id>`) became
  question cards (`intake-<id>`); the local run covered the intake, fleet, dispatcher and ledger specs, and CI then failed
  `e2e/provider.spec.ts` (Max's escalations), which looked the row up too. Before the push: `grep -rn "<old test id or
  text>" e2e/` for each one the old component rendered, and run every spec it names.
- **An e2e test that leaves a request waiting on the tester changes another spec's counts.** The Overview's
  "N waiting on you" (`e2e/fleet.spec.ts`) counts every open request asking the tester, so it fails when it runs after a
  spec that left one asking (it does on `main` with the intake, fleet, dispatcher and ledger specs together). Close what
  your test leaves asking at its end (`patchWork(..., { status: 'rejected' })`, as the w1228 intake test does).

Two from hangs (w906):

- **Never end a process by a stale id.** Windows reuses process ids and never clears a dead parent's id from
  `ParentProcessId`. A walk down a process tree takes a child only when it started no earlier than its parent
  (`Get-FFKillSet` in `server/machineDeployWin.ts`), and a test forgets an id once it has seen that process gone; an
  id read from a file is checked to be above 0 (on Windows, node ending pid 0 ends the caller itself). On a GitHub
  runner wininit.exe's parent id is free and gets reused (w906 saw OpenConsole.exe draw it), so a walk by parent id
  alone can reach the runner's own processes. Any walk up a tree keeps a set of the ids seen, or it can loop.
- **A hung unit-test run names itself.** CI runs the tests under `scripts/test-watchdog.ts` with
  `scripts/test-inflight-reporter.ts` and `--test-timeout=300000`: a test that runs 5 min fails by name, and a run past
  its deadline prints the tests still running and the processes under it, then fails its step. Read that before
  re-running a job; a test file listed with no test under it is a process that does not exit (an open handle).
- **A failed unit-test job names its failing tests** (w7063). The in-flight reporter prints an `::error` annotation for
  each failing test (file, line, first error line) and the shard's step summary lists them; in the log they sit under
  the coverage table, thousands of lines from the end. On 2026-11-29 a dozen failed Linux jobs were read as crashed
  runners with no failing test; each had one (a flaky test, main red for an hour, a pull request's own lint failure).
  The `Cannot retrieve id from coverage profile response` lines are node's coverage noise from `server/stallProfile.ts`'s
  `console.profile` and appear in green runs too.
- **One long test file sets its shard's time** (w7031). A file runs its tests one after another, and node sorts the files
  by path before it shards and starts them, so a long file late in that order ends last: `server/supervisorWin.test.ts`
  grew to 244 s of real-PowerShell waits in a day, started about 400 s into Linux shard 1, and the shard outran the
  watchdog (run 46284224327); Windows' job ran past its 9 min the same way (01:03-01:51Z on 2026-11-29). Split such a
  file into files that run beside each other, a shared rig in a plain `.ts` beside them (`server/supervisorWinRig.ts`).
  The Linux job fails on a file over 150 s and the Windows job on a listed one over 180 s (`scripts/test-file-times.ts
  --max-wall`); past two thirds of that the same step prints a `::warning` with the file and its time (w11306), since one
  file's time swings by half or more between Windows runners (99-182 s over 14 runs, `server/w11008RareClones.test.ts`).
  In a test of the clean-up's git calls, count two processes per call: the fence (`server/safeGit.ts`) reads the
  repository's config before each one, 1738 of that file's 3816 git processes. The watchdog's list counts a file
  whose process has ended apart from the ones still running: node reports a file's results only after the files before
  it, so a long file shows every file after it as "running" (that run listed 1214 tests; one file was running).
- **A Windows job that ran to its timeout with no log at all lost its runner**, not to a slow test: the watchdog fails
  our own hangs earlier with the log kept. GitHub's hosted Windows runners sometimes stop communicating mid-job
  (actions/runner#4632, about 5% of long Windows jobs there), and a stale-id walk could end the runner's processes
  (fixed above). `.github/workflows/rerun-lost-runner.yml` re-runs such a run's failed jobs once.

### End-to-end tests (Playwright)

```bash
npx playwright install chromium webkit        # once
npm --prefix web run build                    # the test server serves web/dist
npm run test:e2e                              # all three projects
npm run test:e2e -- --project=mobile-safari e2e/chat.spec.ts   # one project, one file
E2E_PROJECTS=mobile-safari,ipad-safari npm run test:e2e      # only these projects, and only their servers start
npx playwright show-report                    # after a run: the HTML report, with traces of failures
```

`e2e/server.ts` starts the real server against a throwaway config and data folder under the system
temp directory, with a fake agent (`e2e/fakeAgent.ts`) in place of Claude: no Unity, no network, no
credentials. The fake answers by tag (`#perm` asks for a permission, `#long`, `#screenshot`, `#slow`,
`#fail`; anything else is echoed). It seeds three sandboxes (`alpha` for tests to use, `gallery` with a
fixed transcript for screenshots, `stuck` with a blocked Unity editor) and the login `tester` /
`e2e-password-123`. Each project (desktop Chromium, Pixel-sized Chrome for the phone-specific specs only, iPhone-sized
WebKit) gets its own server on ports 8791-8793, so run nothing else there. Playwright starts every project's server
whatever `--project` picks; `E2E_PROJECTS` limits both. CI runs two jobs, one per browser engine, each with its projects
listed in `ci.yml` (w1191; `scripts/e2e-legs.test.ts` fails a project left out of both or put in both), and skips them
for a pull request that touches only `docs/`, `changelog.d/`, a top-level `*.md`, `deploy/` or `.github/` other than
`ci.yml`.

On a computer other workers share, another worker's e2e server may already listen on 8791-8798. Outside CI the config
reuses a server it finds there (`reuseExistingServer`), so your tests run against that worker's build and fail, or pass,
for code that is not yours (w8985: a run read "1/5 sandboxes" from a build without the change). Check with
`ss -ltn | grep ':879'`; when a port is taken, run on free ones with `CI=1` and a copy of the config, for example
`sed 's/port: 879\([0-9]\)/port: 974\1/' playwright.config.ts > pw-mine.config.ts`, then
`CI=1 npx playwright test -c pw-mine.config.ts ...`, and delete the copy afterwards. Rebuild `web/dist` first: the server
serves whatever was built last. A change to the words a page shows needs the e2e specs of that page run before the first
push: `e2e/fleet.spec.ts` alone checks a dozen exact lines of the sidebar, the Overview and a computer's page.

Tests in one project share one server, so they share the owner's orchestrator chat (w866, which went red twice on CI
for it). In a test that reads that chat: find your own lines by the unique tag or the text you quoted, never by position
(`events.slice(before)`) or by a count of every user event; and press a hover-only button (`Reply`, `React`) with the
hover and the click retried together (`press` in `e2e/replies.spec.ts`), because another test's answer scrolls the page
and ends the hover. On a touch project the same button is shown by a tap on the message.
A test that leaves something waiting on the server (an `ask_person` question, a permission prompt) must answer it before it ends:
the next spec in the project finds it in the chat or in the sandbox's attention strip (w1489, which broke
`scrollKeep.spec.ts` and `sandbox.spec.ts` on CI while they passed alone).

A test that intercepts the page's requests (`page.route`) sets `test.use({ serviceWorkers: 'block' })`: the app registers a
service worker, and WebKit does not route the requests of a page one controls (the route is never hit and the real server
answers; w893, `e2e/composerClears.spec.ts`). A document answered through `route.fetch` (to change the page's HTML) gets its
`/ws` refused by the server (measured on Chromium, w1489): pass the first load through with `route.continue()` and rewrite
only after the change you are playing (`deployable` in `e2e/freshness.spec.ts`).

Visual snapshots (`toHaveScreenshot`) are compared only on Linux, where CI renders them; the
baselines are the `*-linux.png` files in `e2e/__screenshots__/`. When you change the UI on purpose,
run the CI workflow by hand with **update snapshots** ticked (Actions → CI → Run workflow), download
the `linux-snapshots` artifact, review the images and commit them. On Windows or macOS set
`E2E_SNAPSHOTS=1` to compare against baselines of your own (those files are gitignored).

Two things from w1389 (the usage sheet took four update runs): the update run renders a baseline only for a test that reaches
its `toHaveScreenshot`, so a test that fails an earlier assertion (a height bound measured on Windows fonts: 68 px here, 84 px
on CI's Linux fonts) leaves its old baseline in the artifact, and the PR's run fails on it again. Fix the assertion, then
run update again. And the run re-renders every baseline: copy into the PR only the files your change touches (compare each
artifact file with `cmp`, `git checkout` the rest), or unrelated baselines ride along.

### Performance

```bash
npm --prefix web run build
node web/perf/bench.ts                                   # 7,000 stopped agents, an 8,000-event chat, live traffic
node web/perf/bench.ts --route '#/machine/beast/sandbox/agent-mcp'# the chat beside the sandbox holding most past agents
node web/perf/bench.ts --cpu 4 --memory 60               # a 4x slower CPU; the JS heap over an hour
node web/perf/bench.ts --master --live 0 --idle 13      # All projects: 300 lines over two projects (w8987)
node web/perf/bench.ts --check --live 0                  # the budgets (npm run perf: all three, after a build)
```

`web/perf/bench.ts` runs the built page against the mock backend (`web/mock/`) at a real portal's scale
(`web/mock/scale.ts`) in headless Chromium: per key typed, the time to the next frame, React commits and components
rendered, and long tasks; at rest, the main thread's busy share and layouts per second; the heap over time. With
`MOCK_STATE_FILE`, `MOCK_TRANSCRIPT_FILE` and `MOCK_WORK_FILE` it uses a portal's own `state.json`, a transcript
and `work.json` instead of generated ones (strip any secrets first, and never commit them). `--check` fails on
components rendered per key, DOM size, typing p95, long tasks and layouts at rest. Its mock listens on 8799 (`--port` to change it): an
`EADDRINUSE` there means another worker is running perf at the same time, so the machine is not quiet for timings
either (w8985).

**CI runs no performance, load or timing tests** (lothsahn, 2026-10-12, w1173: "Let's move performance benchmarks out
of the CI pipeline and just have the agents run it locally"). The budgets moved out of the e2e job when CI moved to
FFBox's shared runners (docs/ci-placement.md): another job on the host took the typing p95 from under 50 ms to 75-116 ms
and failed 4 of 72 runs in two days, against none of 276 on GitHub's runners before. **Run `npm run perf` before you
push a change to the web UI's hot paths**: what renders per key typed or per live event (the composer, a transcript,
the sidebar and its lists, the Overview board, the Requests list), the state store and its updates, or anything that
adds DOM to a page of thousands of agents. It builds the page and runs `--check` on the orchestrator, beside the busiest
sandbox and on All projects (`--master`: polls that bring nothing, a line arriving, a notice opening, typing; its own
budgets, w8987); run it on a machine that is otherwise quiet, and put its result in your pull request.

**The server's event loop: nothing blocks it for more than about a second** (w2026, 2026-10-24: three auto-deploys rolled back
and every machine dropped for two hours). A blocked loop misses `/api/health` (the deploy check gives a new start 300 s for one
answer), the daemons' pings (they reconnect after 45 s silent) and their 8 s WebSocket handshakes (a busy first minute after a
start had each machine reconnect up to 8 times). Most at risk: anything per connect, per minute or at start that walks every
session, every request or every transcript, since all three only grow. Bound it per loop turn (a slice, then `setImmediate`),
move file work to `fs.promises` or a stream, and index once per pass instead of per item. Two ways to see it:
- the journal's `stall profile:` lines (`server/stallProfile.ts`) name the functions behind each minute's stall, on the live
  portal (`portal_logs` source `journal`, grep `stall profile`), and in the first minutes after a deploy;
- `node scripts/release-pass-bench.ts` times one release pass over a production-sized ledger at any checkout; compare it
  with main's on the same machine. Pin the fix with a test that counts the work (`server/releasePassCost.test.ts`), since CI
  runs no timing tests.

## Versions and releases

The version lives in `package.json` (web/package.json follows it) and uses semantic versioning. Add
a note for your change in its own file, `changelog.d/<request or topic>.md` (see [changelog.d/README.md](changelog.d/README.md);
never edit [CHANGELOG.md](CHANGELOG.md) for it: two pull requests that both add to **[Unreleased]** conflict, and a conflicted
pull request gets no CI). To release:

```bash
npm run release -- minor --dry-run   # patch | minor | major | X.Y.Z: shows the notes
npm run release -- minor             # bumps, cuts the changelog, commits "Release vX.Y.Z", tags it
```

Then push the commit and the tag (the script prints the command).

## Guidelines

- **Run `npm run prepush` before you push**: the typecheck, shellcheck, gitleaks and the identity rule below, locally
  (`scripts/prepush.ts`). It skips, loudly, a check whose tool (shellcheck, gitleaks) is not installed.
- Keep changes focused, with a test for new server behaviour (`server/*.test.ts`) and an E2E test for
  a new UI flow.
- **Commit with your GitHub noreply address** (`<id>+<login>@users.noreply.github.com`, from GitHub
  Settings → Emails): the history is public, and CI fails any commit whose author or committer email
  is not a noreply address. Set it with `git config user.email` in your clone.
- Never commit `config.json`, `data/`, real hostnames, usernames, tokens or paths from your
  machine. Use neutral examples (`C:/path/to/...`, `<host>.<tailnet>.ts.net`). CI runs gitleaks.
- Anything that widens what agents may do (guard rules, tool groups, permissions) needs a clear
  reason in the pull request.

- **A new `fffctl` command or form: allow its read-only parts to the ops worker, in the same pull request**
  (Lothsahn, 2026-10-09, w745: "anytime a new fffctl command is provided, all read only parts of it should be allowed by
  the orchestrator worker"). Add it to `FFFCTL_FORMS` in `server/opsWorker.ts` (allowed when it changes nothing and prints
  no secret, otherwise `changes`) and to `deploy/vm/guest/fff-ops-priv` with its exact arguments pinned, with cases in
  `deploy/vm/test/fff-ops.test.sh` and `server/opsWorker.test.ts`. `server/opsFffctlForms.test.ts` fails until you have.
  How to tell the two apart: docs/ops-worker.md, "A new fffctl command".

By contributing you agree that your contributions are licensed under the MIT License
([LICENSE](LICENSE)).
