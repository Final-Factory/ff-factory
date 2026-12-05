- **The daemon's last state files move out of the workers' `<root>/tmp`** (w8348, lothsahn; a follow-up of w8340).
  `runner-units.json` (Linux heal marks), `ci-load-gate.json` (what the CI load gate suspended, its hold, the runners to
  start when a hold lifts) and `ci-first-lowered.json` (the priorities ci-first lowered, to raise back) are now in
  `<root>/tmp-daemon`, which no worker writes. A worker could edit them before and the daemon read them back as its own:
  a runner folder in `startOnLift` had its `run.cmd` started by the daemon, and an entry in the ci-first record had a
  process raised to any priority.
  - The old file is read once when the new one is missing (a regular file only), removed, and a `<name>.migrated`
    marker closes the old place for good (machine/daemonState.ts, the w7241 pattern).
  - What came from the old file is acted on only where the daemon can check it is its own: no heal marks at all (a
    forged one kept a unit from its heal); of the load gate's file only the suspended listeners (the gate starts open), resumed at
    the first look (only while the pid is that runner's listener and no timed run paused it) and suspended again if the
    gate or a hold wants them, never the hold (the portal repeats it within minutes) or the runners to start on a lift
    (named in the log instead); ci-first entries are put back to Normal only for a process that still runs with the
    recorded start time and is an agent's tool of this root (by its environment or a live agent host's tree, never a
    Unity). Until the portal repeats a hold after the upgrade, a held machine's runners may take a job.
  - The clean-up's temp-old rule no longer ages these files, runnerEnv's `runner-env.json` and `runner-env/` (w8340) or
    the markers out of `tmp-daemon`.
