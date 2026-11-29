import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_PYTHON_FOLDER, DAEMON_PYTHON } from './daemonPythonPin.ts';
import { agentUvDir, LEFTOVER_MS, labelsProblem, pinnedUvReady, type AgentUvGhDeps } from './agentUvGh.ts';

/**
 * The agents' python (w7004 step 6, docs/worker-install.md "The agent tools"): CPython DAEMON_PYTHON.version, the daemon's
 * own version, placed by the installer and every update through the pinned uv (`uv python install`), which checks each
 * download against the SHA-256 built into that uv (uv 0.13.10 crates/uv-python-managed downloads.rs HashMismatch, its
 * download-metadata.json has one for every OS's 3.13.17), and uv's build carries Lib/EXTERNALLY-MANAGED, so `uv pip install
 * --system` and pip refuse to write into it. A copy of its own, never the daemon's: the daemon's python (daemonPython.ts) is
 * the trusted one the guard runs, and an agent's `uv pip install --system` must find nothing it can write there.
 *
 * Windows: `<root>\tools\python` (python.exe at its top), placed here by `worker.ts tools` like uv and gh (agentUvGh.ts) and
 * kept Medium (machine/lowIntegrity.ts MEDIUM_TOOLS), so Low agents read and run it and write none. Its stamp
 * (`tools\python.json`) holds the digests of the files that make it this build (KEY_FILES), not the whole tree: python writes
 * `__pycache__` in its Lib as agents run it. Mac and Linux: `<daemon folder>/agent-python-<version>` (bin/python3), placed by
 * scripts/worker/tools.sh ff_place_agent_python the same way; workers cannot write the daemon's folder and the read fence
 * gives it back (daemonReads.ts FENCE_READ_ALLOW). A failure only says WARNING: agents keep the python on PATH, as before.
 */

export const agentPythonDir = (root: string) => path.join(root, 'tools', 'python');
export const agentPythonStamp = (root: string) => path.join(root, 'tools', 'python.json');

/** The files whose digests make the Windows copy the one uv placed. */
const KEY_FILES = ['python.exe', 'pythonw.exe', 'python3.dll', `python${DAEMON_PYTHON.version.split('.').slice(0, 2).join('')}.dll`, path.join('Lib', 'EXTERNALLY-MANAGED')];

type Stamp = { version: string; files: Record<string, string> };
type Ran = { code: number | null; stdout: string; stderr: string };

export interface AgentPythonDeps extends Pick<AgentUvGhDeps, 'exec' | 'say' | 'platform' | 'now'> {
  /** Runs uv with exactly `env` (tests name another). */
  runUv?: (uv: string, args: string[], env: NodeJS.ProcessEnv) => Promise<Ran>;
  /** The pinned uv's check (agentUvGh.ts pinnedUvReady by default). */
  uvReady?: (root: string) => { ok: boolean; why: string };
  /** The uv to run (`<root>\tools\uv\uv.exe` by default). */
  uv?: string;
  /** Tests: the version to install and expect instead of DAEMON_PYTHON's. */
  version?: string;
}

const sha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function keyDigests(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of KEY_FILES) out[f.split(path.sep).join('/')] = sha(path.join(dir, f));
  return out;
}

/** Whether the copy at `dir` is the stamped one of `version`: its key files' digests are the stamp's. Never throws. */
function stamped(dir: string, stampFile: string, version: string): { ok: boolean; why: string } {
  if (!fs.existsSync(path.join(dir, 'python.exe'))) return { ok: false, why: 'none there' };
  try {
    const st = JSON.parse(fs.readFileSync(stampFile, 'utf8')) as Stamp;
    if (st.version !== version) return { ok: false, why: `a stamp of python ${st.version}, not ${version} (${stampFile})` };
    const now = keyDigests(dir);
    const changed = Object.keys(now).filter((k) => st.files?.[k] !== now[k]);
    return changed.length ? { ok: false, why: `files that are not the ones stamped in ${stampFile} (${changed.join(', ')})` } : { ok: true, why: 'stamped' };
  } catch (e) {
    return fs.existsSync(stampFile) ? { ok: false, why: `a stamp that could not be checked (${(e as Error).message})` } : { ok: false, why: `no stamp of its install (${stampFile})` };
  }
}

/** Whether the python at `<root>\tools\python` is the stamped pinned one right now, for the daemon to put on agents' PATH. Never throws. */
export const pinnedAgentPythonReady = (root: string, version: string = DAEMON_PYTHON.version): { ok: boolean; why: string } => stamped(agentPythonDir(root), agentPythonStamp(root), version);

/**
 * The folder the daemon puts on agents' PATH for the agents' python: Windows `<root>\tools\python` when its stamp checks, Mac
 * and Linux `<appDir>/agent-python-<version>/bin` when bin/python3 is a file; else undefined, and `why` says why. Never throws.
 */
export function pinnedAgentPython(
  root: string | undefined,
  appDir: string,
  platform: NodeJS.Platform = process.platform,
  d: { ready?: (root: string) => { ok: boolean; why: string }; isFile?: (p: string) => boolean; why?: (why: string) => void } = {},
): string | undefined {
  const no = (why: string) => {
    d.why?.(why);
    return undefined;
  };
  if (platform === 'win32') {
    if (!root) return no('no worker root');
    const r = (d.ready ?? ((x: string) => pinnedAgentPythonReady(x)))(root);
    return r.ok ? agentPythonDir(root) : no(r.why);
  }
  if (platform !== 'darwin' && platform !== 'linux') return no(`no agents' python for ${platform}`);
  const isFile = d.isFile ?? ((p: string) => {
    try {
      return fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true;
    } catch {
      return false;
    }
  });
  const bin = path.join(appDir, AGENT_PYTHON_FOLDER, 'bin');
  return isFile(path.join(bin, 'python3')) ? bin : no(`no file at ${path.join(bin, 'python3')}`);
}

function runUvDefault(uv: string, args: string[], env: NodeJS.ProcessEnv): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(uv, args, { encoding: 'utf8', timeout: 15 * 60_000, windowsHide: true, env, maxBuffer: 16 * 1024 * 1024 }, (e, stdout, stderr) => {
      const code = e ? (typeof (e as { code?: unknown }).code === 'number' ? ((e as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: stdout ?? '', stderr: stderr ? stderr : e ? e.message : '' });
    });
  });
}

/** Removes this copy's stages (`python-<version>.part-<ts>`) and put-aside copies (`python.old-<ts>`) an hour old or more, as agentUvGh.ts. */
function tidyLeftovers(tools: string, now: number): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(tools);
  } catch {
    return;
  }
  for (const e of entries) {
    const at = /^(?:python-\d[\w.]*\.part|python\.old)-(\d+)$/.exec(e)?.[1];
    if (at === undefined || Math.abs(now - Number(at)) < LEFTOVER_MS) continue;
    try {
      fs.rmSync(path.join(tools, e), { recursive: true, force: true });
    } catch {
      // one in use stays for the next run
    }
  }
}

export type AgentPythonResult = { dir: string; status: 'current' | 'installed' };

/**
 * Put the agents' python at `<root>\tools\python`, unless the stamped one is there already. Windows only (Mac and Linux:
 * tools.sh), and only with the pinned uv placed (it does the download and its hash check). uv installs into this run's own
 * stage with its cache, temp and config kept inside it and every other UV_ setting dropped (a mirror or a preference set on
 * the computer never chooses the build), with no python.exe on PATH and no registry entry (`--no-bin --no-registry`). The copy
 * is run once in the stage before it replaces the folder. Writes only under the root; never throws.
 */
export async function ensureAgentPython(root: string, d: AgentPythonDeps): Promise<AgentPythonResult | undefined> {
  if (d.platform !== 'win32') return undefined;
  const version = d.version ?? DAEMON_PYTHON.version;
  const label = "Agents' python";
  const dir = agentPythonDir(root);
  const stampFile = agentPythonStamp(root);
  const tools = path.dirname(dir);
  const run = (d.now ?? Date.now)();
  const took = () => `${(((d.now ?? Date.now)() - run) / 1000).toFixed(1)} s`;
  const stage = path.join(tools, `python-${version}.part-${run}`);
  let old: string | undefined;
  const remove = (p: string) => {
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // left for the next run's tidy
    }
  };
  try {
    tidyLeftovers(tools, run);
    let st = stamped(dir, stampFile, version);
    if (st.ok) {
      const bad = await labelsProblem(dir, d);
      if (bad) st = { ok: false, why: bad };
    }
    if (st.ok) {
      d.say(`${label}: ${version} at ${dir} (current, checked in ${took()}).`);
      return { dir, status: 'current' };
    }
    const uvOk = (d.uvReady ?? ((x: string) => pinnedUvReady(x)))(root);
    if (!uvOk.ok) {
      d.say(`WARNING: ${label}: not placed, since the pinned uv that installs it is not there (${uvOk.why}); agents keep the python on PATH.`);
      return undefined;
    }
    if (st.why !== 'none there') d.say(`${label}: the python at ${dir} has ${st.why}; it is placed again.`);
    const into = path.join(stage, 'install');
    fs.mkdirSync(into, { recursive: true });
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^UV_/i.test(k) && !/^PYTHON/i.test(k)) env[k] = v;
    Object.assign(env, {
      UV_PYTHON_INSTALL_DIR: into,
      UV_CACHE_DIR: path.join(stage, 'cache'),
      UV_NO_CONFIG: '1',
      UV_PYTHON_DOWNLOADS: 'manual',
      TEMP: stage,
      TMP: stage,
    });
    const uv = d.uv ?? path.join(agentUvDir(root), 'uv.exe');
    const r = await (d.runUv ?? runUvDefault)(uv, ['python', 'install', version, '--no-bin', '--no-registry'], env);
    if (r.code !== 0) throw new Error(`uv python install ${version} failed (${r.code}): ${(r.stderr || r.stdout).trim().slice(-300)}`);
    // uv's own folder for the build (cpython-<version>-windows-<arch>-none); its minor-version link and its lock are left behind.
    const built = fs.readdirSync(into).filter((e) => e.startsWith(`cpython-${version}-`) && fs.lstatSync(path.join(into, e)).isDirectory());
    if (built.length !== 1) throw new Error(`uv left ${built.length ? built.join(', ') : 'no cpython-' + version + ' folder'} in ${into}`);
    const unpacked = path.join(stage, 'python');
    fs.renameSync(path.join(into, built[0]!), unpacked);
    const missing = KEY_FILES.find((f) => !fs.existsSync(path.join(unpacked, f)));
    if (missing) throw new Error(`the build holds no ${missing}`);
    const c = await d.exec(path.join(unpacked, 'python.exe'), ['-I', '-c', 'import ssl, sqlite3, sys; print("%d.%d.%d" % sys.version_info[:3])'], { timeoutMs: 60_000 });
    const got = c.code === 0 ? c.stdout.trim() : undefined;
    if (got !== version) throw new Error(`the placed python says ${got ?? (c.stderr || c.stdout).trim().slice(-200)}, not ${version} with ssl and sqlite3`);
    if (fs.existsSync(dir)) {
      old = path.join(tools, `python.old-${run}`);
      try {
        fs.renameSync(dir, old);
      } catch (e) {
        d.say(`${label}: the python at ${dir} is in use (${(e as NodeJS.ErrnoException).code}); it stays until the next rollout.`);
        remove(stage);
        return undefined;
      }
    }
    fs.renameSync(unpacked, dir);
    fs.writeFileSync(stampFile, `${JSON.stringify({ version, files: keyDigests(dir) } satisfies Stamp)}\n`);
    remove(stage);
    if (old) remove(old);
    d.say(`${label}: ${version} placed at ${dir} in ${took()} (agents run it once its stamp checks, w7004 step 6).`);
    return { dir, status: 'installed' };
  } catch (e) {
    remove(stage);
    if (old && !fs.existsSync(dir)) {
      try {
        fs.renameSync(old, dir);
      } catch {
        // left aside: the next run finds none there and places it again
      }
    } else if (old) {
      remove(old);
    }
    d.say(`WARNING: ${label}: could not put ${version} at ${dir}: ${(e as Error).message}`);
    return undefined;
  }
}
