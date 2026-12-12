- **`ff-leftovers` trims idle Burst JIT libraries on Linux and Windows too, not only macOS** (w9061): idleJitEntries matched only
  `<hash>.bundle` (+ `.bundle.dSYM`), so the Linux `<hash>.so` and Windows `<hash>.dll` (+ `.pdb`) the editor writes in
  `Library/BurstCache/JIT` were always KEEP (biscuit's slot1: 2,276 `.so` files, 23 GB, 19.1 GB unread for 14+ days, measured
  2026-12-12). A library and every `<hash>.*` sidecar beside it go together after 14 days with no access or write to any of them,
  and still only on a volume that records reads; the Library seed's JIT stays as before.
