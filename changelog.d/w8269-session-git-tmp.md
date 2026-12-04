- **Each Windows worker session can have its own Git Bash, so its `/tmp` is its own temp folder** (w8269). Git Bash mounts
  `/tmp` from TEMP once per Git install and shares that mount with every msys process of the install, so all workers on a
  machine shared one `/tmp` (another session's `ffa-<id>`): on LothDesktop a worker's `cd /tmp/ff && git switch -c ...` ran
  in another worker's clone. The daemon now makes `<root>\tools\git-session\<session>` (hard links of `bin`, `cmd` and
  `usr\bin`, junctions for the rest), which msys treats as another install. Warn-first (lockout rule): daemon.json
  `sessionGitBash` absent or `"warn"` makes and checks it and logs the `/tmp` the session would get; `"on"` gives it to Low
  sessions as Claude Code's Git Bash and PATH; `"off"` does nothing. Removed junction-safe once the session is closed.
  The temp-write fence also judges a writing git command after `cd` into a system temp folder, as `git -C` there is
  (macOS and Linux: on Windows it does not catch the shared Git Bash `/tmp`, which only the session Git fixes). Docs:
  self-recovery.md ("Per-agent hygiene"), worker-fence.md. Tests: `sessionGit.test.ts`, `tmpWriteFence.test.ts`.
