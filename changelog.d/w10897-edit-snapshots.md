- **Claude Code's edit snapshots no longer keep a light folder on Windows** (lothsahn's w10897): the clean-up skipped these copies,
  which borrow a clone's git objects and hold no work, only under `claude-<user id>/`. In a worker's own temp folder the name is
  plain `claude/`, so each one counted as a clone that would lose its commits, and its worker's folder stayed.
