- **Mac and Linux: git-lfs is pinned in ffw** (w6924, part of w6913). tools.sh places git-lfs's static release build of
  v3.8.1 (SHA-256 checked for darwin-arm64, darwin-amd64, linux-amd64 and linux-arm64) at `<root>/daemon/git-lfs-3.8.1`,
  the same way as the pinned node and Python, and its folder goes first on the daemon's PATH (and so its agents'), on a
  fresh install and on every update; the read fence gives it back. A failed placement falls back to the computer's own
  git-lfs with a WARNING and retries next time. git stays the computer's own. Docs: worker-install.md ("Mac and Linux: one
  installer, the same steps"). Tests: `scripts/worker/tools.test.ts`.
