- **Three clean-up gaps from m5's low-disk clean-up closed** (w9768, lothsahn; found by w9767). `ff-leftovers remove`
  now checks with a real write that the worker can write a DELETE row before it deletes anything: a folder its write
  fence refuses (another worker's temp folder, a sibling ParrelSync clone) is left whole with a KEEP line naming the
  daemon's own pass (or `machine_cleanup` on a disk clean-up request) as its route, instead of a part-way EPERM failure.
  The daemon's removal makes read-only folders in a tree writable (owner rwx, links not followed) and tries once more
  after EACCES or EPERM, so the `tmp/*.ffclean-*` leftovers holding a test's read-only folder go instead of failing every
  pass. The daemon's ParrelSync clone rule (w9544) now measures the clone's Library and Temp as `ff-leftovers folders`
  does, not the clone's top folder (its links into the live sandbox and Finder's files moved it), checks only the
  Library's own path for links off Windows (rm unlinks a link inside without following it), and lists every clone it
  keeps with the reason. Applies on each machine's next daemon update. Tests: `w9768CleanupGaps.test.ts`,
  `cleanupFolders.test.ts`.
