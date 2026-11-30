- **Agents run the pinned Rust 1.94.0** (w7183, after w7004 placed it): once the installer's copy is placed and its stamp
  checks, the daemon puts its toolchain `bin` first on every agent's PATH and names it in `FF_PINNED_RUST_BIN`; `cargo`
  and `rustc` are then 1.94.0 itself, with no rustup proxy, and `CARGO_HOME` stays the agent's own. `ffu-slot take` says
  which Rust the checkout gets, and takes the pinned folder off PATH again (with a `WARNING`) when the checkout's
  `rust-toolchain.toml` asks for another channel. Not placed: `FF_PINNED_RUST_WHY` and `take` say why, and the computer's
  Rust stays. `findRustc` tries the pinned rustc first. Warn-only: nothing refuses the computer's Rust. Tests:
  `server/ffuSlotRust.test.ts`, `server/sharedCaches.test.ts`, `server/beastMachine.test.ts`.
