- **The update lock's review notes** (w7192, from the reviews of #1733 and #1747). A lock file that is there but cannot be
  read no longer makes an update spin at full speed forever: it is waited for like a live holder, then gone past with a
  warning. Under enforce, a stale lock that cannot be removed is no longer refused as if a live updater held it: after the
  15 min wait it is gone past with a warning that names the file. The ssh deploy's renewals are timed from their start and
  stop once the holder has let go; its Mac renewal uses `touch -c`; and its wait for the holder's answer starts again at
  each line the holder prints, so a slow holder is not gone past under enforce. Docs: worker-install.md says how to leave
  enforce while an updater is stuck. Tests: `scripts/worker/updateLock.test.ts`, `server/updateLockRemote.test.ts`.
