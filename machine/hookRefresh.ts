// w6847: keep each CI runner's ci-park hook copy fresh. The game repo's job-started hook
// (scripts/bench/install_ci_runner_hook.sh) runs copies of scripts/bench/bench_queue.py and ci_runner_hook.sh in
// <runner>/bench-hook/, taken when it was installed, and nothing refreshed them. A copy from before w5545 (game repo
// f64dd40a91, 2026-11-25) looks for tickets in <root>/tmp/bench.lock while the daemon keeps them in
// <root>/daemon/bench.queue, so it parked no job during an exclusive timing: measured on biscuit (w6839, ffu-biscuit-2's copy
// from 11-06 returned at once under ticket t00000241 while master's copy waited) and BEAST (w6841, w6849: both copies from
// 11-08 read F:\ffw\tmp\bench.lock). w6837's warn stage logs such a copy once a ticket (machine/benchRunners.ts staleHook);
// this is the refresh stage, a separate change by lothsahn's lockout rule.
//
// Every REFRESH_EVERY_MS the daemon reads both files at the game repo's origin/master in its main clone (git cat-file with
// GIT_OPTIONAL_LOCKS=0: nothing in the clone changes), with every blob each file had on origin/master before. For each
// running listener's runner folder that this instance owns, that is not an operations runner and already has a hook
// installed (bench-hook/bench_queue.py), it rewrites each file that differs (written beside it, then renamed over it, so a
// job starting meanwhile reads the old or the new file whole), under two fences no setting opens (review of #1611, w6891):
// - only inside this install's worker root (cfg.root, realpath, the drive included on Windows): C:\Users\rydin\ffu-runner
//   (BEAST's ffu-beast) or m3's ~/ffu-runner stays the installer's or an ops job's, and a second daemon on BEAST, whose root
//   is its own folder, never writes Final Factory's runners;
// - only over a copy that is one of the file's earlier blobs on origin/master: a copy this clone does not know (installed
//   from a newer master than a clone nobody fetched, or edited by hand) is left alone, so nothing moves backwards. A hook is read whenever a job
// starts, so a refreshed copy takes effect with the next job: no runner restarts. A runner with no hook was left alone (a
// first install also sets ACTIONS_RUNNER_HOOK_JOB_STARTED in .env, which the listener reads only at its start), and nothing
// installed one: LothDesktop's two ffu runners and biscuit's ffu-biscuit never had a hook, so exclusive tickets waited up
// to 90 min behind their jobs (w7315). The install stage (daemon.json ciHookInstall, read at each look: "enforce"
// installs, unset or "warn" only logs "would install", "off" neither) does what install_ci_runner_hook.sh does for an owned,
// configured runner inside the worker root: the two files, worker-root, on Windows python-path (<root>/tools/python), and
// the .env line last. It never rewrites a Windows .env's PATH (the game script replaces it with the machine's, dropping
// cargo/bin); it installs nothing there unless Git Bash is the first bash on that PATH, since WSL's would fail every job.
// The listener takes it at its next start (on Windows the install has runnerEnv.ts look again, and it restarts an idle
// one started before .env changed, under runnerEnvHeal enforce; on macOS and Linux runnerEnv.ts and runnerUnits.ts restart an idle one under ciHookRestart enforce, w7320). worker-root and python-path stay as the installer wrote
// them. Every failure is said once per runner, file and reason, and changes nothing else.
//
// Setting ciHookRefresh (daemon.json): unset or "enforce" refreshes, "warn" only logs what it would refresh, "off" stops it;
// any other value is read as warn. It shipped warn-only first (#1611, lothsahn's lockout rule) and enforce became the default
// in its own change (w6898) once the warn lines read right. Enforce also needs runner ownership enforced (w6853, w6861):
// while daemon.json runnerOwnership is "warn", every runner answers as this instance's, and on BEAST the worker root F:\ffw
// holds the other instances' roots too, so the first fence alone would let one daemon write another's runners (re-review
// w6894). Then enforce only logs, as warn does, and says why.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RunnerCensus } from './benchRunners.ts';
import { envFileValues, withEnv } from './runnerEnv.ts';
import { isLink, pinnedOps, readRegularFile } from '../server/fsLink.ts';

export type HookRefreshMode = 'off' | 'warn' | 'enforce';

/** The files install_ci_runner_hook.sh copies into <runner>/bench-hook/, and where they are in the game repo. Replaced one
 * after the other, so a job may start between them with one old and one new: ci_runner_hook.sh only runs
 * `python -I bench_queue.py ci-park`, which every version of both has kept. */
export const HOOK_FILES = [
  { name: 'bench_queue.py', repo: 'scripts/bench/bench_queue.py' },
  { name: 'ci_runner_hook.sh', repo: 'scripts/bench/ci_runner_hook.sh' },
] as const;
export const HOOK_DIR = 'bench-hook';
/** The runner's job-started hook variable in its .env (w7315). */
export const HOOK_VAR = 'ACTIONS_RUNNER_HOOK_JOB_STARTED';
/** How often the copies are compared (a hook change lands on master a few times a month at most). */
export const REFRESH_EVERY_MS = 10 * 60_000;

export function hookRefreshMode(real: boolean, configured?: unknown): HookRefreshMode {
  if (!real) return 'off';
  if (configured === undefined) return 'enforce';
  return configured === 'off' || configured === 'enforce' ? configured : 'warn';
}

/** A file's text at origin/master and the blobs it had there before. */
export interface HookSource {
  text: string;
  earlier: Set<string>;
}

/** git's blob id of a text (git hash-object). */
export function gitBlobId(text: string): string {
  const b = Buffer.from(text, 'utf8');
  return crypto.createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
}

/** Every blob id `git log --raw --no-abbrev --format=` names (old and new side), the all-zero id left out. */
export function rawLogBlobs(out: string): Set<string> {
  const ids = new Set<string>();
  for (const line of out.split('\n')) {
    const m = /^:\d+ \d+ ([0-9a-f]{40}) ([0-9a-f]{40}) /.exec(line);
    if (!m) continue;
    for (const id of [m[1], m[2]]) if (!/^0+$/.test(id)) ids.add(id);
  }
  return ids;
}

/** Whether an installed copy is one of the file's earlier versions: its blob id as it is, or with CRLF read as LF (a
 * checkout with autocrlf copied it). */
export function earlierCopy(have: string, src: HookSource): boolean {
  if (src.earlier.has(gitBlobId(have))) return true;
  const lf = have.replace(/\r\n/g, '\n');
  return lf !== have && src.earlier.has(gitBlobId(lf));
}

/** Whether dir is inside root once both are resolved (realpath; case and drive folded on Windows). False when either
 * cannot be resolved. */
export function insideRoot(dir: string, root: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (!root) return false;
  let d: string, r: string;
  try {
    d = fs.realpathSync.native(dir);
    r = fs.realpathSync.native(root);
  } catch {
    return false;
  }
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') {
    d = d.toLowerCase();
    r = r.toLowerCase();
  }
  const rel = p.relative(r, d);
  return rel !== '' && !rel.startsWith('..') && !p.isAbsolute(rel);
}

/** What a hook file should hold: a shell script without CRs (bash -e fails on CRLF; the installer strips them on Windows). */
export function wantText(name: string, text: string): string {
  return name.endsWith('.sh') ? text.replace(/\r/g, '') : text;
}

export interface HookRefreshDeps {
  mode: HookRefreshMode;
  /** This install's worker root: nothing outside it is written. Unset: nothing is. */
  root: string | undefined;
  /** The game repo's files at origin/master with their earlier blobs, by HOOK_FILES name; throws when they cannot be read. */
  source(): Promise<Record<string, HookSource>>;
  census(): Promise<RunnerCensus>;
  opsRunner(root: string): boolean;
  /** w6853: whether this daemon instance owns the runner folder (BEAST runs several instances). */
  owns(root: string): boolean;
  /** w6898: whether `owns` is enforced (w6861); while it is warn-only every runner answers as owned, so nothing is written. */
  ownershipEnforced(): boolean;
  /** A file's text, undefined when it does not exist; throws on any other failure. */
  read(file: string): string | undefined | Promise<string | undefined>;
  /** isLink and insideRoot when absent. The daemon's ask on a thread (w10397): one realpath here held its event loop 16.4 s. */
  isLink?(dir: string): boolean | Promise<boolean>;
  insideRoot?(dir: string, root: string | undefined): boolean | Promise<boolean>;
  /** Replace a file's text whole (write beside it, rename over it), keeping it executable when exec. The daemon's is
   * pinnedHookWrite (w8299): the folder it checks is the folder it writes. */
  write(file: string, text: string, exec: boolean): void | Promise<void>;
  log(line: string): void;
  now(): number;
  /** w7315: daemon.json ciHookInstall (hookInstallMode), read at each look; absent: "off" (no first install; the daemon passes hookInstallMode, enforce when unset). */
  installMode?(): HookRefreshMode;
  /** The runners' OS (process.platform when absent): Windows paths, the PATH check and python-path. */
  platform?: NodeJS.Platform;
  /** Whether a file exists (fs.existsSync when absent): the Windows PATH's bash. */
  exists?(file: string): boolean;
  /** Windows: the python the hook runs bench_queue.py with (<root>\tools\python\python.exe), undefined when absent. */
  python?(): string | undefined | Promise<string | undefined>;
  /** Makes the hook folder (fs.mkdirSync recursive when absent; the daemon's is pinnedHookDir, w8299). */
  mkdir?(dir: string): void | Promise<void>;
  /** w7315: told after an install changed a runner's .env, so runner env looks at its listener again (Windows restarts). */
  envChanged?(root: string): void;
}

export class HookRefresh {
  private readonly d: HookRefreshDeps;
  private last = -Infinity;
  private busy = false;
  /** Failures said, by runner/file -> reason: each said once until it changes or clears. */
  private said = new Map<string, string>();

  constructor(d: HookRefreshDeps) {
    this.d = d;
  }

  private async inside(dir: string): Promise<boolean> {
    return (this.d.insideRoot ?? insideRoot)(dir, this.d.root);
  }

  private sayOnce(key: string, why: string, line: string) {
    if (this.said.get(key) === why) return;
    this.said.set(key, why);
    this.d.log(line);
  }

  /** Called every minute; compares the copies every REFRESH_EVERY_MS. Answers the files it rewrote (or would, in warn). */
  async tick(force = false): Promise<string[]> {
    if (this.d.mode === 'off' || this.busy) return [];
    if (!force && this.d.now() - this.last < REFRESH_EVERY_MS) return [];
    this.busy = true;
    this.last = this.d.now();
    try {
      return await this.step();
    } finally {
      this.busy = false;
    }
  }

  private async step(): Promise<string[]> {
    let src: Record<string, HookSource>;
    try {
      src = await this.d.source();
    } catch (e) {
      this.sayOnce('source', (e as Error).message, `ci hook refresh: the game repo's hook files at origin/master could not be read: ${(e as Error).message} (w6847): no copy changed`);
      return [];
    }
    this.said.delete('source');
    let census: RunnerCensus;
    try {
      census = await this.d.census();
    } catch (e) {
      this.sayOnce('census', (e as Error).message, `ci hook refresh: the process listing failed: ${(e as Error).message} (w6847)`);
      return [];
    }
    this.said.delete('census');
    const done: string[] = [];
    const roots = [...new Set(census.listeners.map((l) => l.root))].sort();
    for (const root of roots) {
      if (this.d.opsRunner(root) || !this.d.owns(root)) continue;
      const dir = path.join(root, HOOK_DIR);
      let installed: boolean;
      let named: string | undefined;
      let inside: boolean;
      // w8254: a bench-hook that is a link or a junction is never read or written through, wherever it leads (a job can
      // write the runner's folder; insideRoot alone kept only the writes inside the worker root)
      if (await (this.d.isLink ?? isLink)(dir)) {
        this.sayOnce(`${root} read`, 'linked', `ci hook refresh: runner ${root}'s ${HOOK_DIR} is a link or a junction: left alone, nothing read or written through it (w8254)`);
        continue;
      }
      try {
        installed = (await this.d.read(path.join(dir, HOOK_FILES[0].name))) !== undefined;
        named = envFileValues(await this.d.read(path.join(root, '.env'))).get(HOOK_VAR);
      } catch (e) {
        this.sayOnce(`${root} read`, (e as Error).message, `ci hook refresh: runner ${root}'s hook could not be read: ${(e as Error).message} (w6847)`);
        continue;
      }
      // w7315: installed means the copy is there AND .env names a job-started hook; a copy with no .env line (an install
      // cut short, or a .env rewritten since) is installed again (and still refreshed as before), and a .env naming
      // another hook is someone else's
      if (named === undefined || named.trim() === '') {
        const f = await this.install(root, src);
        if (f) done.push(f);
        if (!installed) continue;
      } else if (!installed) {
        if (this.d.installMode && this.d.installMode() !== 'off')
          this.sayOnce(`${root} install`, `other ${named}`, `ci hook install: runner ${root}'s .env already names a job-started hook (${named}) but ${HOOK_DIR}/${HOOK_FILES[0].name} is missing: left alone (w7315)`);
        continue;
      }
      inside = await this.inside(dir);
      for (const f of HOOK_FILES) {
        const file = path.join(dir, f.name);
        const key = `${root} ${f.name}`;
        const s = src[f.name];
        if (s === undefined) continue;
        const want = wantText(f.name, s.text);
        try {
          const have = await this.d.read(file);
          if (have === want) {
            this.said.delete(key);
            continue;
          }
          const was = have === undefined ? 'missing' : `${Buffer.byteLength(have)} bytes`;
          if (!inside) {
            this.sayOnce(key, 'outside', `ci hook refresh: would refresh runner ${root}'s ${HOOK_DIR}/${f.name} (${was}), but it is outside this install's worker root ${this.d.root ?? '(none)'}: left to the installer or an ops job (w6847)`);
            continue;
          }
          if (have !== undefined && !earlierCopy(have, s)) {
            this.sayOnce(key, `unknown ${gitBlobId(have)}`, `ci hook refresh: runner ${root}'s ${HOOK_DIR}/${f.name} (blob ${gitBlobId(have).slice(0, 10)}) is no earlier version of the game repo's origin/master here (a newer master than this clone has, or edited by hand): left alone (w6847)`);
            continue;
          }
          if (this.d.mode === 'warn') {
            this.sayOnce(key, `warn ${was}`, `ci hook refresh: would refresh runner ${root}'s ${HOOK_DIR}/${f.name} (${was}) from the game repo's origin/master (${Buffer.byteLength(want)} bytes) (w6847, warn-only)`);
          } else if (!this.d.ownershipEnforced()) {
            this.sayOnce(key, `owners ${was}`, `ci hook refresh: would refresh runner ${root}'s ${HOOK_DIR}/${f.name} (${was}) from the game repo's origin/master (${Buffer.byteLength(want)} bytes), but runner ownership is warn-only here (daemon.json runnerOwnership, w6853): left as it was until it is enforced (w6898)`);
          } else {
            await this.d.write(file, want, f.name.endsWith('.sh'));
            this.said.delete(key);
            this.d.log(`ci hook refresh: runner ${root}'s ${HOOK_DIR}/${f.name} refreshed from the game repo's origin/master (${was} -> ${Buffer.byteLength(want)} bytes); its next job's hook runs it (w6847)`);
          }
          done.push(file);
        } catch (e) {
          this.sayOnce(key, (e as Error).message, `ci hook refresh: runner ${root}'s ${HOOK_DIR}/${f.name} could not be refreshed: ${(e as Error).message} (w6847): left as it was`);
        }
      }
    }
    return done;
  }

  /**
   * w7315: the first install on a runner with no hook (what the game repo's install_ci_runner_hook.sh does, except that a
   * Windows .env's PATH is never rewritten). Answers the runner's .env when it installed (or would, in warn), else undefined.
   */
  private async install(root: string, src: Record<string, HookSource>): Promise<string | undefined> {
    const mode = this.d.installMode?.() ?? 'off';
    if (mode === 'off') return undefined;
    const key = `${root} install`;
    const win = (this.d.platform ?? process.platform) === 'win32';
    const p = win ? path.win32 : path.posix;
    const r = win ? root.replace(/\//g, '\\') : root;
    const dir = p.join(r, HOOK_DIR);
    const envFile = p.join(r, '.env');
    const no = (why: string) => {
      this.sayOnce(key, why, `ci hook install: runner ${root} has no ci-park hook and is not given one: ${why} (w7315)`);
      return undefined;
    };
    try {
      if ((await this.d.read(p.join(r, '.runner'))) === undefined) return no('no .runner (not a configured runner)');
      if (!(await this.inside(root))) return no(`it is outside this install's worker root ${this.d.root ?? '(none)'}: left to the installer or an ops job`);
      if (HOOK_FILES.some((f) => src[f.name] === undefined)) return no("the game repo's hook files are not all on origin/master");
      // an existing bench-hook that resolves out of the root (a link) is not written through, as the refresh does not
      if ((this.d.exists ?? fs.existsSync)(dir) && !(await this.inside(dir))) return no(`its ${HOOK_DIR} folder resolves outside this install's worker root ${this.d.root ?? '(none)'}`);
      if (!this.d.ownershipEnforced()) return no('runner ownership is warn-only here (daemon.json runnerOwnership, w6853): left until it is enforced');
      const envText = await this.d.read(envFile);
      const workerRoot = win ? this.d.root!.replace(/\//g, '\\') : this.d.root!;
      const files: [string, string, boolean][] = HOOK_FILES.map((f) => [p.join(dir, f.name), wantText(f.name, src[f.name].text), f.name.endsWith('.sh')]);
      files.push([p.join(dir, 'worker-root'), `${workerRoot}\n`, false]);
      if (win) {
        // the runner runs a .sh hook with the first bash on its PATH; System32's is WSL's, which fails the job (w3484)
        const envPath = [...envFileValues(envText)].find(([k]) => k.toUpperCase() === 'PATH')?.[1];
        if (envPath === undefined) return no('its .env sets no PATH, so which bash runs the hook is unknown (Git Bash must come before System32)');
        const bash = firstOnPath(envPath, 'bash.exe', (f) => this.d.exists?.(f) ?? fs.existsSync(f));
        if (!bash || !/\\git\\(usr\\)?bin\\bash\.exe$/i.test(bash)) return no(`the first bash on its .env PATH is ${bash ?? '(none)'}, not Git Bash`);
        const py = await this.d.python?.();
        if (!py) return no("this install's python (<root>\\tools\\python\\python.exe) is not there");
        files.push([p.join(dir, 'python-path'), `${py}\n`, false]);
      }
      const hookVar = [HOOK_VAR, p.join(dir, 'ci_runner_hook.sh')] as [string, string];
      const plat = win ? 'win32' : 'darwin';
      const what = `${HOOK_DIR}/ (${files.map(([f]) => p.basename(f)).join(', ')}) and ${hookVar[0]}=${hookVar[1]} in .env`;
      if (mode === 'warn') {
        this.sayOnce(key, 'warn', `ci hook install: would install runner ${root}'s ci-park hook: ${what} (w7315, warn-only: daemon.json ciHookInstall)`);
        return envFile;
      }
      if (await (this.d.isLink ?? isLink)(dir)) return no(`its ${HOOK_DIR} is a link or a junction (w8254)`);
      if (this.d.mkdir) await this.d.mkdir(dir);
      else fs.mkdirSync(dir, { recursive: true });
      // the hook files first (bench_queue.py, which the refresh reads as "there", last of them), .env last of all: the
      // runner is never pointed at a hook that is not all there, and a cut-short install is retried (no .env line)
      for (const [f, text, exec] of [...files.slice(1), files[0]]) await this.d.write(f, text, exec);
      await this.d.write(envFile, withEnv(envText, [hookVar], plat), false);
      this.said.delete(key);
      this.d.envChanged?.(root);
      this.d.log(`ci hook install: runner ${root}'s ci-park hook installed: ${what}; its listener reads .env at its next start${win ? ' (runner env restarts it once idle under daemon.json runnerEnvHeal enforce)' : ' (runner env or runner units restart it once idle under daemon.json ciHookRestart enforce, w7320)'} (w7315)`);
      return envFile;
    } catch (e) {
      return no(`the install failed: ${(e as Error).message}`);
    }
  }
}

/** w7315: daemon.json ciHookInstall: unset or "enforce" installs (the default once the warn lines read right on
 * LothDesktop, 2026-12-01), "warn" (or any other value) only logs, "off" does neither. */
export function hookInstallMode(real: boolean, configured?: unknown): HookRefreshMode {
  if (!real) return 'off';
  if (configured === undefined) return 'enforce';
  return configured === 'off' || configured === 'enforce' ? configured : 'warn';
}

/** The first `exe` in a Windows PATH value's folders, or undefined. */
export function firstOnPath(pathValue: string, exe: string, exists: (file: string) => boolean): string | undefined {
  for (const d of pathValue.split(';')) {
    const dir = d.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    const f = path.win32.join(dir, exe);
    if (exists(f)) return f;
  }
  return undefined;
}

/**
 * A file's text, undefined when it does not exist. Read as a regular file only (w8241): every file read here is in a runner's
 * folder, which a job can write, and the daemon reads on its event loop, so a FIFO is never waited on and a link or junction is
 * never followed; either is thrown as refused (readRegularFile).
 */
export function readText(file: string): string | undefined {
  const r = readRegularFile(file);
  if ('text' in r) return r.text;
  if ('missing' in r) return undefined;
  throw new Error(r.refused);
}

/**
 * The folder a pinned write starts from: `root` as `folder` spells it, else its real path (a link above the worker root is the
 * machine's own, macOS /var), so the levels below it are each looked at; undefined when `folder` is under neither.
 */
function pinBase(root: string, folder: string): string | undefined {
  const under = (r: string) => {
    const rel = path.relative(path.resolve(r), path.resolve(folder));
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
  };
  if (under(root)) return root;
  try {
    const real = fs.realpathSync.native(root);
    return under(real) ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * w8299: the daemon's hook write. `file` is written by its plain name in its folder from a child whose working folder walked
 * there from the worker root one real folder at a time (pinnedOps): a runner folder or its bench-hook swapped for a link or a
 * junction after the refresh's or the install's look is refused (the walk) or never reached (the child is already in the folder
 * it checked), so nothing lands outside the runner's own folder. Fresh temp, rename over the name, the old regular file's mode
 * kept (0775 exec, else 0664, for a new one), executable wherever readable when exec: as writeTextAtomic.
 */
export function pinnedHookWrite(workerRoot: string | undefined, file: string, text: string, exec: boolean): Promise<void> {
  const dir = path.dirname(file);
  const base = workerRoot && pinBase(workerRoot, dir);
  if (!base) return Promise.reject(new Error(`${dir} is not inside this install's worker root ${workerRoot ?? '(none)'}`));
  return pinnedOps(base, dir, {}, [{ op: 'write', name: path.basename(file), text, rename: true, mode: exec ? 0o775 : 0o664, keepMode: true, exec }]);
}

/** w8299: the daemon's install makes the bench-hook folder one level at a time inside the runner's checked folder (pinnedOps). */
export function pinnedHookDir(workerRoot: string | undefined, dir: string): Promise<void> {
  const base = workerRoot && pinBase(workerRoot, dir);
  if (!base) return Promise.reject(new Error(`${dir} is not inside this install's worker root ${workerRoot ?? '(none)'}`));
  return pinnedOps(base, dir, { make: true }, []);
}

/** How writeTextAtomic opens its temp: a new file only (on POSIX O_EXCL refuses any name there, a link or a FIFO included,
 * without following or opening it), never through a link, never waiting (O_NOFOLLOW, O_NONBLOCK: 0 on Windows, which has
 * neither, and where O_EXCL follows a junction or a link to a missing target and makes it: w8299, so the temp's name is random). */
const FRESH_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/**
 * Write beside the file, then rename over it: a reader sees the old text or the new one whole. The old file's mode is kept
 * when it is a regular file (a new one, or a link or anything else at the name, gets 0775 when exec, else 0664), executable
 * wherever it is readable when exec. The temp `<file>.ff-refresh-<random>` is made fresh (w8254, w8299): a job can write the
 * hook's folder, but cannot know the temp's name before it is made, so nothing can be planted there (a link at a name made with
 * O_EXCL is refused on POSIX and followed on Windows); a name taken by chance fails the write (EEXIST), never written through
 * or waited on. The rename replaces a link at `file` itself, never its target.
 */
export function writeTextAtomic(file: string, text: string, exec: boolean) {
  const tmp = `${file}.ff-refresh-${crypto.randomBytes(12).toString('hex')}`;
  let made = false;
  try {
    let mode = exec ? 0o775 : 0o664;
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st?.isFile()) mode = st.mode & 0o7777;
    if (exec) mode |= 0o100 | ((mode & 0o044) >> 2);
    const fd = fs.openSync(tmp, FRESH_FLAGS, mode);
    made = true;
    try {
      fs.writeFileSync(fd, text);
      if (process.platform !== 'win32') fs.fchmodSync(fd, mode);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    if (made) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* the write's own error is the one to say */
      }
    }
    throw e;
  }
}
