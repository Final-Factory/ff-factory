- **Slot cache clones stop costing a full seed each on ext4** (w9062, lothsahn: biscuit's 15 light folders held 86 GB of
  clones). On Linux disks with no block clones, a clone hard-links the seed's content-addressed entries (uv `archive-v*`,
  npm `_cacache/content-v*`, Playwright revisions) and copies the rest; never under `sharedLock` `"on"`, where a linked
  clone counts as missing and is remade as a copy once idle (`slotCacheLinks: "off"` turns it off). The uv seed is pruned
  (at most 6 h old) before it is cloned, no clone is made or refreshed while the disk is short of space, and an idle light
  folder under `"warn"` gets its clone from `ensure()` or its first worker. Docs: worker-root.md §4.4. Tests:
  `w9062SlotCacheLinks.test.ts`.
