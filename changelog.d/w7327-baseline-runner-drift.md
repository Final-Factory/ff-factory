- **Windows updates now place the current baseline runner** (w7327). A runner that is not the install's, or one that is
  missing, counts as helper drift: `baselineRunner stale runner-<sha12>.ps1` or `baselineRunner missing`. An unattended
  update with `helper_heal on`, at a desktop, then asks its one administrator prompt for it. Before this, an update over
  the daemon's link left an old runner in place (LothDesktop, 2026-12-01). A declined prompt is asked again only for the
  next runner. It is not drift while `runner.conf` says `mode=enforce` (the runner replaces itself) or `mode=off`.
