- **Closed workers' throwaway test repositories are now moved out** (w11265). The rule that only logged them acts by default
  (daemon.json `testReposAsideMode`: `on`): each goes whole to `<root>/backups/closed-test-repos` for 30 days, and moving it back
  restores it. Before the delete after those 30 days, the look for clones that need it and for running programs is made again,
  and a file saved beside the repository meanwhile keeps it.
