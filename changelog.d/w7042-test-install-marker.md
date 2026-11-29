- **An update tells a test install by root.json's own marker, not by daemon.json's `leftovers: false`** (w7042): the
  installer now writes `testInstall` in root.json (true only for `install --no-cleanup`), and planUpdate's firewall and ssh
  heals and its `noCleanup` read it (`isTestInstall`). A machine config file that carries `leftovers: false` is that
  machine's choice: an enforcing fresh install writes it, and its update no longer turns that into a test install that
  drops `cleanup`, sets `tray: false` and writes cleanup.json, so the update converges to the fresh install's daemon.json.
  A root installed before this has no marker and is read from daemon.json as before. Nothing changes under warn.
