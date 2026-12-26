- **A worker that starts while its sandbox's caches are refreshed keeps them** (w11580, lothsahn). The daemon checked that the
  sandbox was idle, copied each cache (minutes on a Linux disk without block clones), then swapped the copy in without asking again, so
  a uv or npm command of a worker that had started meanwhile could fail. It now asks again right before each swap, a project daemon's
  workers and workers still on their way up included, and drops the copy if the sandbox is no longer idle.
