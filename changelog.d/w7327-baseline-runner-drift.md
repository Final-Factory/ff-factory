- **Windows updates now place the current baseline runner** (w7327). A runner that is not the install's, or one that is
  missing, counts as helper drift: `baselineRunner stale runner-<sha12>.ps1` or `baselineRunner missing runner-<sha12>.ps1`.
  An unattended update with `helper_heal on`, at a desktop, then asks its one administrator prompt for it. Before this, an
  update over the daemon's link left an old runner in place (LothDesktop, 2026-12-01). A declined prompt is asked again
  only for the next runner: the report at the update's end now reads the runner and the read log's task as the heal
  does, so it no longer clears the declined record (review w7348). It is not drift while the runner replaces itself
  (`runner.conf` `mode=enforce` and its status `effective=enforce`) or under `mode=off`.
  The read believes `runner.conf` and `status` only in an admin-only folder: a `FFFactoryBaseline` folder a user made
  (any user may, in ProgramData) is `baselineRunner foreign-folder runner-<sha12>.ps1`, so a planted `mode=off` cannot
  silence the prompt (review w7353). `runner.conf`'s mode is read as the runner reads it, and a status older than 26
  hours neither counts as replacing itself nor, for this install's runner, as running (`baselineRunner not-running`).
  A folder or file whose rights cannot be read counts as foreign too, as do `runner.log`'s and the files' rights; no
  folder reads `missing` without a second look; under local enforce only a failed fetch counts as replacing itself; and
  the read straight after a step that set the runner up does not note it not-running (review w7356).
  A `runner.conf` or `status` that is there but cannot be read (any user may hold it open) is `baselineRunner unreadable`,
  a sure entry, and a runner the step just started is noted as started rather than dropped, so one that never writes its
  status is not asked for at every update (review w7364).
