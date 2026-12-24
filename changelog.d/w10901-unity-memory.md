- **A Unity editor or build starts only where its memory fits** (w10901, lothsahn). On 2026-12-23 an editor started on
  biscuit 2 s after a timed run ended; the CI job that run had held counted as none, and the kernel killed the editor 28
  minutes later at 13.6 GB. The start check now counts held CI jobs, what builds claimed in ffu's build gate and what
  Unity started lately has yet to grow into, and it claims the memory before it starts, so two starts never count on the
  same room. An editor that does not fit is queued and starts by itself when memory frees. Game work is placed on a
  computer that has the memory first. Same rule on every computer, no new setting. Docs: unity-lifecycle.md.
