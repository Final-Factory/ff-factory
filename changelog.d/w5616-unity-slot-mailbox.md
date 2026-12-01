- **Two more shared folders of the Unity slots mailbox become each slot's own** (w5616): `unity-slot run --detach` keeps its
  job files in the session's own temp folder (`<TMPDIR>/unity-slot-jobs`, when `TMPDIR` is the agent's `ffa-<session>` folder)
  instead of `<root>/unity-slots/jobs`, and `unity-slot wait` looks in both. On macOS a worker's shell notes its session in
  `unity-slots/shell-groups/<sandbox>/<session>.tsv`, a folder the daemon makes when it starts the agent, and the daemon's
  reader finds the lines in every sandbox folder and in the old top folder. `slotWriteSet` can now hold the slot's `procs` and
  `shell-groups` subfolders. Needs a daemon update (a worker of an older daemon keeps writing the shared folders).
