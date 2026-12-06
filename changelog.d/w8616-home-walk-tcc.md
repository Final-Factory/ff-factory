- **The first clean-up pass after a daemon start no longer stalls on a Mac's music library** (w8616, lothsahn: "find
  why the `own` step takes about an hour on m3 and fix it"). On m3 the first pass of every daemon process sat for 30
  minutes to five hours in its `regular` or `own` step, until a deploy restart cut it off. A stack sample showed the
  daemon's folder read waiting in `open()` on `~/Music/Music`, a media library macOS's privacy checks (TCC) guard. The
  home folder walks behind both steps (Unity Libraries, Unity projects in use) now never open `~/Music/Music`,
  `~/Music/iTunes`, `~/Movies/TV` or a `.photoslibrary`. Every other folder read gets 30 s: one still waiting is
  said in the daemon log, counted as unreadable (as a refused folder always was), and passed over until it answers.
  Applies at each daemon's next update. Code: `server/homeWalk.ts`. Tests: `homeWalk.test.ts`.
