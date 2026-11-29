- **The probe guard counts a probe as lingering only 3 minutes past its timeout, not 10 s** (w6807). Its first day on BEAST
  (2026-11-28 20:00Z to 11-29 15:50Z) logged 52 lingering probes and 14 `would not be under FF_PROBE_GUARD=enforce` lines,
  and every one was normal load: each probe exited by itself, the slowest 81 s after its timeout, while the WMI hang the guard
  is for lasted hours. Still warn-only (`PROBE_GUARD_DEFAULT` stays `warn`). Takes effect at each daemon's next update. Docs:
  machines.md ("The probe guard"). Test: `probeGuard.test.ts`.
