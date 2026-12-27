- `fffctl`, the server's `install.sh`, `fff-ops-priv` and `fff-machine-ssh` name their temp files under `TMPDIR`: macOS's `mktemp`
  ignores `TMPDIR` without a template, so a test run by a Mac worker could write outside its own temp folder (w11505).
