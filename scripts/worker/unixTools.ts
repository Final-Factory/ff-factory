/**
 * The Mac and Linux worker's pinned node (w6919, docs/worker-install.md "The tools"): scripts/worker/tools.sh puts
 * nodejs.org's build of AGENT_NODE.version at <root>/daemon/node-<version> (DAEMON_NODE_FOLDER, the folder Windows uses),
 * stamped with the tarball's SHA-256 in .ff-pinned. worker.ts runs the daemon on it when it is there and right, else on
 * the computer's own node (with a WARNING), so a failed placement never leaves a daemon without a node.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { AGENT_NODE, DAEMON_NODE_FOLDER } from '../../server/agentNodePin.ts';
import { DAEMON_PYTHON_FOLDER } from '../../server/daemonPythonPin.ts';
import { DAEMON_GIT_LFS_FOLDER } from '../../server/gitLfsPin.ts';

/** <root>/daemon/node-<version>. */
export function pinnedNodeDir(root: string): string {
  return path.join(root, 'daemon', DAEMON_NODE_FOLDER);
}

/** What tools.sh leaves in a root's daemon folder before any install: the pinned node or Python (w6923), its archive, a stage or an old copy. */
const esc = (s: string) => s.replace(/\./g, '\\.');
const TOOLS_ENTRY = new RegExp(`^((${esc(DAEMON_NODE_FOLDER)}|${esc(DAEMON_PYTHON_FOLDER)}|${esc(DAEMON_GIT_LFS_FOLDER)})(\\.old-\\d+|-\\d+\\.part)?|node-package|python-package|git-lfs-package)$`);

/**
 * Whether the root holds only what tools.sh placed ahead of a first install (the pinned node in daemon/), so the install
 * counts it as empty. Exported for tests.
 */
export function toolsOnlyRoot(root: string, entries: string[]): boolean {
  if (entries.length !== 1 || entries[0] !== 'daemon') return false;
  let inner: string[];
  try {
    inner = fs.readdirSync(path.join(root, 'daemon'));
  } catch {
    return false;
  }
  return inner.length > 0 && inner.every((e) => TOOLS_ENTRY.test(e));
}

/**
 * The root's pinned node, when it is there, carries tools.sh's stamp and says the pinned version; else undefined with
 * why. `run` is for tests.
 */
export function pinnedNode(root: string, run: (exe: string) => string | undefined = runVersion): { node?: string; why?: string } {
  const dir = pinnedNodeDir(root);
  const node = path.join(dir, 'bin', 'node');
  if (!fs.existsSync(node)) return { why: `no pinned node at ${dir}` };
  if (!fs.existsSync(path.join(dir, '.ff-pinned'))) return { why: `${dir} has no .ff-pinned stamp (not placed by the installer)` };
  const v = run(node);
  if (v !== AGENT_NODE.version) return { why: `${node} says ${v ?? 'nothing'}, not ${AGENT_NODE.version}` };
  return { node };
}

function runVersion(exe: string): string | undefined {
  const r = spawnSync(exe, ['-p', 'process.version'], { encoding: 'utf8', timeout: 30_000 });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

/**
 * w6923: place every pinned tool in the root with the checkout's own tools.sh (ff_place_pinned), so an update over the
 * daemon's link (linkJob.ts runs worker.ts, not install.sh) places them too. It never fails the install: a tool that cannot
 * be placed is said, and the computer's own is used. `run` is for tests.
 */
export function placePinnedTools(src: string, root: string, say: (s: string) => void, run: (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string } = (_c, a) => spawnSync('bash', a, { encoding: 'utf8', timeout: 20 * 60_000 })): void {
  const tools = path.join(src, 'scripts', 'worker', 'tools.sh');
  if (!fs.existsSync(tools)) return;
  const r = run('bash', ['-c', 'source "$1" && ff_place_pinned "$2"', 'ff-tools', tools, root]);
  for (const l of `${r.stdout ?? ''}${r.stderr ?? ''}`.split('\n')) if (l.trim()) say(l);
  if (r.status !== 0) say(`WARNING: the pinned tools step (tools.sh) exited ${r.status}; the computer's own tools are used, and the next update tries again.`);
}

/** w6924: the root's pinned git-lfs folder (tools.sh ff_lfs_dir), for the daemon's PATH when it is there and stamped. */
export function pinnedLfsDir(root: string): string | undefined {
  const dir = path.join(root, 'daemon', DAEMON_GIT_LFS_FOLDER);
  return fs.existsSync(path.join(dir, 'git-lfs')) && fs.existsSync(path.join(dir, '.ff-pinned')) ? dir : undefined;
}

/** A PATH value with `dir` first and nowhere else (w6924: the pinned git-lfs wins over the computer's own). */
export function pathWithFirst(value: string, dir: string | undefined): string {
  if (!dir) return value;
  return [dir, ...value.split(':').filter((d) => d && d !== dir)].join(':');
}
