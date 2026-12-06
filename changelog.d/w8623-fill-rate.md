- **The clean-up sees a disk filling fast between its hourly passes** (w8623). On m3 on 2026-12-06 free space fell
  from 34 to 12 GB in about 20 min, between two passes. The daemon now takes the fall of free space over the last
  30 min and, when it would cross the soft threshold before the next hourly pass, logs that it would start that pass
  now. It ships warn-only: daemon.json `fillRatePassMode` "on" starts the pass, "off" turns it off. Nothing new is
  deleted. Docs: self-recovery.md. Tests: cleanup.test.ts.
