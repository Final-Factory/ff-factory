// w11595: a project's daemon on a shared computer (childDaemons.ts) places no tools: its workers run the main install's. This
// is what it says about them, in its log and in the baseline flag the portal's machine list shows.
import { agentGitPathDir } from '../server/agentGit.ts';
import { agentNodePathDir } from '../server/agentNode.ts';
import fs from 'node:fs';
import path from 'node:path';
import { DAEMON_GIT_LFS_FOLDER } from '../server/gitLfsPin.ts';
import { PROJECT_TOOLS_READY } from '../shared/machineBaseline.ts';

/** Each tool a project's workers are given: where it was found, or why it was not. */
export type ProjectToolLooks = Record<string, { found?: string; why?: string }>;

/** The `install.projectTools` flag: PROJECT_TOOLS_READY, or "missing: rust, node" (names only: a reported value is short). */
export function projectToolsFlag(looks: ProjectToolLooks): string {
  const missing = Object.keys(looks).filter((k) => !looks[k].found);
  return missing.length ? `missing: ${missing.join(', ')}` : PROJECT_TOOLS_READY;
}

/** The daemon's log line on the same looks: every tool's place, or what is missing and why. */
export function projectToolsLogLine(looks: ProjectToolLooks): string {
  const names = Object.keys(looks);
  const missing = names.filter((k) => !looks[k].found);
  if (!missing.length) return `project tools (w11595): ready: ${names.map((k) => `${k} ${looks[k].found}`).join('; ')}`;
  return `project tools (w11595): NOT READY: this project's workers get no pinned ${missing.map((k) => `${k} (${looks[k].why || 'not found'})`).join(', ')}; looked at again every few minutes (uv: at the next daemon start)`;
}

/** The pinned git-lfs folder in a daemon folder (Mac and Linux), once it is there and stamped. */
export function stampedLfsDir(appDir: string): string | undefined {
  const dir = path.join(appDir, DAEMON_GIT_LFS_FOLDER);
  return fs.existsSync(path.join(dir, 'git-lfs')) && fs.existsSync(path.join(dir, '.ff-pinned')) ? dir : undefined;
}

export interface ToolDirs {
  node?: string;
  git?: string;
  lfs?: string;
}

/** The agents' node and Git folders (Windows) and the main install's git-lfs (Mac, Linux), looked at together off the loop (w11807). */
export function toolDirsLook(root: string | undefined, platform: NodeJS.Platform, parents: { parentRoot?: string; parentAppDir?: string }): ToolDirs {
  return {
    node: agentNodePathDir(root, platform, fs.existsSync, parents.parentRoot),
    git: agentGitPathDir(root, platform, fs.existsSync, parents.parentRoot),
    lfs: parents.parentAppDir && platform !== 'win32' ? stampedLfsDir(parents.parentAppDir) : undefined,
  };
}
