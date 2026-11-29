- **The machine config's writes, the w7002 review gaps closed** (w7080, asked by lothsahn): an update and the daemon writing
  the file at the same moment no longer lose each other's write (the file is read again before the rename, and the
  later write merges again); the installer's `--owner` account is trusted by the owner check; the portal remembers its
  writes the daemon is not done with across a restart; and the elevated owner give, the daemon's pending write and
  the per-field config writes have tests. docs/machine-config.md "Gaps closed (w7080)".
