- **A new light folder no longer copies the tool caches in full on ext4 under the shared lock** (w11605, lothsahn: 2.40 GB
  per folder on biscuit). Under `sharedLock` `"on"`, on Linux disks with no block clones, a slot's clone names npm's content,
  Playwright's browsers and cargo's `.crate` files by symlink into the read-only seed, and leaves out what cargo unpacks by
  itself. Each slot's own folders stay its own; a write through a link is refused by the lock. Existing copies shrink at
  their next refresh. `slotCacheLinks: "off"` turns it off. Docs: worker-root.md §4.4. Tests:
  `w11605SlotCacheSymlinks.test.ts`.
