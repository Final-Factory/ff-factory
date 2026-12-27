- **A worker refused an ffu slot no longer holds up everyone else's slot requests** (w10397, lothsahn). On busy computers a refused
  `ffu-slot take` still held the slots' lock for 31 to 201 s (2026-12-23), because it fetched and judged every slot under it. It now does
  that under a lock of its own (`.look-lock`), so releases and hand-overs go through meanwhile, and a take that gets a slot fetches
  outside the slots' lock too. A lock held 30 s or more is logged with its slowest steps. Docs: ffu-sandboxes.md.
