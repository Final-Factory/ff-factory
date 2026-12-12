/**
 * The Mac and Linux worker's pinned node (w6919, docs/worker-install.md "The tools"): scripts/worker/tools.sh puts
 * nodejs.org's build of AGENT_NODE.version at <root>/daemon/node-<version> (DAEMON_NODE_FOLDER, the folder Windows uses),
 * stamped with the tarball's SHA-256 in .ff-pinned. worker.ts runs the daemon on it when it is there and right, else on
 * the computer's own node (with a WARNING), so a failed placement never leaves a daemon without a node.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import readline from 'node:readline';
import { AGENT_NODE, DAEMON_NODE_FOLDER } from '../../server/agentNodePin.ts';
import { DAEMON_PYTHON_FOLDER } from '../../server/daemonPythonPin.ts';
import { DAEMON_GIT_LFS_FOLDER } from '../../server/gitLfsPin.ts';
import { DAEMON_RUST_FOLDER } from '../../server/rustPin.ts';
import { DAEMON_AGY_FOLDER, DAEMON_GH_FOLDER, DAEMON_GITLEAKS_FOLDER, DAEMON_SHELLCHECK_FOLDER, DAEMON_UV_FOLDER } from '../../server/uvGhPin.ts';

/** <root>/daemon/node-<version>. */
export function pinnedNodeDir(root: string): string {
  return path.join(root, 'daemon', DAEMON_NODE_FOLDER);
}

/** What tools.sh leaves in a root's daemon folder before any install: the pinned node, Python (w6923), git-lfs, uv, gh or rust (w7004), agy (w8014), shellcheck or gitleaks (w8987), its archive, a stage or an old copy. */
const esc = (s: string) => s.replace(/\./g, '\\.');
const TOOLS_ENTRY = new RegExp(`^((${esc(DAEMON_NODE_FOLDER)}|${esc(DAEMON_PYTHON_FOLDER)}|${esc(DAEMON_GIT_LFS_FOLDER)}|${esc(DAEMON_UV_FOLDER)}|${esc(DAEMON_GH_FOLDER)}|${esc(DAEMON_AGY_FOLDER)}|${esc(DAEMON_SHELLCHECK_FOLDER)}|${esc(DAEMON_GITLEAKS_FOLDER)}|${esc(DAEMON_RUST_FOLDER)})(\\.old-\\d+|-\\d+\\.part)?|node-package|python-package|git-lfs-package|uv-package|gh-package|agy-package|shellcheck-package|gitleaks-package)$`);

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
 * be placed is said, and the computer's own is used.
 *
 * w6937 (review r402): it runs async and says each line as it comes, so the update's log grows through a slow download
 * instead of staying silent for up to 20 minutes. bash leads its own process group, so the timeout ends it and its curl.
 */
export function placePinnedTools(src: string, root: string, say: (s: string) => void, timeoutMs = 20 * 60_000): Promise<void> {
  const tools = path.join(src, 'scripts', 'worker', 'tools.sh');
  if (!fs.existsSync(tools)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    let timedOut = false;
    let kill: NodeJS.Timeout | undefined;
    const finish = (msg?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (kill) clearTimeout(kill);
      if (msg) say(msg);
      resolve();
    };
    // detached: bash leads its own process group, so the timeout ends its curl too (review r404 N3: Ctrl-C at an
    // interactive install no longer reaches it; each download still stops at curl's --max-time 600).
    const start = () => spawn('bash', ['-c', 'source "$1" && ff_place_pinned "$2"', 'ff-tools', tools, root], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let p: ReturnType<typeof start>;
    try {
      p = start();
    } catch (e) {
      // review r404 N2: an errno node throws rather than emits must not break the never-reject contract.
      say(`WARNING: the pinned tools step (tools.sh) did not start (${(e as Error).message}); the computer's own tools are used, and the next update tries again.`);
      resolve();
      return;
    }
    const group = (sig: NodeJS.Signals) => {
      try {
        if (p.pid) process.kill(-p.pid, sig);
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      group('SIGTERM');
      kill = setTimeout(() => group('SIGKILL'), 5_000);
    }, timeoutMs);
    let open = 2;
    let code: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let exited = false;
    const end = () => {
      if (!exited || open > 0) return;
      if (timedOut) finish(`WARNING: the pinned tools step (tools.sh) took longer than ${Math.round(timeoutMs / 60_000)} minutes and was ended, with its downloads; the computer's own tools are used, and the next update tries again.`);
      else finish(code === 0 ? undefined : `WARNING: the pinned tools step (tools.sh) exited ${code ?? signal}; the computer's own tools are used, and the next update tries again.`);
    };
    for (const s of [p.stdout, p.stderr]) {
      readline.createInterface({ input: s, crlfDelay: Infinity }).on('line', (l) => {
        if (l.trim()) say(l);
      });
      s.on('close', () => {
        open--;
        end();
      });
    }
    p.on('error', (e) => finish(`WARNING: the pinned tools step (tools.sh) did not start (${e.message}); the computer's own tools are used, and the next update tries again.`));
    p.on('exit', (c, sig) => {
      code = c;
      signal = sig;
      exited = true;
      // A child left holding the pipes (a curl the group kill missed) must not hold the install: end it shortly.
      setTimeout(() => {
        open = 0;
        end();
      }, 10_000).unref();
      end();
    });
  });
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

/**
 * w6937 (review r403): a PATH value without the pinned folders of the daemon folder that are gone (tools.sh removed a copy
 * of another version after a re-pin), so the LaunchAgent or unit stops naming them. A folder still there stays, in its place.
 */
export function withoutGonePinned(value: string, daemonDir: string, exists: (p: string) => boolean = fs.existsSync): string {
  const base = daemonDir.replace(/\/+$/, '') + '/';
  return value
    .split(':')
    .filter((d) => {
      if (!d.startsWith(base)) return true;
      const top = d.slice(base.length).split('/')[0]!;
      return !/^(node-v|python-|git-lfs-)[0-9]/.test(top) || exists(base + top);
    })
    .join(':');
}
