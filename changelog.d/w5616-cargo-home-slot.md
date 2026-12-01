- **Each sandbox's cargo home is its own** (w5616): with `sharedLock` warn or on, a sandbox worker's `CARGO_HOME` is its
  slot's own clone, `cache/slots/<sandbox>/cargo`, made from `cache/cargo` like the other slot caches, and `cache/cargo`
  becomes a seed (watched under warn, read-only under on). Nothing is merged back, so a crate one slot planted never
  reaches another; the seed never grows, so a crate it lacks is downloaded again after each daily refresh of the slot's
  clone. `ffu-slot take` offers a slot first to a worker whose CARGO_HOME last built it, since cargo rebuilds every
  dependency when the source path changes (review w7445, measured on m5), but never a slot whose last holder's work would
  have to be rescued in place of a clean one (review w7454). A missing cargo or dotnet clone no longer holds
  `sharedLock` "on" off for the daemon run, so the deploy of a new slot cache tool does not turn "on" down to warn.
