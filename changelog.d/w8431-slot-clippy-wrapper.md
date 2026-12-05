- **ffu slots build the ffu_\* crates through clippy-driver, as CI does, so they hit CI's compile cache entries for them**
  (w8431, for lothsahn). `ffu-slot take` (with the compile cache on and clippy-driver on PATH) now also exports
  `RUSTC=rustc`, `RUSTC_WORKSPACE_WRAPPER=clippy-driver` and `CLIPPY_ARGS=-D__CLIPPY_HACKERY__warnings__CLIPPY_HACKERY__`,
  ffu ci.yml's values. clippy-driver records CLIPPY_ARGS as an env-dep and sccache hashes it, so a slot's plain-rustc build missed every workspace crate. A slot build
  now fails on a clippy warning, as CI does; `RUSTC_WORKSPACE_WRAPPER= cargo ...` builds one without the lint. Applies at a
  slot's next `take` after the daemon's update. Docs: ffu-sandboxes.md ("The ffu_\* crates go through clippy-driver"). Tests:
  `w7864CompileCache.test.ts`.
