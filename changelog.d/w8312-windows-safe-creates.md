- **On Windows, three more host writers that made a file with a plain exclusive create in a folder a worker or a job can
  write now make it under a random name** (w8312, w8313, lothsahn; follow-ups of w8299). An exclusive create (`wx`,
  `O_CREAT|O_EXCL`) on Windows follows a junction or a dangling file link at the name and makes its missing target (measured
  in CI for w8299). On Windows:
  - `writeNew` (the players broker's automation config) and `writeOwn` (a worker home's `.gitconfig`, `.npmrc` and marker)
    make the file under a name with 24 random hex characters, then rename it over the name. The rename replaces a link
    there, or fails on a junction it cannot remove; it never writes through one.
  - The build gate's lock files (`ensureBuildGateFiles`, which the fence's enforce stage is to call; nothing calls it yet) are
    hard-linked into place from such a temp. A hard link never replaces what is there, so a link at a lock's name is
    reported.
  - The runnerEnv `.env` temp and the temp of its kept original go from 12 to 24 random hex characters, and on a failure they
    remove only a temp they made.

  On macOS and Linux these writers stay as they were. The comments that said `O_EXCL` never follows a link now say this
  holds on POSIX only.
