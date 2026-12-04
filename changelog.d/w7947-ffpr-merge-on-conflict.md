- **`ff-pr push` merges the base in only when the branch conflicts with it** (w7947, lothsahn, 2026-12-03: "merge main
  only on conflict, no up-to-date rule, the main batch catches the rest"). It used to merge origin/<base> on every push,
  so each merge to ffu's main restarted CI on every open PR whose worker pushed again: 66 of ffu's 85 PR runs in 3 hours
  were started by such merges (w7942, measured 15:38 UTC). A pull_request run already tests the branch merged with the base
  as it is when the run starts. Now push fetches the base and asks `git merge-tree --write-tree` whether it merges
  cleanly: clean, it is left out (and push says so); a conflict merges it in and stops on the files as before.
  `--merge-base` merges it anyway (the branch needs code that just landed); `--no-merge-base` neither fetches nor merges;
  a git without `merge-tree --write-tree` merges as before. The worker prompt's "Waiting on CI" and the w5197 shared-files
  notes (server/ffuOverlap.ts, docs/ffu-sandboxes.md, docs/orchestrators.md) now say the same. No repository FF Factory
  merges into requires branches to be up to date (ffu and ff-factory main are unprotected; FinalFactory master's required
  check has `strict: false`, read 2026-12-03), so nothing refuses a merge of a branch behind its base.
