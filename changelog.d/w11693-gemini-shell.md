- **A Gemini worker's commands on Windows are checked as PowerShell by the path and temp-folder rules too** (w11693, lothsahn).
  Its shell calls are all named Bash though PowerShell runs them; these rules now read the shell that runs, as the GitHub
  rules do since w11676 ([docs/worker-fence.md](docs/worker-fence.md)).
