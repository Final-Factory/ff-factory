- **A closed worker's linked worktree is judged again by the clean-up on Linux and macOS** (lothsahn's w11194): looking for the mark of a
  refused rescue under its `.git`, which is a file there, failed with ENOTDIR, so the log never said why the folder stays.
