- **Mac and Linux: join.sh and install.sh take the same steps** (w6919, part of w6913 "one installer per OS; updating =
  re-running it"). One tools step, `scripts/worker/tools.sh`, run by both: the daemon's node is nodejs.org's pinned
  v24.22.1 (SHA-256 checked) inside the root at `<root>/daemon/node-v24.22.1`, the daemon runs on it, and a failed placement
  falls back to the computer's own node and retries next time. A re-run of join.sh finds every install (instance labels
  `com.fffactory.daemon.<name>` and systemd units too). A failed portal-key fetch is recorded in root.json
  (`portalKeyPending`) and retried by the next install or update. `--reinstall` now works on Mac and Linux: the install is
  made again in place with its settings, the old one set aside and put back if the new one fails. Docs: worker-install.md
  ("Mac and Linux: one installer, the same steps"). Tests: `scripts/worker/tools.test.ts`, `reinstallPosix.test.ts`,
  `worker-install.test.ts`, `join.test.ts`.
  The reinstall keeps `secrets`, starts the daemon again if its stop fails, cannot be ended halfway by a dropped ssh session,
  Ctrl-C or SIGTERM, and puts everything back when the pinned tools will not move (review r401).
