- **The worker installer keeps its window and its output** (w8016, lothsahn: "When power shell commands ended for
  LothLaptop the window closed automatically"). Run the documented way at a person's PowerShell prompt
  (`& ([scriptblock]::Create((irm .../install.ps1))) -Update ...`), `install.ps1` now returns to the prompt with its exit
  code in `$LASTEXITCODE` instead of closing the window; with `-File`, `-Command`, `-NonInteractive` or a pipe (the
  rollout, the ops worker, CI, join.ps1) it still exits with that code. Every run of `install.ps1` and `install.sh` writes
  its whole output, with no credential in it, to `<root>/logs/install-<time>-<random>.log` (the newest 30 kept; a run
  refused before an install exists writes to the temp folder) and prints the path last. Docs: worker-install.md
  ("Updating", "The installer's log and its window"). Tests: `scripts/worker/installLog.test.ts`.
