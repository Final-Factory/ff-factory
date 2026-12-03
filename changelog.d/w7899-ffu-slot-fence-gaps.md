- **The ffu slot fence closes the gaps its round-3 review found** (w7899, after w5920's #1895; lothsahn asked for it with the
  go to merge). A failed `ffu-slot take` or `where` now prints `false` on stdout, so `eval "$(ffu-slot take ...)" && cargo
  test` stops instead of building in the temp clone; after `;`, `||` or a new line, or a `cd` out of the slot, the build is
  judged where it runs. Now followed: `nice -n 10`, `env -u X`, `/usr/bin/time -l`, `caffeinate -i`, `if cargo ...`,
  `rustup run`, `cargo -C<dir>`, `cargo doc`, `install --path`, `~`, and a clone of ffu made earlier in the same command
  into any folder name. No longer refused: a lone crate named `ffu-*` (a probe) with no ffu workspace or dependency, and a
  folder with no Cargo.toml that the command did not clone ffu into. Docs: ffu-sandboxes.md (also: the opt-out's `export`
  counts only within the same command).
