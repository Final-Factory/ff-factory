- **Fenced agents can run the pinned Rust toolchain** (w7224): w7183 put `<daemon folder>/rust-1.94.0`'s toolchain `bin`
  first on every agent's PATH, but the read fence (w5546) still closed that folder, so on m5 `rustc -V` aborted in every
  fenced agent (`dyld: Library not loaded: @rpath/librustc_driver-….dylib … file system sandbox blocked open()`) and every
  `ffu-slot` build failed. The folder is now in `FENCE_READ_ALLOW` (server/daemonReads.ts), as the daemon's uv, gh,
  git-lfs and python are: the macOS Seatbelt profile and the Linux Landlock `--read` give it back to reads and runs, nothing
  more (no write). Windows places its toolchain in `<root>\tools\rust` (Medium, readable at Low), so it had no gap. Recovery
  with nobody at the machine: `daemon_control read-fence-off`. Tests: `server/workerFence.test.ts`,
  `machine/readFenceGaps.test.ts`, `scripts/worker/tools.test.ts`.
