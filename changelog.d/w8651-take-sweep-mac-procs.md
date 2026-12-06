- **The ffu take sweep sees processes on macOS inside the worker fence** (w8651, found by w8585 on m3). `ps` is refused
  there, so every agent's `ffu-slot take` kept its slot whole with "the process list could not be read", and the warn
  lines had no bytes to check. The sweep now falls back to `pgrep -alf .` and `lsof -R` (412 processes in 0.23 s on m3).
  With no process list at all, `warn` still plans and says its view is partial; `on` still keeps the slot whole. The
  stale unit count in the take line and the clean-up pass's cargo lines no longer goes negative (an executable with no
  fingerprint was counted as live). With `ffuTakeSweepMode` at `warn` (the default) nothing is deleted. Docs: ffu-sandboxes.md. Tests: ffuSlotTakeSweep.test.ts.
