- **A request is never Blocked on its own pull request merging** (w8060, asked by lothsahn). Nothing merges a worker's own
  pull request but that worker, so such a wait never cleared: w7682 sat Blocked 35 h on "PR Final-Factory/ffu#1519 merging",
  its own PR, after the other half of its gate (w7742) cleared. `blocked_on` now refuses a `prs` merge wait on the caller's
  own PR (linked to the request, its `Request:` line, or a head branch that is the worker's sandbox branch or named for the
  request) and says to wait on `ci:` for it instead; `decide_work block` refuses one on a PR linked to the request (unless a
  CI wait on it is kept). A gate of that kind set before this clears in the blocker watch, so the worker is resumed once its
  other gates have cleared (w7682 and its own worker unjam at the first look after the deploy). Needs a portal deploy; the
  tool's description reaches a worker once its machine's daemon has updated.
