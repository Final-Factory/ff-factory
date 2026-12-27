- **The GitHub fan-out guard reads only the scripts a command runs** (w9813, for lothsahn): live on 2026-12-18 it refused
  `grep … machine/daemon.ts`, `rm -f x.py` and `node --test server/ghFanOut.test.ts`, taking every file named in a command
  for a script it runs. It now reads the program of each simple command and the scripts handed to an interpreter (past
  `timeout`, `env`, `uv run --with …` and the like), skips `*.test.*` files, and counts thread pools or `Promise.all` in the
  command's own text only in an inline program (`-c`, `-e`, a heredoc); `xargs -P`, GNU parallel and `gh … &` in a loop
  are still refused anywhere. And `ff-runs` now reaches Windows workers: the daemon's stray-shim check (w6101) moved it out
  of the shims folder as soon as it was written, since its list of the daemon's shims did not name it. `gh run download`
  gives its throttle slot back once started (a bulk read waited 290 s behind downloads), and a portal call that waited a
  minute or more is logged with who it was.
