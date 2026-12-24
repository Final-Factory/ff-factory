- **The daemon keeps answering while a busy disk is slow** (w10397, lothsahn). On LothDesktop its event loop stood still for up to
  61.5 s at a time (2026-12-22 to 2026-12-23), in checks whether a folder is a link, small file reads and program starts. The
  runner registration and environment reads, the transcript label walk, the runners' cache port file and the clean-up facts now
  run on a thread of their own (`server/fsChecks.ts`), and the disk-usage walker and the clean-up's `gh` start off the loop. What
  they decide is unchanged.
