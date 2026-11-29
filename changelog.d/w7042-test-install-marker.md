- **A machine config file's `leftovers: false` no longer makes an update treat the root as a test install** (w7042): the
  installer now writes `testInstall` in root.json (true only for `install --no-cleanup`). planUpdate's firewall and ssh
  heals and its `noCleanup` (`isTestInstall`) still read daemon.json's `leftovers: false`, but not on a root whose marker is
  false. The marker only rules out: dropping `leftovers` from a test root's daemon.json still makes it an ordinary one. A machine config file that carries `leftovers: false` is that
  machine's choice: an enforcing fresh install writes it, and its update no longer turns that into a test install that
  drops `cleanup`, sets `tray: false` and writes cleanup.json, so the update converges to the fresh install's daemon.json.
  A root installed before this has no marker and is read from daemon.json as before. Under warn the one change is that a root
  installed or migrated without `--no-cleanup` after this no longer becomes a test install from a hand-set
  `leftovers: false` (that key still turns the reaper off).
