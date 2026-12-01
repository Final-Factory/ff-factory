- **The agent host logs RUSTUP_HOME's move under worker isolation, and an off-channel ffu slot runs the computer's own rustup** (w7464, for lothsahn; review r413's P3 notes on #1799).
  Each isolated launch that points `RUSTUP_HOME` at the installer's pinned Rust now logs
  `worker isolation: RUSTUP_HOME -> <pinned home> (was <before>) (w7393)`, so daemon.log shows the move, not only the case
  where it stays at `~/.rustup`. When `ffu-slot take` gives a checkout that asks for another channel its `~/.rustup` back, it
  now takes the pinned rustup's folder off PATH too, with a WARNING, so that home is run by the computer's own rustup (BEAST's
  is 1.29.2, the pinned one 1.29.3, measured); with no rustup of the computer's own on PATH (LothDesktop) the pinned one stays.
  The ffu-build-test skill says what to do when rustup answers "Access is denied" there (final-factory-agents #1137).
  Tests: `workerIsolation.test.ts`, `ffuSlotRust.test.ts`.
