- **The update lock's mode is a per-machine setting, and stays warn until a machine is set** (w7121, lothsahn: "build enforce
  as a per-machine setting that stays on warn by default"). daemon.json `updateLock` is `warn` or `enforce`; unset is warn,
  so no machine changes behaviour until it is set. Set it with `ops_worker machine_update update_lock warn|enforce` (the
  installers' `--update-lock` / `-UpdateLock`, by the daemon link or ssh). Under enforce, an installer update or a link update
  job that finds a live updater holding `<daemon>/update.lock` after its 15 min wait is refused and changes nothing; a stale
  lock (dead pid, another start time) is still broken, so a crashed updater never locks a machine out. The link job's
  put-back after a failed update stays ungated. The mode is read from daemon.json before the update writes its own, so a
  switch takes effect from the update after the one that sets it. The portal's ssh deploy (w7143) reads the same setting
  on the machine: under enforce its holder refuses past a live updater and the deploy stops before it copies anything; a
  holder that cannot run at all is still gone past with a warning, as in warn. Switching any machine to enforce needs
  lothsahn's go, LothDesktop first. Docs: worker-install.md ("Updating"). Tests: `scripts/worker/updateLock.test.ts`,
  `scripts/worker/linkJob.test.ts`, `scripts/worker-install.test.ts`, `server/opsWorker.test.ts`,
  `server/updateLockRemote.test.ts`.
