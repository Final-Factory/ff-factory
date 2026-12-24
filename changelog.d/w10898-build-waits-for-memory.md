- **A worker's build starts beside a CI job only when there is memory for it** (w10898, lothsahn). On biscuit the CI memory
  guard (w10817) paused every worker's build at once and let all go on at once at 12 GB available, while the paused compiles
  themselves held 6.4 to 10 GB: on 2026-12-24 they stood still about two thirds of the time, and CI's tests waited beside
  them. Builds now queue while a CI job runs: the oldest goes on when its 4 GB fits above the 8 GB mark beside what the
  running builds may still take, later ones never pass it, and the 15-minute cap stays. The worker's note says how much
  memory is missing and how many builds are ahead. Values and machines are unchanged. Docs: unity-lifecycle.md.
