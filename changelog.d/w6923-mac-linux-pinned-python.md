- **Mac and Linux: the daemon's Python is pinned in ffw** (w6923, part of w6913). tools.sh places python-build-standalone's
  build of CPython 3.13.17 (the version Windows pins, SHA-256 checked for darwin-arm64, darwin-x64, linux-x64 and
  linux-arm64) at `<root>/daemon/python-3.13.17`, the same way as the pinned node, and the daemon runs its own scripts with
  it (`trustedPython`); a failed placement falls back to the computer's own python3 with a WARNING and retries next time.
  An update over the daemon's link now places the pinned node and Python too (worker.ts runs tools.sh `ff_place_pinned`).
  Docs: worker-install.md ("Mac and Linux: one installer, the same steps"). Tests: `scripts/worker/tools.test.ts`,
  `server/trustedEvidence.test.ts`.
