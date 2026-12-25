- **A closed worker's git worktree is saved and goes, then the clone it belongs to** (lothsahn's w11194): until now the worktree kept
  both for good (biscuit's `ffa-c1d2cc02`: an unpushed merge commit in a clone, and uncommitted edits in its worktree). Only for a
  worktree and a clone in the same closed worker's folder, and only when nothing would be lost. The log line of each pass now counts why the other clones stay.
