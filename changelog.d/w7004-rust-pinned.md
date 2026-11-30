- **Every install and update places a pinned rustup 1.29.3 and Rust 1.94.0** (w7004; minimal profile with clippy and rustfmt),
  on every machine whether it has a rust slot or not, as the uv and gh are. On Windows at `<root>\tools\rust` (stamped
  `tools\rust.json`, Medium: `rust` is in `MEDIUM_TOOLS`); on Mac and Linux at `<daemon folder>/rust-1.94.0` (tools.sh
  `ff_place_rust`). rustup-init is checked against its pinned SHA-256 and never run in its installer mode; `rustup toolchain
  install` runs from the stage with a `RUSTUP_HOME` and `CARGO_HOME` inside it. Warn-only: it is on no PATH, and `ffu-slot`
  and the slots' `CARGO_HOME` are unchanged. The baseline reports `rustc` and `cargo` (from the placed toolchain once it is
  there, else from PATH), so the drift check covers them. A failure only says `WARNING:` and keeps the old copy. Tests:
  `agentRust.test.ts`, `baseline.test.ts`, `scripts/worker/tools.test.ts`, `lowIntegrity.test.ts`, `sharedLock.test.ts`.
