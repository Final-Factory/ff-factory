/**
 * The git-lfs a Mac or Linux install pins in its daemon's folder (w6924; scripts/worker/tools.sh places it), with no imports:
 * the command guard reads DAEMON_GIT_LFS_FOLDER through daemonReads.ts on every call (agentNodePin.ts says why a pin file
 * stays import-free).
 *
 * The build: git-lfs's own static release archives, https://github.com/git-lfs/git-lfs/releases/tag/v3.8.1 (a zip for each
 * Mac, a tar.gz for each Linux), checked against the SHA-256s pinned in tools.sh (the release's sha256sums.asc). Each unpacks
 * to git-lfs-<version>/git-lfs, a single static binary; that folder goes first on the daemon's PATH, so the daemon and its
 * agents run it when git asks for `git-lfs`. git itself stays the computer's own. Windows' git-lfs comes with Git for Windows.
 */
export const GIT_LFS = { version: '3.8.1' } as const;

/** Its folder's name in the daemon's folder; the read fence gives it back to reads (daemonReads.ts FENCE_READ_ALLOW). */
export const DAEMON_GIT_LFS_FOLDER = `git-lfs-${GIT_LFS.version}`;
