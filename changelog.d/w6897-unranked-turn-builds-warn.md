- **A person's turn names the builds it still spares** (w6897, warn-only): while a person plays, or a timed run with no
  worker session holds the bench, a batch build of a worker that outranks the holder is still left at its priority, as
  before; the daemon now logs that it would lower it to idle priority (a person's turn) or stop it (a session-less run).
  Nothing changes yet: a second change turns it on. The nightly's build is never touched.
