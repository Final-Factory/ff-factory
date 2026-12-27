import fs from 'node:fs';
import path from 'node:path';
import { AGENT_PYTHON_FOLDER, DAEMON_PYTHON } from './daemonPythonPin.ts';
import { agentUvDir, LEFTOVER_MS, labelsProblem, pinnedUvReady, tree, type AgentUvGhDeps } from './agentUvGh.ts';
import { execFileOffThread } from './spawnThread.ts';
import type { KeptLookup } from '../machine/sharedCaches.ts';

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
 * (`tools\python.json`) holds the SHA-256 of every file in the copy, as uv's and gh's do (w7107 review): its Lib is compiled
 * once in the stage, so python writes no `__pycache__` there as agents run it (measured on 3.13.17: 568 .pyc shipped, 1039
 * after compileall, none more after imports), and a file a Medium process added or changed there (a sitecustomize.py, a
 * .pyc) makes the copy another one, replaced at the next update. Mac and Linux: `<daemon folder>/agent-python-<version>` (bin/python3), placed by
 * scripts/worker/tools.sh ff_place_agent_python the same way; workers cannot write the daemon's folder and the read fence
 * gives it back (daemonReads.ts FENCE_READ_ALLOW). A failure only says WARNING: agents keep the python on PATH, as before.
 */

export const agentPythonDir = (root: string) => path.join(root, 'tools', 'python');
export const agentPythonStamp = (root: string) => path.join(root, 'tools', 'python.json');

/** The files the Windows build must hold before it is used (its stamp covers every file). */
const KEY_FILES = ['python.exe', 'pythonw.exe', 'python3.dll', `python${DAEMON_PYTHON.version.split('.').slice(0, 2).join('')}.dll`, path.join('Lib', 'EXTERNALLY-MANAGED')];

/**
 * w10265: `python3` in the Windows copy, python.exe's own bytes under that name (uv's build has only python.exe; run under
 * either name its sys.executable is itself). Without it `python3` in an agent's shell was the Microsoft Store's, whose
 * sys.executable is under the agent's own home folder, where no such file is: a script that started sys.executable got
 * FileNotFoundError. A real .exe, not a shell or .cmd shim: Rust's Command and Python's subprocess find only an .exe.
 */
const PYTHON3 = 'python3.exe';

type Stamp = { version: string; tree?: boolean; files: Record<string, string> };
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

/** Whether the copy at `dir` is the stamped one of `version`: exactly the stamped files, none with another hard link (agentUvGh.ts stamped). Never throws. */
function stamped(dir: string, stampFile: string, version: string): { ok: boolean; why: string } {
  if (!fs.existsSync(path.join(dir, 'python.exe'))) return { ok: false, why: 'none there' };
  try {
    const st = JSON.parse(fs.readFileSync(stampFile, 'utf8')) as Stamp;
    if (st.version !== version) return { ok: false, why: `a stamp of python ${st.version}, not ${version} (${stampFile})` };
    if (st.tree !== true) return { ok: false, why: `a stamp of its key files only, from before the w7107 review (${stampFile})` };
    const now = tree(dir);
    const want = { ...(st.files ?? {}) };
    // w10265: a copy placed before python3.exe got it beside the stamp (addPython3): the stamped python.exe's bytes, nothing else.
    if (want[PYTHON3] === undefined && want['python.exe'] !== undefined && now.files[PYTHON3] === want['python.exe']) want[PYTHON3] = want['python.exe'];
    const changed = [...new Set([...Object.keys(want), ...Object.keys(now.files)])].filter((k) => want[k] !== now.files[k]).sort();
    if (changed.length) return { ok: false, why: `files that are not the ones stamped in ${stampFile} (${changed.slice(0, 3).join(', ')}${changed.length > 3 ? ', ...' : ''})` };
    if (now.linked.length) return { ok: false, why: `a file with another hard link (${now.linked.slice(0, 3).join(', ')})` };
    return { ok: true, why: 'stamped' };
  } catch (e) {
    return fs.existsSync(stampFile) ? { ok: false, why: `a stamp that could not be checked (${(e as Error).message})` } : { ok: false, why: `no stamp of its install (${stampFile})` };
  }
}

/** Whether the python at `<root>\tools\python` is the stamped pinned one right now, for the daemon to put on agents' PATH. Never throws. */
export const pinnedAgentPythonReady = (root: string, version: string = DAEMON_PYTHON.version): { ok: boolean; why: string } => stamped(agentPythonDir(root), agentPythonStamp(root), version);

/**
 * The folder the daemon puts on agents' PATH for the agents' python: Windows `<root>\tools\python` when its stamp checks, Mac
 * and Linux `<appDir>/agent-python-<version>/bin` when bin/python3 is a file; else the main install's own (`parentRoot`,
 * `parentAppDir`: a project's daemon, w11595); else undefined, and `why` says why. Never throws.
 */
export function pinnedAgentPython(
  root: string | undefined,
  appDir: string,
  platform: NodeJS.Platform = process.platform,
  d: { parentRoot?: string; parentAppDir?: string; ready?: (root: string) => { ok: boolean; why: string }; isFile?: (p: string) => boolean; why?: (why: string) => void } = {},
): string | undefined {
  const no = (why: string) => {
    d.why?.(why);
    return undefined;
  };
  if (platform === 'win32') {
    const roots = [root, d.parentRoot].filter((x, i, a): x is string => !!x && a.indexOf(x) === i);
    if (!roots.length) return no('no worker root');
    const ready = d.ready ?? ((x: string) => pinnedAgentPythonReady(x));
    let lastWhy = 'not found';
    for (const rRoot of roots) {
      const r = ready(rRoot);
      if (r.ok) return agentPythonDir(rRoot);
      lastWhy = r.why;
    }
    return no(lastWhy);
  }
  if (platform !== 'darwin' && platform !== 'linux') return no(`no agents' python for ${platform}`);
  const isFile = d.isFile ?? ((p: string) => {
    try {
      return fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true;
    } catch {
      return false;
    }
  });
  let last = '';
  for (const dir of [appDir, d.parentAppDir]) {
    if (!dir) continue;
    const bin = path.join(dir, AGENT_PYTHON_FOLDER, 'bin');
    last = path.join(bin, 'python3');
    if (isFile(last)) return bin;
  }
  return no(`no file at ${last}`);
}

/**
 * w7004 step 6d: the daemon's one decision on the agents' python folder. A hit is kept for good; a miss is looked at again
 * when asked for a minute or more later (an update restarts the daemon before its tools step places the python), on a
 * monotonic clock so a wall-clock step back cannot stop it. A miss that turns into a hit calls lateHit, which rewrites
 * what was written from the miss (the Mac and Linux `python` shim). The miss is logged once, the hit when found.
 */
export function agentPythonLookup(
  find: (why: (w: string) => void) => string | undefined,
  d: { now?: () => number; log?: (line: string) => void; lateHit?: (dir: string) => void; recheckMs?: number } = {},
): KeptLookup<string> {
  const now = d.now ?? (() => performance.now());
  const recheckMs = d.recheckMs ?? 60_000;
  let memo: string | null | undefined;
  let missAt = 0;
  const due = () => memo === undefined || (memo === null && now() - missAt >= recheckMs);
  const keep = (found: string | undefined, why: string) => {
    if (!due()) return;
    const before = memo;
    memo = found ?? null;
    missAt = now();
    if (found) {
      d.log?.(`python: agents run the pinned python ${DAEMON_PYTHON.version} in ${found} (w7004)`);
      if (before === null) {
        try {
          d.lateHit?.(found);
        } catch (e) {
          d.log?.(`python: rewriting the python shim for the pinned python failed (${(e as Error).message}); the next start writes it`);
        }
      }
    } else if (before === undefined) d.log?.(`python: the agents' pinned python is not placed here yet (${why}); keeping the python on PATH, looking again each minute it is asked for`);
  };
  const lookup = () => {
    if (due()) {
      let why = 'not found';
      const found = find((w) => (why = w));
      keep(found, why);
    }
    return memo ?? undefined;
  };
  return Object.assign(lookup, { due, keep });
}

function runUvDefault(uv: string, args: string[], env: NodeJS.ProcessEnv): Promise<Ran> {
  return new Promise((resolve) => {
    execFileOffThread(uv, args, { encoding: 'utf8', timeout: 15 * 60_000, windowsHide: true, env, maxBuffer: 16 * 1024 * 1024 }, (e, stdout, stderr) => {
      const code = e ? (typeof (e as { code?: unknown }).code === 'number' ? ((e as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: stdout ?? '', stderr: stderr ? stderr : e ? e.message : '' });
    });
  });
}

/**
 * Removes this copy's stages (`python-<version>.part-<ts>`) and put-aside copies (`python.old-<ts>`) an hour old or more, as
 * agentUvGh.ts. First, with no copy at `dir` (a run that stopped between putting the old one aside and the new one in, or
 * whose restore failed), the newest put-aside one goes back, as tools.sh ff_pinned_tidy does (w7107 review): its stamp is
 * still its own, so agents run it again from the next start.
 */
function tidyLeftovers(tools: string, dir: string, now: number, say: (line: string) => void): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(tools);
  } catch {
    return;
  }
  if (!fs.existsSync(dir)) {
    const back = entries.filter((e) => /^python\.old-\d+$/.test(e) && Math.abs(now - Number(e.slice(11))) >= LEFTOVER_MS).sort((a, b) => Number(b.slice(11)) - Number(a.slice(11)))[0];
    if (back) {
      try {
        fs.renameSync(path.join(tools, back), dir);
        say(`Agents' python: put ${path.join(tools, back)} back at ${dir} (a placement had stopped halfway).`);
        entries = entries.filter((e) => e !== back);
      } catch {
        // removed below, and placed again
      }
    }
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

/**
 * w10265: gives the stamped copy at `dir` its python3.exe when it was placed before there was one. In place, so agents
 * running that python neither stop it nor lose it: copied into this run's stage, then renamed in whole. Its stamp stays as it
 * is (stamped() takes these bytes). Whether it added one; throws when it could not.
 */
function addPython3(dir: string, stage: string): boolean {
  if (fs.existsSync(path.join(dir, PYTHON3))) return false;
  fs.mkdirSync(stage, { recursive: true });
  const part = path.join(stage, PYTHON3);
  fs.copyFileSync(path.join(dir, 'python.exe'), part);
  fs.renameSync(part, path.join(dir, PYTHON3));
  return true;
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
    tidyLeftovers(tools, dir, run, d.say);
    let st = stamped(dir, stampFile, version);
    if (st.ok) {
      try {
        if (addPython3(dir, stage)) d.say(`${label}: added ${PYTHON3} at ${dir} (w10265).`);
      } catch (e) {
        d.say(`WARNING: ${label}: could not add ${PYTHON3} at ${dir}: ${(e as Error).message}; the next update tries again.`);
      }
      remove(stage);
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
    // Its Lib compiled here, once: agents' imports then write no __pycache__ into the stamped tree (0.5 s, measured).
    const cc = await d.exec(path.join(unpacked, 'python.exe'), ['-I', '-m', 'compileall', '-q', '-j', '0', path.join(unpacked, 'Lib')], { timeoutMs: 10 * 60_000 });
    if (cc.code !== 0) throw new Error(`compileall of its Lib failed (${cc.code}): ${(cc.stderr || cc.stdout).trim().slice(-300)}`);
    if (!fs.existsSync(path.join(unpacked, PYTHON3))) fs.copyFileSync(path.join(unpacked, 'python.exe'), path.join(unpacked, PYTHON3));
    const t = tree(unpacked);
    if (t.linked.length) throw new Error(`the build holds a file with another hard link (${t.linked.slice(0, 3).join(', ')})`);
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
    fs.writeFileSync(stampFile, `${JSON.stringify({ version, tree: true, files: t.files } satisfies Stamp)}\n`);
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
    } else if (old && stamped(dir, stampFile, version).ok) {
      remove(old);
    }
    // Else what is there now is not the stamped copy (another placement's put-back, w7110 review): this run's old copy stays
    // aside, and is cleared an hour on as any leftover.
    d.say(`WARNING: ${label}: could not put ${version} at ${dir}: ${(e as Error).message}`);
    return undefined;
  }
}
