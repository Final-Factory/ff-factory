- **An elevated update no longer re-owns the daemon's retired app copies, and prunes them** (w8045, lothsahn). Windows'
  swap sets `app.old` aside as `app.old-<stamp>` when a file in it is still open, and nothing removed those copies.
  LothDesktop had 160 of them, about 1.3 million files, which giveRoot's `icacls <daemon> /setowner /T` walked for hours.
  giveRoot now gives the daemon folder without `/T`, then each entry except `app.old*`, `app.failed` and `app.broken*`
  (`RETIRED_APP`). Every app copy was already given while it was `app`. After the portal ssh key step, each update removes
  `app.old-*` and `app.broken*` past the newest 2 (`pruneRetiredApps`, newest by the stamp in the name; links never),
  oldest first and for at most 90 s, inside the portal's 15-minute ssh run (review w8048). What is left, or still open,
  goes at the next update. `app.old` and `app.failed`, the rollback's folders, are never pruned. Measured on
  BEAST, on a scratch daemon folder of 40 copies of 7,893 files: the old walk took 12 to 18 s, the new step 0.2 s, and
  the prune 21 to 30 s. Tests: `giveList.test.ts`.
