- **The own-PR merge gate tells legs, parents and reviewers apart** (w8065, asked by lothsahn; w8062's review of #1921).
  A wait on a request's own pull request merging is still refused (w8060), but now only when no other leg of the request has
  that PR: leg B of a fan-out may wait on leg A's PR (its head is leg A's sandbox branch, leg A waits on its CI, or leg A is
  mid-turn on the request), and such a wait is no longer cleared with "merge it yourself". `decide_work block` reads the PR
  from GitHub, so a parent may be blocked on its child's PR (`Request: <child>`, `Part of: <parent>`). A worker's sandbox
  branch alone no longer makes a PR its own, so a reviewer whose sandbox sits on the PR's branch may wait on it merging.
