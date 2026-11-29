- **The installer's administrator step refuses an out-of-range step by default** (w7035). The field check from w7032
  (its own firewall.ps1 or devdrive.ps1, their parameters only, paths under the root, the shared admin key file, a SID
  that is one) now refuses every step before any runs, instead of only warning. Recovery with nobody at the PC:
  `FFW_ELEVATED_CHECK=warn` in the environment of the install or update, over the portal's ssh. An installer from
  before this change still in memory passes no `--check` and only warns. Windows only: macOS and Linux never elevate.
