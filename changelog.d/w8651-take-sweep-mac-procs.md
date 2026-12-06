- **The ffu take sweep sees processes on macOS inside the worker fence** (w8651, found by w8585 on m3). `ps` is refused
  there, so every agent's `ffu-slot take` kept its slot whole with "the process list could not be read", and the warn
  lines had no bytes to check. The sweep now falls back to `pgrep -lf .` and `lsof -R` (412 processes in 0.23 s on m3).
  With no process list at all, `warn` still plans and says its view is partial; `on` still keeps the slot whole. The
  line's stale unit count no longer goes negative (an executable with no fingerprint was counted as live). Nothing is
  deleted that was not before: `ffuTakeSweepMode` stays `warn`. Docs: ffu-sandboxes.md. Tests: ffuSlotTakeSweep.test.ts.
