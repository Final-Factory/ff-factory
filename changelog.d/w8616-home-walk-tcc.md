- **The first clean-up pass after a daemon start no longer stalls on a Mac's music library** (w8616, asked by
  lothsahn). On m3 the first pass of every daemon process sat for 30
  minutes to five hours in its `regular` or `own` step, until a deploy restart cut it off. A stack sample showed the
  daemon's folder read waiting in `open()`; the first folder the walk meets that macOS's privacy checks (TCC) guard is
  `~/Music/Music` (inferred: the stack does not name the path). The
  home folder walks behind both steps (Unity Libraries, Unity projects in use) now never open `~/Music/Music`,
  `~/Music/iTunes`, `~/Movies/TV` or a `.photoslibrary`. Every other folder read gets 30 s: one still waiting is
  said in the daemon log and passed over until it answers (at most two folders at once), and that pass plans no Unity
  editor removal, since a project in the unread folder is not known.
  Applies at each daemon's next update. Code: `server/homeWalk.ts`. Tests: `homeWalk.test.ts`.
