- **The worker update end to end now covers a first install whose git-lfs download failed** (w7325, asked by Lothsahn).
  On a Mac, `update-e2e.ts` makes the first install's pinned git-lfs download fail (its URL at a closed port), as GitHub
  failing it did in CI run 46551919390; the update then places it first on the LaunchAgent's PATH. The PATH check sets the
  pinned git-lfs folder aside before comparing the order and checks it is first whenever placed: that folder always goes
  first so it wins over the computer's own (w6924). `FF_E2E_FIRST_LFS=ok|fail` picks the case; Linux keeps the usual one.
  docs/worker-install.md's "the PATH keeps its order" names the exception.
