- **Each sandbox's cargo home is its own** (w5616): with `sharedLock` warn or on, a sandbox worker's `CARGO_HOME` is its
  slot's own clone, `cache/slots/<sandbox>/cargo`, made from `cache/cargo` like the other slot caches, and `cache/cargo`
  becomes a seed (watched under warn, read-only under on). Nothing is merged back, so a crate one slot planted never
  reaches another; a crate the seed lacks is downloaded once per slot.
