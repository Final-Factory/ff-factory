- **A repository-set git-lfs endpoint is now refused, not only logged** (w7311, w6100 stage 2; lothsahn asked for the flip
  once the logs were clean). A fenced network call (fetch, ls-remote, push, ...) in a checkout whose own config or
  `.lfsconfig` names an LFS endpoint is refused, and the message names the key to remove (`git config --local --unset-all
  <key>`, or remove it from `.lfsconfig`). A fenced checkout, reset, stash and the like there gets no LFS download
  (GIT_LFS_SKIP_SMUDGE): files stay as pointers, and a log line names the key. A user's or system's value is still put back
  and used. A conflicted `.lfsconfig` with no worktree copy is read as git-lfs reads it (HEAD's, plus every conflict stage). Evidence: since the warn-only deploy, BEAST's daemon logs held only warns from probe repositories a review planted
  on purpose, and the portal's journal none. Tests: `safeGitHttp.test.ts`.
