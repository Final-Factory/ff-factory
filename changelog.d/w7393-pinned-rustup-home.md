- **Isolated workers' rustup reads the pinned Rust in ffw, not `~/.rustup`** (w7393, for lothsahn). Under worker isolation's
  home part, `RUSTUP_HOME` is now the installer's pinned Rust (`<root>\tools\rust\rustup` on Windows,
  `<root>/daemon/rust-<toolchain>/rustup` on macOS and Linux), found from the daemon's `FF_PINNED_RUST_BIN`, and its `rustup`
  sits on PATH right after the pinned toolchain. `CARGO_HOME` stays `<root>/cache/cargo`. The old RUSTUP_HOME is kept in
  `FF_RUSTUP_HOME_BEFORE`; `ffu-slot take` puts it back, with a WARNING, for a checkout whose rust-toolchain.toml asks for
  another channel. With no pinned Rust placed, `~/.rustup` stays as before and the agent host logs why. `PYENV_ROOT`, `NVM_DIR`
  and `UV_PYTHON_INSTALL_DIR` stay pinned to the person's home: the root holds no copy of them. Applies at each agent's next
  start once its daemon runs this. Recovery: `machine_update worker_isolation configs+path` (or `off`). Docs: worker-fence.md
  ("A worker's own home and configs"), worker-install.md 8c. Tests: `workerIsolation.test.ts`, `ffuSlotRust.test.ts`.
