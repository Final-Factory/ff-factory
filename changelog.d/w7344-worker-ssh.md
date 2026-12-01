- **Only the ops worker uses ssh** (w7344, every OS, asked by lothsahn): behind daemon.json `workerSsh` (`refuse`, or
  `off`, the default), set per machine with `machine_update worker_ssh` (installer `--worker-ssh`, install.ps1
  `-WorkerSsh`). Under `refuse` the guard refuses a worker session's ssh, scp, sftp, rsync over ssh, PowerShell remoting
  over ssh and git or gh over ssh (in every pipeline stage, subshell, substitution, `eval` and Monitor command; an
  ssh-client word anywhere outside a read or print verb, PowerShell scriptblocks and wrappers included, and text piped
  into a shell), naming the route (hand it up for the ops worker, the portal's scoped operations, an
  https remote), a folder of refusing `ssh`, `scp` and `sftp` (shell scripts, `.cmd` files and, for programs started without a shell on Windows, `.exe` programs built by .NET Framework's csc; modes mended at each launch and by the daemon; a folder that cannot be made starts no worker) goes first on the worker's PATH and, after the Bash
  tool's login profile, again from `CLAUDE_ENV_FILE` (`<root>/tools-medium/ssh-refuse`, so ssh by name is refused however a
  command spells it; a full path to ssh.exe or /usr/bin/ssh, a login shell inside a command, and git started from PowerShell or cmd with GIT_SSH_COMMAND cleared are the gap left), and the worker's git rewrites GitHub ssh URLs to https and gets an ssh program that refuses. The ops
  worker's ssh is unchanged. Worker briefs and docs that told workers to ssh now hand the step up. Tests:
  `workerSsh.test.ts`, `opsWorker.test.ts`, `worker-install.test.ts`, `linkJob.test.ts`, `placement.test.ts`.
  Docs: worker-fence.md, "Workers do not use ssh".
