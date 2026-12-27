- **`ff-leftovers` judges three more big leftovers DELETE, and shows what the slot caches really cost** (w9542, lothsahn:
  "teach ff-leftovers to judge 3 big KEEP leftovers"). On m5 they were KEEP for want of a rule: a ParrelSync clone
  `sandboxes/<slot>_clone_<n>` is DELETE once its Library was not written for 7 days and no editor uses it (only its
  `Library` while a worker is in the sandbox; a `Temp/UnityLockfile` left by a killed editor no longer keeps it); another
  cargo target at the top of an ffu slot (`target-mine`, not `target/`) is DELETE after 24 h with no process naming the slot;
  a sandbox's `cicd/builds/*` and `cicd/build-*.log` are DELETE once 7 days old. `ff-leftovers folders` now lists
  `cache/slots` as one KEEP row, and `folders --cache-cost` measures its apparent and APFS-private size (m5: 53 caches,
  du 134 GB, 1.08 GB private). Docs: self-recovery.md. Tests: `w9542LeftoverRules.test.ts`.
