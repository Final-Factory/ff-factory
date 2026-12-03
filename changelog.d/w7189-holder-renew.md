- **The ssh deploy's update lock lets go soon after the portal dies, on Windows too** (w7189). On a Windows PC the lock's
  holder outlives its session (measured), so before, a portal that died mid-deploy left the machine's lock held until the
  holder's 40 min deadline. Now the deploy touches a renew file of its own every 2 min while it runs, on the Mac and Windows
  alike, and the holder lets go once that file is 7 min old: at most 7 min after the take, with nobody at the machine. This
  must be in before any Windows PC is switched to `updateLock` enforce (w7121). Docs: worker-install.md ("Updating").
  Tests: `server/updateLockRemote.test.ts`.
