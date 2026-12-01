- **An updater that ends without reaching its `finally` no longer leaves the update lock behind** (w7331, follow-up of
  w7201). While a process holds `<daemon>/update.lock`, its exit (including a crash on an unhandled error such as EPIPE on a
  closed ssh session) and, on Windows, SIGINT or SIGHUP (unless its own code handles that signal, as the reinstall does)
  remove it. macOS and Linux hook no signal, so `nohup` keeps working. A signal there, or a kill no process sees, still
  leaves it, and the next update breaks it as stale. Cause found on LothDesktop: an ops
  worker's elevated ssh update ended mid-run when its ssh client closed. Docs: worker-install.md ("An updater that ends
  leaves no lock"). Tests: `updateLock.test.ts`.
