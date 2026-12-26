- **A project cell's base clone no longer stays on old code because of a modified file** (w11565). The cell keeps the modified
  files as a commit in that clone (`refs/ff-saved/`), then moves to the newest code. Final Factory's move had changed the
  `AGENTS.md` link in its copy, so its orchestrators read old code; the move now copies links unchanged. The "base clone is
  not being refreshed" notice also covers a clone that is fetched but cannot move.
