- **Work of two projects in one worker program keeps to its own project** (w11567, step 4): an agent's launch that waited its turn and an
  answer from the shared spawn thread now come back in the project that asked, git gets the environment of the moment instead of the one
  from the daemon's start, and the check whether work is on GitHub asks with the project's own login. A second project in a process can
  have its own `process.env` (`server/projectProcessEnv.ts`); nothing uses that yet.
  A program started with no `env` of its own gets its project's too, also from node 24.24 on, which gives it the system's block instead.
