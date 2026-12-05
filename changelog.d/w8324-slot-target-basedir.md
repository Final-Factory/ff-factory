- **An ffu slot's build-script outputs hit CI's compile cache entries** (w8324): `ffu-slot take` adds the slot folder that holds its
  `target` (`ffu-sandboxes/slotN`) to `SCCACHE_BASEDIRS` on every OS. CI builds with no `CARGO_TARGET_DIR`, so its target is
  `<checkout>/target`, inside its base dir, and a build script's `OUT_DIR` strips to `target/...`; a slot's target sits beside its
  checkout, so its `OUT_DIR` kept the slot's own path and every crate that reads one (`include!(concat!(env!("OUT_DIR"), ...))`) and
  the crates after it missed. A clean slot build on BEAST against the CI-seeded cache: 361 Rust hits / 68 misses before, 400 / 29
  after (measured). A running slot server with the old base dirs is no longer the slot's, so the next `take` starts it again.
