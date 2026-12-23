- **ffu-slot compile cache no longer shares `env!("CARGO_MANIFEST_DIR")` crates across `CARGO_HOME`s** (w9265, lothsahn).
  `ffu-slot take` now exports `SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS=CARGO_MANIFEST_DIR,CARGO_MANIFEST_PATH` whenever
  `SCCACHE_BASEDIRS` is active (on Windows, macOS, and Linux), and unsets it when the cache is off or `ffuCacheShare` is on.
  Crates that bake `env!("CARGO_MANIFEST_DIR")` into compiled output (such as `sdl3-src`, `sdl3-image-src`,
  `sdl3-mixer-src`, `sdl3-ttf-src`, and `intel_tex_2`) now key on their verbatim path instead of colliding across different
  agents' or slots' `CARGO_HOME`s, preventing `sdl3-sys` CMake failures on missing source directories while preserving
  cross-slot and CI cache hits for all other crates. Docs: `docs/ffu-sandboxes.md`. Tests: `server/w9265SccacheVerbatimEnvDeps.test.ts`.
