- Clean-up (w11496): a closed worker's clone with work to save is no longer kept for good because ffu's row number scan had downloaded
  pull requests there. The rescue leaves those out by the rule the agent folders have (w11492), saves the work and removes the clone. A commit
  made in the clone still keeps it.
