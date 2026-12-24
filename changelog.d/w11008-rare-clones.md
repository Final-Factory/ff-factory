- Clean-up (w11008): three rare shapes of clone now keep their folder. (1) A commit only a linked worktree's detached HEAD names counts as
  unpushed work of the repository, also when that worktree's own folder is gone. (2) Submodules more than 4 levels down, which nobody looks
  at, keep the clone in both checks (one said "clean"). (3) The search for repositories in a folder goes to any depth, into `node_modules`
  and `Library`, and sees bare repositories, for stale build output too; a cache with one in it also keeps the folder around it, and a
  search that could not finish keeps the folder. Claude Code's own bare snapshots (`claude*/bash-edit-diff/`) are no work and still go.
