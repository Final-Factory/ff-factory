- **A Windows daemon can finish installing an ffu CI runner that a worker registered** (w7650, for w7643's
  `ffu-lothlaptop-1` and `-2`). A worker at Low can register a runner but cannot finish the install, because the runners'
  home and its scheduled task need Medium. `ops_worker` gets a new action, `ffu_runner_adopt` (machine, runner name and
  one open request; Lothsahn's or Ben's own orchestrator only). The daemon then:
  - copies only the checked registration files into `<root>\ffu-runners\<name>`;
  - runs ffu's `install-ffu-runner.ps1` from a pinned commit, only if its SHA-256 matches, with `FFU_RUNNER_SKIP_CONFIG=1`;
  - writes the machine's fixed `.env` extras (LothLaptop: NVIDIA only, few jobs, priority 7);
  - starts the task, and deletes the worker's copy of the registration once the runner listens.

  Nothing the caller sends reaches a shell. Needs a portal deploy and the machine's daemon update (docs/machines.md,
  "Adopting a registered ffu runner").
