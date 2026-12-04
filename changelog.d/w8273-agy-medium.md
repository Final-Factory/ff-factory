- **The placed agy stays Medium, and a held put-aside copy no longer fails its install** (w8273, lothsahn: "Every machine
  update fails to install the agent tool agy 1.5.23 on LothDesktop"). w8014 placed the Antigravity CLI at `tools\agy` but left
  it out of the worker-integrity fence's Medium list, so the fence labelled it Low (15 times on LothDesktop on 2026-12-04), and
  every update's label check replaced the 250 MB copy from a fresh download. When something still held the copy put aside,
  its removal failed with EPERM after the new copy was already in place and stamped, and the install said "could not put".
  Now `agy` is in `MEDIUM_TOOLS` and `SHARED_LOCK_TOOLS` (its stages and `agy.old-*` copies inherit Medium like uv's and gh's),
  a put-aside copy that cannot be removed stays and is said as held (no WARNING), and each later run's tidy removes it once it
  is an hour old and nothing holds it, naming any still held. Windows only (macOS and Linux place agy in a versioned folder in
  the daemon's folder, and a running program's file can be removed there). Tests: `agentUvGh.test.ts`, `lowIntegrity.test.ts`,
  `sharedLock.test.ts`.
