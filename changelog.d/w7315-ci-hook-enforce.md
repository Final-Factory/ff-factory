- **The ci-park hook install is on by default** (w7315, for lothsahn): `daemon.json` `ciHookInstall` unset now means
  `enforce`, so the daemon puts the hook on each owned, configured CI runner that has none (LothDesktop's ffu-lothdesktop-1
  and -2, biscuit's ffu-biscuit). The warn-only first change (#1774) logged the right `would install` lines for both
  LothDesktop runners at 2026-12-01T02:13Z. `warn` keeps it log-only, `off` stops it.
