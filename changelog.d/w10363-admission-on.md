- **A new ffu build that would not fit on the disk now waits on every computer** (w10363, lothsahn). `ffu-slot take`'s check of the
  disk a cold build needs (w8726) ran as `on` on m3 and only logged on LothDesktop and m5, where four builds at once took free
  disk from 46 to 15 GB in 49 minutes on 2026-12-23. `ffuTakeAdmissionMode` is now `on` when unset, and every install and
  update raises a machine to it. Way back: `--ffu-take-admission warn` (or `ops_worker machine_update ffu_take_admission`).
  That lowering now lasts: the heal did not know the flags of this switch and the four clean-up switches of w9594 by name, so
  the next update undid them. Docs: ffu-sandboxes.md, machine-config.md.
