import { spawn } from 'node:child_process';
import { gitSpawn } from './safeGit.ts';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { run } from './proc.ts';
import * as win from './machineDeployWin.ts';
import { linuxControlScript } from './machineDeployLinux.ts';
import * as lockRemote from './updateLockRemote.ts';
import { platformNoun, type MachineGuardSettings, type MachinePlatform, type SandboxPoolSettings } from '../shared/types.ts';

/**
 * Install or update the daemon on a machine over ssh (docs/machines.md), with this host's own ssh setup:
 * find out what the machine runs (detectPlatform), probe it (user, home, node, claude, the FF clone), copy
 * this checkout's committed code, npm ci, write the config and what keeps the daemon running (a LaunchAgent
 * on a Mac, a Task Scheduler task on Windows: server/machineDeployWin.ts), (re)start it. The user does
 * nothing on the machine.
 */

export const LABEL = 'com.fffactory.daemon';

/** A LaunchAgent label, checked: it is spliced into shell lines and the plist's file name. Exported for tests. */
export function macLabel(label: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/.test(label)) throw new Error(`"${label}" is not a usable LaunchAgent label`);
  return label;
}
const SSH = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'];
/** Node that can run the TypeScript directly: 22.6+ with --experimental-strip-types, 23.6+ without. */
export const MIN_NODE = [22, 6];

export interface Probe {
  uid: string;
  home: string;
  node?: string;
  nodeVersion?: string;
  claude?: string;
  repos: string[];
  /** The user's own shell PATH (login + interactive zsh). */
  path: string;
  gh?: string;
}

export interface DeployResult {
  platform: MachinePlatform;
  home: string;
  repoPath: string;
  node: string;
  nodeVersion: string;
  claude?: string;
  version: string;
  /** Windows: the daemon starts only in a logged-on session; false means it starts at the user's next logon. */
  started?: boolean;
}

/** Run a bash script on `host` (fed on stdin, so no quoting through ssh). */
export function sshScript(host: string, script: string, opts: { timeoutMs?: number; stdin?: NodeJS.ReadableStream } = {}): Promise<win.RemoteResult> {
  return new Promise((resolve) => {
    const child = spawn('ssh', [...SSH, host, 'bash', '-s'], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, opts.timeoutMs ?? 120_000);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr || e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    });
    child.stdin.end(script);
  });
}

async function must(host: string, what: string, script: string, timeoutMs?: number) {
  const r = await sshScript(host, script, { timeoutMs });
  if (r.code !== 0) throw new Error(`${what} on ${host} failed: ${win.failureDetail(r)}`);
  return r.stdout;
}

/** "owner/name" of a GitHub-style repo URL (https or ssh, with or without .git). Exported for tests. */
export function repoSlug(url: string): string | undefined {
  return /[:/]([^/:\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1];
}

/**
 * The Mac (and Linux) probe script: `key=value` lines (scripts/worker runs it locally, probe() over ssh). Exported for them.
 * A node counts only if it runs TypeScript: Ubuntu's own nodejs package is built without it (ERR_NO_TYPESCRIPT, biscuit
 * 2026-10-07), whatever its version.
 */
export function macProbeScript(slug = ''): string {
  if (slug && !/^[\w.-]+\/[\w.-]+$/.test(slug)) throw new Error(`"${slug}" is not an owner/name repo slug`);
  return `
set -u
echo "uid=$(id -u)"
echo "home=$HOME"
# The PATH the user's own terminal has (login + interactive zsh on a Mac: ~/.zprofile and ~/.zshrc; the user's own
# shell where there is no zsh, as on Linux), so agents find what they installed wherever it lives (~/bin/gh, Homebrew,
# a hand-installed node).
ush=$(command -v zsh || echo "\${SHELL:-/bin/bash}")
upath=$("$ush" -ilc 'printf "__FFPATH__=%s\\n" "$PATH"' </dev/null 2>/dev/null | sed -n 's/^__FFPATH__=//p' | tail -1)
echo "path=$upath"
best=""; bestn=0; bestv=""
cands=""
IFS=:; for d in $upath; do cands="$cands $d/node"; done; unset IFS
tsdir=$(mktemp -d); printf 'const a: number = 1;\\n' >"$tsdir/t.ts"
for n in /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.local/node/bin/node "$HOME"/.nvm/versions/node/*/bin/node /usr/bin/node $cands; do
  [ -x "$n" ] || continue
  v=$("$n" -p 'process.versions.node' 2>/dev/null) || continue
  "$n" --experimental-strip-types --disable-warning=ExperimentalWarning "$tsdir/t.ts" >/dev/null 2>&1 || continue
  num=$(echo "$v" | awk -F. '{printf "%d%03d%03d", $1, $2, $3}')
  if [ "$num" -gt "$bestn" ]; then best="$n"; bestn="$num"; bestv="$v"; fi
done
rm -rf "$tsdir"
echo "node=$best"
echo "nodev=$bestv"
c=$(PATH="$HOME/.local/bin:$upath:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" command -v claude || true)
[ -n "$c" ] && echo "claude=$c"
for t in gh git-lfs; do echo "$t=$(PATH="$upath:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" command -v $t || true)"; done
${
    // No slug, no search (as on Windows): the worker installer's probe knows its clone, and a home folder full of sandboxes
    // kept this find going for over ten minutes on m3 (w1596).
    slug
      ? `find "$HOME" -maxdepth 4 -type d -name .git -not -path "*/Library/*" 2>/dev/null | while read -r d; do
  r=$(dirname "$d")
  u=$(git -C "$r" remote get-url origin 2>/dev/null || true)
  case "$u" in *[:/]${slug}|*[:/]${slug}.git) echo "repo=$r" ;; esac
done
`
      : ''
  }`;
}

/** What the Mac probe printed. Exported for scripts/worker. */
export function parseMacProbe(out: string): Probe {
  const kv = out.split('\n').map((l) => l.trim().split(/=(.*)/s));
  const get = (k: string) => kv.find(([key]) => key === k)?.[1] || undefined;
  return {
    uid: get('uid') ?? '',
    home: get('home') ?? '',
    node: get('node'),
    nodeVersion: get('nodev'),
    claude: get('claude'),
    path: get('path') ?? '',
    gh: get('gh'),
    repos: kv.filter(([k]) => k === 'repo').map(([, v]) => v),
  };
}

/** `slug` ("owner/name", from config repo.url) is how the game clone is recognised among the host's repos. */
export async function probe(host: string, slug = ''): Promise<Probe> {
  return parseMacProbe(await must(host, 'probe', macProbeScript(slug), 60_000));
}

/** Whether `v` ("22.15.0") runs our TypeScript, and whether it needs the strip-types flag. */
export function nodeSupport(v: string | undefined): { ok: boolean; flag: boolean } {
  const [a, b] = (v ?? '0').split('.').map(Number);
  const ok = a > MIN_NODE[0] || (a === MIN_NODE[0] && b >= MIN_NODE[1]);
  const native = a > 23 || (a === 23 && b >= 6);
  return { ok, flag: ok && !native };
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The LaunchAgent's PATH: node's own dir first, then the user's shell PATH (so agents find what the user
 * installed, e.g. ~/bin/gh), then Homebrew and the system dirs a LaunchAgent does not get by default.
 */
export function agentPath(home: string, node: string, userPath: string): string {
  const dirs = [
    node.replace(/\/node$/, ''),
    ...userPath.split(':'),
    `${home}/.local/bin`,
    `${home}/bin`,
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]
    .map((d) => d.trim().replace(/^~(?=\/|$)/, home))
    .filter((d) => d.startsWith('/'));
  return [...new Set(dirs)].join(':');
}

/** The daemon's folder on a Mac: the machine's app_dir, else ~/.ff-factory. */
export const macAppDir = (home: string, appDir?: string) => appDir || `${home}/.ff-factory`;

export function plist(home: string, node: string, flag: boolean, userPath = '', appDir?: string, label = LABEL): string {
  const dir = macAppDir(home, appDir);
  const app = `${dir}/app`;
  const args = [node, ...(flag ? ['--experimental-strip-types'] : []), '--disable-warning=ExperimentalWarning', `${app}/machine/daemon.ts`, `${dir}/daemon.json`];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(macLabel(label))}</string>
  <key>ProgramArguments</key>
  <array>${args.map((a) => `<string>${xml(a)}</string>`).join('')}</array>
  <key>WorkingDirectory</key><string>${xml(app)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(dir)}/logs/daemon.log</string>
  <key>StandardErrorPath</key><string>${xml(dir)}/logs/daemon.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${xml(home)}</string>
    <key>PATH</key><string>${xml(agentPath(home, node, userPath))}</string>
  </dict>
</dict>
</plist>
`;
}

/** The daemon's folder in a remote shell command: quoted, or ~/.ff-factory. Exported for tests. */
export const macDirArg = (appDir?: string) => (appDir ? sq(appDir) : '~/.ff-factory');

/** Stream `git archive` of this checkout's HEAD into app.new in the daemon's folder on the host. */
function upload(root: string, host: string, appDir?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const git = gitSpawn(['-C', root, 'archive', '--format=tar', 'HEAD', 'server', 'shared', 'machine', 'scripts/unity-windows.ps1', 'scripts/eval*.ts', 'scripts/*Eval*.ts', 'package.json', 'package-lock.json'], { windowsHide: true });
    const d = macDirArg(appDir);
    const ssh = spawn('ssh', [...SSH, host, `rm -rf ${d}/app.new && mkdir -p ${d}/app.new ${d}/logs && tar -xf - -C ${d}/app.new`], { windowsHide: true });
    let err = '';
    git.stderr.on('data', (d) => (err += d));
    ssh.stderr.on('data', (d) => (err += d));
    git.stdout.pipe(ssh.stdin);
    git.on('error', reject);
    ssh.on('error', reject);
    ssh.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`copying the code to ${host} failed (${code}): ${err.trim().slice(-400)}`))));
  });
}

export interface DeployOptions {
  host: string;
  id: string;
  portalUrl: string;
  token: string;
  /** The checkout whose committed code is deployed (this server's own). */
  root: string;
  repoPath?: string;
  /** "owner/name" of the game repo (config repo.url), to find its clone when repoPath is not given. */
  repoSlug?: string;
  /** The machine's own folders (add_machine; docs/machines.md): unset means the defaults. */
  dirs?: MachineDirs;
  /** The sandbox pool (sandbox_root and limits), written to daemon.json; null: no sandboxes. */
  sandboxes?: SandboxPoolSettings | null;
  /** The daemon's folder of the previous deploy, when it moves (Windows stops the daemon running from there). */
  previousAppDir?: string;
  step?: (what: string) => void;
  /** Called as soon as the OS is known, so a deploy that fails later does not go on showing a Mac. */
  onPlatform?: (platform: MachinePlatform) => void;
  /** The portal's own host (docs/beast-machine.md): the scripts run here, as this server's user, not over ssh. */
  local?: boolean;
  /** daemon.json extras: the MCP-for-Unity server agents get, the Max events file, the idle-editor stop. */
  extra?: DaemonExtras;
}

/** daemon.json settings a deploy may add (machine/daemon.ts DaemonConfig). */
export interface DaemonExtras {
  unityMcpServer?: { command: string; args: string[]; env?: Record<string, string> };
  maxEventsFile?: string | null;
  sandboxIdleStopMinutes?: number;
  cleanup?: { everyMinutes: number; softFreeGB: number };
  /** The host guard on the portal's own host (w466, machine/hostGuard.ts): its drive, its disks, the browser reaper. */
  hostGuard?: MachineGuardSettings;
}

/** A machine's folder options, as add_machine takes them and daemon.json keeps them. */
export interface MachineDirs {
  /** The worker root (w513): daemon.json keeps it, and the daemon derives its other folders from it. */
  root?: string;
  appDir?: string;
  unityEditorRoot?: string;
  unityPath?: string;
  tempDir?: string;
  /** The folder its sandboxes (worktrees of the main clone) go in (docs/machines.md, "Machine sandboxes"). */
  sandboxRoot?: string;
}

/** Throws when a folder option is for the other OS (a D:\ path on a Mac, a /Users path on Windows). Exported for tests. */
export function checkDirs(dirs: MachineDirs | undefined, platform: MachinePlatform, host: string) {
  for (const [k, v] of Object.entries(dirs ?? {})) {
    if (!v) continue;
    if (/^[a-zA-Z]:\\/.test(v) !== (platform === 'win32')) throw new Error(`${k} "${v}" is not a ${platform === 'win32' ? 'Windows' : platform === 'linux' ? 'Linux' : 'Mac'} path, and ${host} is a ${platformNoun(platform)}`);
  }
}

/**
 * What `uname -s` said over ssh, as a platform. A Windows PC answers only when Git's, MSYS's or Cygwin's Unix
 * tools are on its PATH (MINGW64_NT-10.0-26100, MSYS_NT-..., CYGWIN_NT-...: any *_NT-*); otherwise its shell
 * fails the command (undefined). Only an exact "Darwin" is a Mac.
 */
export function platformOfUname(out: string, code: number): MachinePlatform | 'other' | undefined {
  const s = out.trim().split('\n').pop()?.trim() ?? '';
  if (/^(MINGW|MSYS|CYGWIN)|_NT-\d/i.test(s)) return 'win32';
  if (code !== 0) return undefined;
  if (/^Darwin$/i.test(s)) return 'darwin';
  if (/^Linux$/i.test(s)) return 'linux';
  return s ? 'other' : undefined;
}

/**
 * Which OS `host` runs, over ssh: `uname -s` answers on a Mac (whatever its login shell); a Windows PC is
 * recognised by PowerShell answering (OpenSSH Server's default shell there is cmd.exe or PowerShell, and
 * both run the same encoded command, server/machineDeployWin.ts).
 */
export async function detectPlatform(host: string): Promise<MachinePlatform> {
  const r = await run('ssh', [...SSH, host, 'uname', '-s'], { timeoutMs: 30_000 });
  if (r.code === 255) throw new Error(`ssh ${host} failed: ${win.failureDetail(r)}`);
  const u = platformOfUname(r.stdout, r.code);
  if (u === 'darwin' || u === 'win32' || u === 'linux') return u;
  if (u === 'other') throw new Error(`${host} runs ${r.stdout.trim()}; machines are Macs, Windows PCs or Linux PCs`);
  const w = await win.psScript(host, "'platform=' + [Environment]::OSVersion.Platform", { timeoutMs: 60_000 });
  if (w.code === 0 && /platform=Win32NT/.test(w.stdout)) return 'win32';
  throw new Error(`could not tell what ${host} runs: uname -s failed (${win.failureDetail(r)}) and PowerShell did not answer (${win.failureDetail(w)})`);
}

export async function deploy(opts: DeployOptions): Promise<DeployResult> {
  (opts.step ?? (() => undefined))('checking the OS');
  if (opts.local) {
    // The portal's own host (docs/beast-machine.md): no ssh; only a Windows host is supported so far.
    if (process.platform !== 'win32') throw new Error('a local machine (the portal\'s own host) is only supported on a Windows host so far');
    opts.onPlatform?.('win32');
    return deployWindows(opts);
  }
  const platform = await detectPlatform(opts.host);
  opts.onPlatform?.(platform);
  // A Linux PC is installed on the PC itself, as a worker root (scripts/worker/install.sh): no deploy over ssh.
  if (platform === 'linux') throw new Error(`${opts.host} is a Linux PC: install its daemon there with scripts/worker/install.sh (docs/worker-install.md); the portal does not deploy Linux PCs over ssh`);
  return platform === 'win32' ? deployWindows(opts) : deployMac(opts);
}

async function deployMac(opts: DeployOptions): Promise<DeployResult> {
  const step = opts.step ?? (() => undefined);
  step('probing');
  const p = await probe(opts.host, opts.repoSlug);
  if (!p.home || !p.uid) throw new Error(`could not read the user and home directory on ${opts.host}`);
  const support = nodeSupport(p.nodeVersion);
  if (!p.node || !support.ok) throw new Error(`${opts.host} needs Node ${MIN_NODE.join('.')}+ (found ${p.nodeVersion ?? 'none'} at ${p.node ?? '-'})`);
  const repoPath = opts.repoPath ?? p.repos.sort((a, b) => a.length - b.length)[0];
  if (!repoPath) throw new Error(`no clone of ${opts.repoSlug || 'the game repo'} found under ${p.home} on ${opts.host}; pass its path`);
  checkDirs(opts.dirs, 'darwin', opts.host);
  const appDir = opts.dirs?.appDir;

  // w7143: the machine's update lock, held from before app.new is built until the swap is done (server/updateLockRemote.ts).
  step('taking the update lock');
  const dir = appDir ? sq(appDir) : '"$HOME/.ff-factory"';
  const token = randomUUID();
  const releaseFile = lockRemote.releaseFileFor(token);
  const renewFile = lockRemote.renewFileFor(token);
  const code = await lockRemote.packedLockCode(opts.root, step);
  const lock = !code
    ? lockRemote.NO_LOCK
    : await lockRemote.holdLock(
        {
          cmd: 'ssh',
          args: [...SSH, opts.host, 'bash', '-s'],
          stdin: lockRemote.macHoldScript({ dir, node: p.node, flag: support.flag, what: lockWhat(opts), code, releaseFile, renewFile }),
          keepOpen: true,
          release: () => must(opts.host, 'letting go of the update lock', lockRemote.macReleaseScript(dir, releaseFile), 60_000),
          renew: () => must(opts.host, 'renewing the update lock', lockRemote.macRenewScript(dir, renewFile), 60_000),
        },
        step,
      );
  lockRemote.stopIfRefused(lock);
  try {
    return await macSteps(opts, { ...p, node: p.node }, support, repoPath, appDir, step);
  } finally {
    await lock.release();
  }
}

/** What a deploy's lock says it is, for the holder line another updater prints while it waits. */
const lockWhat = (opts: DeployOptions) => `the portal's deploy of ${opts.id} over ssh (server/machineDeploy.ts)`;

async function macSteps(opts: DeployOptions, p: Probe & { node: string }, support: { flag: boolean }, repoPath: string, appDir: string | undefined, step: (what: string) => void): Promise<DeployResult> {
  step('copying code');
  await upload(opts.root, opts.host, appDir);
  const version = (await run('git', ['-C', opts.root, 'rev-parse', '--short', 'HEAD'])).stdout.trim() || 'unknown';

  step('npm ci');
  const nodeDir = p.node.replace(/\/node$/, '');
  await must(
    opts.host,
    'npm ci',
    `set -e
cd ${appDir ? sq(appDir) : '"$HOME/.ff-factory"'}/app.new
echo ${sq(version)} > machine/VERSION
export PATH=${sq(nodeDir)}:"$PATH"
npm ci --omit=dev --no-audit --no-fund --loglevel=error
`,
    10 * 60_000,
  );

  step('installing');
  const config = daemonConfig({ portalUrl: opts.portalUrl, id: opts.id, token: opts.token, repoPath, claude: p.claude, sandboxes: opts.sandboxes, ...opts.dirs });
  await must(
    opts.host,
    'install',
    `set -e
umask 077
F=${appDir ? sq(appDir) : '"$HOME/.ff-factory"'}
rm -rf "$F/app.old"
[ -d "$F/app" ] && mv "$F/app" "$F/app.old"
mv "$F/app.new" "$F/app"
mkdir -p "$F/agents" "$F/logs" "$HOME/Library/LaunchAgents"
cat > "$F/daemon.json" <<'FFCONFIG'
${config}
FFCONFIG
umask 022
cat > "$HOME/Library/LaunchAgents/${LABEL}.plist" <<'FFPLIST'
${plist(p.home, p.node, support.flag, p.path, appDir)}FFPLIST
${macReloadLines(`gui/${p.uid}`)}`,
    60_000,
  );
  return { platform: 'darwin', home: p.home, repoPath, node: p.node, nodeVersion: p.nodeVersion ?? '', claude: p.claude, version };
}

// ---------------------------------------------------------------- Windows (server/machineDeployWin.ts)

export interface WinProbe {
  home: string;
  sid: string;
  user: string;
  os?: string;
  loggedOn: boolean;
  tar: boolean;
  node?: string;
  nodeVersion?: string;
  claude?: string;
  /** Claude Code found only as an npm shim (claude.cmd), which the Agent SDK cannot start: it uses its own. */
  claudeShim?: string;
  git?: string;
  gh?: string;
  repos: string[];
}

/** The Windows probe's `key=value` lines (`key~b64=<base64>` for a value beyond ASCII). Exported for tests. */
export function parseWinProbe(out: string): WinProbe {
  const kv = out.split('\n').map((l) => {
    const [k, v = ''] = l.trim().split(/=(.*)/s);
    return k.endsWith('~b64') ? [k.slice(0, -4), Buffer.from(v, 'base64').toString('utf8')] : [k, v];
  });
  const get = (k: string) => kv.find(([key]) => key === k)?.[1]?.trim() || undefined;
  return {
    home: get('home') ?? '',
    sid: get('sid') ?? '',
    user: get('user') ?? '',
    os: get('os'),
    loggedOn: get('loggedOn') === 'True',
    tar: get('tar') === 'True',
    node: get('node'),
    nodeVersion: get('nodev'),
    claude: get('claude'),
    claudeShim: get('claudeShim'),
    git: get('git'),
    gh: get('gh'),
    repos: kv.filter(([k]) => k === 'repo').map(([, v]) => v.trim()),
  };
}

async function mustPs(host: win.Target, what: string, script: string, opts: { timeoutMs?: number; data?: string } = {}) {
  const r = await win.psScript(host, script, opts);
  if (r.code !== 0) throw new Error(`${what} on ${win.targetName(host)} failed: ${win.failureDetail(r)}`);
  return r.stdout;
}

/** The daemon's config file (both platforms); a folder option left unset is left out. Exported for tests. */
export function daemonConfig(o: { portalUrl: string; id: string; token: string; repoPath: string; claude?: string; sandboxes?: SandboxPoolSettings | null; extra?: DaemonExtras } & MachineDirs): string {
  return JSON.stringify(
    {
      portalUrl: o.portalUrl,
      id: o.id,
      token: o.token,
      repoPath: o.repoPath,
      claude: o.claude,
      root: o.root,
      appDir: o.appDir,
      unityEditorRoot: o.unityEditorRoot,
      unityPath: o.unityPath,
      tempDir: o.tempDir,
      sandboxes: o.sandboxes ?? undefined,
      ...o.extra,
    },
    null,
    2,
  );
}

/** A git archive of this checkout's committed code as a base64 .tar.gz (the Windows upload's payload). */
export function bundle(root: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const git = gitSpawn(['-C', root, 'archive', '--format=tar.gz', 'HEAD', 'server', 'shared', 'machine', 'scripts/unity-windows.ps1', 'scripts/eval*.ts', 'scripts/*Eval*.ts', 'package.json', 'package-lock.json'], { windowsHide: true });
    const chunks: Buffer[] = [];
    let err = '';
    git.stdout.on('data', (d: Buffer) => chunks.push(d));
    git.stderr.on('data', (d) => (err += d));
    git.on('error', reject);
    git.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks).toString('base64')) : reject(new Error(`git archive failed (${code}): ${err.trim().slice(-400)}`))));
  });
}

/**
 * Copy the code bundle to a Windows `host` by scp, into the user's home (scp's starting folder); returns its
 * name there. Not on the script's stdin: on some PCs stdin through sshd and cmd.exe stalls after ~200 KB.
 */
async function scpBundle(root: string, host: string): Promise<string> {
  const name = `.ff-factory-upload-${Date.now()}.tgz`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-upload-'));
  try {
    fs.writeFileSync(path.join(dir, name), Buffer.from(await bundle(root), 'base64'));
    // A bare local name (cwd: dir), so a Windows drive letter is never read as a host.
    const r = await run('scp', [...SSH, '-q', name, `${host}:${name}`], { cwd: dir, timeoutMs: 10 * 60_000 });
    if (r.code !== 0) throw new Error(`copying the code to ${host} (scp) failed: ${win.failureDetail(r)}`);
    return name;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The game clone: the given path, else the shortest one found (the clone, not a copy nested in it). */
export function pickRepo(given: string | undefined, found: string[]): string | undefined {
  return given || [...found].sort((a, b) => a.length - b.length)[0];
}

/** Write the code bundle into this user's home for a local deploy (the upload script unpacks and deletes it); returns its path. */
async function localBundle(root: string): Promise<string> {
  const file = path.join(os.homedir(), `.ff-factory-upload-${Date.now()}.tgz`);
  fs.writeFileSync(file, Buffer.from(await bundle(root), 'base64'));
  return file;
}

/**
 * The repo the Windows probe searches the home folder and every drive for: none when the clone is known (given, or the
 * portal's own host's base clone), so a deploy there does not walk every drive and run git in each repo it finds (w424).
 * Exported for tests.
 */
export const probeSlug = (o: Pick<DeployOptions, 'repoPath' | 'repoSlug'>): string => (o.repoPath ? '' : (o.repoSlug ?? ''));

async function deployWindows(opts: DeployOptions): Promise<DeployResult> {
  const step = opts.step ?? (() => undefined);
  const host: win.Target = opts.local ? win.LOCAL : opts.host;
  step('probing');
  const p = parseWinProbe(await mustPs(host, 'probe', win.probeScript(probeSlug(opts)), { timeoutMs: 3 * 60_000 }));
  if (!p.home || !p.sid) throw new Error(`could not read the user and home folder on ${opts.host}`);
  const support = nodeSupport(p.nodeVersion);
  if (!p.node || !support.ok) throw new Error(`${opts.host} needs Node ${MIN_NODE.join('.')}+ (found ${p.nodeVersion ?? 'none'} at ${p.node ?? '-'})`);
  if (!p.git) throw new Error(`${opts.host} has no git (install Git for Windows: Claude Code also needs its bash)`);
  if (!p.tar) throw new Error(`${opts.host} has no tar.exe in System32 (Windows 10 1803 or newer has it)`);
  const repoPath = pickRepo(opts.repoPath, p.repos);
  if (!repoPath) throw new Error(`no clone of ${opts.repoSlug || 'the game repo'} found under ${p.home} or near the top of a drive on ${opts.host}; pass its path`);
  checkDirs(opts.dirs, 'win32', opts.host);
  const appDir = opts.dirs?.appDir;

  // w7143: the machine's update lock, held from before app.new is built until the swap is done (server/updateLockRemote.ts).
  step('taking the update lock');
  const [cmd, args] = win.scriptCommand(host);
  const token = randomUUID();
  const releaseFile = lockRemote.releaseFileFor(token);
  const renewFile = lockRemote.renewFileFor(token);
  const code = await lockRemote.packedLockCode(opts.root, step);
  const lock = !code
    ? lockRemote.NO_LOCK
    : await lockRemote.holdLock(
        {
          cmd,
          args,
          stdin: win.stdinOf(lockRemote.winHoldScript({ appDir, node: p.node, flag: support.flag, what: lockWhat(opts), releaseFile, renewFile }), code),
          keepOpen: false,
          release: () => mustPs(host, 'letting go of the update lock', lockRemote.winReleaseScript(appDir, releaseFile), { timeoutMs: 60_000 }),
          renew: () => mustPs(host, 'renewing the update lock', lockRemote.winRenewScript(appDir, renewFile), { timeoutMs: 60_000 }),
        },
        step,
      );
  lockRemote.stopIfRefused(lock);
  try {
    return await winSteps(opts, host, { ...p, node: p.node }, support, repoPath, appDir, step);
  } finally {
    await lock.release();
  }
}

async function winSteps(opts: DeployOptions, host: win.Target, p: WinProbe & { node: string }, support: { flag: boolean }, repoPath: string, appDir: string | undefined, step: (what: string) => void): Promise<DeployResult> {
  step('copying code');
  const name = opts.local ? await localBundle(opts.root) : await scpBundle(opts.root, opts.host);
  await mustPs(host, 'copying the code', win.uploadScript(appDir, name), { timeoutMs: 10 * 60_000 });
  const version = (await run('git', ['-C', opts.root, 'rev-parse', '--short', 'HEAD'])).stdout.trim() || 'unknown';

  step('npm ci');
  await mustPs(host, 'npm ci', win.npmScript(p.node, version, appDir), { timeoutMs: 10 * 60_000 });

  step('installing');
  const config = daemonConfig({ portalUrl: opts.portalUrl, id: opts.id, token: opts.token, repoPath, claude: p.claude, sandboxes: opts.sandboxes, extra: opts.extra, ...opts.dirs });
  const out = await mustPs(host, 'install', win.installScript({ sid: p.sid, home: p.home, config, node: p.node, flag: support.flag, appDir, previousAppDir: opts.previousAppDir }), { timeoutMs: 3 * 60_000 });
  return { platform: 'win32', home: p.home, repoPath, node: p.node, nodeVersion: p.nodeVersion ?? '', claude: p.claude, version, started: /started=True/.test(out) };
}

// ---------------------------------------------------------------- start, stop, restart, remove

export type DaemonAction = 'start' | 'stop' | 'restart';

/**
 * Replace the loaded LaunchAgent with the plist on disk. `bootout` returns before the old daemon has exited (it
 * stops its agents first), and a `bootstrap` into a service still loaded fails with "Bootstrap failed: 5:
 * Input/output error" and leaves no daemon at all (m3, 2026-09-29, after `sleep 1`). So: wait up to 30 s for the
 * old one to be gone, then bootstrap, retrying a few times. `domain` is `gui/<uid>`. Exported for tests.
 */
export function macReloadLines(domain: string, label = LABEL): string {
  const target = `${domain}/${macLabel(label)}`;
  const plistPath = `"$HOME/Library/LaunchAgents/${label}.plist"`;
  return `launchctl bootout ${target} 2>/dev/null || true
i=0
while launchctl print ${target} >/dev/null 2>&1 && [ $i -lt 30 ]; do sleep 1; i=$((i+1)); done
n=0
until launchctl bootstrap ${domain} ${plistPath}; do
  n=$((n+1))
  if [ $n -ge 5 ]; then echo "launchctl bootstrap failed $n times" >&2; exit 1; fi
  sleep 3
  launchctl bootout ${target} 2>/dev/null || true
done
`;
}

/** The Mac's launchctl lines for each action on the LaunchAgent. Exported for tests. */
export function macControlScript(action: DaemonAction | 'uninstall', label = LABEL, appDir?: string): string {
  const plistPath = `"$HOME/Library/LaunchAgents/${macLabel(label)}.plist"`;
  const target = `gui/$(id -u)/${label}`;
  // A stop or uninstall ends this daemon's agent hosts too (w605); a restart leaves them for the next daemon.
  const host = appDir ? `'${appDir.replace(/\/+$/, '').replace(/'/g, `'\\''`)}/app/machine/agentHost.ts'` : '"$HOME/.ff-factory/app/machine/agentHost.ts"';
  const hosts = `pkill -f ${host} 2>/dev/null || true\n`;
  switch (action) {
    case 'start':
      return `set -e\nlaunchctl print ${target} >/dev/null 2>&1 || launchctl bootstrap gui/$(id -u) ${plistPath}\n`;
    case 'stop':
      return `launchctl bootout ${target} 2>/dev/null || true\n${hosts}`;
    case 'restart':
      return `set -e\nif launchctl print ${target} >/dev/null 2>&1; then launchctl kickstart -k ${target}; else launchctl bootstrap gui/$(id -u) ${plistPath}; fi\n`;
    case 'uninstall':
      return `launchctl bootout ${target} 2>/dev/null || true\n${hosts}rm -f ${plistPath}\n`;
  }
}

/** w6784: what a start said when its task was already running (Task Scheduler runs one instance, so it changed nothing). */
export const TASK_ALREADY_RUNNING = 'was already running, so this start changed nothing';
/** w6784: a start whose live supervisor already has a daemon (it changes nothing; a restart asks that supervisor). */
export const SUPERVISOR_HAS_DAEMON = 'is live, so this start changed nothing (a restart asks it for a fresh daemon); its daemon is';

/** The Windows control script's answer (win.controlScript), in a few words. */
export function winControlAnswer(out: string): string {
  const stopped = /stopped=(\d+)/.exec(out)?.[1];
  const started = /started=(True|False)/.exec(out)?.[1];
  const running = /^state=Running\s*$/m.test(out);
  const d = /daemonPid=(\d+) alive=(True|False)/.exec(out);
  const daemon = d ? `; its supervisor's last daemon is pid ${d[1]}, ${d[2] === 'True' ? 'still running' : 'gone'}` : '';
  // w6784: the live supervisor's answer, ahead of the task's.
  const sup = /supervisor=(\d+) daemonPid=(\d+|none)/.exec(out);
  const fresh = /restartedBy=supervisor daemonPid=(\d+)/.exec(out)?.[1];
  const stuck = /^stuck=([\d,]+)\s*$/m.exec(out)?.[1];
  if (sup && fresh) return `its supervisor (pid ${sup[1]}) started a fresh daemon, pid ${fresh}${sup[2] !== 'none' ? `, in place of pid ${sup[2]}` : ''}, without the Task Scheduler`;
  if (sup && !/supervisorAnswered=False/.test(out) && started === undefined) return `its supervisor (pid ${sup[1]}) ${SUPERVISOR_HAS_DAEMON} pid ${sup[2]}`;
  return [
    sup ? `its supervisor (pid ${sup[1]}) did not start a fresh daemon within 60 s, so this went through the ${win.TASK_NAME} task` : '',
    stuck ? `pid(s) ${stuck.replace(/,/g, ', ')} took Stop-Process and are still there, stuck mid-exit (they run no code); left behind` : '',
    stopped !== undefined ? `stopped the ${win.TASK_NAME} task (${stopped} process(es) ended; Unity editors left running)` : '',
    started === 'True' ? (running ? `the ${win.TASK_NAME} task ${TASK_ALREADY_RUNNING}${daemon}` : `started the ${win.TASK_NAME} task`) : started === 'False' ? 'nobody is logged on there, so the daemon starts at the next logon' : '',
  ]
    .filter(Boolean)
    .join('; ');
}

/**
 * Start, stop or restart the daemon on a machine. A stopped Mac daemon loads again at the next login, a
 * Windows one starts again at the next logon. Returns what happened, in a few words.
 */
export async function controlDaemon(host: string, platform: MachinePlatform | undefined, action: DaemonAction, appDir?: string, local = false): Promise<string> {
  const pf = local ? 'win32' : (platform ?? (await detectPlatform(host)));
  if (pf === 'win32') {
    const out = await mustPs(local ? win.LOCAL : host, `daemon ${action}`, win.controlScript(action, appDir), { timeoutMs: 2 * 60_000 });
    return winControlAnswer(out);
  }
  if (pf === 'linux') {
    await must(host, `daemon ${action}`, linuxControlScript(action, LABEL, appDir), 60_000);
    return action === 'stop' ? 'stopped the systemd user service (it starts again with the next desktop session)' : action === 'start' ? 'started the systemd user service' : 'restarted the systemd user service';
  }
  await must(host, `daemon ${action}`, macControlScript(action, LABEL, appDir), 60_000);
  return action === 'stop' ? 'unloaded the LaunchAgent (it loads again at the next login)' : action === 'start' ? 'loaded the LaunchAgent' : 'restarted the LaunchAgent';
}

/**
 * w6806: the machine's own time and the tail of its daemon's log, read over ssh (read only): the offline backstop asks it
 * whether a daemon it does not see is still starting (server/daemonStartLog.ts). Throws when ssh fails or no time comes back.
 */
export async function daemonLogTail(host: string, platform: MachinePlatform | undefined, appDir?: string): Promise<{ now: number; text: string }> {
  const pf = platform ?? (await detectPlatform(host));
  const out =
    pf === 'win32'
      ? await mustPs(host, 'reading the daemon log', win.daemonLogTailScript(appDir), { timeoutMs: 60_000 })
      : await must(host, 'reading the daemon log', `echo "now=$(date -u +%Y-%m-%dT%H:%M:%SZ)"\ntail -n 400 ${appDir ? `'${appDir.replace(/\/+$/, '').replace(/'/g, `'\\''`)}'` : '"$HOME/.ff-factory"'}/logs/daemon.log 2>/dev/null || true\n`, 60_000);
  const at = /^now=(\S+)\s*$/m.exec(out);
  const now = at ? Date.parse(at[1]) : NaN;
  if (!Number.isFinite(now)) throw new Error(`reading the daemon log on ${host}: no time came back`);
  return { now, text: out.slice(at!.index + at![0].length) };
}

/** Stop and unload the daemon (its files stay in its folder). */
export async function undeploy(host: string, platform?: MachinePlatform, appDir?: string, local = false) {
  const pf = local ? 'win32' : (platform ?? (await detectPlatform(host)));
  if (pf === 'win32') await mustPs(local ? win.LOCAL : host, 'uninstall', win.uninstallScript(appDir), { timeoutMs: 2 * 60_000 });
  else if (pf === 'linux') await must(host, 'uninstall', linuxControlScript('uninstall', LABEL, appDir), 60_000);
  else await must(host, 'uninstall', macControlScript('uninstall', LABEL, appDir), 60_000);
}
