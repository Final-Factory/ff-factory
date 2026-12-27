import fs from 'node:fs';
import path from 'node:path';

/**
 * A main portal that keeps no clone of the game repo (w11649; docs/portal-on-ffbox-host.md, "The main portal without a
 * clone"). Its folder (config repo.basePath) stays, empty: the orchestrators' and the dispatcher's chats run in it, and
 * Claude Code files their transcripts under a name made from that path. The marker says the clone is gone on purpose, so
 * a clone that vanished by accident still raises its alert.
 */
export const NO_CLONE_FILE = 'base-clone-none.json';

export const noCloneFile = (dataDir: string) => path.join(dataDir, NO_CLONE_FILE);

export interface NoCloneConfig {
  repo: { basePath: string };
  dataDir: string;
  cellMode?: unknown;
}

/** The clone was removed on purpose (`fffctl base-clone remove`) and is not back. Never so in a project's cell. */
export function baseCloneNone(cfg: NoCloneConfig): boolean {
  return !cfg.cellMode && fs.existsSync(noCloneFile(cfg.dataDir)) && !fs.existsSync(path.join(cfg.repo.basePath, '.git'));
}

/** What list_branches answers then: never "no matching branches", which would read as a fact about the repo. */
export const NO_CLONE_BRANCHES =
  "this portal keeps no clone of the game repo (w11649), so it cannot list branches. Game work and its branches are the game project's own portal's: ask there, or have a worker look (git ls-remote).";
