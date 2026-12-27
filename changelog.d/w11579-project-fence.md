- **A project's daemon on a shared computer starts its workers inside the main daemon's fence** (w11579, lothsahn). A full-profile
  project's daemon got only part of the main daemon's settings. On Windows its fence never came up, so no worker of it could start; on
  macOS and Linux its workers started, but could write in the main clone, `players`, `seed`, `tools` and the shared caches. Now it takes
  the main daemon's locks and fence settings, waits until that daemon says its fence is on, checks it with a program of its own, and
  otherwise starts no worker and says why. Only the main daemon sets up the shared folders. A worker
  that outlived a restart of the project's daemon in no fence, or without a lock that is on now, is stopped, and its next message starts it in today's. See docs/multi-project.md §3.2 and
  docs/two-portals-first-connection.md.
