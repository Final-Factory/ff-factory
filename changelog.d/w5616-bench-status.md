- **A worker's bench ticket keeps its status files in its own temp folder** (w5616): `unity-slot run` in an agent's shell
  now writes them to `<root>/tmp/ffa-<id>/bench-status`, a folder its slot owns, instead of `<root>/tmp/bench-status`,
  which every slot wrote (the per-slot fence's warn watch counts it as the slot's own). The daemon, with no session
  temp, keeps `<root>/tmp/bench-status`. Needs a daemon update (unity-slot runs the machine's FF Factory code).
