- **Only workers driven by owners of Final Factory change FF Factory's own repository** (w8934, Ben: "GitHub-side boundary
  so only hub owners' workers push to ff-factory"). A worker whose requests, requester or latest message include a
  member, or that runs in a project cell, is refused when it pushes to Final-Factory/ff-factory, opens or merges a PR
  there, or writes there through `gh api`, `ff-pr` or curl. FF Factory's own merge on green of such a PR is refused too.
  A worker that gains a member restarts without the right at its next turn. The credential a member's run holds and a
  GitHub ruleset on `main` are the remaining boundary, and they wait on Ben's decision. Docs: github-authority.md. Tests:
  `githubAuthority.test.ts`.
