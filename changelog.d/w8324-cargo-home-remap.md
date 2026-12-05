- **A Windows ffu slot hits the compile cache entries CI wrote, not two thirds of them** (w8324): `ffu-slot take` on Windows
  exports `CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS=--remap-path-prefix=<the slot's cargo home>=/cargo`, matching ffu's
  `ci.yml` gate, check and test, repeat.yml and culprit.yml on Windows, which remap the runner's cargo home the same way. A proc-macro's metadata carried the
  cargo home's absolute path, so a slot missed every crate that uses a derive macro and the crates after them: 138 of 429 Rust
  compiles on BEAST. Remapped on both sides: 4 of 427 (measured). A cargo home with whitespace is not remapped (cargo splits the variable on it). The first build of each slot after the update builds its units once more (cargo's
  fingerprint has the flags). Needs each machine's daemon update; daemon.json `compileCache.cargoEnv` may not name the variable.
