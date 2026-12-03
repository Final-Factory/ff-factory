- **The portal's ssh deploy takes the machine's update lock too** (w7143, after w7121). Adding or redeploying a Mac or a
  Windows PC over ssh (`server/machineDeploy.ts deploy`) holds `<daemon>/update.lock` on the machine from before it copies
  the code until the swap is done, so it cannot overlap the installer's update or a link update job. A small holder
  (`scripts/worker/updateLockHold.ts`, shipped with the lock's code) takes it there. Warn only: past 15 min, or with no
  holder able to run, the deploy says so and goes on. It lets go on the deploy's release, when the portal's session drops,
  or 40 min after it took the lock, with nobody at the machine. Linux PCs are not deployed over ssh. Also: after a warn, a
  nested take of the same lock goes on at once even when another updater holds it by then (one 15 min wait, never two).
  Docs: worker-install.md ("Updating"). Tests: `server/updateLockRemote.test.ts`, `scripts/worker/updateLock.test.ts`.
