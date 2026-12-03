- **Three test rigs no longer kill processes by pids read back later** (w7071, lothsahn: "find what ended that tree").
  `server/supervisorWinRig.ts`'s teardown SIGKILLed every pid its fake daemons had written, though they had already exited
  (or been killed mid-test), and `server/workerCaps.test.ts`'s stand-in host was ended the same way, its tool, mcp and
  person sleepers by their printed pids. A freed pid can belong to another test's process by then, and on Windows ending
  one node process ends its whole tree (libuv's kill-on-close job, measured on BEAST). The fake daemons now end themselves
  on an end file (or after ten minutes) and the rig waits for them; the stand-in host's tree ends through its own child
  handles when its stdin closes, and `server/hostWatch.test.ts`'s clean-up ends a stand-in only while its pid still has
  the start time it had when the test started it. The w5766 enforce test's failure message now says the host's exit code and signal and
  whether its claude and the person's program still run. Tests only; nothing a machine runs changes.
