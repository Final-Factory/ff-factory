- **An off-channel ffu slot installs its Rust in the worker's own home, never the person's `~/.rustup`** (w7476, for
  lothsahn; found by review w7471 of #1823). When an ffu checkout's rust-toolchain.toml asks for another channel than the
  pinned 1.94.0, `ffu-slot take` now unsets RUSTUP_HOME under worker isolation, with a WARNING, so rustup installs that
  channel under the worker's home in the root (about 600 MB, once per worker home), instead of pointing it at the person's
  `~/.rustup` (w7393): that was a write outside ffw, and on Windows a Low worker is refused there (the folder is
  unlabelled, so Medium; measured on LothDesktop). The swap to the person's own rustup from #1823 is gone with it (nothing
  of theirs runs now), and a missing `cargo` off the pin is said with what to run. ffu's rust-toolchain.toml has never
  left the pin (one commit). Tests: `ffuSlotRust.test.ts`, whose shell leg now runs in Git Bash on Windows too.
