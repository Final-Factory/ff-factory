- **ffu's CI runs sccache with direct mode off, as the ffu slots do, so both can compute one key for C/C++ objects** (w8432): sccache
  0.20.1 keys a C/C++ object on its preprocessed text, which its direct mode makes with line markers (`cl -E`, measured; gcc and clang
  without `-P`, from sccache's source) and the slots, which run with it off (w8218), make without (`-EP`, `-P`). ffu's CI now runs
  with `SCCACHE_DIRECT=false` too (ffu ci.yml and repeat.yml). A clean BEAST slot hit 0 of ffu's 74 C/C++ objects before (w8324);
  in a test crate of ffu's three cc-rs crates, 0 of 74 with the writer on and 74 of 74 with both off (measured on LothDesktop). A
  slot against a real CI job's entries is not yet measured; it also needs the same compiler and SDK headers on both sides (the key
  covers them, sccache's c.rs). The slot side is unchanged; its comment and docs/ffu-sandboxes.md now say the runners must match.
