- **The daemon installs the ci-park hook on a CI runner that has none** (w7315, for lothsahn: worker tooling belongs to
  the installer/updater, on every runner and OS). LothDesktop's ffu-lothdesktop-1 and -2 and biscuit's ffu-biscuit never
  had the hook: the hook refresh (w6847) skipped a runner with none, so exclusive bench tickets on LothDesktop waited up to
  90 min behind their CI jobs on 2026-11-30 (w7263, w7266; daemon log "has no ci-park hook" at t00000990..t00001000). The
  refresh's new install stage does what the game repo's `install_ci_runner_hook.sh` does for each running runner this
  instance owns that is configured (`.runner`), inside the worker root and not an operations runner: `bench_queue.py`,
  `ci_runner_hook.sh` (no CRs), `worker-root`, on Windows `python-path` (`<root>\tools\python\python.exe`), then
  `ACTIONS_RUNNER_HOOK_JOB_STARTED` in `.env`, written last. Unlike the game script it never rewrites a Windows `.env`'s
  PATH (the script replaces it with the machine's, dropping `cargo\bin`), and on Windows it installs nothing unless Git
  Bash is the first `bash.exe` on that PATH (WSL's would fail every job, w3484). An install cut short (a copy, no `.env`
  line) is done again; a `.env` naming another hook is left alone; the bench pause now counts a hook only when `.env`
  names it. The listener reads `.env` at its next start: on Windows the install has `runnerEnv.ts` look again, and it
  restarts an idle one under `runnerEnvHeal: "enforce"`; on macOS and Linux nothing restarts it yet.
  `daemon.json` `ciHookInstall` (read at each look): `warn` (default: logs `ci hook install: would install` only),
  `enforce`, `off`; enforce becomes the default in its own change once the warn lines read right. Tests:
  `w7315HookInstall.test.ts`.
