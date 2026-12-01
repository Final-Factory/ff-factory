- **The probe pile-up guard now enforces by default** (w6807; `PROBE_GUARD_DEFAULT` goes from `warn` to `enforce`). While a
  probe of a kind is still running 3 minutes past its timeout's kill, a new one of that kind is not started: its caller gets
  code -1 at once, one retry is let through every 15 minutes while fewer than 3 linger, and the caller of the lingering probe
  is answered as timed out instead of waiting for it. Two days of warn-only with the 3-minute bar (BEAST and LothDesktop,
  11-29 16:41Z to 12-01 12:07Z) logged lingering probes only in one machine-wide stall on BEAST on 12-01 07:15Z to 07:41Z, in
  which every probe started hung too, so enforce would have given the same timeouts sooner. New starts of a kind stop once
  its first probe lingers (timeout plus 3 minutes after it started); probes started before that can still hang, so a stall
  can leave about 4 to 6 of a kind stuck instead of warn's 9. One computer goes back to warn with `FF_PROBE_GUARD=warn` in its daemon.json `"env"`. Takes
  effect at each daemon's next update. Docs: machines.md ("The probe guard"). Test: `probeGuard.test.ts`.
