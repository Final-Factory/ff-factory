- **The daemon reads a runner's `.env` only as a regular file** (w8300, lothsahn; follow-up of w8254). `readActiveHook`
  (`machine/benchRunners.ts`, the bench pause), `readHookEnv` (`machine/hookRestart.ts`, the idle listener restart) and the
  Windows runner-env ops (`machine/runnerEnv.ts`: configured, configure, current, seen) no longer follow a link or junction a
  CI job plants at `.env` or wait on a FIFO there (1 MiB cap). The listener restart takes `.env`'s mtime from the opened
  descriptor (`readRunnerEnv`). The Windows `configure` keeps its `.env.orig` from the text it read, not by copying the path
  again, and makes its temp file fresh (O_EXCL) so it never writes through a link planted at the temp name.
