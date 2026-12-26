- **A computer no longer runs two daemons for one project after a restart** (w11614): the main daemon writes down each project daemon
  it starts (`children-running.json` in its folder) and, at its next start, ends one still running before it starts another. It ends
  only a process whose pid, start time and command line all fit its own record, and only that process: the project's workers run on
  and the new daemon takes them over. One that cannot be ended is logged and told to the portal, no second one starts beside it, and
  it is tried again. A project daemon that hangs as it starts now leaves lines in its log that show which part of it still ran.
  Needs a daemon update on each computer; one left behind by an older version was never written down and is not ended.
