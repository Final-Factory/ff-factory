- **Two daemon updates on one machine no longer overlap, and an app folder left without code is put right by itself**
  (w7121, after LothDesktop's 2026-11-29 overlap of a link update job and a hand-run `install.ps1 -Update`). Every updater
  on Windows, macOS and Linux (the installer's update, reinstall and install over an existing daemon; the link update
  job) takes `<daemon>/update.lock`; a second one waits up to 15 min, naming the holder once a minute, and a stale lock
  (its process gone, or its pid reused: checked by start time) is broken. Warn only: past the wait an update says it would
  be refused under enforce and goes on, as before. An `app` with no `machine/daemon.ts` or `VERSION` while `app.old` has
  them is put back by the installer's update and by the link job's put-back, with nobody at the machine. Docs:
  worker-install.md ("Updating"). Tests: `updateLock.test.ts`, `codeHeal.test.ts`, `linkJob.test.ts`, and an overlap and
  a heal leg in `scripts/worker/test/link-e2e.ts` on all three OSes.
