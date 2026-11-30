- **The daemon now ends Unity's orphaned licensing client by default** (w6902). The warn-only check read right on
  biscuit (`license heal: looked (periodic): pid ... healthy ... (w6902, warn)`), so an unset `daemon.json`
  `licenseClientHeal` is now "enforce": a licensing client whose /tmp socket a clean-up removed, which `ss` still shows
  listening there and nothing but Hub is connected to, is ended with SIGTERM and Unity Hub starts a fresh one. "warn" or
  "off" in daemon.json is the recovery, read at the next look with no restart; an unknown value counts as "warn"
  (docs/self-recovery.md).
