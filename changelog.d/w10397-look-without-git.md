- **A refused ffu slot request no longer fetches from GitHub for nothing** (w10397, lothsahn). When every holder runs and uses its slot,
  `ffu-slot take` now says so without starting git. One such look took 192 s on LothDesktop at 100% CPU (2026-12-23), 180 s of it git
  checking and fetching the remote, and other workers' requests wait behind a look. Docs: ffu-sandboxes.md.
