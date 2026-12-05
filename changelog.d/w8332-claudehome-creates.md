- **Two claudeHome writers in a worker's Claude home no longer make a file through a link a worker planted** (w8332,
  lothsahn; a follow-up of w8312). A worker can write the Claude home folders (`claude` is in `WORKER_CHILDREN`), and on
  Windows an exclusive create (`wx`) follows a junction or a dangling file link at the name and makes its missing target
  (measured in CI, w8299).
  - The settings-carried marker (`.ff-settings-carried`) is made by the new `createOnly` (`server/fsLink.ts`). On Windows
    the file is made under a name with 24 random hex characters and hard-linked to the marker's name, which answers EEXIST
    on anything there, a link included. On macOS and Linux it stays a plain `wx`. Any entry at the marker's name, a
    dangling link or a junction included, now counts as the marker in `carrySettings` (the daemon's start) and for slot
    homes, so the carry is not tried again at every start.
  - `writeBeside`'s temp (`enablePlugins`, `carrySettings`) has 24 random hex characters, and only a temp it made is
    removed on failure.
  - Not changed: `carryTranscript`, whose copy by path follows a link too, returns at once in production (no agent
    environment carries `FF_CLAUDE_LEGACY_DIR` since w5559); removing or fencing it is a follow-up.
