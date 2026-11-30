- **The ssh deploy's update lock: three fixes from its review** (w7143). Each deploy's holder now watches a release file of
  its own (`<daemon>/update-lock.<deploy>.release`), so a second deploy to the same machine starting can no longer remove
  the release the first one just wrote and leave its holder waiting out the deadline. Lock code that cannot be read from the
  portal's checkout is now gone past with a warning, like a holder that cannot run, instead of stopping the deploy. The docs
  now say the holder's 40 min deadline counts from the take (a holder lives up to about 55 min with the 15 min wait).
  Docs: worker-install.md ("Updating"). Tests: `server/updateLockRemote.test.ts`.
