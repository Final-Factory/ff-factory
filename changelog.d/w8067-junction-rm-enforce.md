- Windows workers: a Bash `rm -r` over a folder holding a junction is now refused, with the `` cmd //c rd //s //q "<path>" `` command
  to run instead (quoted so a path with a space deletes that folder only) (w8067, after w6266's quiet warn week). The check's budget is per command, folders are read entry by entry,
  and an `rm` inside `bash -c` / `sh -c`, `eval`, brackets, after a shell keyword or behind
  `timeout`/`nice`/`env`/`sudo` is read too. A walk that runs out of budget only adds a note. Config
  `junctionRmFence` "warn" (an owner's key) is the recovery switch. Applies after a portal deploy and each machine's daemon
  update; an older daemon only warns.
