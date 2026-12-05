- **Linux and macOS ffu slots remap their cargo home out of compile cache keys too** (w8433): `ffu-slot take` appends
  `--remap-path-prefix=<the slot's cargo home>=/cargo` to the host target's RUSTFLAGS variable on every OS
  (`CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS` after CI's linker flag on Linux, `CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS`
  on an ARM Mac), as ffu's `check` on biscuit now does with the runner's (ffu #1837). Before, a clean biscuit slot build hit 270 of
  407 Rust compiles against check's entries (measured). Every slot's units rebuild once after the update (cargo's fingerprint has
  the flags). Needs each machine's daemon update.
