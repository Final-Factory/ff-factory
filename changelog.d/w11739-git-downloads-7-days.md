- Unfinished git downloads (`tmp_pack_*`, `tmp_idx_*`, `tmp_rev_*`) are kept at least 7 days from when they were made; one whose creation time
  cannot be told stays. The minimum is in the code (`server/gitRetention.ts`): `FF_ABANDONED_GIT_DAYS` can only make it longer. A git command of
  FF Factory's own that may start git's gc keeps them as long, even when a git config says fewer days (w11739).
