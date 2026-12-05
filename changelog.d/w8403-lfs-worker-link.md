- **Measured: a worker's own git-lfs cannot hard-link the main clone's LFS objects into its slot** (w8403). Between the
  daemon's sweeps (w8365), a worker's `git lfs pull` or checkout in a slot repo tries the same link the daemon's own
  checkout makes. Unfenced it succeeds (4 of 4 commands, on macOS, Linux and Windows); under the worker fences with the
  store lock on (Landlock, Seatbelt, the Low label) the link is refused and git-lfs copies the object from the main clone,
  so the slot stays warm and downloads nothing. `machine/lfsWorkerLink.test.ts` checks each fence with real git-lfs.
