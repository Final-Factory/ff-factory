// "Adopt a registered ffu runner" (w7650, docs/machines.md "Adopting a registered ffu runner"): one narrow, named
// operation of the Windows daemon. A worker can register an ffu CI runner (config.cmd needs no admin), but at Low it cannot
// finish the install: the runner's home <root>/ffu-runners is Medium (lowIntegrity.ts CI_CHILDREN, so Low workers stay off
// the runners' .credentials), and a scheduled task or Startup entry a Low process makes would start the runner at Low. The
// daemon runs at Medium as the desktop user, so it finishes the install, the way install-ffu-runner.ps1 does from a
// person's shell (w7643: LothLaptop's ffu-lothlaptop-1 and -2, registered and offline in a worker's folder).
//
// What it does, and all it does (the caller names only the machine and the runner's name, ^ffu-[a-z0-9-]+$):
// 1. finds the one folder <root>/sandboxes/**/ffu-runners/<name> (a bounded walk that follows no link or junction) whose
//    .runner is an ffu runner's (runnerPlace.ts isFfuRunner) registered as <name>. When <root>/ffu-runners/<name> exists it
//    refuses and changes nothing, saying whether a runner listens there (lothsahn's LothLaptop runners were installed by
//    hand, 2026-12-02, and run jobs: an adopt must never touch a runner that is installed already);
// 2. copies only the registration files (runnerMove.ts REGISTRATION_FILES) into <root>/ffu-runners/<name>, each checked
//    (regular file, no other hard link, at most 64 KB, its JSON fields GitHub's own hosts); never the runner's programs, which
//    the official zip, checked by its SHA-256 in the script, supplies. No registration token is used;
// 3. runs ffu's own tools/ci-runners/install-ffu-runner.ps1, fetched at a pinned commit and checked against its pinned
//    SHA-256 (ffu is private and ff-factory public, so it is fetched, never copied here), with FFU_RUNNER_SKIP_CONFIG=1,
//    FFU_RUNNER_NO_START=1, FFU_RUNNER_LOGON_TASK=1 (ffu#1492) and FFU_RUNNER_NO_REPLACE_TASK=1 (ffu#1548: the task is
//    created without /f, and the install stops on a task of that name that is there already): the runner zip, rust 1.94.0 in <root>/ffu-runners/cargo
//    and rustup, .path, .env and the scheduled task at the machine's priority with no time limit, started by its own logon
//    trigger (2 minutes after this user's logon). No Startup file: lothsahn's rules are "never touch C:" and "Anything
//    outside ffw on a worker machine shouldn't be written by our tooling";
// 4. writes the machine's .env extras from ADOPT_PROFILES below, a fixed list kept here: nothing of the caller's reaches the
//    .env, a command line or a shell;
// 5. starts the task, waits for the listener in the new folder, and only then deletes the registration files in the worker's
//    folder (a Low worker reads its folder; the runner's private key then lives only in the Medium copy).
// A failure before the listener starts removes the folder this run made (the registration stays in the worker's folder,
// so the operation can be asked again once no task of that name is there). One adoption at a time.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { REGISTRATION_FILES } from './runnerMove.ts';
import { sameRoot, withEnv } from './runnerEnv.ts';
import { winSetTaskRestartByNameScript } from './runnerListenerHeal.ts';
import { isFfuRunner } from './runnerPlace.ts';
import { runnerCensus } from './benchRunners.ts';
import { trustedGh } from './evidenceGate.ts';
import { ghAppPaths, readGhAppTokens } from './ghApp.ts';
import type { Proc } from './unity.ts';
import { appTokenFor } from '../shared/githubAppRoute.ts';
import { agentPythonDir, pinnedAgentPythonReady } from '../server/agentPython.ts';
import { run as runAsync } from '../server/proc.ts';
import { folderChainProblem, pickEnv, realFolderFs, runnerStageCheck, type Exec, type FolderFs } from './lowIntegrity.ts';
import { csHelperAsync, type CscRun } from './csHelper.ts';
import { readRegularFile } from '../server/fsLink.ts';
import { noCiRunnersWhy } from './noCiRunners.ts';

/** The installer, as ffu main has it at a pinned commit; the daemon runs it only when its SHA-256 matches. */
export const ADOPT_SCRIPT = {
  repo: 'Final-Factory/ffu',
  path: 'tools/ci-runners/install-ffu-runner.ps1',
  commit: '525cda6c8a0322f3491038ebc927e11c0b1ac022',
  sha256: '4f60ebacd755dd74d215e136b18191dd8acdb661a1988c88d84c4551203e31e9',
} as const;

export interface AdoptProfile {
  /** The runner's labels, as registered (the script only prints them when it skips config.cmd). */
  labels: string;
  /** The scheduled task's priority, 4 (Normal) to 8. */
  priority: 4 | 5 | 6 | 7 | 8;
  /** .env lines the machine's runners carry beside the script's own. */
  env: readonly (readonly [string, string])[];
  /** Whether FF Factory's stamped python (<root>\tools\python) goes first on the runner's PATH. */
  pythonFirst: boolean;
}

/**
 * The machines whose runners may be adopted, and how (w7643, ffu docs/ci-runners.md "LothLaptop takes Windows and GPU
 * jobs, held down for heat", merged in ffu#1485): the NVIDIA card alone, never the Radeon iGPU; few jobs at once; BelowNormal.
 * A machine missing here is refused. w8413: so is one in noCiRunners.ts NO_CI_RUNNERS, lothlaptop since 2026-12-05 (lothsahn:
 * "LothLaptop takes no build or test work"); its profile stays only as the record of what it was, unused while that rule holds.
 */
export const ADOPT_PROFILES: Readonly<Record<string, AdoptProfile>> = {
  lothlaptop: {
    // w7959: ffu (its non-GPU jobs) and ffu-gpu (its GPU jobs); config.cmd adds self-hosted, Windows and X64 itself, and a
    // job names its OS by that built-in label, so no ffu-windows (ffu docs/ci-runners.md, "Runner labels").
    labels: 'ffu,ffu-gpu',
    priority: 7,
    env: [
      ['WGPU_ADAPTER_NAME', 'NVIDIA'],
      ['VK_LOADER_DRIVERS_DISABLE', 'amd-vulkan64.json'],
      ['FFU_BUILD_SLOTS', '1'],
      ['FFU_BUILD_JOBS', '4'],
      ['CARGO_BUILD_JOBS', '4'],
      ['RUST_TEST_THREADS', '4'],
      ['FFU_TEST_JOBS', '2'],
      ['FFU_PACED_JOBS', '1'],
      ['FFU_CI_TARGET_LIMIT_GB', '12'],
    ],
    pythonFirst: true,
  },
};

/** A runner name the operation takes: an ffu runner's, plain enough for a folder, a task name and a command line. */
export const ADOPT_NAME = /^ffu-[a-z0-9-]{1,40}$/;
/** The largest registration file copied (GitHub's are under 2 KB). */
export const MAX_REG_BYTES = 64 * 1024;
/** How deep under <root>/sandboxes the walk looks for an ffu-runners folder (sandboxes/agent-work/agent1/ffu-runners is 3). */
export const SEARCH_DEPTH = 4;
/** Folders the walk never enters: a Unity project's, a repo's or a build's insides hold no worker's runner. */
const SKIP_DIRS = new Set(['.git', 'library', 'node_modules', 'target', 'temp', 'logs', 'obj', 'assets', 'packages', 'projectsettings', 'usersettings', 'builds', '_work', '_diag', '_tmp']);
/** How long the script may run (the runner zip and the toolchain download on a first install). */
export const SCRIPT_TIMEOUT_MS = 25 * 60_000;
/** How long the started task has to show its listener in the new folder. */
export const LISTEN_WAIT_MS = 3 * 60_000;
const LISTEN_POLL_MS = 5_000;

/** The only fields an ffu_runner_adopt message carries. */
const MSG_FIELDS = new Set(['type', 'id', 'name', 'why', 'githubToken']);

/** The daemon log's line for a refused ffu_runner_adopt message (w7768 item 2): the text names the caller's keys, so logSafe. */
export const adoptRefusedLine = (text: string) => logSafe(`runner adopt: refused: ${text}`);

/** Why an ffu_runner_adopt message is refused, or undefined: a runner name, who asked, and the vault's token, nothing else. */
export function runnerAdoptMsgProblem(msg: Record<string, unknown>): string | undefined {
  const extra = Object.keys(msg).filter((k) => !MSG_FIELDS.has(k));
  if (extra.length) return `ffu_runner_adopt takes no ${extra.slice(0, 4).map((k) => k.slice(0, 60)).join(', ')}: only the runner's name; its folder, script and settings are the daemon's own`;
  if (typeof msg.name !== 'string' || !ADOPT_NAME.test(msg.name)) return 'ffu_runner_adopt: name is an ffu runner\'s name (ffu-[a-z0-9-]+)';
  if (msg.why !== undefined && (typeof msg.why !== 'string' || msg.why.length > 300)) return 'ffu_runner_adopt: why is a short text';
  if (msg.githubToken !== undefined && typeof msg.githubToken !== 'string') return 'ffu_runner_adopt: githubToken is a string';
  return undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const parse = (b: Buffer): unknown => JSON.parse(b.toString('utf8').replace(/^﻿/, ''));
/** An https URL on GitHub Actions' own service hosts. */
const actionsUrl = (v: unknown): boolean => {
  if (typeof v !== 'string') return false;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && /^[a-z0-9-]+\.actions\.githubusercontent\.com$/.test(u.hostname);
  } catch {
    return false;
  }
};
const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
/** The keys a .runner (actions/runner RunnerSettings) may hold here, lower-cased; anything else (a monitor socket) is refused. */
const RUNNER_KEYS = new Set(['agentid', 'agentname', 'poolid', 'poolname', 'serverurl', 'serverurlv2', 'githuburl', 'workfolder', 'usev2flow', 'ephemeral', 'disableupdate', 'skipsessionrecover']);
const CRED_DATA_KEYS = new Set(['clientid', 'authorizationurl', 'oauthendpointurl', 'requirefipscryptography']);
const RSA_KEYS = ['d', 'dp', 'dq', 'exponent', 'inverseq', 'modulus', 'p', 'q'];
/** Windows DPAPI's blob header (version 1, provider df9d8cd0-1501-11d1-8c7a-00c04fc297eb): how the Windows runner keeps its key. */
const DPAPI_HEAD = Buffer.from('01000000d08c9ddf0115d1118c7a00c04fc297eb', 'hex');

function runnerProblem(b: Buffer, name: string): string | undefined {
  let j: unknown;
  try {
    j = parse(b);
  } catch {
    return 'is not JSON';
  }
  if (!isObj(j)) return 'is not a JSON object';
  const bad = Object.keys(j).filter((k) => !RUNNER_KEYS.has(k.toLowerCase()) || !scalar(j[k]));
  if (bad.length) return `holds ${bad.slice(0, 3).join(', ')}, not a runner registration's fields`;
  const get = (k: string) => Object.entries(j).find(([x]) => x.toLowerCase() === k)?.[1];
  if (get('agentname') !== name) return `is registered as ${JSON.stringify(get('agentname'))}, not ${name}`;
  if (!isFfuRunner({ poolName: get('poolname') as string, gitHubUrl: get('githuburl') as string })) return 'is not an ffu runner (group ffu-machines)';
  if (!/^https:\/\/github\.com\/Final-Factory(\/ffu)?\/?$/i.test(String(get('githuburl') ?? ''))) return 'names another GitHub organisation';
  if (!actionsUrl(get('serverurl'))) return 'names a server that is not GitHub Actions\'';
  if (get('serverurlv2') !== undefined && !(typeof get('serverurlv2') === 'string' && /^https:\/\/broker\.actions\.githubusercontent\.com\/?$/.test(get('serverurlv2') as string))) return 'names a broker that is not GitHub\'s';
  if (get('workfolder') !== '_work') return 'has a work folder that is not _work';
  return undefined;
}

function credentialsProblem(b: Buffer): string | undefined {
  let j: unknown;
  try {
    j = parse(b);
  } catch {
    return 'is not JSON';
  }
  if (!isObj(j) || Object.keys(j).some((k) => !['scheme', 'data'].includes(k.toLowerCase()))) return 'is not a runner credential';
  const get = (o: Record<string, unknown>, k: string) => Object.entries(o).find(([x]) => x.toLowerCase() === k)?.[1];
  if (get(j, 'scheme') !== 'OAuth') return 'is not an OAuth runner credential';
  const data = get(j, 'data');
  if (!isObj(data) || Object.keys(data).some((k) => !CRED_DATA_KEYS.has(k.toLowerCase()) || !scalar(data[k]))) return 'holds fields a runner credential has not';
  for (const k of ['authorizationurl', 'oauthendpointurl']) if (get(data, k) !== undefined && !actionsUrl(get(data, k))) return 'names a token service that is not GitHub Actions\'';
  if (get(data, 'authorizationurl') === undefined) return 'names no token service';
  return undefined;
}

function rsaProblem(b: Buffer): string | undefined {
  if (b.length > DPAPI_HEAD.length && b.subarray(0, DPAPI_HEAD.length).equals(DPAPI_HEAD)) return undefined;
  let j: unknown;
  try {
    j = parse(b);
  } catch {
    return 'is neither a Windows-protected key nor a JSON one';
  }
  if (!isObj(j)) return 'is not a key';
  const keys = Object.keys(j).map((k) => k.toLowerCase()).sort();
  if (keys.join() !== RSA_KEYS.join() || Object.values(j).some((v) => typeof v !== 'string' || !/^[A-Za-z0-9+/=]*$/.test(v))) return 'is not an RSA key';
  return undefined;
}

/** Why a registration file's content is refused, or undefined. `.runner_migrated` and `.credentials_migrated` are checked as their originals. */
export function registrationProblem(file: string, b: Buffer, name: string): string | undefined {
  const why = file.startsWith('.runner') ? runnerProblem(b, name) : file === '.credentials_rsaparams' ? rsaProblem(b) : credentialsProblem(b);
  return why ? `${file} ${why}` : undefined;
}

export interface AdoptFs {
  lstat(p: string): fs.Stats;
  readdir(p: string): fs.Dirent[];
  /** A file's bytes, read through one handle whose own stat is checked: undefined with the reason when it is not a plain small file. */
  readPlain(p: string): { bytes?: Buffer; why?: string };
}

/**
 * A registration file's bytes, read through one handle that must be the file looked at: the lstat and the handle's own
 * stat agree on volume and file id (w7725), so a link or another file swapped in between the look and the open (the open
 * follows a link) is refused, not read. `beforeOpen` is a test's hook between the two.
 */
export function readPlainFile(p: string, beforeOpen?: () => void): { bytes?: Buffer; why?: string } {
  const l = fs.lstatSync(p, { bigint: true });
  if (l.isSymbolicLink() || !l.isFile()) return { why: 'is not a plain file' };
  beforeOpen?.();
  const fd = fs.openSync(p, 'r');
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (st.dev !== l.dev || st.ino !== l.ino) return { why: 'was replaced while it was read (the file opened is not the one looked at)' };
    if (!st.isFile()) return { why: 'is not a plain file' };
    if (st.nlink > 1n) return { why: 'has another hard link' };
    if (st.size > BigInt(MAX_REG_BYTES)) return { why: `is over ${MAX_REG_BYTES} bytes` };
    const b = Buffer.alloc(Number(st.size));
    let at = 0;
    while (at < b.length) {
      const n = fs.readSync(fd, b, at, b.length - at, at);
      if (n <= 0) break;
      at += n;
    }
    return { bytes: b.subarray(0, at) };
  } finally {
    fs.closeSync(fd);
  }
}

export const realAdoptFs: AdoptFs = {
  lstat: (p) => fs.lstatSync(p),
  readdir: (p) => fs.readdirSync(p, { withFileTypes: true }),
  readPlain: (p) => readPlainFile(p),
};

/**
 * Deletes `files` in `dir` one by one, each only once its final path, looked up just before its delete, is `want`'s file
 * and it is a plain file with one link (w7725; lothsahn: "for the delete race, check each file's final path just before
 * deleting"): a junction or link put in place of `dir` or a folder above it between two deletes, or a file swapped for a
 * link, stops the deletes there. What was deleted, and why it stopped if it did. `beforeEach` is a test's hook.
 *
 * By path, so it only narrows the race: a junction swapped in between one file's check and its unlink is still followed.
 * The Windows daemon deletes by handle instead (winDeleteFiles, machine/winRunnerAdopt.cs), which closes it; this one is
 * the fakes' and the rule's reference.
 */
export function deleteFinal(dir: string, want: string, files: string[], beforeEach?: (file: string) => void): { gone: string[]; stopped?: string } {
  const gone: string[] = [];
  for (const file of files) {
    beforeEach?.(file);
    const p = path.join(dir, file);
    let real: string;
    let l: fs.BigIntStats;
    try {
      real = fs.realpathSync.native(p);
      l = fs.lstatSync(p, { bigint: true });
    } catch (e) {
      return { gone, stopped: `${p} could not be looked at (${(e as Error).message.slice(0, 120)})` };
    }
    if (!sameRoot(real, path.join(want, file), 'win32')) return { gone, stopped: `${p} is ${real} now, not ${path.join(want, file)}` };
    if (l.isSymbolicLink() || !l.isFile() || l.nlink > 1n) return { gone, stopped: `${p} is not a plain file with one link now` };
    fs.unlinkSync(p);
    gone.push(file);
  }
  return { gone };
}

const isLinkOrNotDir = (f: AdoptFs, p: string) => {
  try {
    const s = f.lstat(p);
    return s.isSymbolicLink() || !s.isDirectory();
  } catch {
    return true;
  }
};

/**
 * The folders <sandboxes>/**\/ffu-runners/<name> holding a .runner, found without following a link or junction, at most
 * SEARCH_DEPTH folders down, never inside a project's or a build's folders (SKIP_DIRS).
 */
export function findSources(sandboxes: string, name: string, f: AdoptFs = realAdoptFs): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let ents: fs.Dirent[];
    try {
      ents = f.readdir(dir);
    } catch {
      return;
    }
    for (const e of ents) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const p = path.join(dir, e.name);
      if (e.name.toLowerCase() === 'ffu-runners') {
        const c = path.join(p, name);
        if (!isLinkOrNotDir(f, p) && !isLinkOrNotDir(f, c)) {
          try {
            if (f.lstat(path.join(c, '.runner')).isFile()) out.push(c);
          } catch {
            /* no registration there */
          }
        }
        continue;
      }
      if (depth < SEARCH_DEPTH && !SKIP_DIRS.has(e.name.toLowerCase())) walk(p, depth + 1);
    }
  };
  if (!isLinkOrNotDir(f, sandboxes)) walk(sandboxes, 1);
  return out;
}

/** Every folder from just below `top` down to `dir` is a real folder (no link, no junction); `dir` must be below `top`. */
export function plainChain(top: string, dir: string, f: AdoptFs = realAdoptFs): boolean {
  const rel = path.relative(top, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let p = top;
  for (const part of rel.split(path.sep)) {
    p = path.join(p, part);
    if (isLinkOrNotDir(f, p)) return false;
  }
  return true;
}

/** The registration files of a source folder, each read and checked; the reason when one is refused. */
export function readRegistrationFiles(dir: string, name: string, f: AdoptFs = realAdoptFs): { files?: Map<string, Buffer>; why?: string } {
  const files = new Map<string, Buffer>();
  for (const file of REGISTRATION_FILES) {
    const p = path.join(dir, file);
    let there = true;
    try {
      f.lstat(p);
    } catch {
      there = false;
    }
    if (!there) continue;
    const r = f.readPlain(p);
    if (!r.bytes) return { why: `${p} ${r.why ?? 'could not be read'}` };
    const why = registrationProblem(file, r.bytes, name);
    if (why) return { why: `${dir}: ${why}` };
    files.set(file, r.bytes);
  }
  for (const need of ['.runner', '.credentials', '.credentials_rsaparams']) if (!files.has(need)) return { why: `${dir} holds no ${need}: it is not a complete registration` };
  return { files };
}

/**
 * The adopted runner's .env: the script's lines, the profile's, and a PATH of FF Factory's python (when its stamp checks)
 * before the runner's .path, whose first entries are cargo and Git Bash and whose rest is the daemon's own PATH (the user's
 * WindowsApps among it, where python and python3 are the Store's stubs).
 */
export function adoptedEnv(envText: string | undefined, dotPath: string, profile: AdoptProfile, python: string | undefined): string {
  const pathValue = [...(python ? [python] : []), dotPath.trim()].filter(Boolean).join(';');
  return withEnv(envText, [...profile.env.map(([k, v]) => [k, v] as [string, string]), ['PATH', pathValue]], 'win32');
}

/**
 * The value a .env line last gives `key`, its case ignored: the runner sets each line in turn into a Windows environment,
 * whose names are case-insensitive, so the last line wins (w7705; envFileValues keeps the first spelling's place).
 */
export function lastEnvValue(envText: string, key: string): string | undefined {
  let v: string | undefined;
  // File.ReadAllLines, as the listener reads .env, ends a line at CR, LF or CRLF
  for (const line of envText.split(/\r\n|\r|\n/)) {
    const i = line.indexOf('=');
    if (i > 0 && line.slice(0, i).toUpperCase() === key.toUpperCase()) v = line.slice(i + 1);
  }
  return v;
}

/**
 * adoptPath's `problem` on Windows: why the PATH entry `dir` is left out, or undefined to keep it. It must be a folder, and
 * it and every folder above it up to the drive root no link (the entry itself may be one) and read by icacls as neither Low
 * nor Untrusted; when the entry is a link or junction, its target's real path and every folder above that are checked the
 * same way (lowIntegrity.ts folderChainProblem, review of #1850). `cache` shares icacls' answers across one PATH's entries.
 */
export function pathEntryProblem(dir: string, exec: Exec, fsx: FolderFs = realFolderFs, cache = new Map<string, Promise<string | undefined>>()): Promise<string | undefined> {
  return folderChainProblem(dir, exec, { fsx, cache, leafMayLink: true });
}

/** pathEntryProblem as a yes or no: whether adoptPath keeps the entry. */
export async function keepPathEntry(dir: string, exec: Exec, fsx: FolderFs = realFolderFs, cache = new Map<string, Promise<string | undefined>>()): Promise<boolean> {
  return (await pathEntryProblem(dir, exec, fsx, cache)) === undefined;
}

/**
 * The installer's PATH (w7725): Windows' own folders and Git for Windows first, then each folder of the daemon's PATH that
 * is drive-rooted, has no `..`, quote or `%`, and that `problem` passes (pathEntryProblem: it exists and neither it nor a
 * folder above it is a link or labelled below Medium, so no Low agent can plant a program there that the Medium installer,
 * or the runner whose .path copies this PATH, would run). The rest are left out, each in `dropped` with why (w7768 item 4);
 * a repeat of a folder already on it is skipped, since that folder is there once. The daemon's own PATH stays the tail so
 * the runner's jobs find what they did before (python, gh, node, cmake).
 */
export async function adoptPath(o: {
  sys: string;
  programFiles: string;
  daemonPath: string;
  problem(dir: string): Promise<string | undefined>;
}): Promise<{ value: string; dropped: { dir: string; why: string }[] }> {
  const core = [
    path.win32.join(o.sys, 'System32'),
    o.sys,
    path.win32.join(o.sys, 'System32', 'Wbem'),
    path.win32.join(o.sys, 'System32', 'WindowsPowerShell', 'v1.0'),
    path.win32.join(o.programFiles, 'Git', 'cmd'),
  ];
  const key = (d: string) => d.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const seen = new Set(core.map(key));
  const out = [...core];
  const dropped: { dir: string; why: string }[] = [];
  for (const raw of o.daemonPath.split(';')) {
    const dir = raw.trim();
    if (!dir || seen.has(key(dir))) continue;
    seen.add(key(dir));
    const why = !/^[a-z]:[\\/]/i.test(dir)
      ? 'not a folder on a drive (C:\\...)'
      : /(^|[\\/])\.\.([\\/]|$)/.test(dir)
        ? 'it has a .. in it'
        : /["%]/.test(dir)
          ? 'it has a quote or a % in it'
          : await o.problem(dir).then(
              (w) => w,
              (e: Error) => `it could not be checked (${e.message.slice(0, 120)})`,
            );
    if (why) {
      dropped.push({ dir, why });
      continue;
    }
    out.push(dir);
  }
  return { value: out.join(';'), dropped };
}

/**
 * The daemon's environment variables the installer run gets (w7768 item 6), by name, any case: Windows' own (where it
 * keeps its programs, the profile, the account and the processor), and nothing else. An allow-list, not steamEnv's
 * deny-list: the pinned installer reads FFU_RUNNER_OUTSIDE_ROOT, FFU_RUNNER_GROUP and other switches from its environment,
 * and rustup reads RUSTUP_DIST_SERVER, which a deny-list of secret-looking names passes through from whatever the daemon
 * was started with. PATH is adoptPath's; TEMP, TMP and the FFU_RUNNER_ switches are the run's own (RunnerAdopt.install);
 * PSModulePath is not passed on: the run sets it to Windows PowerShell's own modules folder (adoptModulePath; with none,
 * powershell.exe would build it from the registry, with every folder a program installed modules into, review of #1874).
 * PSModuleAnalysisCachePath is passed on: where the machine keeps PowerShell's module analysis cache; without it the first
 * command looked up re-reads every module (20 s and more on GitHub's Windows image, which presets it; runnerAdoptWin.test.ts).
 */
export const ADOPT_ENV_KEYS = [
  'SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT', 'OS',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME',
  'ProgramData', 'ALLUSERSPROFILE', 'PUBLIC', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION',
  'PSModuleAnalysisCachePath',
];

/** The installer run's environment before adoptPath's PATH and the run's own values are added: ADOPT_ENV_KEYS of `env`. */
export const adoptBaseEnv = (env: NodeJS.ProcessEnv = process.env): Record<string, string> => pickEnv(ADOPT_ENV_KEYS, env);

/** One log line for each PATH entry the installer run leaves out, with why (w7768 item 4), each made safe for the log. */
export function droppedPathLines(name: string, dropped: { dir: string; why: string }[], most = 40): string[] {
  const lines = dropped.slice(0, most).map((x) => logSafe(`runner adopt: ${name}: the installer's PATH leaves out ${x.dir.slice(0, 300)}: ${x.why.slice(0, 300)}`));
  if (dropped.length > most) lines.push(`runner adopt: ${name}: and ${dropped.length - most} more PATH entries left out`);
  return lines;
}

/** The .env values that must name folders inside the worker root ("Write only inside the worker install"), and why one is not. */
export function envOutsideRoot(envText: string, root: string): string | undefined {
  for (const k of ['TEMP', 'TMP', 'TMPDIR', 'CARGO_HOME', 'RUSTUP_HOME']) {
    const v = lastEnvValue(envText, k);
    if (v === undefined) return `.env has no ${k}`;
    const under = sameRoot(v, root, 'win32') || v.replace(/\//g, '\\').toLowerCase().startsWith(`${root.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()}\\`);
    if (!under || /(^|[\\/])\.\.([\\/]|$)/.test(v)) return `.env's ${k} (${v}) is outside ${root}`;
  }
  return undefined;
}

export type AdoptState = 'adopted' | 'already' | 'refused' | 'failed';
export interface AdoptResult {
  ok: boolean;
  state: AdoptState;
  /** What happened, in plain words, for the caller and the daemon log. */
  text: string;
}

export interface RunnerAdoptDeps {
  /** The machine's id (ADOPT_PROFILES' key) and its worker root. */
  machine: string;
  root: string;
  /** w8413: why this machine runs no CI runner (noCiRunners.ts noCiRunnersWhy by default; a test passes its own). */
  noCi?: (machine: string) => string | undefined;
  f?: AdoptFs;
  /** The installer's text at the pinned commit, with the token the portal sent as the last try; the reason when none could read it. */
  fetchScript(githubToken: string | undefined): Promise<{ text?: string; error?: string }>;
  /** Runs the checked script: powershell.exe -File <script> <labels> -Name <name>, with `env` added to the daemon's (no shell). */
  runScript(script: string, labels: string, name: string, env: Record<string, string>, timeoutMs: number): Promise<{ code: number; out: string; timedOut?: string; ended?: boolean }>;
  /**
   * schtasks: list every task (/query /fo csv /nh, `name` unused), a task's definition (/query /tn <name> /xml), /run /tn
   * <name>, and /delete when a failed install must not leave the task it made pointing at a removed folder.
   */
  task(verb: 'list' | 'xml' | 'run' | 'delete', name: string): Promise<{ code: number; out: string }>;
  /** w9597: ensure the newly registered runner scheduled task restarts on exit (RestartCount=999, RestartInterval=PT1M). */
  configureTaskRestart?(name: string): Promise<void>;
  /** Whether a runner listener runs from this folder now. */
  listening(dir: string): Promise<boolean>;
  /** Throws unless icacls reads `dir` and it is not labelled Low or Untrusted (lowIntegrity.ts runnerStageCheck; w7725). */
  stageCheck(dir: string): Promise<void>;
  /**
   * Whether winRunnerAdopt.cs's helper (deleteFiles, and ending a timed-out installer) is built, building it if it is not,
   * without holding the event loop; adoptOnce refuses before anything is staged when it is not (w7768 item 1).
   */
  helperReady(): Promise<boolean>;
  /**
   * Deletes the worker's registration `files` in `dir`, each only if it is a plain file with one link whose final path is
   * in `want` (w7725): on Windows by handle (winDeleteFiles), so the file deleted is the file checked.
   */
  deleteFiles(dir: string, want: string, files: string[]): Promise<{ gone: string[]; stopped?: string }>;
  /** The folder of every runner listener running now (benchRunners.ts runnerCensus); throws when the processes cannot be read. */
  listenerRoots(): Promise<string[]>;
  /** <root>\tools\python when its stamp checks (agentPython.ts pinnedAgentPythonReady), else the reason it is left out. */
  python(): { dir?: string; why: string };
  log(line: string): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
  /** Tests only: the SHA-256 the fetched installer must have in place of ADOPT_SCRIPT.sha256 (the daemon never sets it). */
  expectSha?: string;
}

/**
 * The installer's last words for an answer (w7772, reviews of #1890): Windows PowerShell 5.1 prints an uncaught throw as
 * its message, then a position record from "At <script>:<line> char:<n>" to a blank line ("+ <code>", "+ ~~~",
 * "+ CategoryInfo", "+ FullyQualifiedErrorId" and its continuation lines), all wrapped at the host's width (120 on
 * GitHub's runner; measured, Windows tests runs 47033630596 and 47035263896). Each position record is dropped whole, its
 * "At" line found also when it wraps over up to four lines (then the next line must start with "+"), and the answer keeps
 * the last 600 characters of what is left, so the message is what it carries (checked at widths 120, 80 and 60).
 */
export function installerTail(out: string): string {
  const keep: string[] = [];
  const lines = out.split(/\r?\n/).map((l) => l.trim());
  const at = /^At .*:\d+\s*char:\d+$/;
  let record = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!record && l.startsWith('At ')) {
      // the "At" line, or the "At" line wrapped: joined with up to three next lines, followed by a "+ " line
      let s = l;
      for (let j = i; j < i + 4 && j < lines.length; j++) {
        if (j > i) s += lines[j];
        if (at.test(s) && (j === i || (lines[j + 1] ?? '').startsWith('+'))) {
          record = true;
          i = j;
          break;
        }
      }
      if (record) continue;
    }
    if (record) record = l !== '';
    else if (l) keep.push(l);
  }
  const s = keep.join(' | ');
  return s.length > 600 ? `...${s.slice(-597)}` : s;
}

/**
 * schtasks' output as text (w7725): execFile decodes it as UTF-8, so output that came as UTF-16LE arrives with a NUL after
 * each ASCII character and its BOM as U+FFFD pairs, and a UTF-8 BOM as U+FEFF. Both are dropped; a task name or a folder
 * that is not ASCII would still read wrong, and then matches nothing (a folder not named answers "not this install's").
 */
export function schtasksText(out: string): string {
  return out.replace(/\u0000/g, '').replace(/^[\ufeff\ufffd]+/, '');
}

/**
 * Whether schtasks /query /fo csv /nh lists a task <name> in the root folder ("\\<name>" as the first field). A listing that
 * has no task row at all is no answer (listed: false), so a failed or empty query never reads as "no such task".
 */
export function taskListed(out: string, name: string): { listed: boolean; there: boolean } {
  const rows = out.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => l.startsWith('"\\'));
  return { listed: rows.length > 0, there: rows.some((l) => l.startsWith(`"\\${name.toLowerCase()}",`)) };
}

/**
 * Whether a worker root is a plain path (w7876):
 * - absolute, and on Windows on a drive letter ("V:\..."): a relative root names a different folder for the daemon, the
 *   installer (run from its stage folder) and the task (run from wherever it starts); "\ffw" may name another drive's
 *   folder for the task; and a share or device path ("\\srv\share", "\\?\V:\") is one cmd's `cd /d` may not enter, and
 *   a runner there is one this adopt's listener check cannot place (it takes drive roots only), which stops every
 *   later adopt. No worker root is on a share;
 * - with no "." or ".." part and no doubled separator inside it: the installer builds its folder with Join-Path, which
 *   keeps those parts, and the task's action names that folder, while the daemon's target is normalised, so this
 *   install's own task would not read as its own.
 * Trailing separators, one or more, are allowed: the installer trims them all before Join-Path (install-ffu-runner.ps1
 * line 44, TrimEnd('\', '/')), and so does this check. `p` is the path module the root is read with (path.win32 on the
 * machines that adopt).
 */
export function plainRoot(root: string, p: { normalize(x: string): string; isAbsolute(x: string): boolean; sep: string } = path): boolean {
  const plain = (x: string) => x.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const anchored = p.sep !== '\\' || /^[a-z]:[\\/]/i.test(root);
  return p.isAbsolute(root) && anchored && plain(p.normalize(root)) === plain(root);
}

/**
 * Whether a task's XML definition holds the installer's action for `dir`: `cd /d "<dir>" && run.cmd`, its quotes kept or
 * dropped (Windows PowerShell 5.1 drops them, w7772), any case and slash, at the end of an <Arguments> element. Only that
 * action: a folder that merely starts with `dir` ("<dir> - Copy", "<dir> old", "<dir>-old"), the same text in a
 * <Description>, or an action that goes on after run.cmd ("run.cmd.bak") is not this install's (reviews of #1890).
 */
export function namesFolder(xml: string, dir: string): boolean {
  const norm = (x: string) => x.replace(/\//g, '\\').toLowerCase();
  const d = norm(dir).replace(/\\$/, '');
  const esc = d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const q = '(&quot;|")?';
  const act = new RegExp(`(^|\\s)cd\\s+\\\\d\\s+${q}${esc}(\\\\)?${q}\\s+(&amp;&amp;|&&)\\s*run\\.cmd\\s*$`);
  // norm turned "</arguments>" into "<\arguments>"; an element's text holds no "<" (XML escapes it)
  return d.length > 3 && [...norm(xml).matchAll(/<arguments>([^<]*)<\\arguments>/g)].some((m) => act.test(m[1]));
}

/** Whether `p` is `dir` or inside it, compared as Windows paths (either slash, any case). */
function isInside(p: string, dir: string): boolean {
  const norm = (x: string) => x.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
  const a = norm(p);
  const b = norm(dir);
  return a === b || a.startsWith(`${b}/`);
}

/**
 * Whether the runner listening from `root` is <name>: its folder is named so, or its .runner's agentName is <name>. `.runner`
 * is read as a regular file of at most 64 KB (w8241): a job can write the runner's folder, so a FIFO there is never waited on
 * and a link is never followed; either answers false.
 */
export function runsAs(root: string, name: string): boolean {
  if (path.basename(root.replace(/[\\/]+$/, '')).toLowerCase() === name) return true;
  try {
    const r = readRegularFile(path.join(root, '.runner'), 64 * 1024); // a registration is a few hundred bytes
    if (!('text' in r)) return false;
    const j = JSON.parse(r.text.replace(/^\uFEFF/, '')) as { agentName?: unknown };
    return typeof j.agentName === 'string' && j.agentName.toLowerCase() === name;
  } catch {
    return false;
  }
}

/**
 * The folder of every runner listener in a process list, or a throw when one cannot be placed (w7705): a Runner.Listener
 * whose command line was not readable (an elevated one, another user's, a service's: parseWinProcs then gives only its
 * name) is a listener the census does not see, so whether <name> runs already is unknown, and the adopt is refused.
 */
export function adoptListenerRoots(procs: Proc[]): string[] {
  const listeners = runnerCensus(procs).listeners;
  const seen = new Set(listeners.map((l) => l.pid));
  const isListener = (p: Proc) => /^runner\.listener(\.exe)?$/i.test(p.name ?? '') || /(^|[\\/"])runner\.listener(\.exe)?"?$/i.test(p.cmd.trim());
  // a root the census read from a relative or \\?\ command line (a listener started by hand as bin\Runner.Listener.exe) cannot be placed either
  // (the census folds a UNC path's leading \\ into one /, so only a drive-rooted folder is placed; a runner on a share is refused)
  const placed = (root: string) => /^[a-z]:\//i.test(root);
  const blind = procs.filter((p) => isListener(p) && !seen.has(p.pid)).concat(listeners.filter((l) => !placed(l.root)).map((l) => ({ pid: l.pid }) as Proc));
  if (blind.length > 0) throw new Error(`a runner listener's command line could not be read (pid ${blind.map((p) => p.pid).join(', ')}), so where it runs from is unknown`);
  return listeners.map((l) => l.root);
}

/**
 * The installer's powershell, by the daemon's own child whose command line names the staged script (a daemon-only Medium
 * path), so a timeout ends its whole tree and not a process of the same name elsewhere (w7705).
 */
export function scriptPid(procs: Proc[], script: string, daemonPid: number): number | undefined {
  const s = script.replace(/\//g, '\\').toLowerCase();
  return procs.find((p) => p.ppid === daemonPid && /powershell(\.exe)?"?\s/i.test(p.cmd) && p.cmd.replace(/\//g, '\\').toLowerCase().includes(s))?.pid;
}

/** How long, after the tree was ended and the run aborted, the run has to answer before the daemon stops waiting for it. */
export const ABORT_GRACE_MS = 60_000;

/**
 * Runs the installer with a timeout that ends its whole process tree (w7705): execFile's own timeout kills powershell.exe
 * only, and rustup-init and its children would keep writing into the folder the undo removes. At the timeout the tree is
 * ended first (its pid from a fresh listing; on Windows winKillTree holds the process open while it checks the command line
 * and runs taskkill /T /F, so a reused pid is never ended), then the run is aborted, and the run has `graceMs` to answer: an abort
 * that comes after powershell exited does nothing, and execFile waits for every holder of its pipes (review of #1850), so
 * this never waits on it unbounded. `ended` is true only when taskkill answered 0 and the run then answered, the one case
 * in which nothing of the install is known to still run; a run that ends by itself before the kill is a plain answer.
 */
export async function runKillingTree(o: {
  start(signal: AbortSignal): Promise<{ code: number; out: string }>;
  findPid(): Promise<number | undefined>;
  killTree(pid: number): Promise<{ code: number; why?: string }>;
  timeoutMs: number;
  graceMs?: number;
}): Promise<{ code: number; out: string; timedOut?: string; ended?: boolean }> {
  const ac = new AbortController();
  let settled = false;
  const run = o.start(ac.signal).finally(() => {
    settled = true;
  });
  run.catch(() => undefined); // answered below or let go after the grace; never an unhandled rejection
  const timers: NodeJS.Timeout[] = [];
  const after = <T>(ms: number, v: T) => new Promise<T>((res) => timers.push(setTimeout(() => res(v), ms)));
  try {
    const first = await Promise.race([run, after(o.timeoutMs, 'timeout' as const)]);
    if (first !== 'timeout') return first;
    let how = 'its process tree could not be found';
    let killed = false;
    try {
      const pid = await o.findPid();
      if (settled) return await run; // it ended by itself meanwhile: its own answer, and no kill of a pid that may be reused
      if (pid) {
        const k = await o.killTree(pid);
        killed = k.code === 0;
        how = killed ? `its process tree (powershell pid ${pid}) was ended` : (k.why ?? `taskkill /T /F /PID ${pid} answered ${k.code}`);
      }
    } catch (e) {
      how = `its process tree could not be ended (${(e as Error).message.slice(0, 120)})`;
    }
    ac.abort();
    const grace = o.graceMs ?? ABORT_GRACE_MS;
    const r = await Promise.race([run, after(grace, 'silent' as const)]);
    if (r === 'silent') return { code: -1, out: '', timedOut: `${how}, and the run did not answer within ${grace / 1000} s of its abort`, ended: false };
    return { code: -1, out: r.out, timedOut: how, ended: killed };
  } finally {
    for (const t of timers) clearTimeout(t);
  }
}

/** One daemon log line: control characters (a line break, a lone CR, an escape) become spaces, so neither the caller's why nor a refusal quoting a file can forge another line (w7705). */
export function logSafe(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
}

/** The daemon's one adoption at a time. */
export class RunnerAdopt {
  private running?: string;
  private readonly d: RunnerAdoptDeps;
  constructor(d: RunnerAdoptDeps) {
    this.d = d;
  }

  /** Whether this machine has a profile, so the daemon offers the operation in its hello. */
  static offered(machine: string): boolean {
    // w8413: a machine that runs no CI runner offers no adoption, whatever its profile
    return Object.hasOwn(ADOPT_PROFILES, machine) && !noCiRunnersWhy(machine);
  }

  async adopt(name: string, why: string, githubToken?: string): Promise<AdoptResult> {
    if (this.running) return { ok: false, state: 'refused', text: `an adoption of ${this.running} is under way; ask again when it has answered` };
    this.running = name;
    try {
      const r = await this.adoptOnce(name, githubToken);
      this.d.log(logSafe(`runner adopt: ${name} (${why}): ${r.state}: ${r.text}`));
      return r;
    } catch (e) {
      const text = `failed: ${(e as Error).message}`;
      this.d.log(logSafe(`runner adopt: ${name} (${why}): ${text}`));
      return { ok: false, state: 'failed', text };
    } finally {
      this.running = undefined;
    }
  }

  private async adoptOnce(name: string, githubToken: string | undefined): Promise<AdoptResult> {
    const d = this.d;
    const f = d.f ?? realAdoptFs;
    const refuse = (text: string): AdoptResult => ({ ok: false, state: 'refused', text });
    if (!ADOPT_NAME.test(name)) return refuse(`${name} is not an ffu runner's name`);
    const noCi = (d.noCi ?? noCiRunnersWhy)(d.machine);
    if (noCi) return refuse(`${d.machine} runs no CI runner (${noCi}; machine/noCiRunners.ts): ${name} is not adopted`);
    const profile = Object.hasOwn(ADOPT_PROFILES, d.machine) ? ADOPT_PROFILES[d.machine] : undefined;
    if (!profile) return refuse(`${d.machine} has no runner profile in FF Factory (machine/runnerAdopt.ts ADOPT_PROFILES)`);
    if (!plainRoot(d.root))
      return refuse(`the worker root ${d.root} is not a plain path on a drive letter, so it is refused: a relative root names another folder for the scheduled task than for the daemon; \\ffw may name another drive's folder; a share or a \\\\?\\ device path is one the task's cd /d may not enter, and a runner there is one the listener check cannot place, which stops every later adopt; and a "." or ".." part or a doubled separator stays in the task's action, so this install's own task would read as another's. Set the root as a plain path on a drive letter (V:\\ffw) first`);
    const home = path.join(d.root, 'ffu-runners');
    const target = path.join(home, name);
    const sandboxes = path.join(d.root, 'sandboxes');
    let targetThere = true;
    try {
      f.lstat(target);
    } catch {
      targetThere = false;
    }
    if (targetThere) {
      // Installed already (adopted before, or by hand): nothing is read beyond this, written, deleted, stopped or started.
      const listens = await d.listening(target);
      return {
        ok: false,
        state: 'already',
        text: listens
          ? `${name} is installed in ${target} already and a runner listens there: refused, nothing was changed`
          : `${target} exists already and no runner listens there: refused, nothing was changed`,
      };
    }
    // A runner of that name listening from any folder (installed by hand somewhere else): a copy would be a second listener
    // with the same credentials (review of #1839). Refused, nothing changed; so is a census that cannot be read.
    let roots: string[];
    try {
      roots = await d.listenerRoots();
    } catch (e) {
      return refuse(`the running runners could not be listed (${(e as Error).message.slice(0, 200)}): refused, nothing was changed`);
    }
    const runs = roots.find((r) => runsAs(r, name));
    if (runs && isInside(runs, sandboxes)) return refuse(`a runner ${name} listens in ${runs}: end it first (it would take jobs beside the copy); nothing was changed`);
    if (runs) return { ok: false, state: 'already', text: `a runner ${name} listens from ${runs} already: refused, nothing was changed` };
    // A task of that name starts some runner already (installed by hand, from another folder): it is refused here, before
    // anything is written; the installer would stop on it too (FFU_RUNNER_NO_REPLACE_TASK), but only after its toolchain
    // download (review of #1839, w7772). Only a listing that came back
    // with tasks in it says there is none; anything else is refused, nothing changed.
    const listed = await d.task('list', name);
    const t = taskListed(listed.out, name);
    if (listed.code !== 0 || !t.listed) return refuse(`the scheduled tasks could not be listed (schtasks exit ${listed.code}), so whether a task ${name} exists is unknown: refused, nothing was changed`);
    if (t.there) return { ok: false, state: 'already', text: `a scheduled task ${name} exists already (it starts a runner from another folder): refused, nothing was changed` };
    const sources = findSources(sandboxes, name, f).filter((s) => plainChain(sandboxes, s, f));
    if (sources.length === 0) return refuse(`no registered ${name} in ${sandboxes}\\**\\ffu-runners\\${name} (a link or junction on the way is not followed)`);
    if (sources.length > 1) return refuse(`${sources.length} folders hold a ${name} (${sources.join(', ')}); one must be removed first`);
    const source = sources[0];
    if (await d.listening(source)) return refuse(`a runner listens in ${source}: end it first (it would take jobs beside the copy)`);
    const reg = readRegistrationFiles(source, name, f);
    if (!reg.files) return refuse(reg.why ?? 'its registration could not be read');

    // The helper that deletes the worker's copy and ends a timed-out installer is built before anything is fetched or
    // staged (w7768 item 1): a run that could not clean up after itself is not started.
    if (!(await d.helperReady())) return refuse('the runner adopt helper (machine/winRunnerAdopt.cs) could not be built (the daemon log says why): refused, nothing was installed');
    const fetched = await d.fetchScript(githubToken);
    if (fetched.text === undefined) return { ok: false, state: 'failed', text: `the installer could not be fetched: ${fetched.error ?? 'no text'}` };
    const sha = createHash('sha256').update(Buffer.from(fetched.text, 'utf8')).digest('hex');
    const pinned = d.expectSha ?? ADOPT_SCRIPT.sha256;
    if (sha !== pinned) return { ok: false, state: 'failed', text: `the installer at ${ADOPT_SCRIPT.commit.slice(0, 10)} has SHA-256 ${sha}, not the pinned ${pinned}; not run` };

    // <root>\ffu-runners, where the runner and its toolchain go, and the folder the installer is staged in are each a real
    // folder that a Low agent cannot write (w7725): else a worker could plant a file the Medium installer or runner runs.
    try {
      if (!fs.existsSync(home)) fs.mkdirSync(home);
      if (!plainChain(d.root, home, f)) throw new Error(`${home} is not a plain folder (a link or junction)`);
      await d.stageCheck(home);
    } catch (e) {
      return refuse(`${(e as Error).message.slice(0, 300)}: refused, nothing was installed`);
    }
    // A fresh stage for each run (w7725): the installer and grant-runner-task.ps1 beside it are never read from a folder a
    // run before, or anyone else, filled; it is removed after the run.
    let stage: string;
    try {
      const tmpDaemon = path.join(d.root, 'tmp-daemon');
      fs.mkdirSync(tmpDaemon, { recursive: true });
      stage = fs.mkdtempSync(path.join(tmpDaemon, 'runner-adopt-'));
    } catch (e) {
      return refuse(`no stage for the installer (${(e as Error).message.slice(0, 200)}): refused, nothing was installed`);
    }
    let keepStage = false;
    try {
      try {
        if (!plainChain(d.root, stage, f)) throw new Error(`${stage} is not a plain folder (a link or junction on the way)`);
        await d.stageCheck(stage);
      } catch (e) {
        return refuse(`${(e as Error).message.slice(0, 300)}: refused, nothing was installed`);
      }
      const r = await this.install({ name, profile, home, target, source, stage, script: fetched.text, files: reg.files });
      keepStage = r.keepStage === true;
      return r.result;
    } finally {
      if (!keepStage) {
        try {
          fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
        } catch (e) {
          this.d.log(logSafe(`runner adopt: ${name}: the stage ${stage} was left (${(e as Error).message.slice(0, 200)})`));
        }
      }
    }
  }

  /** The install proper, from the target's mkdir on; `keepStage` when the installer may still be running from its stage. */
  private async install(o: { name: string; profile: AdoptProfile; home: string; target: string; source: string; stage: string; script: string; files: Map<string, Buffer> }): Promise<{ result: AdoptResult; keepStage?: boolean }> {
    const d = this.d;
    const f = d.f ?? realAdoptFs;
    const { name, profile, home, target, source, stage } = o;
    const reg = { files: o.files };
    const script = path.join(stage, 'install-ffu-runner.ps1');
    fs.mkdirSync(path.join(stage, 'tmp'));
    fs.writeFileSync(script, o.script, { flag: 'wx' });
    fs.mkdirSync(target); // not recursive: a folder made since the look above is never written into
    let taskMade = false;
    let started = false;
    // The task goes first, so nothing starts the folder while it is removed; each step answers for itself, and what one
    // could not remove is named, since a second ask is refused while either is there (review of #1839).
    // task: 'stays' when a task of that name was there before the installer ran and is left as it is, so a new ask is
    // refused while it is there (review of #1890); 'unknown' when the tasks could not be listed, so whether one is there
    // is not known (w7876)
    const undo = async (text: string, task?: 'stays' | 'unknown'): Promise<AdoptResult> => {
      const left: string[] = [];
      let unsure = false; // a task in left that may be a person's
      // A task of this name that is not this install's (a person's, w7772) is kept and named apart from what the
      // clean-up left, so the answer never tells anyone to remove it (review of #1890).
      let kept = '';
      let deleted = false;
      if (taskMade) {
        // The installer makes the task late (after the toolchain), so a failed one often made none; and a task of this name
        // that is not this install's (made by hand meanwhile) is never deleted: only one whose action names the target.
        try {
          // a listing answers only with exit 0 and task rows in it (w7876)
          const l = await d.task('list', name);
          const t = taskListed(l.out, name);
          if (l.code !== 0 || !t.listed) {
            left.push(`perhaps a task ${name} (the tasks could not be listed, schtasks exit ${l.code})`);
            unsure = true;
          } else if (t.there) {
            const xml = await d.task('xml', name);
            if (xml.code !== 0) {
              left.push(`a task ${name} whose action could not be read (schtasks exit ${xml.code}), so it was not deleted`);
              unsure = true;
            }
            else if (!namesFolder(xml.out, target))
              kept = `; a task ${name} that does not name ${target} was kept (not this install's, so not deleted: leave it to whoever made it; a new ask is refused while it is there)`;
            else {
              const del = await d.task('delete', name);
              if (del.code === 0) deleted = true;
              else {
                // deleted only if a listing that answered (exit 0, with task rows) shows it gone (w7876)
                const l3 = await d.task('list', name);
                const t3 = taskListed(l3.out, name);
                const answered = l3.code === 0 && t3.listed;
                if (answered && !t3.there) deleted = true;
                else {
                  left.push(`its task ${name} (schtasks /delete exit ${del.code}${answered ? '' : ', and the tasks could not be listed again'})`);
                  unsure = true;
                }
              }
            }
          }
        } catch (e) {
          left.push(`perhaps a task ${name} (${(e as Error).message.slice(0, 200)})`);
          unsure = true;
        }
      }
      try {
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      } catch (e) {
        left.push(`${target} (${(e as Error).message.slice(0, 200)})`);
      }
      // a task that may be a person's: removed only if it is this install's, and a new ask is refused while it is there (w7876)
      const care = unsure ? ` (a task only if its action names ${target}, since it may be a person's; a new ask is refused while a task ${name} is there)` : '';
      const stays =
        task === 'stays'
          ? `; a new ask is refused while the task ${name} is there`
          : task === 'unknown'
            ? `; whether a task ${name} is there is not known, and a new ask is refused while one is`
            : '';
      if (left.length > 0) return { ok: false, state: 'failed', text: `${text}${kept}; the clean-up left ${left.join(' and ')}: remove it by hand before asking again${care}${stays}; the registration stays in ${source}` };
      const again = kept ? '' : task ? stays : ', so it can be asked again';
      return { ok: false, state: 'failed', text: `${text}${kept}; ${target} was removed${deleted ? ` and its task deleted` : ''}, and the registration stays in ${source}${again}` };
    };
    try {
      for (const [file, bytes] of reg.files) fs.writeFileSync(path.join(target, file), bytes, { flag: 'wx' });
      const tmp = path.join(stage, 'tmp');
      const env = {
        FF_WORKER_ROOT: d.root,
        FFU_RUNNER_SKIP_CONFIG: '1',
        FFU_RUNNER_NO_START: '1',
        FFU_RUNNER_LOGON_TASK: '1',
        // w7772 (ffu#1548): schtasks /create without /f; a task of that name made since the listing below is kept, and
        // the installer stops on it (non-zero exit), so the undo runs and deletes only a task whose action names the target
        FFU_RUNNER_NO_REPLACE_TASK: '1',
        FFU_RUNNER_TASK_PRIORITY: String(profile.priority),
        CARGO_HOME: path.join(home, 'cargo'),
        RUSTUP_HOME: path.join(home, 'rustup'),
        TEMP: tmp,
        TMP: tmp,
      };
      // Listed again just before the installer (w7705): a task made since the first look (a person installing by hand
      // meanwhile), or a listing that is no answer, stops it here, before the toolchain download. One made after this
      // listing is kept by the installer, which creates its task without /f and stops on one that is there (w7772).
      const again = await d.task('list', name);
      const t2 = taskListed(again.out, name);
      if (again.code !== 0 || !t2.listed) return { result: await undo(`the scheduled tasks could not be listed again before the installer (schtasks exit ${again.code})`, 'unknown') };
      if (t2.there) return { result: await undo(`a scheduled task ${name} appeared while the registration was copied; it was left as it is`, 'stays') };
      taskMade = true; // from here the installer may make the task; the undo deletes it only if its action names the target
      const ran = await d.runScript(script, profile.labels, name, env, SCRIPT_TIMEOUT_MS);
      const tail = installerTail(ran.out);
      if (ran.timedOut && !ran.ended)
        // something of the install may still run and write (New-Item, schtasks /create), so nothing is removed under it,
        // its stage included (its TEMP)
        return {
          keepStage: true,
          result: {
            ok: false,
            state: 'failed',
            text: `the installer timed out after ${SCRIPT_TIMEOUT_MS / 60_000} min (${ran.timedOut}): ${tail}; it may still be running, so ${target}, its stage ${stage} and any task ${name} were kept: end it and remove the folder and the stage by hand, and the task only if its action names ${target} (it may be a person's), before asking again; the registration stays in ${source}`,
          },
        };
      if (ran.timedOut) return { result: await undo(`the installer timed out after ${SCRIPT_TIMEOUT_MS / 60_000} min (${ran.timedOut}): ${tail}`) };
      if (ran.code !== 0 || !/^OK: /m.test(ran.out)) return { result: await undo(`the installer failed (exit ${ran.code}): ${tail}`) };
      let dotPath: string;
      try {
        dotPath = fs.readFileSync(path.join(target, '.path'), 'utf8');
      } catch {
        return { result: await undo('the installer left no .path') };
      }
      const envFile = path.join(target, '.env');
      const had = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : undefined;
      const py = profile.pythonFirst ? d.python() : { why: 'not asked for' };
      const text = adoptedEnv(had, dotPath, profile, py.dir);
      const outside = envOutsideRoot(text, d.root);
      if (outside) return { result: await undo(outside) };
      fs.writeFileSync(envFile, text);
      // w9597: ensure the newly registered task restarts on non-zero exit (RestartCount=999, RestartInterval=PT1M, MultipleInstances=IgnoreNew)
      if (d.configureTaskRestart) {
        try {
          await d.configureTaskRestart(name);
        } catch (e) {
          d.log(`runner adopt ${name}: could not set task RestartCount (${(e as Error).message}); continuing (w9597)`);
        }
      }
      // From the /run on the runner may be running, whatever it answers (a timeout, an error after the start; a listener
      // takes seconds to show and the process list is cached): nothing is removed or deleted any more (review of #1839).
      started = true;
      const run = await d.task('run', name);
      if (run.code !== 0) return { result: { ok: false, state: 'failed', text: `schtasks /run ${name} failed (${run.code}): ${run.out.trim().slice(0, 200)}; the runner may have started anyway, so ${target} and its task are kept, and the registration stays in ${source}` } };
      const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      const now = d.now ?? Date.now;
      const until = now() + LISTEN_WAIT_MS;
      let up = await d.listening(target);
      while (!up && now() < until) {
        await sleep(LISTEN_POLL_MS);
        up = await d.listening(target);
      }
      const pyText = profile.pythonFirst ? (py.dir ? `, ${py.dir} first on its PATH` : `, FF Factory's python left off its PATH (${py.why})`) : '';
      const did = `${name} installed in ${target} (task ${name} at priority ${profile.priority}, no time limit${pyText})`;
      if (!up) {
        return { result: { ok: false, state: 'failed', text: `${did} and its task started, but no listener ran there after ${LISTEN_WAIT_MS / 60_000} min; the registration in ${source} is kept (once the runner listens, the worker deletes its copy there), or read ${path.join(target, '_diag')}` } };
      }
      return { result: { ok: true, state: 'adopted', text: `${did}; it listens now${await this.dropSource(source, name, f)}` } };
    } catch (e) {
      const msg = (e as Error).message;
      if (started) return { result: { ok: false, state: 'failed', text: `${name}'s task started from ${target}, then: ${msg}; the folder and the task are kept, and the registration stays in ${source}` } };
      return { result: await undo(`failed: ${msg}`) };
    }
  }

  /** Deletes the registration files in the worker's folder once the copy runs (re-read and re-checked first); what it says. */
  private async dropSource(source: string, name: string, f: AdoptFs): Promise<string> {
    try {
      return await this.dropSourceOnce(source, name, f);
    } catch (e) {
      return `; the files in ${source} were left (${(e as Error).message.slice(0, 200)})`;
    }
  }

  private async dropSourceOnce(source: string, name: string, f: AdoptFs): Promise<string> {
    // The folder is re-checked as it is now: a junction put in its place since would turn the delete onto another folder.
    const sandboxes = path.join(this.d.root, 'sandboxes');
    let real = '';
    try {
      real = fs.realpathSync.native(source);
    } catch {
      /* gone */
    }
    const want = path.join(fs.realpathSync.native(sandboxes), path.relative(sandboxes, source));
    if (!real || !plainChain(sandboxes, source, f) || !sameRoot(real, want, 'win32')) {
      return `; the files in ${source} were left (its folder is not the plain one it was)`;
    }
    const reg = readRegistrationFiles(source, name, f);
    if (!reg.files) return `; the files in ${source} were left (${reg.why})`;
    let r: { gone: string[]; stopped?: string };
    try {
      r = await this.d.deleteFiles(source, want, [...reg.files.keys()]);
    } catch (e) {
      return `; deleting ${source}'s registration stopped at ${(e as Error).message}`;
    }
    if (r.stopped) return `; deleting ${source}'s registration stopped${r.gone.length ? ` after ${r.gone.join(', ')}` : ''}: ${r.stopped}`;
    return `; its registration files in ${source} were deleted (${r.gone.join(', ')})`;
  }
}

/**
 * PSModulePath for the installer run: Windows PowerShell's own modules folder (Expand-Archive, Get-FileHash, the
 * ScheduledTasks cmdlets), in place of the list PowerShell would build from the registry. PowerShell 5.1 may still add
 * its Program Files and user module folders itself; the daemon's own PSModulePath is never passed on.
 */
export const adoptModulePath = (sys: string) => path.win32.join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');

/**
 * machine/winRunnerAdopt.cs's exe, built by csHelperAsync into <appDir>\bin (undefined, after a log line, when it cannot
 * be): csc runs as a child the daemon awaits, so its up to 120 s never hold the daemon's event loop (w7768 item 1).
 * csc started through server/proc.ts's run, so from the spawn thread
 * (w6077: a start was measured at up to 35.5 s on BEAST) and awaited (review of #1874). csHelper.ts itself imports only
 * Node's own modules, for the elevated step's copy of it.
 */
export function runnerAdoptHelper(appDir: string, log: (line: string) => void): Promise<string | undefined> {
  return csHelperAsync(appDir, path.join(import.meta.dirname, 'winRunnerAdopt.cs'), 'ffrunneradopt', 'runner adopt: the helper', log, undefined, undefined, cscOffThread);
}

/**
 * csHelperAsync's runner over proc.ts's run: csc started off the event loop thread, its answer awaited. csc writes its
 * `error CS...` lines to stdout, and run() fills an empty stderr with Node's "Command failed: ..." message, so stdout
 * comes first and both are kept (review of #1874: `stderr || stdout` logged only the command line).
 */
export const cscOffThread: CscRun = async (csc, args, o) => {
  const r = await runAsync(csc, args, { cwd: o.cwd, timeoutMs: o.timeoutMs, ...(o.env ? { env: o.env } : {}) });
  return { status: r.code, out: [r.stdout, r.stderr].filter((s) => s.trim()).join('\n') };
};

/**
 * A helper build run once and shared; a build that answered no exe, or threw, is tried again on the next call, never
 * kept as a lasting failure (review of #1874).
 */
export function onceHelper(build: () => Promise<string | undefined>, log: (line: string) => void): () => Promise<string | undefined> {
  let built: Promise<string | undefined> | undefined;
  return () =>
    (built ??= build().then(
      (exe) => {
        if (!exe) built = undefined;
        return exe;
      },
      (e: unknown) => {
        built = undefined;
        log(logSafe(`runner adopt: the helper build threw: ${String((e as Error)?.message ?? e).slice(0, 400)}`));
        return undefined;
      },
    ));
}

/**
 * What winRunnerAdopt.cs's delete answered for `files`, in order: each "gone <file>" line, then a "stopped <file>: <why>" line if
 * there is one. An answer that is neither whole nor stopped (an exit code other than 0, a line out of order, files left
 * unnamed) stops at the first file it does not name as gone.
 */
export function parseDeleteAnswer(r: { code: number | null; stdout: string; stderr: string }, files: string[]): { gone: string[]; stopped?: string } {
  const gone: string[] = [];
  const lines = r.stdout.split(/\r?\n/).filter((l) => l.length > 0);
  for (const line of lines) {
    const next = files[gone.length];
    if (next !== undefined && line === `gone ${next}`) {
      gone.push(next);
      continue;
    }
    if (next !== undefined && line.startsWith(`stopped ${next}: `)) return { gone, stopped: `${next} ${line.slice(`stopped ${next}: `.length)}` };
    return { gone, stopped: `the delete helper answered ${JSON.stringify(line.slice(0, 200))}` };
  }
  if (r.code !== 0) return { gone, stopped: `the delete helper ended with ${r.code} (${(r.stderr || r.stdout).trim().slice(0, 200)})` };
  if (gone.length < files.length) return { gone, stopped: `the delete helper did not name ${files.slice(gone.length).join(', ')}` };
  return { gone };
}

/**
 * The Windows daemon's deleteFiles (w7725): machine/winRunnerAdopt.cs's delete (always that verb; `delete-old` is the
 * helper's test of its fallback), built by runnerAdoptHelper, opens each file once with DELETE and no reparse-point
 * following, checks on that handle that it is a plain file with one link whose final path is `want`'s, and deletes through
 * the same handle with POSIX semantics, or the old way and then a listing of the folder by handle (w7768 item 5). Nothing is
 * deleted when the helper cannot be built. `run` is the helper's runner (tests give a fake).
 */
export function winDeleteFiles(build: () => Promise<string | undefined> | string | undefined, run: typeof runAsync = runAsync) {
  return async (dir: string, want: string, files: string[]): Promise<{ gone: string[]; stopped?: string }> => {
    if (files.length === 0) return { gone: [] };
    const exe = await build();
    if (!exe) return { gone: [], stopped: 'the delete helper could not be built (the daemon log says why), so nothing was deleted' };
    return parseDeleteAnswer(await run(exe, ['delete', dir, want, ...files], { timeoutMs: 60_000 }), files);
  };
}

/** What winRunnerAdopt.cs's kill answered: taskkill's exit code once the pid was proved the installer's, else why not. */
export function parseKillAnswer(r: { code: number | null; stdout: string; stderr: string }): { code: number; why?: string } {
  const line = r.stdout.split(/\r?\n/).find((l) => l.length > 0) ?? '';
  const killed = /^killed (-?\d+)$/.exec(line);
  if (r.code === 0 && killed) return { code: Number(killed[1]) };
  if (r.code === 0 && line.startsWith('notours ')) return { code: -2, why: `nothing was ended: ${line.slice('notours '.length).slice(0, 200)}` };
  return { code: -3, why: `the kill helper answered ${r.code} ${JSON.stringify((line || r.stderr).slice(0, 200))}, so nothing is known ended` };
}

/**
 * The Windows daemon's killTree (review of #1850): winRunnerAdopt.cs's kill opens the process, so its pid cannot be given to
 * another program while it checks that its parent is `parentPid` (the daemon: no Low process can start a child of a Medium
 * one) and its command line names `script`, and runs taskkill /T /F; a pid reused between the listing and the kill is never
 * ended, whatever its command line says.
 */
export function winKillTree(build: () => Promise<string | undefined> | string | undefined, script: string, parentPid: number) {
  return async (pid: number): Promise<{ code: number; why?: string }> => {
    const exe = await build();
    if (!exe) return { code: -3, why: 'the kill helper could not be built (the daemon log says why), so nothing was ended' };
    return parseKillAnswer(await runAsync(exe, ['kill', String(pid), script, String(parentPid)], { timeoutMs: 90_000 }));
  };
}

export interface RealAdoptInput {
  machine: string;
  root: string;
  appDir: string;
  procs: () => Promise<Proc[]>;
  /** An uncached listing (pd.procs() is cached up to 5 s): the installer's pid is looked up just before taskkill /T /F. */
  freshProcs: () => Promise<Proc[]>;
  log: (line: string) => void;
}

/** The daemon's own hands for an adoption on Windows: gh, powershell.exe and schtasks.exe by their full paths, no shell. */
export function realRunnerAdoptDeps(o: RealAdoptInput): RunnerAdoptDeps {
  const sys = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
  const powershell = path.win32.join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const schtasks = path.win32.join(sys, 'System32', 'schtasks.exe');
  const icacls = path.win32.join(sys, 'System32', 'icacls.exe');
  // built once, by a child process the daemon awaits (w7768 item 1); a build that failed is tried again on the next call
  const helper = onceHelper(() => runnerAdoptHelper(o.appDir, o.log), o.log);
  // runnerStageCheck's icacls by its full path, as every program here (no PATH lookup)
  const exec: Exec = (c, a, x) => runAsync(c === 'icacls' ? icacls : c, a, { timeoutMs: x?.timeoutMs ?? 60_000 });
  const args = ['api', '-H', 'Accept: application/vnd.github.raw+json', `repos/${ADOPT_SCRIPT.repo}/contents/${ADOPT_SCRIPT.path}?ref=${ADOPT_SCRIPT.commit}`];
  const gh = (token?: string) =>
    runAsync(trustedGh(o.root, o.appDir), args, { cwd: o.appDir, timeoutMs: 60_000, env: { ...process.env, GH_PROMPT_DISABLED: '1', ...(token ? { GH_TOKEN: token } : {}) } });
  return {
    machine: o.machine,
    root: o.root,
    async fetchScript(githubToken) {
      // The machine's gh login, then a GitHub App token the portal gave this daemon, then the person's vault token it sent.
      let r = await gh();
      if (r.code !== 0) {
        const tokens = readGhAppTokens(ghAppPaths(o.appDir).file);
        const app = appTokenFor(tokens, ADOPT_SCRIPT.repo.toLowerCase(), [...new Set(tokens.map((t) => t.app))], Date.now())?.token;
        if (app) r = await gh(app);
      }
      if (r.code !== 0 && githubToken) r = await gh(githubToken);
      return r.code === 0 ? { text: r.stdout } : { error: `gh api ${ADOPT_SCRIPT.path}: ${(r.stderr || `exit ${r.code}`).replace(/\s+/g, ' ').trim().slice(0, 200)}` };
    },
    async runScript(script, labels, name, env, timeoutMs) {
      // Windows' own variables only (w7768 item 6), then adoptPath's PATH and the run's own values
      const base = adoptBaseEnv(process.env);
      const pathKeys = Object.keys(process.env).filter((k) => k.toUpperCase() === 'PATH');
      const cache = new Map<string, Promise<string | undefined>>();
      const p = await adoptPath({
        sys,
        programFiles: process.env.ProgramFiles || 'C:\\Program Files',
        daemonPath: pathKeys.map((k) => process.env[k] ?? '').join(';'),
        problem: (dir) => pathEntryProblem(dir, exec, undefined, cache),
      });
      for (const line of droppedPathLines(name, p.dropped)) o.log(line);
      return runKillingTree({
        timeoutMs,
        start: async (signal) => {
          const r = await runAsync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, labels, '-Name', name], {
            cwd: path.dirname(script),
            signal,
            // a backstop that always answers (execFile's timeout destroys the pipes), well after runKillingTree's own timeout
            timeoutMs: timeoutMs + 5 * 60_000,
            env: { ...base, PATH: p.value, PSModulePath: adoptModulePath(sys), ...env },
            probe: 'runner-adopt',
          });
          return { code: r.code, out: `${r.stdout}\n${r.stderr}` };
        },
        findPid: async () => scriptPid(await o.freshProcs(), script, process.pid),
        killTree: winKillTree(helper, script, process.pid),
      });
    },
    async task(verb, name) {
      const args = verb === 'list' ? ['/query', '/fo', 'csv', '/nh'] : verb === 'xml' ? ['/query', '/tn', name, '/xml'] : verb === 'run' ? ['/run', '/tn', name] : ['/delete', '/f', '/tn', name];
      const r = await runAsync(schtasks, args, { timeoutMs: 30_000 });
      return { code: r.code, out: schtasksText(`${r.stdout}${r.stderr}`) };
    },
    async configureTaskRestart(name) {
      const r = await runAsync(powershell, ['-NoProfile', '-NonInteractive', '-Command', winSetTaskRestartByNameScript(name)], { timeoutMs: 30_000 });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 200));
    },
    stageCheck: (dir) => runnerStageCheck(dir, exec),
    helperReady: async () => (await helper()) !== undefined,
    deleteFiles: winDeleteFiles(helper),
    async listening(dir) {
      return runnerCensus(await o.procs()).listeners.some((l) => sameRoot(l.root, dir, 'win32'));
    },
    async listenerRoots() {
      return adoptListenerRoots(await o.procs());
    },
    python() {
      const r = pinnedAgentPythonReady(o.root);
      return r.ok ? { dir: agentPythonDir(o.root), why: r.why } : { why: r.why };
    },
    log: o.log,
  };
}
