- **A Windows daemon can finish installing an ffu CI runner that a worker registered** (w7650, for w7643's
  `ffu-lothlaptop-1` and `-2`). A worker at Low can register a runner but cannot finish the install, because the runners'
  home and its scheduled task need Medium. `ops_worker` gets a new action, `ffu_runner_adopt` (machine, runner name and
  one open request; Lothsahn's or Ben's own orchestrator only). The daemon then:
  - copies only the checked registration files into `<root>\ffu-runners\<name>`;
  - runs ffu's `install-ffu-runner.ps1` from a pinned commit, only if its SHA-256 matches, with `FFU_RUNNER_SKIP_CONFIG=1`
    and `FFU_RUNNER_LOGON_TASK=1`: no Startup file on C:, the task's own logon trigger starts the runner at its priority;
  - writes the machine's fixed `.env` extras (LothLaptop: NVIDIA only, few jobs, priority 7);
  - starts the task, and deletes the worker's copy of the registration once the runner listens.

  A runner already installed (adopted before, or by hand, as LothLaptop's two are), a runner of its name listening from
  any folder, or a scheduled task of its name, is refused and nothing is touched; so is a check that cannot be read. The logon task starts and keeps running on battery.

  Nothing the caller sends reaches a shell. Needs a portal deploy and the machine's daemon update (docs/machines.md,
  "Adopting a registered ffu runner").
