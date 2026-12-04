- **The compile cache's CARGO_\* notes match ffu's CI again (w8285).** `COMPILE_CACHE_CI_CARGO_ENV`'s comment and
  docs/ffu-sandboxes.md said every ffu CI job sets the Linux RUSTFLAGS variable the slots export, and that `CARGO_TERM_COLOR`
  was still in ci.yml. Only `check` and `culprit` set it, so BEAST's `test` entries never hit in a slot (0 of 502, w8219).
  ffu #1735 gives it to `test` and to the gate on Windows. The notes now say which jobs carry it, and that `CARGO_TERM_COLOR`
  is left only in ffu's other workflows. No code changes.
