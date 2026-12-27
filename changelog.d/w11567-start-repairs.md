- **A daemon restart no longer loses a worker that is just starting, and no worker is started twice** (w11567, step 1a): the
  folder of an agent host still starting, with the session's first message in it, is kept and the host taken back once it
  reports. A session whose host speaks another host protocol is not started beside it: the message waits in the queue until
  that host's turn is over.
- **A computer lets a project go only when the portal says so** (w11567): `project_sync` names the projects that are no longer the
  computer's. One that is merely missing from the list goes on.
