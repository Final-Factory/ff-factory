- **A three-peer nightly scenario runs through the players broker** (w7116, lothsahn; w7117). `players/launch` takes an
  opt-in `share: true`: a second player of the caller's own session may start in a slot that already runs one, with no
  automation config on either and at most two players per slot (`MAX_SHARED_PLAYERS`). Without `share` the one-player rule
  (w6212 L1) refuses as before, so an older lab.py sees no change. The game repo's lab.py sends it for the second client in
  slotK-1 (MP-w365-placement-3p's peer b was refused). No new slot, folder or firewall rule. The argument-cap refusal now
  names the per-argument limit too ("each at most 4096 characters"): MP-comet-sweep's refusal was a 9.3 KB argument, not
  more than 200 of them. Docs: worker-root.md. Tests: `playersBroker.test.ts`.
