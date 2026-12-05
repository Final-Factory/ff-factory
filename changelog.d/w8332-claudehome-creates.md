- **Three claudeHome writers in a worker's Claude home no longer make a file through a link a worker planted** (w8332,
  lothsahn; a follow-up of w8312). A worker can write the Claude home folders (`claude` is in `WORKER_CHILDREN`), and on
  Windows an exclusive create (`wx`) follows a junction or a dangling file link at the name and makes its missing target
  (measured in CI, w8299).
  - The settings-carried marker (`.ff-settings-carried`) is made by the new `createOnly` (`server/fsLink.ts`). On Windows
    the file is made under a name with 24 random hex characters and hard-linked to the marker's name, which answers EEXIST
    on anything there, a link included. On macOS and Linux it stays a plain `wx`. Any entry at the marker's name, a
    dangling link included, now counts as present, so it is not retried on every start.
  - `writeBeside`'s temp (`enablePlugins`, `carrySettings`) has 24 random hex characters, and only a temp it made is
    removed on failure.
  - `carryTranscript` copied a resumed conversation's transcript by path to the fixed `.<id>.jsonl.carry` and trusted the
    project folder. On every OS a planted link there was followed. Its temp is now random and made with `wx`, and the bytes
    are copied through its descriptor. The project folder is checked to be a real folder under `projects`, and a link at
    the side folder's name is refused.
