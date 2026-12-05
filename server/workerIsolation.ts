// w7343 (lothsahn, r411's (b) verdicts, follow-up of w6599): a sandbox worker stops reading the person's own profile (their
// logins, configs and temp folder) and uses folders of its own inside the worker root. daemon.json `workerIsolation`, a list of
// parts, each its own switch, so a part that breaks something is turned off alone (`ops_worker machine_update
// worker_isolation`, the installer's --worker-isolation / -WorkerIsolation); unset or "off": nothing changes.
//
// - configs: a per-worker gitconfig the agent host writes at each start (the commit identity, safe.directory, the LFS
//   filters) as GIT_CONFIG_GLOBAL, so git and git-lfs never read ~/.gitconfig or ~/.config/git; GIT_CEILING_DIRECTORIES at
//   the worker root; GH_CONFIG_DIR an empty folder of the worker's own once a vault token or the GitHub App answers gh (the
//   machine's gh login folder stays the route of a run with neither, w5430); NPM_CONFIG_USERCONFIG an empty .npmrc of its own;
//   FF_SYSTEM_TMPDIR its own temp folder (the person's Temp was walked by the cleanup and reaper code a worker's tests run,
//   r411: 1,812 reads); VSCMD_SKIP_SENDTELEMETRY=1 on Windows (vctip, MSVC's telemetry, which reads the profile's
//   certificate store).
// - home: HOME (and USERPROFILE, HOMEDRIVE, HOMEPATH on Windows) its own folder, <root>/home/workers/<sandbox>, so curl, git
//   and git-lfs stop looking up .netrc/_netrc, Claude Code's reads of the home folder's .claude go there, and PowerShell's profile and
//   Documents modules are the empty ones there (the effect of -NoProfile for every PowerShell a worker starts). It writes the
//   gitconfig too (a new HOME has no ~/.gitconfig with the LFS filters). Tool folders that default under HOME and exist in
//   the person's home (rustup's, pyenv's, nvm's, uv's pythons) stay where they are, named outright, so a toolchain still runs.
//   ssh is not moved (it reads the account's home, not HOME: measured on LothDesktop), nor are Unity's per-user caches.
// - path: the PATH entries under the person's home move to its end, once each, so a command found in the worker root or
//   the system's folders never probes them first; nothing is dropped (python3, ffmpeg, Unity's bin and ffdiscord live there
//   on LothDesktop).
//
// Only for a sandbox agent (a launch with spec.sandbox), never a Medium launch, and only with a worker root.

import fs from 'node:fs';
import path from 'node:path';
import { TOOLS_MEDIUM_CHILD } from './claudeHome.ts';
import { isLink, removeLink, writeFresh } from './fsLink.ts';

/** The agent hosts read the daemon's setting here (the daemon puts it on its own environment at start; hosts inherit it). */
export const ISOLATION_VAR = 'FF_WORKER_ISOLATION';
export const ISOLATION_PARTS = ['configs', 'home', 'path'] as const;
export type IsolationPart = (typeof ISOLATION_PARTS)[number];
/** The child of <root>/home that holds every worker's own home. */
export const WORKER_HOMES_CHILD = 'workers';

/**
 * Every value the switch takes, in its written form: one word each, so the installers, machine_update's enum and the ssh
 * route (unquoted) carry it as they carry every other switch (w7007's test). `home` carries configs, so "configs+home" is
 * written "home".
 */
export const ISOLATION_VALUES = ['off', 'configs', 'home', 'path', 'configs+path', 'home+path'] as const;
export type IsolationValue = (typeof ISOLATION_VALUES)[number];

/**
 * daemon.json `workerIsolation` in its one written form (one of ISOLATION_VALUES): its parts joined by "+" in a fixed order,
 * configs left out when home is there. A "," or a space between parts is read too. Undefined for anything else (a typo is
 * refused by the installer and machine_update, and read as off).
 */
export function isolationSetting(v: unknown): IsolationValue | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') return undefined;
  const words = v.split(/[\s,+]+/).map((w) => w.trim().toLowerCase()).filter(Boolean);
  if (words.length === 0) return undefined;
  if (words.length === 1 && words[0] === 'off') return 'off';
  if (words.some((w) => !(ISOLATION_PARTS as readonly string[]).includes(w))) return undefined;
  return ISOLATION_PARTS.filter((p) => words.includes(p) && !(p === 'configs' && words.includes('home'))).join('+') as IsolationValue;
}

/** The parts a setting turns on: none for off, unset or a value that is not a setting. */
export function isolationParts(v: unknown): Set<IsolationPart> {
  const s = isolationSetting(v);
  return new Set(s && s !== 'off' ? (s.split('+') as IsolationPart[]) : []);
}

/** A sandbox id that can name a folder of its own (no separator, no dot-dot, no device name). */
const SANDBOX_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** <root>/home/workers/<sandbox>, or undefined for an id that cannot name a folder. */
export function workerHomeDir(root: string, sandbox: string): string | undefined {
  if (!SANDBOX_ID.test(sandbox) || DEVICE.test(sandbox)) return undefined;
  return path.join(root, 'home', WORKER_HOMES_CHILD, sandbox);
}

export interface WorkerHome {
  dir: string;
  gitconfig: string;
  npmrc: string;
  ghDir: string;
}

const realKey = (p: string) => {
  const r = fs.realpathSync.native(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
};

/**
 * Makes `dir` under `base` one level at a time and checks it is the folder it names. Each part is looked at with lstat
 * first: a link (a worker can write its home, and plant a junction there) or a file stops it before anything is made, so
 * the host, which runs outside every fence, never makes a folder through a link (w7350's review). `base` must exist.
 */
function ownFolder(base: string, dir: string): void {
  const rel = path.relative(base, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${dir} is not under ${base}`);
  let at = base;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(at);
    } catch {
      st = undefined;
    }
    if (st === undefined) {
      // not recursive: a name made meanwhile (a link included) fails with EEXIST, never followed
      fs.mkdirSync(at);
      continue;
    }
    if (isLink(at) || st.isSymbolicLink()) throw new Error(`${at} is a link: left as it is`);
    if (!st.isDirectory()) throw new Error(`${at} is not a folder: left as it is`);
  }
  const want = path.join(realKey(base), rel);
  if (realKey(dir) !== (process.platform === 'win32' ? want.toLowerCase() : want)) throw new Error(`${dir} is not a folder of its own (a link?): left as it is`);
}

/**
 * Writes `text` to `file` unless it holds that already. A link standing there (a worker can write its home) is removed, never
 * followed; the file is made new by writeFresh (`wx` on POSIX, which never follows a link; on Windows, where `wx` follows a
 * junction or a dangling file link, under a random name and renamed in, w8312), so the host, which runs outside every fence,
 * writes nowhere else.
 */
export function writeOwn(file: string, text: string): boolean {
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(file);
  } catch {
    st = undefined;
  }
  if (isLink(file)) removeLink(file);
  else if (st?.isDirectory()) throw new Error(`${file} is a folder: left as it is`);
  else if (st) {
    if (fs.readFileSync(file, 'utf8') === text) return false;
    fs.unlinkSync(file);
  }
  writeFresh(file, text);
  return true;
}

/** A git config value, quoted. */
const gitValue = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ')}"`;

/** The worker's gitconfig: the commit identity (when the portal has one), safe.directory under the root, the LFS filters. */
export function gitconfigText(o: { identity?: { name: string; email: string }; root: string }): string {
  const root = o.root.replace(/\\/g, '/').replace(/\/+$/, '');
  return [
    '# Made by FF Factory at each start of this worker (w7343): git reads this, never the person\'s own ~/.gitconfig.',
    '# Edits here are lost at the next start.',
    ...(o.identity?.name && o.identity.email ? ['[user]', `\tname = ${gitValue(o.identity.name)}`, `\temail = ${gitValue(o.identity.email)}`] : []),
    '[safe]',
    `\tdirectory = ${gitValue(`${root}/*`)}`,
    '[filter "lfs"]',
    '\tclean = git-lfs clean -- %f',
    '\tsmudge = git-lfs smudge -- %f',
    '\tprocess = git-lfs filter-process',
    '\trequired = true',
    '',
  ].join('\n');
}

/**
 * Makes a worker's own home and its config files (outside every fence: the agent host, before the agent starts). Safe to
 * repeat; throws when the folder is not its own (a link) or cannot be made, and the launch then keeps today's environment.
 */
export function ensureWorkerHome(
  root: string,
  sandbox: string,
  identity?: { name: string; email: string },
  unity?: { personHome: string; platform?: NodeJS.Platform; warn?: (line: string) => void },
): WorkerHome {
  const dir = workerHomeDir(root, sandbox);
  if (!dir) throw new Error(`"${sandbox}" cannot name a folder`);
  ownFolder(root, dir);
  const ghDir = path.join(dir, '.config', 'gh');
  ownFolder(root, ghDir);
  const gitconfig = path.join(dir, '.gitconfig');
  writeOwn(gitconfig, gitconfigText({ ...(identity ? { identity } : {}), root }));
  const npmrc = path.join(dir, '.npmrc');
  if (isLink(npmrc) || !fs.existsSync(npmrc)) writeOwn(npmrc, '');
  try {
    writeSkillsMarker(root, dir);
  } catch (e) {
    unity?.warn?.(`worker isolation: no publish-skills checkout marker in ${dir} (${(e as Error).message}): publish-skills will stop there (w7448)`);
  }
  const platform = unity?.platform ?? process.platform;
  try {
    ensureWindowsProfileDirs(root, dir, platform);
  } catch (e) {
    unity?.warn?.(`worker isolation: no AppData folders in ${dir} (${(e as Error).message}): an MSBuild 18 build there may fail with MSB4018 (w7805)`);
  }
  if (unity) {
    try {
      linkUnityLicenses(root, dir, unity.personHome, unity.platform);
    } catch (e) {
      unity.warn?.(`worker isolation: no Unity license linked into ${dir} (${(e as Error).message}): a batch Unity there may find no license (w7441)`);
    }
  }
  return { dir, gitconfig, npmrc, ghDir };
}

/**
 * w7805: the profile folders a Windows home must hold. .NET Framework's Environment.GetFolderPath(LocalApplicationData)
 * answers "" when %USERPROFILE%\AppData\Local is missing, and MSBuild 18's FileTracker (dotnet/msbuild #11663) then throws
 * IndexOutOfRangeException in FileIsUnderNormalizedPath, which fails a C++ build with MSB4018 GetOutOfDateItems (w7597,
 * w7697 on lothdesktop). Roaming and LocalLow are made too, so ApplicationData and the LocalLow known folder resolve.
 */
export const WINDOWS_PROFILE_DIRS = [
  ['AppData', 'Local'],
  ['AppData', 'Roaming'],
  ['AppData', 'LocalLow'],
] as const;

/**
 * w7805: makes AppData\Local, Roaming and LocalLow in a Windows worker home (nothing on another OS). Link-safe like the
 * rest of the home (ownFolder); throws when one is a link or a file. Returns the folders it made.
 */
export function ensureWindowsProfileDirs(root: string, home: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'win32') return [];
  const made: string[] = [];
  for (const parts of WINDOWS_PROFILE_DIRS) {
    const d = path.join(home, ...parts);
    const had = fs.existsSync(d);
    ownFolder(root, d);
    if (!had) made.push(d);
  }
  return made;
}

/**
 * w7805: at the daemon's start (an update restarts it), gives every existing worker home under <root>/home/workers its
 * AppData folders, so homes made before w7805 are healed without waiting for their next launch. A home that is a link is
 * skipped with a warning line; a file or a name no sandbox can have is skipped silently. Windows only. Answers one line per home it changed or skipped.
 */
export function healWorkerHomes(root: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'win32') return [];
  const base = path.join(root, 'home', WORKER_HOMES_CHILD);
  let names: string[];
  try {
    names = fs.readdirSync(base);
  } catch {
    return [];
  }
  const lines: string[] = [];
  for (const name of names.sort()) {
    const dir = workerHomeDir(root, name);
    if (!dir) continue;
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || isLink(dir)) {
        lines.push(`WARNING worker home ${name}: is a link, left as it is (w7805)`);
        continue;
      }
      if (!st.isDirectory()) continue;
      const made = ensureWindowsProfileDirs(root, dir, platform);
      if (made.length) lines.push(`worker home ${name}: made ${made.map((m) => path.relative(dir, m)).join(', ')} (w7805)`);
    } catch (e) {
      lines.push(`WARNING worker home ${name}: no AppData folders (${(e as Error).message}): an MSBuild 18 build there may fail with MSB4018 (w7805)`);
    }
  }
  return lines;
}

/** w7448: the ff-agents checkout publish-skills reads its path from, at `~/.claude/final-factory-agents-checkout`. */
export const SKILLS_MARKER = ['.claude', 'final-factory-agents-checkout'] as const;

/**
 * w7448: publish-skills reads `~/.claude/final-factory-agents-checkout` (final-factory-agents
 * plugins/ff-agents/skills/publish-skills/SKILL.md, step 1) and stops when it is missing. server/agentTools.ts writes that
 * marker only under the daemon's own HOME, so once `home` moved a worker's HOME here (w7343) every isolated worker found
 * none and stopped (w7431 on lothdesktop/slot4, 2026-12-01). The worker's own home names FF Factory's lasting checkout,
 * `<root>/tools-medium/final-factory-agents`, the value the daemon's marker takes on a worker root (w5784); a worker cannot
 * write that checkout and clones into its temp folder, as the skill says. Written again at each launch (a worker can write
 * its home); nothing is written while that checkout is missing. Returns the marker's path, or undefined.
 */
export function writeSkillsMarker(root: string, home: string): string | undefined {
  const co = path.join(root, TOOLS_MEDIUM_CHILD, 'final-factory-agents');
  if (!fs.existsSync(path.join(co, '.claude-plugin', 'marketplace.json'))) return undefined;
  ownFolder(root, path.join(home, SKILLS_MARKER[0]));
  const marker = path.join(home, ...SKILLS_MARKER);
  writeOwn(marker, `${co}
`);
  return marker;
}

/**
 * w7441: the folder under a home where Unity's licensing client keeps the entitlement license, on the platforms where it
 * follows HOME: macOS ~/Library/Unity/licenses (measured on m5), Linux ~/.config/unity3d/Unity/licenses (Unity's activation
 * FAQ). Windows keeps it under the profile's LocalAppData known folder, which a moved USERPROFILE does not move: none there.
 */
export function unityLicenseDirParts(platform: NodeJS.Platform): string[] | undefined {
  if (platform === 'darwin') return ['Library', 'Unity', 'licenses'];
  if (platform === 'linux') return ['.config', 'unity3d', 'Unity', 'licenses'];
  return undefined;
}

/**
 * w7441: links each license file (`*.xml`) of the person's Unity licenses folder into the worker home's, so a batch Unity
 * started under the moved HOME licenses. With no licensing client on its IPC channel such a Unity starts its own, under the
 * worker's HOME, which read an empty licenses folder and quit "No valid Unity Editor license found" (w7428 on m5; measured
 * again in w7441: exit 198, then exit 0 with the link). A link, not a copy: the person's Hub refreshes the license in place,
 * and a copy would go stale; the licensing client under the worker home cannot refresh it ("Access token is unavailable")
 * and left the person's file as it was (same inode and mtime, measured). Repeats safely; a link standing at the name is
 * replaced (never followed), a file a worker's Unity left there is replaced, a folder is left alone.
 */
export function linkUnityLicenses(root: string, home: string, personHome: string, platform: NodeJS.Platform = process.platform): string[] {
  const parts = unityLicenseDirParts(platform);
  if (!parts) return [];
  const from = path.join(personHome, ...parts);
  let names: string[];
  try {
    names = fs.readdirSync(from).filter((n) => n.toLowerCase().endsWith('.xml') && fs.statSync(path.join(from, n)).isFile());
  } catch {
    return [];
  }
  if (!names.length) return [];
  const to = path.join(home, ...parts);
  ownFolder(root, to);
  const linked: string[] = [];
  for (const n of names) {
    const src = path.join(from, n);
    const dst = path.join(to, n);
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(dst);
    } catch {
      st = undefined;
    }
    if (st?.isSymbolicLink()) {
      if (fs.readlinkSync(dst) === src) {
        linked.push(dst);
        continue;
      }
      removeLink(dst);
    } else if (st?.isDirectory()) continue;
    else if (st) fs.unlinkSync(dst);
    fs.symlinkSync(src, dst);
    linked.push(dst);
  }
  return linked;
}

/**
 * Tool folders that default under HOME: named outright when they exist in the person's home, so moving HOME keeps them.
 * RUSTUP_HOME is named there only where the installer's pinned Rust is missing (w7393: pinnedRustupHome). The others have no
 * copy in the worker root: pyenv's and nvm's are the person's own installs, and uv's managed Pythons stay where they are,
 * read-only to workers (docs/worker-root.md 2.8); the agents' python (server/agentPython.ts) is a flat copy, not a uv one.
 */
const PINNED_TOOL_HOMES: { key: string; under: string[]; platforms?: NodeJS.Platform[] }[] = [
  { key: 'RUSTUP_HOME', under: ['.rustup'] },
  { key: 'PYENV_ROOT', under: ['.pyenv'], platforms: ['darwin', 'linux'] },
  { key: 'NVM_DIR', under: ['.nvm'], platforms: ['darwin', 'linux'] },
  { key: 'UV_PYTHON_INSTALL_DIR', under: ['.local', 'share', 'uv', 'python'], platforms: ['darwin', 'linux'] },
];

/** Whether `p` is `dir` or inside it. */
function under(p: string, dir: string, platform: NodeJS.Platform): boolean {
  const lib = platform === 'win32' ? path.win32 : path.posix;
  const norm = (x: string) => {
    const n = lib.resolve(platform === 'win32' ? x.replace(/^\/([a-zA-Z])(\/|$)/, '$1:/') : x);
    return platform === 'win32' ? n.toLowerCase() : n;
  };
  const a = norm(p);
  const b = norm(dir);
  return a === b || a.startsWith(b.endsWith(lib.sep) ? b : b + lib.sep);
}

/**
 * PATH with the person's home's entries (not those inside the worker root) moved to its end, once each, the rest in their
 * order, duplicates once. Nothing is dropped.
 */
export function orderedPath(value: string, personHome: string | undefined, root: string, platform: NodeJS.Platform = process.platform): string {
  const sep = platform === 'win32' ? ';' : ':';
  const seen = new Set<string>();
  const front: string[] = [];
  const back: string[] = [];
  for (const e of value.split(sep)) {
    if (!e) continue;
    const k = platform === 'win32' ? e.toLowerCase().replace(/[\\/]+$/, '') : e.replace(/\/+$/, '');
    if (seen.has(k)) continue;
    seen.add(k);
    if (personHome && under(e, personHome, platform) && !under(e, root, platform)) back.push(e);
    else front.push(e);
  }
  return [...front, ...back].join(sep);
}

/**
 * w7393: the installer's pinned Rust as a RUSTUP_HOME, from the daemon's FF_PINNED_RUST_BIN (its toolchain's bin,
 * `<home>/toolchains/<toolchain>/bin`: Windows <root>/tools/rust/rustup, Mac and Linux <root>/daemon/rust-<toolchain>/rustup,
 * w7004 and w7183), with the folder its rustup sits in (`<home>/../bin`) when that holds one. Undefined when the bin is not
 * of that shape, its home is outside the worker root, or the home has no toolchains folder.
 */
export function pinnedRustupHome(
  bin: string | undefined,
  root: string,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = (p) => fs.existsSync(p),
): { home: string; rustupBin?: string } | undefined {
  if (!bin) return undefined;
  const lib = platform === 'win32' ? path.win32 : path.posix;
  const toolchains = lib.dirname(lib.dirname(lib.resolve(bin)));
  const name = lib.basename(toolchains);
  if ((platform === 'win32' ? name.toLowerCase() : name) !== 'toolchains' || !exists(toolchains)) return undefined;
  const home = lib.dirname(toolchains);
  if (!under(home, root, platform)) return undefined;
  const rustupBin = lib.join(lib.dirname(home), 'bin');
  return exists(lib.join(rustupBin, platform === 'win32' ? 'rustup.exe' : 'rustup')) ? { home, rustupBin } : { home };
}

/** PATH with `add` put right after the entry `after` (or first when no entry is it), once. */
function pathWith(value: string, add: string, after: string, platform: NodeJS.Platform): string {
  const sep = platform === 'win32' ? ';' : ':';
  const k = (e: string) => (platform === 'win32' ? e.toLowerCase().replace(/[\\/]+$/, '') : e.replace(/\/+$/, ''));
  const rest = value.split(sep).filter((e) => e && k(e) !== k(add));
  const at = rest.findIndex((e) => k(e) === k(after));
  rest.splice(at + 1, 0, add);
  return rest.join(sep);
}

export interface IsolationInput {
  parts: Set<IsolationPart>;
  /** The agent's environment so far (its temp folder, GH_TOKEN, GH_CONFIG_DIR, PATH). */
  env: Record<string, string | undefined>;
  root: string;
  /** The worker's own home, made by ensureWorkerHome; without one only the parts that need no folder apply. */
  home?: WorkerHome;
  /** Whether the gitconfig carries a commit identity: without one GIT_CONFIG_GLOBAL is left unset and HOME stays (git keeps the person's). */
  identity: boolean;
  /** The person's home (the host's own home folder: it runs as them). */
  personHome: string;
  platform?: NodeJS.Platform;
  exists?: (p: string) => boolean;
  /** Told what isolation could not move (the launch logs it). */
  warn?: (line: string) => void;
}

/** The variables a worker's isolation sets (the caller spreads them over the agent's environment). */
export function isolationEnv(o: IsolationInput): Record<string, string> {
  const platform = o.platform ?? process.platform;
  const exists = o.exists ?? ((p: string) => fs.existsSync(p));
  const lib = platform === 'win32' ? path.win32 : path.posix;
  const out: Record<string, string> = {};
  const configs = o.parts.has('configs') || o.parts.has('home');
  if (configs) {
    const temp = o.env.TMPDIR || o.env.TEMP || o.env.TMP;
    if (temp) out.FF_SYSTEM_TMPDIR = temp;
    const ceiling = o.env.GIT_CEILING_DIRECTORIES;
    out.GIT_CEILING_DIRECTORIES = ceiling ? `${ceiling}${platform === 'win32' ? ';' : ':'}${o.root}` : o.root;
    if (platform === 'win32') out.VSCMD_SKIP_SENDTELEMETRY = '1';
    if (o.home) {
      if (o.identity) out.GIT_CONFIG_GLOBAL = o.home.gitconfig;
      out.NPM_CONFIG_USERCONFIG = o.home.npmrc;
      // Only when a vault token or the GitHub App answers gh: a run with neither keeps the machine's login folder (lowEnv's
      // GH_CONFIG_DIR, or gh's default), or gh and git push through gh would have no login at all (w7350's review).
      if (!o.env.GH_CONFIG_DIR && (o.env.GH_TOKEN || o.env.FF_GH_APP_HELPER)) out.GH_CONFIG_DIR = o.home.ghDir;
    }
  }
  // Claude Code finds its settings, plugins and login under CLAUDE_CONFIG_DIR, else under the home folder: a launch on the
  // legacy ~/.claude (no CLAUDE_CONFIG_DIR, server/claudeHome.ts) keeps its HOME, or it would start with no plugins or login.
  // With no commit identity the home stays too: git would read the generated <home>/.gitconfig, which then has no [user],
  // and commits would fail or lose their author (w7350's review); configs still apply.
  let rustupBin: string | undefined;
  if (o.parts.has('home') && o.home && o.env.CLAUDE_CONFIG_DIR && o.identity) {
    // w7393: rustup reads the installer's pinned Rust in the root, not the person's ~/.rustup. The one it had before is kept
    // in FF_RUSTUP_HOME_BEFORE, so a checkout that asks for another toolchain can use it again (ffu-slot does).
    const pinned = pinnedRustupHome(o.env.FF_PINNED_RUST_BIN, o.root, platform, exists);
    const rustupNow = o.env.RUSTUP_HOME;
    if (pinned && !(rustupNow && under(rustupNow, o.root, platform))) {
      out.RUSTUP_HOME = pinned.home;
      const before = rustupNow || lib.join(o.personHome, '.rustup');
      if (rustupNow || exists(before)) out.FF_RUSTUP_HOME_BEFORE = before;
      if (pinned.rustupBin) rustupBin = pinned.rustupBin;
      // w7464 (r413 P3-2): say the move at every launch, so daemon.log shows it (warn first)
      o.warn?.(`worker isolation: RUSTUP_HOME -> ${pinned.home} (was ${out.FF_RUSTUP_HOME_BEFORE ?? "unset, no ~/.rustup"}) (w7393)`);
    } else if (!rustupNow && exists(lib.join(o.personHome, '.rustup'))) {
      o.warn?.(`worker isolation: RUSTUP_HOME stays at the person's ${lib.join(o.personHome, '.rustup')}: no pinned Rust in ${o.root} (${o.env.FF_PINNED_RUST_WHY || 'FF_PINNED_RUST_BIN is not one'}) (w7393)`);
    }
    for (const t of PINNED_TOOL_HOMES) {
      if (o.env[t.key] || out[t.key] || (t.platforms && !t.platforms.includes(platform))) continue;
      const p = lib.join(o.personHome, ...t.under);
      if (exists(p)) out[t.key] = p;
    }
    out.HOME = o.home.dir;
    if (platform === 'win32') {
      out.USERPROFILE = o.home.dir;
      const { root: drive } = path.win32.parse(o.home.dir);
      out.HOMEDRIVE = drive.replace(/[\\/]+$/, '');
      out.HOMEPATH = o.home.dir.slice(out.HOMEDRIVE.length) || '\\';
    }
  }
  if (o.parts.has('path')) {
    // every spelling of it (a Windows environment may carry Path and PATH both)
    for (const key of Object.keys(o.env).filter((k) => k.toUpperCase() === 'PATH')) {
      const now = o.env[key];
      if (now) out[key] = orderedPath(now, o.personHome, o.root, platform);
    }
  }
  // The pinned rustup goes right after the pinned toolchain's bin, so `rustup` is the one that matches RUSTUP_HOME and the
  // toolchain's own cargo and rustc still come first; with no PATH part too (a profile rustup on PATH could be older).
  if (rustupBin && o.env.FF_PINNED_RUST_BIN) {
    for (const key of Object.keys(o.env).filter((k) => k.toUpperCase() === 'PATH')) {
      const now = out[key] ?? o.env[key];
      if (now) out[key] = pathWith(now, rustupBin, o.env.FF_PINNED_RUST_BIN, platform);
    }
  }
  return out;
}
