- **The ffu slot lease fixes review w7747's findings** (w5616; the lease is still off by default). A daemon-run `ffu-slot`
  stops when the worker that asked hangs up or its wait runs out, so a dropped `take --wait` no longer takes a slot behind
  it; a local fallback runs with the machine's CARGO_HOME instead of an empty slot one; the daemon's own-files list adds
  `slots.json.tmp`; an unreadable daemon answer is no longer read as "daemon unreachable" (which would have run the command
  twice); the tests check the daemon's real handler. docs/ffu-sandboxes.md "The lease".
