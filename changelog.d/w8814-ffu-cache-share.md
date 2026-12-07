- **ffu slots can share their compile caches** (w8814, lothsahn: "We need to share data as much as possible to reduce disk,
  and we need compiles to go faster. However, I'm worried about things like baked in absolute paths"). A new per-machine
  switch, daemon.json `ffuCacheShare` (`machine_update` `ffu_cache_share`, the installers' `--ffu-cache-share` and
  `-FfuCacheShare`), off by default and in no machine's standard: a prototype for LothDesktop. With it on, every ffu slot
  of the machine uses one cargo home (`cache/ffu-shared/cargo`) and one sccache store (`cache/ffu-shared/sccache`, 40 GiB
  at least) with no `SCCACHE_BASEDIRS`, no remapped cargo home and no cross-machine server, so a compile's key holds every
  path it was made with: slots share the registry crates, whose paths are now the same, and a crate of the workspace is
  served only to its own slot. A released slot's target is set aside and deleted. A slot switches over at its next take.
  Docs: ffu-sandboxes.md ("Shared caches"), machine-config.md. Tests: `w8814FfuCacheShare.test.ts`.
