- **Throwaway test repositories with no remote no longer stay for good in closed workers' temp folders** (w11265). A repository
  whose every commit is by a test identity, whose files are all tiny and in git, and that nothing else needs is moved whole to
  `<root>/backups/closed-test-repos` and deleted 30 days later, unless it changed, a clone needs it or a program uses it by then;
  moving it back restores it. Anything else stays. daemon.json `testReposAsideMode`: `on` (the default), `warn` only logs, `off`;
  `docs/self-recovery.md`.
