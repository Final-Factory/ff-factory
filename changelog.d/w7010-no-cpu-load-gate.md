- **CI runners are no longer paused for CPU load, on any machine** (w7010; lothsahn: "Get rid of that rule. They should
  only be paused when the exclusive lock is held."). The daemon's CPU load gate (w3305) suspended LothDesktop's two ffu
  runners while its CPU was over 70%, so GitHub showed them offline: on 2026-11-29 `ffu-lothdesktop-1` was suspended about
  9.2 h and `-2` about 6.7 h of the day's first 16.6 h. `LOAD_GATES` is now empty: a runner pauses only for the exclusive
  bench turn or a person's hold (w5916), and CI-first (w6110) gives a running job the CPU. The daemon resumes the listeners
  the gate left suspended at its first look after the update. Needs a daemon update.
