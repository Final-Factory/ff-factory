- **The read fence's Keychain leg no longer counts a probe guard refusal as a pass** (w7440, from w7437's review of #1809):
  `judgeToolLeg` read any non-zero exit as the Keychain refusing the write, so under `FF_PROBE_GUARD=enforce` a guard
  refusal (code -1, `not started: ... probe guard`, the tool never ran) would have passed the leg. It is now not ok ("could
  not be judged"), and the daemon puts no Keychain hold for it, so the leg runs again at the next probe.
