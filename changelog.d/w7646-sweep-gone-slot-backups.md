- **The daemon's sweep of slot-plugins now removes a deleted light folder's plugins backup** (w7646). Each slot keeps one
  backup of its former plugins, `<slot>.replaced` (21 MB on BEAST), and the sweep kept them all, so the backup of a light
  folder that had been deleted stayed for good: 5 of 30 on BEAST and about 5 of 41 on LothDesktop (2026-12-02). Such a
  backup now goes under the same rules as a stale stage folder: its slot is no longer listed, no live seed holds it, and
  it has been untouched for an hour. A listed slot's backup stays. Every OS.
