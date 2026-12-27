- Daemon start (w11127): asking `gh` about the owner's login and checking a sandbox's LFS folders no longer hold the daemon.
  After BEAST's restart of 2026-12-24 19:16 UTC they held it for about 27 s and 10 s of its first 200 s. A folder is now
  checked and listed, or checked and renamed into, in one step on a thread, with the same link checks as before.
- The daemon's other start-up programs start on a thread too (w11127): the Max events check, the keep-awake holder, the tray,
  the bench ticket helper, the uv folder holder, the voice helper, slot homes, folder copies and the self-update's clean-up.
