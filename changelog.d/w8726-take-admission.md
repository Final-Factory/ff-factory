- **A take waits when the disk cannot hold the cold build it would start** (w8726, part of w8623, lothsahn). `ffu-slot take`
  estimates what a hand-over will write (a cold build of 14 GB, measured on m3 on 2026-12-06 and a guess elsewhere, less what
  the slot's target already holds; a warm slot on the taker's own branch needs nothing and is never refused) and compares it
  with free disk, less the other live holders' cold builds still writing, less the machine's warning line. daemon.json
  `ffuTakeAdmissionMode`: `warn` (the default) refuses nothing and logs one line per hand-over in
  `ffu-sandboxes/take-sweep.log` ("would wait: needs N GB, M GB free"); `on` first asks the daemon for the ffu first clean-up
  step, then answers exit 4 with the numbers so `take --wait` queues it; `off`. From the portal: `ops_worker machine_update`
  with `ffu_take_admission`. Why: on m3 on 2026-12-06 two or three cold builds started together and took the disk under its
  critical line; the only disk check was the 40 GB a new slot needs. Docs: ffu-sandboxes.md. Tests: `ffuSlotAdmission.test.ts`.
