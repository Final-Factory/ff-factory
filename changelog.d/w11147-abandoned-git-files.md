- Unfinished git downloads that nothing touched for a day (`tmp_pack_*`, `tmp_idx_*`, `tmp_rev_*`) are deleted from workers' clones, after a
  first day that only logs. Never while a git runs on the computer, and never in the clone of a worker this computer's portal does not know,
  nor a file that may be the only copy of something (a cut-off `git add` of a large file).
  `FF_ABANDONED_GIT_FILES=log` turns it off (w11147).
