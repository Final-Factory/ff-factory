- **The daemon puts no hard link to a file a worker may not write into a folder a worker may write** (w8365, follow-up of
  w8297's review). Timed-run player slots (`<root>/players/<slot>/player`) were filled with hard links to the timing builds
  in `<root>/timing/builds`; they are now copies (clones on APFS, Btrfs, XFS and ReFS), and a slot that still holds the old
  links is refilled with copies at its next run. Measured on GitHub's Windows runner (server/w8365LinkMove.test.ts): a Low
  worker may move or delete a hard link a Medium process made in its Low folder, even though the file carries the Medium
  label, so it could move such a link over `cache/sccache/CACHEDIR.TAG` and have the runners' Medium sccache server write the
  file. The daemon's three other links made inside worker folders (the compile cache's port lock, the slot caches' publish
  and lab fixtures) now check that the new name is the file they meant (`linkSame` in server/fsLink.ts), since macOS
  `link()` follows a symbolic link at its source. **Slot repos' LFS objects get copies of their own**: git-lfs hard-links an
  object from the main clone's LFS store (the alternate's reference store) when the daemon's checkout fetches it, and
  lothdesktop held 680 such names in slot1 and slot4; `machine/lfsUnlink.ts` clones each into the daemon's own temp folder,
  checks it against its id and renames it over the link (only through real folders, never a link or junction), after
  provision, after a switch and once per slot at each daemon start; a slot whose sweep left something waits 6 hours. `scripts/hardlinkAudit.mjs`
  lists a machine's links by area. Applies at each daemon's next update.
