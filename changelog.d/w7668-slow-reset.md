- **A page that had backed off finds the portal again within about 2 s after a restart** (w7668, review note 1). A page
  whose attempts had timed out kept its long 15-45 s waits until a socket opened, so after a watchdog restart it stayed
  dark for one of them. An attempt refused at once (the portal down or restarting) now starts the slow count again, and
  a held slow attempt that the portal's end closes while the page waits brings one try in about 0.5 s
  (`socketSlowAfterFailure`, `socketRetryAfterSpareClosedMs` in `shared/socketPolicy.ts`).
