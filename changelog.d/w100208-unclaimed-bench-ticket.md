- **A bench ticket whose `bench/take` timed out on the client is let go** (w100208, lothsahn). On 2026-12-28 the nightly's
  take timed out after 15 s, the daemon took the shared ticket all the same, and the night held it without knowing: each
  timed scenario waited 20 minutes for an exclusive ticket. The daemon now takes no ticket for a caller that has hung up,
  and lets go of one whose caller has not asked for its state within 60 s (looked at once a minute; `machine/benchProxy.ts`).
