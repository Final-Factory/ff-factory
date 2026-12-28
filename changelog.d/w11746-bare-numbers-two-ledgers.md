- **No part of the portal acts on the wrong request because two ledgers used the same number** (w11746): the rule of w11742 is
  now one function (`otherLedgers`, `server/otherLedger.ts`), and the other places that take a request from a PR's text or
  branch name ask it too: who is told of a PR's conflicts, handed it or woken for it, which merge wait is refused as one's own,
  merge on green, and the master batch's and post-merge check's message to the request whose PR broke the build.
- **A PR a worker opens with `ff-pr push` is known as its own** (w11746): only a `gh pr create` in its transcript counted
  before. `ff-pr push` now prints `ff-pr: opened <url>` for a PR it opened, and the portal reads that line; a `gh pr create`
  run from PowerShell counts too.
