- **ffu slots enable incremental compilation for non-sim dev and test builds** (w11872, lothsahn).
  `ffu-slot` writes `[profile.dev] incremental = true` into `slot<N>/.cargo/config.toml` while keeping the simulation crates
  (`ffu-sim`, `ffu-sim-base`, `ffu-sim-content`, `SLOT_NO_INCREMENTAL_CRATES`) at `incremental = false` and `opt-level = 3`,
  and `ffu-slot take` emits `unset CARGO_INCREMENTAL` instead of `export CARGO_INCREMENTAL=0`. Release/player builds,
  `--profile bench`, performance profiling / timed benchmark runs (documented in `ffu-slot --help` and `docs/ffu-sandboxes.md`),
  and PR CI (`gate`) stay strictly non-incremental and untouched. Cleanup keeps a held slot's live `debug/incremental/` under `ffuSlotTargetCapGB` (16 GB) while still
  dropping it on unheld slots after the settle time, on slot hand-over (`takeSweep`), over the 16 GB cap, or on a low-disk
  pass. Docs: ffu-sandboxes.md.
