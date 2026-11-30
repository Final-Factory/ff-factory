- **The move rescue saves only the moved worker's own branches in a game sandbox** (w7160, the tenth review of #1673): an
  earlier worker's branch or stash, from before this worker was placed there (the daemon now records when), is counted and named, not saved under this request. A
  failed read of the other branches no longer stops HEAD's own work being saved, the bundle is published before its LFS
  archive, and the rescue tests are split in three files to stay under the Windows job's per-file cap.
