- **The compile cache's CARGO_\* notes match ffu's CI again (w8285).** `COMPILE_CACHE_CI_CARGO_ENV`'s comment and
  docs/ffu-sandboxes.md said every leg of ffu's `check` sets the Linux RUSTFLAGS variable the slots export, so the slots
  match CI, and that `CARGO_TERM_COLOR` was still in ci.yml. `test`, which runs on BEAST and LothLaptop beside check's Windows
  leg, did not set it, so its entries never hit in a slot there (0 of 502, w8219).
  ffu #1735 gives it to `test` and to the gate on Windows. The notes now say which jobs carry it, and that `CARGO_TERM_COLOR`
  is left only in ffu's other workflows. No code changes.
