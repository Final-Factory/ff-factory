- **`unity-slot run --detach` and `acquire` work on Windows again, and help takes no slot** (w11619, lothsahn). Since w11317's
  fix (#2722) the detached job was a plain child of the `unity-slot` call, and node on Windows ends those when it exits: every
  detached run died at once and an acquired slot lost its holder. A small keeper process, detached, now starts the job with a
  hidden console and stays until it ends, on every OS, so nothing leaks `OpenConsole.exe` and the build reaper sees an owner.
  `--help` and `-h` anywhere before the `--` print the usage for every `unity-slot` subcommand (`run --help` queued for a
  slot), and `ff-leftovers end --help` no longer ends anything. `unity-slot serve` on a Mac no longer reads file cache as used memory, which held every launch. `ffu-slot` was right already (w6977). Docs:
  unity-lifecycle.md. Tests: `machine/w11619UnitySlotCli.test.ts` on Linux, Windows and macOS.
