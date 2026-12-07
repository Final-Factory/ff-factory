- **The boot anchor's warn line now appears after every restart of a computer** (w8850, lothsahn; for w7228). The daemon
  logged `boot anchor: ... an earlier boot's (w7207, warn-only ...)` only when the uptime test had missed the restart (a
  boot shorter than the new boot's uptime at daemon start). Daemons start 65 to 77 s into a boot, so five real restarts
  (BEAST 4, LothDesktop 1) left no line and the warn week showed nothing. It now logs one line per restart of the
  computer, saying whether the anchor started again or was kept, and none for a daemon restart within a boot or a small
  forward clock step. Which boot is used does not change, and enforce stays off. Temp files that interrupted saves left
  beside the anchor (`boot-anchor.json.<pid>.tmp`, one on BEAST) are removed at daemon start, and a failed save removes
  its own. Docs: machines.md ("A power cut leaves nothing that holds a slot or the bench"). Tests:
  `w8850BootAnchorWarn.test.ts`.
