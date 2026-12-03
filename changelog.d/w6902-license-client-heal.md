- **The daemon looks for Unity's orphaned licensing client** (w6902, warn-only). A /tmp clean-up removed biscuit's
  `/tmp/Unity-LicenseClient-<user>.sock` while the client kept running, and every Unity build there failed until it was
  ended by hand (w6892). Every 10 minutes, and before a sandbox editor starts or a unity-slot grant, `machine/licenseHeal.ts`
  finds a licensing client whose socket is gone but which `ss` still shows listening on it, and logs `license heal: would
  restart ...`; `daemon.json` `licenseClientHeal` "enforce" ends it with SIGTERM so Unity Hub starts a fresh one. A client
  with its socket, one an editor is still connected to, Hub and the editors are left alone. macOS only says it, Windows
  has nothing to look at (docs/self-recovery.md).
