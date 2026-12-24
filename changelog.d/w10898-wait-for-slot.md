- **A worker waits for an ffu build slot asleep, and pushes no uncompiled code** (w10898, lothsahn). When every slot on its
  computer is held it calls `blocked_on` with `ffu_slot: true` and ends its turn. FF Factory keeps its place in line, by
  priority and then by who asked first, resumes it when a slot is its to take and sets that slot aside for 10 minutes. On
  2026-12-24 two ffu pull requests were opened that nothing had compiled. Docs: ffu-sandboxes.md.
