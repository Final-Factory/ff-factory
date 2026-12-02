- **The Worker update e2e finds the job's supervisor check line in the job's own log** (w7695, a flaky '(no line)' on
  windows-latest in run 46881815084). The job's report keeps only the last 12,000 characters of its log section
  (`linkJob.ts` `jobLog`), and the w6662 line, printed mid-install, can fall before them; the e2e now reads it from
  `update-job.log` when the report lacks it and says which. On Windows the installer now prints the supervisor check's line
  whenever the supervisor should run (before: only when it counted none by command line), listing every powershell.exe it
  saw, and tells a command line that names the supervisor's path apart from a supervisor's own. Tests:
  `worker-install.test.ts`.
  The task's own supervisor is now shown as "a supervisor running <path>": the task starts it through `conhost --headless`,
  which passes the `-File` path unquoted (measured), so the old quoted-only pattern never named it. Any other command line
  that names the path is shown only by its shape (after -File or not, how many characters follow the path).
