// The daemon's own pinned Python on Windows (w6899; lothsahn, 2026-11-29: "Python and every worker tool get installed into
// ffw by the installer or updater, and machines are identical per OS"). The daemon runs bench_queue.py and pr_evidence.py
// at its own level (machine/evidenceGate.ts trustedPython), and before this it took whatever `python` its task's PATH
// had: Ben's profile Python 3.10 on BEAST, a 3.12 on LothDesktop, and on LothLaptop only the Microsoft Store alias, so
// every `unity-slot run` there was refused ("bench queue (w5572): no python on a trusted PATH").

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { currentAccount } from '../machine/lowIntegrity.ts';
import { treeDigest, treeHashes, type AgentNodeDeps } from './agentNode.ts';
import { DAEMON_PYTHON, DAEMON_PYTHON_FOLDER } from './daemonPythonPin.ts';

export { DAEMON_PYTHON, DAEMON_PYTHON_FOLDER } from './daemonPythonPin.ts';

/** `<daemon folder>\python-<version>`: in the daemon's folder, which no daemon labels Low and no worker can write. */
export const daemonPythonDir = (daemonDir: string) => path.join(daemonDir, DAEMON_PYTHON_FOLDER);
export const daemonPythonExe = (daemonDir: string) => path.join(daemonPythonDir(daemonDir), 'python.exe');
/** Where the pinned package is kept for the next update, so one that already has it needs no network. */
export const daemonPythonKeep = (daemonDir: string) => path.join(daemonDir, 'python-package');

type Pin = { exeSha256: string; treeSha256: string };
/** A Python package pin: DAEMON_PYTHON, or a test's own. */
export type PythonPin = Pin & { version: string; package: string; url: string; sha256: string };

/** How long a stage folder is taken to be another run's, still going. */
const STAGE_TTL_MS = 60 * 60_000;

function remove(p: string): boolean {
  try {
    fs.rmSync(p, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** A link or junction (or anything but a plain folder) at `p`; false when nothing is there. */
function notAFolder(p: string): boolean {
  try {
    const s = fs.lstatSync(p);
    return s.isSymbolicLink() || !s.isDirectory();
  } catch {
    return false;
  }
}

/** treeHashes without the `__pycache__` folders Python writes beside its stdlib on its first run (31 files, measured). */
export function pythonTreeHashes(dir: string, linked?: string[]): Record<string, string> {
  const all = treeHashes(dir, linked);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(all)) if (!k.split('/').includes('__pycache__')) out[k] = v;
  if (linked) {
    const kept = linked.filter((k) => !k.split('/').includes('__pycache__'));
    linked.splice(0, linked.length, ...kept);
  }
  return out;
}

/** Why the Python at `dir` is not the pinned package's, read by hashing; undefined when it is. Never runs it. */
export function pythonTreeProblem(dir: string, pin: Pin): string | undefined {
  if (notAFolder(dir)) return 'it is a link or a file, not a folder';
  if (!fs.existsSync(path.join(dir, 'python.exe'))) return 'it has no python.exe';
  const linked: string[] = [];
  const files = pythonTreeHashes(dir, linked);
  if (files['python.exe'] !== pin.exeSha256) return `its python.exe has SHA-256 ${files['python.exe']}, not the pinned ${pin.exeSha256}`;
  if (treeDigest(files) !== pin.treeSha256) return `its ${Object.keys(files).length} files are not the pinned package's (digest ${treeDigest(files)})`;
  if (linked.length) return `${linked.length} of its files have another hard link (${linked.slice(0, 3).join(', ')})`;
  return undefined;
}

/** What `python.exe -V` says ("3.13.17"), run isolated (-I: no PYTHON* settings, no user site); undefined when it fails. */
async function versionOf(d: AgentNodeDeps, exe: string): Promise<string | undefined> {
  if (!fs.existsSync(exe)) return undefined;
  const r = await d.exec(exe, ['-I', '-V'], { timeoutMs: 30_000 });
  const m = r.code === 0 ? /Python\s+(\S+)/.exec(`${r.stdout}\n${r.stderr}`) : null;
  return m ? m[1] : undefined;
}

const fetchBytes = async (url: string): Promise<Buffer> => {
  const r = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
};

/** The pinned package's bytes: the kept copy when its SHA-256 is the pin, else a download, kept for the next update. */
async function pinnedPackage(keep: string, d: AgentNodeDeps, pkg: PythonPin): Promise<Buffer> {
  const kept = path.join(keep, pkg.package);
  const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
  try {
    const b = fs.readFileSync(kept);
    if (sha(b) === pkg.sha256) return b;
  } catch {
    // none kept yet
  }
  const bytes = await (d.download ?? fetchBytes)(pkg.url);
  const sum = sha(bytes);
  if (sum !== pkg.sha256) throw new Error(`${pkg.package} has SHA-256 ${sum}, not the pinned ${pkg.sha256}`);
  try {
    fs.mkdirSync(keep, { recursive: true });
    for (const n of fs.readdirSync(keep)) if (/^python\.[\d.]+\.nupkg(\.part)?$/.test(n) && n !== pkg.package) remove(path.join(keep, n));
    fs.writeFileSync(`${kept}.part`, bytes);
    fs.renameSync(`${kept}.part`, kept);
  } catch {
    // Not kept: the next update downloads it again.
  }
  return bytes;
}

/**
 * Python folders of other versions in the daemon's folder, put-aside copies, and stages a run left (once an hour old),
 * deleted. One a running bench_queue.py holds stays until a later run (Windows refuses the delete).
 */
function sweepDaemonPythons(daemonDir: string, keep: string, now: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(daemonDir);
  } catch {
    return;
  }
  for (const n of names) {
    const part = /^python-[\d.]+-(\d+)\.part$/.exec(n);
    if (part) {
      if (now - Number(part[1]) >= STAGE_TTL_MS) remove(path.join(daemonDir, n));
      continue;
    }
    if (/^python-[\d.]+\.old-\d+$/.test(n) || (/^python-[\d.]+$/.test(n) && n !== keep)) remove(path.join(daemonDir, n));
  }
}

/**
 * Put the pinned Python at `daemonPythonDir` (Windows only) and answer its python.exe; undefined, with a WARNING line, when
 * it cannot, and then the daemon goes on finding a python as before (lothsahn's lockout rule: an update never takes away
 * what the machine had). A folder whose files hash to the pinned package and that says its version is kept as it is.
 * Anything else there goes aside for a fresh copy, unpacked from the pinned package, labelled plain Medium (readable to the
 * guard's Low processes, which start it for pr_evidence.py: daemonReads.ts FENCE_READ_ALLOW), hashed and run once before
 * it is put there.
 */
export async function ensureDaemonPython(daemonDir: string, d: AgentNodeDeps, pin: PythonPin = DAEMON_PYTHON): Promise<string | undefined> {
  if (d.platform !== 'win32') return undefined;
  // Nothing here may stop an install or update (installDaemonWin awaits it uncaught): review of #1619 measured an EACCES
  // scandir of the existing copy on m5 that aborted the update before the daemon was registered again.
  try {
    return await placeDaemonPython(daemonDir, d, pin);
  } catch (e) {
    d.say(`WARNING: Daemon python: could not check or put ${pin.version} at ${path.join(daemonDir, `python-${pin.version}`)}: ${(e as NodeJS.ErrnoException).code ?? ''} ${(e as Error).message}; the daemon finds its python as before, and the next update tries again.`);
    return undefined;
  }
}

async function placeDaemonPython(daemonDir: string, d: AgentNodeDeps, pin: PythonPin): Promise<string | undefined> {
  const dir = path.join(daemonDir, `python-${pin.version}`);
  const exe = path.join(dir, 'python.exe');
  const now = (d.now ?? Date.now)();
  sweepDaemonPythons(daemonDir, path.basename(dir), now);
  let why = 'none there yet';
  if (fs.existsSync(dir) || notAFolder(dir)) {
    const bad = pythonTreeProblem(dir, pin) ?? ((await versionOf(d, exe)) === pin.version ? undefined : `it does not say ${pin.version}`);
    if (!bad) return exe;
    why = bad;
    const aside = path.join(daemonDir, `${path.basename(dir)}.old-${now}`);
    try {
      fs.renameSync(dir, aside);
    } catch (e) {
      d.say(`WARNING: Daemon python: ${dir} is not the pinned ${pin.version} (${why}) and could not be put aside (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); the daemon finds its python as before, and the next update tries again.`);
      return undefined;
    }
    remove(aside);
  }
  const stage = path.join(daemonDir, `python-${pin.version}-${now}.part`);
  try {
    fs.mkdirSync(stage, { recursive: true });
    const pkg = path.join(stage, pin.package);
    fs.writeFileSync(pkg, await pinnedPackage(daemonPythonKeep(daemonDir), d, pin));
    // A .nupkg is a zip; Windows' own tar.exe (bsdtar) reads it, Git Bash's GNU tar does not.
    const tar = d.tar ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    const x = await d.exec(tar, ['-xf', pkg, '-C', stage, 'tools'], { timeoutMs: 10 * 60_000 });
    if (x.code !== 0) throw new Error(`tar could not unpack ${pkg}: ${(x.stderr || x.stdout).trim().slice(-300)}`);
    const unpacked = path.join(stage, 'tools');
    // Its own plain Medium label, which a rename keeps, as for the daemon's node (agentNode.ts ensureDaemonNode): the read
    // fence closes the daemon's folder to Low reads and gives this folder back, and starting an exe needs read access.
    const account = d.account ?? currentAccount();
    if (account) {
      const g = await d.exec('icacls', [stage, '/grant', `${account}:(OI)(CI)F`], { timeoutMs: 60_000 });
      if (g.code !== 0) throw new Error(`could not give ${account} Full on ${stage}, which labelling it needs: ${(g.stderr || g.stdout).trim().slice(-200)}`);
    }
    const lab = await d.exec('icacls', [unpacked, '/setintegritylevel', '(OI)(CI)medium'], { timeoutMs: 30 * 60_000 });
    if (lab.code !== 0) throw new Error(`could not label ${unpacked} readable to Low processes: ${(lab.stderr || lab.stdout).trim().slice(-200)}`);
    const bad = pythonTreeProblem(unpacked, pin);
    if (bad) throw new Error(`the unpacked python is not the pinned package: ${bad}`);
    const got = await versionOf(d, path.join(unpacked, 'python.exe'));
    if (got !== pin.version) throw new Error(`the unpacked python says ${got ?? 'nothing'}, not ${pin.version}`);
    fs.renameSync(unpacked, dir);
    remove(stage);
    d.say(`Daemon python: ${pin.version} put at ${dir} (${why}).`);
    return exe;
  } catch (e) {
    remove(stage);
    d.say(`WARNING: Daemon python: could not put ${pin.version} at ${dir} (${why}): ${(e as Error).message}; the daemon finds its python as before, and the next update tries again.`);
    return undefined;
  }
}
