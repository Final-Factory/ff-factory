- **Windows updates now place the current baseline runner** (w7327). A runner that is not the install's, or one that is
  missing, counts as helper drift: `baselineRunner stale runner-<sha12>.ps1` or `baselineRunner missing runner-<sha12>.ps1`.
  An unattended update with `helper_heal on`, at a desktop, then asks its one administrator prompt for it. Before this, an
  update over the daemon's link left an old runner in place (LothDesktop, 2026-12-01). A declined prompt is asked again
  only for the next runner: the report at the update's end now reads the runner and the read log's task as the heal
  does, so it no longer clears the declined record (review w7348). It is not drift while the runner replaces itself
  (`runner.conf` `mode=enforce` and its status `effective=enforce`) or under `mode=off`.
