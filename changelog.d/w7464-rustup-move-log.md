- **The agent host logs RUSTUP_HOME's move under worker isolation** (w7464, for lothsahn; review r413's P3 notes on #1799).
  Each isolated launch that points `RUSTUP_HOME` at the installer's pinned Rust now logs
  `worker isolation: RUSTUP_HOME -> <pinned home> (was <before>) (w7393)`, so daemon.log shows the move, not only the case
  where it stays at `~/.rustup`. The ffu-build-test skill says what to do when rustup answers "Access is denied" there
  (final-factory-agents #1137). Test: `workerIsolation.test.ts`.
