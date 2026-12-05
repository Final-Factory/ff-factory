- **On Windows the last host writers that made a file with a plain exclusive create in a folder a worker or a job can write
  now make it under a random name** (w8312, w8313, lothsahn; follow-ups of w8299). An exclusive create (`wx`, `O_CREAT|O_EXCL`)
  on Windows follows a junction or a dangling file link at the name and makes its missing target (measured in CI for w8299).
  `writeNew` (the players broker's automation config), `writeOwn` (a worker home's `.gitconfig`, `.npmrc` and marker) and the
  build gate's lock files (`ensureBuildGateFiles`) now make the file under a name with 24 random hex characters, then rename it
  in (a hard link for a lock, which never replaces what is there). A link planted at the name makes such a write fail or is
  reported, never written through. The runnerEnv `.env` temp and its kept original now carry 24 random hex characters too, and
  on a failure they remove only a temp they made. The comments that said `O_EXCL` never follows a link now say it holds on
  POSIX only.
