- **The placed uv and gh are tools only the daemon writes** (w7004 step 3a, still used by nothing). On Windows `<root>\tools\uv` and `<root>\tools\gh` are
  Medium now (`uv` and `gh` join `MEDIUM_TOOLS`, and the shared lock's list): a new copy inherits Medium from `tools` and is no
  longer labelled Low, so Low agents read and run them and no Low worker can rewrite them. A stamped copy a Low label still covers
  (every one placed before this), or that a Low agent cannot read or run, is replaced from a fresh download at the next update, with the reason
  in the line. Docs: worker-install.md (step 8a). Tests: `agentUvGh.test.ts`, `lowIntegrity.test.ts`.
- **Mac and Linux: the read fence gives back the pinned uv and gh** (`daemonReads.ts` `FENCE_READ_ALLOW`), as it does for
  git-lfs, so the agents can run them from `<root>/daemon/uv-0.13.10` and `gh-2.106.0` once something uses them. Applies at the
  daemon's next start.
- **A copy of uv or gh is current only if its stamp names every file in it** (w7064 review): a stamp from before this,
  which named only the programs, means the copy is placed again, as does any file added, changed or missing, or one with
  another hard link. On an update the daemon's Medium pass relabels a Low copy before `worker.ts tools` reads its labels,
  so the labels alone could not show a file a Low worker had added beside `uv.exe`.
