- **`ff-pr push` runs ffu's sorted-list script on a merge conflict before the worker resolves it by hand** (w11720): the
  trunk's own `tools/keep_sorted.py --remerge`, one conflicted file at a time. When it settles them all the merge is committed
  but not pushed, so the worker compiles and tests first; otherwise only the files still in conflict are named. The conflict
  wakes for ffu name the command, and every ffu conflict leaves an `ffu conflict:` line in the portal's journal
  (docs/orchestrators.md). No setting changes. Needs a portal deploy and each machine's daemon update.
