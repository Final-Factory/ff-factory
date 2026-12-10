- **Only workers driven by owners of Final Factory change FF Factory's own repository** (w8934, Ben: "GitHub-side boundary
  so only hub owners' workers push to ff-factory"). A worker whose requests, requester or latest message include a
  member, or that runs in a project cell, is refused when it pushes to Final-Factory/ff-factory, opens or merges a PR
  there, or writes there through `gh api`, `ff-pr` or curl. FF Factory's own merge on green of such a PR is refused too.
  For such a worker the guard also reads each command with quotes, wrappers and grouping taken out, and refuses remote
  and URL rewrites, git aliases, gh aliases and extensions, deploy keys, issues, labels and comments, GraphQL mutations
  and REST writes by hand (GETs pass). A member's message to an owner's worker is counted before it is delivered: the
  worker restarts without the right first, mid-turn or idle. The credential a member's run holds and a
  GitHub ruleset on `main` are the remaining boundary, and they wait on Ben's decision. Docs: github-authority.md. Tests:
  `githubAuthority.test.ts`.
