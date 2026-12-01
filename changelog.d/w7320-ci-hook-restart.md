- **A macOS or Linux CI runner restarts once to take its new ci-park hook** (w7320, for lothsahn; follows w7315). The
  hook install writes `ACTIONS_RUNNER_HOOK_JOB_STARTED` into the runner's `.env`, which a listener reads only at its start,
  and on macOS and Linux nothing restarted it, so exclusive bench tickets did not park its jobs (biscuit's ffu-biscuit).
  `runnerUnits.ts` (systemd) and `runnerEnv.ts` (launchd) now restart an idle listener that started before `.env` last
  changed while `.env` names the hook, once, with the guards their environment restarts use (idle, not paused, no hold, not
  an operations runner, the cooldown, a fresh look, HEALS_PER_DAY). `daemon.json` `ciHookRestart`: `warn` (default: logs
  `would restart it once so it reads its ci-park hook`), `enforce`, `off`. Tests: `w7320HookRestart.test.ts`.
