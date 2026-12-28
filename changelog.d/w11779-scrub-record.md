- **A daemon's restart no longer reads every Claude Code transcript again** (w11779, lothsahn). The transcript scrubber looks
  for each known secret value in every transcript, and its values live in memory only, so each daemon start read all of them,
  and again when the first agent brought the vault's values back (beast's daemon read 649 MB/s seconds after its first agent
  came back on 2026-12-28; LothDesktop has 15.8 GB of them). Which bytes were already searched for which values is now kept
  in `scrub-record.jsonl` in the daemon's folder (HMACs, never a value), and a restart reads only what was written since.
  The first start on this version, and a value never seen before, still read everything once. Docs: vault.md section 14.
