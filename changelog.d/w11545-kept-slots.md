- **A game sandbox is no longer kept from every worker for good by a crashed editor's lock file or by git-ignored files** (w11545):
  after a project moved to its own portal, a sandbox whose last worker that portal does not know read "not free" as long as
  `Temp/UnityLockfile` or an ignored file Unity does not make again (sound banks, screenshots, editor settings) lay there, which is
  nearly always. The lock file now counts only with a Unity editor behind it (`machine/daemon.ts` `processIn`,
  `server/staleLock.ts` `editorOfNoProject`), and ignored files stop only a delete (`machine/sandboxWorkers.ts` `onlyIn`): the next
  worker starts, and they stay where they are. Uncommitted and untracked files, a commit on no branch, a running program and
  anything that cannot be read keep the sandbox as before.
