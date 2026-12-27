- **Each project's login, git fence and Claude folder are its own** (w11567, step 3c): the worker program keeps the GitHub login of its
  own git and gh, the fenced git launcher and the workers' Claude Code folder for each project, not once for the whole program, and
  writes no login into its own environment while it runs. Nothing changes while each daemon has one portal.
