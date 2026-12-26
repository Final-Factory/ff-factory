- **Tests no longer race git's background maintenance** (w11575, lothsahn). Since a newer git (2.56.1 on GitHub's Linux
  runners), a commit's or fetch's detached `git maintenance` deletes its lock in `.git/objects` after the command has
  returned, so a repository a test had just aged sometimes read as "changed recently" (`w11194LockedTemp.test.ts`).
  `scripts/testEnv.ts` now turns automatic maintenance off for every git a test starts. The clean-up itself was right:
  it starts no maintenance.
