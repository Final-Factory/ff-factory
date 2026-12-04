- **The CI hook refresh never writes through a planted link or waits on a FIFO** (w8254, lothsahn; follow-up of w8241).
  `writeTextAtomic` (`machine/hookRefresh.ts`) makes its temp `<file>.ff-refresh-<pid>` fresh (whatever is at the name is
  unlinked, then an O_EXCL | O_NOFOLLOW | O_NONBLOCK open), keeps a hook's mode only from a regular file, and a runner whose
  `bench-hook` folder is a link or a junction is left alone, said once, with nothing read or written through it. The three
  other readers of that folder, `benchHookRoot` (`machine/runnerOwner.ts`, the runner ownership check), `readHookCopy`
  (`machine/benchRunners.ts`, the bench pause) and `readHookEnv` (`machine/hookRestart.ts`, the listener restart), read
  nothing through such a folder either, and take `worker-root` and the `bench_queue.py` copy only as regular files (no link
  followed, no FIFO waited on).
