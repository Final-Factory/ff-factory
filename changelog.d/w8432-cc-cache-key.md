- **ffu slots and CI compute one key for C/C++ objects in the compile cache** (w8432): sccache 0.20.1 keys a C/C++ object on its preprocessed
  text, which its direct mode makes with line markers (`cl -E`, gcc and clang without `-P`) and the slots, which run with it off
  (w8218), make without (`-EP`, `-P`). ffu's CI now runs with `SCCACHE_DIRECT=false` too (ffu ci.yml and repeat.yml), so the two
  compute one key. A clean BEAST slot hit 0 of ffu's 74 C/C++ objects before (w8324); in a test crate of ffu's three cc-rs
  crates, 0 of 74 with the writer on and 74 of 74 with both off (measured on LothDesktop). The
  slot side is unchanged; its comment and docs/ffu-sandboxes.md now say the runners must match.
