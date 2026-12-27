- **The clean-up's locked-repository test no longer races git's background maintenance** (w11575, lothsahn). With git
  2.56.1 (GitHub's Linux runners), a commit's or fetch's detached `git maintenance` deletes its lock in `.git/objects`
  after the command has returned, so a repository the test had just aged sometimes read as "changed recently".
  `w11194LockedTemp.test.ts` turns it off for its own git calls, and `scripts/testEnv.ts` for every test run that loads it
  (`npm test` and Windows CI; the Linux CI step does not load it yet). The clean-up itself was right: it starts no maintenance.
