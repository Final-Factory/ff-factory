- **The placed uv and gh are tools only the daemon writes** (w7004 step 3a, still used by nothing). On Windows `<root>\tools\uv` and `<root>\tools\gh` are
  Medium now (`uv` and `gh` join `MEDIUM_TOOLS`, and the shared lock's list): a new copy inherits Medium from `tools` and is no
  longer labelled Low, so Low agents read and run them and no Low worker can rewrite them. A stamped copy a Low label still covers
  (every one placed before this), or that a Low agent cannot read or run, is replaced from a fresh download at the next update, with the reason
  in the line. Docs: worker-install.md (step 8a). Tests: `agentUvGh.test.ts`, `lowIntegrity.test.ts`.
- **Mac and Linux: the read fence gives back the pinned uv and gh** (`daemonReads.ts` `FENCE_READ_ALLOW`), as it does for
  git-lfs, so the agents can run them from `<root>/daemon/uv-0.13.10` and `gh-2.106.0` once something uses them. Applies at the
  daemon's next start.
