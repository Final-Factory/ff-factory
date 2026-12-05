- **On Windows, a worker's Claude home no longer lets a planted link make a file for the host** (w8332, lothsahn; a
  follow-up of w8312). The settings-carried marker (`.ff-settings-carried`) was made with a plain exclusive create (`wx`),
  and `writeBeside` (`enablePlugins`, `carrySettings`) wrote its temp at a name a worker could guess (the pid and a stamp).
  On Windows an exclusive create follows a junction or a dangling file link at the name and makes its missing target
  (measured in CI, w8299). A worker can write the Claude home folders (`claude` is in `WORKER_CHILDREN`), so:
  - The marker is made by the new `createOnly` (`server/fsLink.ts`): on Windows the file is made under a name with 24
    random hex characters and hard-linked to the marker's name, which answers EEXIST on anything there, a link included.
  - `writeBeside`'s temp has 24 random hex characters, and only a temp it made is removed on failure.

  On macOS and Linux the marker stays a plain `wx`; `writeBeside` gets the random name on every platform.
