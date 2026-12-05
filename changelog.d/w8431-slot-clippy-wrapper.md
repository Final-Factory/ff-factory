- **ffu slots build the ffu_\* crates through clippy-driver, as CI does, so they can hit CI's compile cache entries for
  them** (w8431, for lothsahn). `ffu-slot take` (with the compile cache on) now also exports `RUSTC=rustc`,
  `RUSTC_WORKSPACE_WRAPPER=clippy-driver` and `CLIPPY_ARGS=-D__CLIPPY_HACKERY__warnings__CLIPPY_HACKERY__`, ffu ci.yml's
  values, and a guard line that unsets them in a shell where `clippy-driver -V` does not run. clippy-driver's CLIPPY_ARGS
  env-dep and the wrapper string in cargo's `-C metadata` are both in sccache's key, so a slot's plain-rustc build missed
  every workspace crate. A slot build now fails on any warning, as CI does, and a clean one takes about 260 s longer on
  LothDesktop; `RUSTC_WORKSPACE_WRAPPER= cargo ...` builds without the lint. Applies at a slot's next `take` after the
  daemon's update. Docs: ffu-sandboxes.md ("The ffu_\* crates go through clippy-driver"). Tests: `w7864CompileCache.test.ts`.
