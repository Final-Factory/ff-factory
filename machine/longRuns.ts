/**
 * w6367: a sanctioned long run that outlives its worker's agent host. The nightly e2e worker starts the night and stops
 * between its check-ins; the night runs for hours. On LothDesktop the nights of 2026-11-26 and 11-27 died within a second
 * of the daemon replacing that worker's host for a code update (w2625), with no exit trap run (w6360). Why: Claude Code's
 * Bash tool runs each command in the kill-on-close job Node's libuv makes for its children, so a `nohup ... & disown` night
 * lives only as long as the worker's claude, unless Git Bash breaks it away; since w5554 (a1db8f04) the worker caps' job
 * allows no breakaway, so the night cannot leave, and it ends with claude however claude ends (a w2625 swap, a usage
 * limit, a stop to move the worker, a paused machine's deadline).
 *
 * The route keeps the job fence whole rather than open it (option a of w6367): the DAEMON starts the run, so it is no
 * process of the worker's host, its claude or their jobs, and so nothing that ends them ends it. The run is fenced as its
 * worker is:
 * - Windows only for now (a worker host there is the case measured). Elsewhere the route refuses and the caller starts the
 *   run itself, as before.
 * - At Low integrity, through the Low node copy (machine/lowIntegrity.ts LowCopies), as the players broker's players are:
 *   with no Low copy it is refused, never started at the daemon's Medium.
 * - Always in a job of its own (machine/workerCaps.ts, winJob.cs: no breakaway; under enforce the commit and process
 *   limits), made before the run starts anything: a keeper node waits for the job, then starts the run as its child and
 *   exits with its exit code. No job helper, no run, whatever workerCaps says.
 * - The keeper itself starts with the daemon's bare basics (no NODE_OPTIONS or any other variable the worker chose); the
 *   run's environment comes to it over stdin with "go".
 * - Carrying no FF_SESSION_ID or FF_FOR_PERSON, so the leftovers sweep (machine/leftovers.ts) does not count it as its
 *   worker's leftovers, and the worker's own `ff-leftovers end` leaves it; FF_LONG_RUN names it instead.
 * - Bounded: the keeper ends the run's whole tree after MAX_RUN_S, and `runs/stop` ends it sooner (its own sandbox's
 *   only, through the keeper's stdin, never a pid).
 * Only one route runs (SANCTIONED): `nightly`, the game repo's scripts/nightly/nightly_run.sh in the caller's own sandbox,
 * and only for a session the portal marks exempt "nightly" (it works an open nightly-run request; the same mark the bench
 * uses, w1832). Nothing else a worker names is run. What that script does is the nightly worker's own code, as it is
 * today when it starts the night itself; the route changes only who its parent is, never its fence.
 *
 * daemon.json `longRuns` (off | warn | on; ops_worker machine_update long_runs). warn, the default (lothsahn's lockout
 * rule: warn-only first): every check is made and the daemon logs what it would start, then refuses with mode "warn", so
 * the caller starts the run itself as before. on: it starts. off: refused at once. The game's client falls back to its own
 * start on any refusal or error, so a bad switch costs a night at most what it costs today, and warn or off is the way back
 * (docs/worker-fence.md "Long runs").
 *
 * The env file (w6376 review): it holds the worker's daemon token, so the daemon removes it once read. It is accepted only
 * as `long-run-env-<digits>.json` directly in the caller's own sandbox folder, a plain file with one link, opened and
 * checked by its handle; the daemon then removes that name and nothing else (never a path a link resolved to), so no call
 * can make the daemon delete or read a file of its own. Every refusal of it says the same thing.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RpcRefused, type Caller, type RpcHandler } from './daemonRpc.ts';
import { capsFor, type CapsMode } from './workerCaps.ts';
import { bootFor, lockDeadSinceBoot, oursFor, pidAlive } from './pids.ts';
import { withNoSteam } from '../shared/noSteam.ts';

export type LongRunsSetting = 'off' | 'warn' | 'on';

/** daemon.json's `longRuns`: absent, and anything it does not name, is warn (a typo never turns the route on). */
export function longRunsSetting(v: unknown): LongRunsSetting {
  return v === 'off' || v === 'on' ? v : 'warn';
}

/** The routes a worker may ask for, and nothing else. */
export const SANCTIONED = {
  nightly: { script: 'scripts/nightly/nightly_run.sh' },
} as const;
export type LongRunName = keyof typeof SANCTIONED;

/**
 * What marks a keeper's command line (the comment that opens KEEPER_SCRIPT): a daemon update's Stop-FFDaemon
 * (server/machineDeployWin.ts) spares the processes that carry it, as it spares agent hosts, so a night outlives the
 * daemon's restart (w6367: on 2026-12-01 the 08:24Z update's tree walk ended the keeper of the night started at 08:06Z).
 */
export const KEEPER_MARK = 'ff-long-run-keeper';

/**
 * The keeper (run by the Low node copy): `node -e KEEPER_SCRIPT <exe> <cwd> <args JSON> <limit s>`. It reads lines on
 * stdin. The first must be `go <env JSON>` (the daemon sends it once the keeper is in the run's job, so everything the run
 * starts is in the job): it then starts the run as its child with that environment and exits with its code. No "go" in a
 * minute, a first line that is not "go", or stdin closed first: it exits without starting anything. After "go":
 * - `stop` ends the run's whole tree (taskkill /T /F on Windows) and exits 143. Only the daemon process that started the
 *   keeper holds its stdin, so a stop never reaches a process that reused a pid (review w6379 finding 7).
 * - stdin closing (the daemon restarts) changes nothing: the run goes on, to its end or its limit.
 * - At the limit it ends the run's whole tree the same way and exits 124.
 * - w8185: with a sixth argument `3`, it writes the code it exits with (once a run started) to fd 3 before it exits: a file
 *   the daemon opened for it, `<id>.exit` beside the run's record (exitFileOf). The handle is inherited, so the keeper at
 *   Low integrity writes a file in the daemon's Medium folder it could never open by name, and no worker can name it. A
 *   daemon started later (adoptSurvivors) reads it, so a night that outlived a daemon restart logs its real exit code.
 */
export const KEEPER_SCRIPT = [
  `/*${KEEPER_MARK}*/`,
  String.raw`const{spawn}=require('node:child_process');const[,b,c,a,l,x]=process.argv;let p=null,buf='',cut=0,fd=0;`,
  String.raw`const fin=(n)=>{if(fd)return;fd=1;if(x==='3')try{const f=require('node:fs');f.ftruncateSync(3,0);f.writeSync(3,String(n),0)}catch{}process.exit(n)};`,
  String.raw`const t=setTimeout(()=>process.exit(3),60000);`,
  String.raw`const tree=(code)=>{if(cut)return;cut=code;if(process.platform==='win32'){const tk=(process.env.SystemRoot||'C:\\Windows')+'\\System32\\taskkill.exe';const k=spawn(tk,['/PID',String(p.pid),'/T','/F'],{stdio:'ignore',windowsHide:true});k.on('exit',()=>fin(code));k.on('error',()=>fin(code))}else{try{p.kill('SIGKILL')}catch{}fin(code)}};`,
  String.raw`const line=(s)=>{if(p){if(s==='stop')tree(143);return}if(!s.startsWith('go '))process.exit(2);let env;try{env=JSON.parse(s.slice(3))}catch{process.exit(2)}clearTimeout(t);p=spawn(b,JSON.parse(a),{cwd:c,env,stdio:'ignore',windowsHide:true});p.on('error',()=>fin(4));p.on('exit',(code)=>fin(cut||(code??1)));setTimeout(()=>tree(124),Number(l)*1000).unref()};`,
  String.raw`process.stdin.on('error',()=>{});process.stdin.on('end',()=>{if(!p)process.exit(2)});`,
  String.raw`process.stdin.on('data',(d)=>{buf+=d;let n;while((n=buf.indexOf('\n'))>=0){const s=buf.slice(0,n).replace(/\r$/,'');buf=buf.slice(n+1);line(s)}});`,
].join('');

/**
 * What names the install a keeper belongs to (w7724, review w7775 finding 1): a second comment right after the mark,
 * opening `/*ff-runs:` and naming the long-runs folder. Stop-FFDaemon (server/machineDeployWin.ts) ends an unlisted keeper only when the
 * folder it names is one of its own daemon folders' long-runs folders: a second FF Factory install on the same PC
 * (docs/worker-install.md, w14) keeps its own records, so its keepers are never ended for want of a record in ours, and
 * a keeper that names no folder (started before this) is only warned about. A folder with `*`, `"` or a line break in it
 * (none is allowed in a Windows path) is not named.
 */
export const KEEPER_RUNS_TAG = 'ff-runs:';

/** KEEPER_SCRIPT with its long-runs folder named right after the mark (KEEPER_RUNS_TAG). */
export function keeperScript(runsDir: string | undefined): string {
  if (!runsDir || /[*"\r\n]/.test(runsDir)) return KEEPER_SCRIPT;
  const mark = `/*${KEEPER_MARK}*/`;
  return `${mark}/*${KEEPER_RUNS_TAG}${runsDir}*/${KEEPER_SCRIPT.slice(mark.length)}`;
}

/** Variables a long run never carries: what ties a process to its worker for the sweep and the caps' kills. */
export const DROPPED_ENV = ['FF_SESSION_ID', 'FF_FOR_PERSON', 'FF_TIMED_RUN', 'FF_UNITY_MCP'];
export const RUN_ENV = 'FF_LONG_RUN';
/** The env file's name, directly in the caller's sandbox. */
export const ENV_FILE = /^long-run-env-\d{1,12}\.json$/;
const MAX_ARGS = 20;
const MAX_ARG = 1024;
const MAX_ENV_FILE = 256 * 1024;
/** The longest a run lives (a night's budget is under 12 h; the keeper ends it at 20). */
export const MAX_RUN_S = 20 * 3600;
/** Live runs a sandbox may have at once. */
const MAX_LIVE = 2;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** What the keeper itself starts with, from the daemon's own environment. */
const BASICS = ['SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'PATHEXT', 'Path', 'PATH'];

export interface LongRun {
  id: string;
  name: LongRunName;
  session: string;
  sandbox: string;
  pid: number;
  startedAt: string;
  job: boolean;
  /** The args it was started with (w7687): a retry of the same start by the same session gets this run back. */
  args?: string[];
}

/** What the run would be: said in warn, started in on. */
export interface LongRunPlan {
  name: LongRunName;
  exe: string;
  argv: string[];
  cwd: string;
  /** The run's environment (sent with "go"). */
  env: Record<string, string>;
  /** The keeper's own environment (the daemon's basics). */
  keeperEnv: Record<string, string>;
  limitS: number;
  /** The long-runs folder its record goes in, named on the keeper's command line (keeperScript). */
  runsDir?: string;
  /** The file the keeper writes its exit code to, through fd 3 (w8185): `<runsDir>/<id>.exit` (exitFileOf). */
  exitFile?: string;
}

/** Where a run's keeper writes the code it exits with (w8185): beside its record, `<dir>/<id>.exit`. */
export const exitFileOf = (dir: string, id: string): string => path.join(dir, `${id}.exit`);

/**
 * The code a run's keeper wrote at its end (w8185), or undefined: no file, an empty one (the keeper was ended from outside,
 * before it could write: a kill, not its run's end) or anything but a whole number.
 */
export function readExitCode(file: string): number | undefined {
  try {
    const s = fs.readFileSync(file, 'utf8').trim();
    return /^-?\d{1,10}$/.test(s) ? Number(s) : undefined;
  } catch {
    return undefined;
  }
}

/** What a log line says of an adopted run's end, from its exit file (w8185). */
function exitSaid(file: string): string {
  const code = readExitCode(file);
  if (code === undefined) {
    return fs.existsSync(file)
      ? 'exit code unknown: its exit file holds no code, so its keeper most likely was ended from outside (a kill), not by its run\'s end'
      : 'exit code unknown (an earlier daemon started it, before keepers wrote their code)';
  }
  return `exit ${code}${code === 124 ? ' (its time limit)' : code === 143 ? ' (runs/stop)' : ''}, as its exit file says (its keeper writes it; a process of the same user could too, review w8198)`;
}

export interface Keeper {
  pid: number;
  go: (env: Record<string, string>) => void;
  /** Kill the keeper before "go" (no run started). */
  kill: () => void;
  /** Tell the keeper to end its run's tree; false once its stdin is gone. */
  stop: () => boolean;
  /** Called once, when the keeper exits, with its exit code. */
  onExit: (cb: (code: number | null) => void) => void;
}

export interface LongRunsDeps {
  platform?: NodeJS.Platform;
  /** The install root (FF_WORKER_ROOT). */
  root: string;
  /** Where the runs' records go (`<appDir>/long-runs`). */
  dir: string;
  mode: () => LongRunsSetting;
  /** The worker caps' mode (daemon.json workerCaps): the run's job takes it (enforce, else warn). */
  capsMode: () => CapsMode;
  sandboxPath: (id: string) => string | undefined;
  /** Whether the portal marks this session exempt "nightly" (benchMarks). */
  isNightly: (session: string) => boolean;
  /** The Low node copy, or undefined. */
  /** w9796: may answer later (the daemon makes the copy off its event loop). */
  lowNode: () => string | undefined | Promise<string | undefined>;
  /** Git Bash, the one agents run (server/agentGit.ts agentGitBash), or undefined. */
  bash: () => string | undefined;
  /** The job helper exe (workerCaps.ts jobHelper), or undefined. */
  jobHelper: () => string | undefined;
  /** The daemon's own environment, for the keeper's basics. */
  base?: NodeJS.ProcessEnv;
  alive?: (pid: number) => boolean;
  /** Tests: start the keeper. */
  startKeeper?: (node: string, plan: LongRunPlan) => Promise<Keeper>;
  /** Tests: put a pid in a job of its own; resolves true once it is in. */
  joinJob?: (helper: string, pid: number, mode: CapsMode) => Promise<boolean>;
  log: (line: string) => void;
}

const refuse = (status: number, message: string) => new RpcRefused(message, status);
const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const inside = (dir: string, p: string) => {
  const rel = path.relative(dir, p);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};


/** The sandbox's sanctioned script as a plain file of the sandbox (no link out); one answer for every refusal. */
function scriptOf(sandbox: string): string {
  const p = path.join(sandbox, SANCTIONED.nightly.script);
  const no = () => refuse(403, `nightly: ${SANCTIONED.nightly.script} must be a plain file of your sandbox`);
  try {
    // .native: the JS realpath leaves a Windows junction unresolved (review w6379 finding 6, measured on BEAST).
    const real = fs.realpathSync.native(p);
    if (!inside(fs.realpathSync.native(sandbox), real) || !fs.lstatSync(real).isFile()) throw no();
    return real;
  } catch (e) {
    if (e instanceof RpcRefused) throw e;
    throw no();
  }
}

/**
 * The env file the nightly worker wrote: `long-run-env-<digits>.json` directly in the caller's own sandbox folder, a plain
 * file with one link, read through its handle and then removed by that name (never a path a link resolves to). A JSON
 * object of strings. Every refusal says the same thing, so the route tells nobody whether a file is there.
 */
export function readEnvFile(sandbox: string, file: unknown): Record<string, string> {
  const no = () => refuse(403, 'nightly: envFile must be a plain long-run-env-<digits>.json file directly in your sandbox, holding a JSON object of strings');
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw no();
  const given = path.resolve(file);
  if (!ENV_FILE.test(path.basename(given)) || !same(path.dirname(given), path.resolve(sandbox))) throw no();
  let raw: string;
  let fd: number | undefined;
  try {
    // The sandbox folder is itself (no link or junction standing for it).
    if (!same(fs.realpathSync.native(sandbox), path.resolve(sandbox))) throw no();
    const st = fs.lstatSync(given);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > MAX_ENV_FILE) throw no();
    fd = fs.openSync(given, 'r');
    const ft = fs.fstatSync(fd);
    if (!ft.isFile() || ft.nlink !== 1 || ft.ino !== st.ino || ft.dev !== st.dev) throw no();
    raw = fs.readFileSync(fd, 'utf8');
  } catch (e) {
    if (fd !== undefined) fs.closeSync(fd);
    if (e instanceof RpcRefused) throw e;
    throw no();
  }
  fs.closeSync(fd);
  // Only now, and only this name in the sandbox folder (an unlink of a name: a link there is removed, never its target).
  // A delete that fails is the same refusal, not a 500 (review w6387 nit; w7687): the caller removes the file itself.
  try {
    fs.rmSync(given, { force: true });
  } catch {
    throw no();
  }
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    throw no();
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw no();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) if (NAME.test(k) && typeof v === 'string' && !v.includes('\0')) env[k] = v;
  return env;
}

/** The run's environment: what it was given, less what ties it to its worker, plus its own id, and off Steam (w11878). */
export function runEnv(given: Record<string, string>, id: string): Record<string, string> {
  const env = { ...given };
  for (const k of Object.keys(env)) if (DROPPED_ENV.includes(k.toUpperCase())) delete env[k];
  env[RUN_ENV] = id;
  return withNoSteam(env);
}

/** What a call asks for, checked: the plan, or a refusal. Nothing runs here; nothing is read or removed before the gate. */
export function planOf(d: LongRunsDeps, c: Caller, b: Record<string, unknown>, id: string): LongRunPlan {
  const { sandbox, args } = checkCall(d, c, b);
  const script = scriptOf(sandbox);
  const env = runEnv(readEnvFile(sandbox, b.envFile), id);
  const base = d.base ?? process.env;
  const keeperEnv: Record<string, string> = {};
  for (const k of BASICS) if (typeof base[k] === 'string') keeperEnv[k] = base[k] as string;
  return { name: 'nightly', exe: d.bash() ?? 'bash.exe', argv: [script, ...args], cwd: sandbox, env, keeperEnv, limitS: MAX_RUN_S, runsDir: d.dir, exitFile: exitFileOf(d.dir, id) };
}

/** The call's own checks (name, a sandbox worker, a nightly session, its args), before any file is read. */
function checkCall(d: LongRunsDeps, c: Caller, b: Record<string, unknown>): { sandbox: string; args: string[] } {
  const name = b.name;
  if (typeof name !== 'string' || !Object.hasOwn(SANCTIONED, name)) throw refuse(400, `runs/start: name is one of ${Object.keys(SANCTIONED).join(', ')}`);
  if (!c.sandbox) throw refuse(403, 'runs/start: only a sandbox worker starts a long run');
  const sandbox = d.sandboxPath(c.sandbox);
  if (!sandbox) throw refuse(404, `runs/start: no sandbox ${c.sandbox} on this machine`);
  if (!d.isNightly(c.session)) throw refuse(403, 'runs/start nightly: this session works no nightly-run request (the portal marks none exempt "nightly")');
  const args = b.args ?? [];
  if (!Array.isArray(args) || args.length > MAX_ARGS || !args.every((a) => typeof a === 'string' && a.length <= MAX_ARG && !a.includes('\0'))) throw refuse(400, `runs/start: args is a list of at most ${MAX_ARGS} strings`);
  return { sandbox, args: args as string[] };
}

/**
 * The live run a retry of this very start gets back (w7687; review w6387): the same session, sandbox, name and args
 * (the nightly's args name its dated launch log, so one night's tag). long_run.py asks again when its 60 s answer is
 * lost; without this a second night started beside the first. Checked before the env file is read: the first call
 * removed it.
 */
function sameRun(d: LongRunsDeps, c: Caller, b: Record<string, unknown>): LongRun | undefined {
  const { args } = checkCall(d, c, b);
  if (!args.length) return undefined;
  const key = JSON.stringify(args);
  return liveRuns(d).find((r) => r.sandbox === c.sandbox && r.session === c.session && r.name === b.name && Array.isArray(r.args) && JSON.stringify(r.args) === key);
}

/** What stands in the way of starting it now, or undefined. */
async function blocker(d: LongRunsDeps, platform: NodeJS.Platform): Promise<{ node?: string; helper?: string; why?: string }> {
  if (platform !== 'win32') return { why: `not built for ${platform} yet (w6367 measured Windows); start the run yourself as before` };
  const node = await d.lowNode();
  if (!node) return { why: "no Low node copy: a worker's run is never started at the daemon's Medium integrity" };
  const bash = d.bash();
  if (!bash || !fs.existsSync(bash)) return { why: `no Git Bash for agents (${bash ?? 'none'})` };
  const helper = d.jobHelper();
  if (!helper) return { why: 'no job helper to give the run a job of its own (machine/winJob.cs); a long run never runs without one' };
  return { node, helper };
}

/** The keeper's node arguments: its script naming the plan's long-runs folder (what Stop-FFDaemon reads to know the keeper
 * is this install's, w7724), then the run. Exported so a test holds the real start to the tag (review w7784). */
export function keeperArgs(plan: LongRunPlan): string[] {
  const args = ['-e', keeperScript(plan.runsDir), plan.exe, plan.cwd, JSON.stringify(plan.argv), String(plan.limitS)];
  return plan.exitFile ? [...args, '3'] : args;
}

/** The keeper, started by the daemon detached (no process of a worker's host), its stdin kept for "go". `spawnFn` is for a
 * test that holds what the daemon really starts (review w7784). */
export function startKeeperReal(node: string, plan: LongRunPlan, spawnFn: typeof spawn = spawn): Promise<Keeper> {
  return new Promise((resolve, reject) => {
    // w8185: the exit file, opened here (the daemon's Medium) and handed to the keeper as its fd 3; our copy closes at once.
    let fd: number | undefined;
    if (plan.exitFile) {
      try {
        fs.mkdirSync(path.dirname(plan.exitFile), { recursive: true });
        fd = fs.openSync(plan.exitFile, 'w');
      } catch (e) {
        return reject(e instanceof Error ? e : new Error(String(e)));
      }
    }
    let c: ChildProcess;
    try {
      c = spawnFn(node, keeperArgs(plan), { cwd: plan.cwd, env: plan.keeperEnv, detached: true, stdio: fd === undefined ? ['pipe', 'ignore', 'ignore'] : ['pipe', 'ignore', 'ignore', fd], windowsHide: true });
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    c.once('error', reject);
    c.stdin!.on('error', () => undefined);
    const exited: ((code: number | null) => void)[] = [];
    let code: number | null | undefined;
    c.once('exit', (x) => {
      code = x;
      for (const cb of exited) cb(x);
    });
    c.once('spawn', () => {
      c.unref();
      (c.stdin as unknown as { unref?: () => void }).unref?.();
      if (!c.pid) return reject(new Error('no pid'));
      resolve({
        pid: c.pid,
        go: (env) => {
          c.stdin!.write(`go ${JSON.stringify(env)}\n`);
        },
        stop: () => {
          if (code !== undefined || !c.stdin || c.stdin.destroyed || !c.stdin.writable) return false;
          c.stdin.write('stop\n');
          return true;
        },
        onExit: (cb) => {
          if (code !== undefined) cb(code);
          else exited.push(cb);
        },
        kill: () => {
          try {
            c.kill();
          } catch {
            // gone
          }
        },
      });
    });
  });
}

/** Helpers kept while they hold a run's job (warn: counts only; enforce: its limits hold after the helper too). */
const helpers = new Set<ChildProcess>();

/** ffjob.exe around `pid` (winJob.cs): resolves true once it says ready. */
function joinJobReal(helper: string, pid: number, mode: CapsMode): Promise<boolean> {
  const caps = capsFor();
  return new Promise((resolve) => {
    const h = spawn(helper, [String(pid), String(caps.memoryBytes), String(caps.processes), mode === 'enforce' ? 'enforce' : 'warn'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let done = false;
    const end = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      if (!ok) {
        try {
          h.kill();
        } catch {
          // gone
        }
      }
      resolve(ok);
    };
    const t = setTimeout(() => end(false), 15_000);
    h.once('error', () => end(false));
    h.once('exit', () => {
      helpers.delete(h);
      end(false);
    });
    h.stdin!.on('error', () => undefined);
    let buf = '';
    h.stdout!.on('data', (d: Buffer) => {
      buf += d.toString();
      if (buf.includes('"event":"ready"')) end(true);
    });
    helpers.add(h);
    h.unref();
    (h.stdout as unknown as { unref?: () => void }).unref?.();
  });
}

/** How long past a run's limit its record may stand: the keeper has ended it by then. */
const LIMIT_SLACK_MS = 3600_000;
/**
 * A record past its run's limit and an hour more: its keeper ended the run at the limit, so a live pid now is one Windows
 * reused within the same boot (review w7429 finding 3), and the record goes.
 */
export const pastLimit = (r: Pick<LongRun, 'startedAt'>, now = Date.now()): boolean => {
  const t = Date.parse(r.startedAt);
  return !Number.isFinite(t) || now > t + MAX_RUN_S * 1000 + LIMIT_SLACK_MS; // no readable start: never live (review w7430 minor 2)
};

/** The names in the long-runs folder that end in `ext` (none when it cannot be listed). */
function namesIn(dir: string, ext: string): string[] {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith(ext));
  } catch {
    return [];
  }
}

/** Every readable record in the folder, by id, alive or not (w8185). */
function recordsIn(dir: string): Map<string, LongRun> {
  const m = new Map<string, LongRun>();
  for (const n of namesIn(dir, '.json')) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as LongRun;
      if (typeof r.id === 'string') m.set(r.id, r);
    } catch {
      // half-written
    }
  }
  return m;
}

/** The runs this daemon started that are still alive, from their records. */
export function liveRuns(d: Pick<LongRunsDeps, 'dir' | 'alive'>, boot = bootFor(d.alive ?? pidAlive), now = Date.now()): LongRun[] {
  const alive = d.alive ?? pidAlive;
  let names: string[] = [];
  try {
    names = fs.readdirSync(d.dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: LongRun[] = [];
  for (const n of names) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(d.dir, n), 'utf8')) as LongRun;
      if (alive(r.pid) && !pastLimit(r, now) && !lockDeadSinceBoot(Date.parse(r.startedAt), r.pid, boot, oursFor(alive))) out.push(r); // w7132
      else fs.rmSync(path.join(d.dir, n), { force: true });
    } catch {
      // a half-written record: the next look
    }
  }
  return out;
}

/**
 * At the daemon's start: the runs an earlier daemon started that still live (their keepers outlive it, w6367) are named in
 * the log, then watched every minute, and their end is logged and their record removed. Their exit code comes from the
 * file their keeper wrote at its end (w8185, exitFileOf: the keeper is no child of this daemon); an empty one says the
 * keeper was ended from outside. A run that ended while no daemon ran is logged at the start, from its file. runs/stop
 * cannot reach them (no stdin); they end by themselves or at their limit. A record from before the PC's boot, or past its limit (pastLimit), is no survivor whatever its pid
 * (liveRuns drops it). Returns the watch's stop. `o` is for tests: the boot and the clock.
 */
export function adoptSurvivors(d: Pick<LongRunsDeps, 'dir' | 'alive' | 'log'>, everyMs = 60_000, o: { boot?: number; now?: () => number } = {}): () => void {
  const alive = d.alive ?? pidAlive;
  const now = o.now ?? Date.now;
  const before = recordsIn(d.dir); // w8185: as they stand before liveRuns drops the ended ones, to name those below
  const runs = liveRuns(d, bootFor(alive, o.boot), now());
  for (const r of runs) d.log(`long runs: ${r.id} (${r.name}) of ${r.sandbox} survived the daemon's start: keeper pid ${r.pid} still runs (started ${r.startedAt}); watched for its end (w6367)`);
  // w8185: a keeper that ended while no daemon ran left its exit file and no live record: its end is logged now.
  const ids = new Set(runs.map((r) => r.id));
  for (const n of namesIn(d.dir, '.exit')) {
    const id = n.slice(0, -'.exit'.length);
    if (ids.has(id)) continue;
    const r = before.get(id);
    const file = exitFileOf(d.dir, id);
    d.log(`long runs: ${id}${r ? ` (${r.name}) of ${r.sandbox}` : ''} ended while no daemon watched it: ${exitSaid(file)} (w8185)`);
    fs.rmSync(file, { force: true });
  }
  if (!runs.length) return () => undefined;
  const left = new Map(runs.map((r) => [r.id, r]));
  const t = setInterval(() => {
    for (const [id, r] of left) {
      const up = alive(r.pid);
      const late = pastLimit(r, now());
      if (up && !late) continue;
      left.delete(id);
      const file = exitFileOf(d.dir, id);
      d.log(
        up
          ? `long runs: ${id} (${r.name}) of ${r.sandbox} ended: past its ${MAX_RUN_S / 3600} h limit, so pid ${r.pid} is no longer its keeper (a reused pid), ${readExitCode(file) === undefined ? 'exit code unknown' : exitSaid(file)} (w6367)`
          : `long runs: ${id} (${r.name}) of ${r.sandbox} ended: keeper pid ${r.pid} gone, ${exitSaid(file)} (w6367, w8185)`,
      );
      fs.rmSync(path.join(d.dir, `${id}.json`), { force: true });
      fs.rmSync(file, { force: true });
    }
    if (!left.size) clearInterval(t);
  }, everyMs);
  t.unref();
  return () => clearInterval(t);
}

const said = (p: LongRunPlan) => `${p.exe} ${p.argv.map((a) => JSON.stringify(a)).join(' ')} in ${p.cwd} (no FF_SESSION_ID; ended after ${p.limitS / 3600} h)`;

/** The routes: `runs/start` {name, args, envFile}, `runs/stop` {id} and `runs/status`. */
export function longRunsRpcHandlers(d: LongRunsDeps): Record<string, RpcHandler> {
  const platform = d.platform ?? process.platform;
  /** The keepers this daemon process started and that have not exited: the only ones runs/stop can reach. */
  const mine = new Map<string, { keeper: Keeper; sandbox: string }>();
  return {
    'runs/start': async (c, b) => {
      const mode = d.mode();
      if (mode === 'off') throw refuse(409, 'runs/start: long runs are off on this machine (daemon.json longRuns); start the run yourself');
      if (mode === 'on') {
        const again = sameRun(d, c, b);
        if (again) {
          d.log(`long runs: ${again.id} (${again.name}) of ${c.sandbox} asked for again by ${c.session} with the same args: answered the live run, keeper pid ${again.pid}; nothing started (w7687)`);
          return { mode: 'on', started: true, id: again.id, pid: again.pid, job: again.job, again: true };
        }
      }
      const id = `lr-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${randomBytes(3).toString('hex')}`;
      const plan = planOf(d, c, b, id);
      const live = liveRuns(d).filter((r) => r.sandbox === c.sandbox);
      const k = await blocker(d, platform);
      const caps = d.capsMode();
      const how = `at Low integrity, in a job of its own (caps ${caps === 'enforce' ? 'enforce' : 'warn'})`;
      if (mode === 'warn') {
        const why = k.why ?? (live.length >= MAX_LIVE ? `${live.length} long runs of this sandbox are live` : undefined);
        d.log(`long runs (warn): would start ${plan.name} for ${c.session} in ${c.sandbox}: ${said(plan)}, ${how}; ${why ? `could not now: ${why}` : 'ready'}; not started, so the caller starts it itself as before (w6367)`);
        return { mode: 'warn', started: false, ready: !why, ...(why ? { why } : {}) };
      }
      if (k.why) throw refuse(503, `runs/start: ${k.why}`);
      if (live.length >= MAX_LIVE) throw refuse(409, `runs/start: ${live.length} long runs of ${c.sandbox} are live (${live.map((r) => r.id).join(', ')})`);
      let keeper: Keeper;
      try {
        keeper = await (d.startKeeper ?? startKeeperReal)(k.node!, plan);
      } catch (e) {
        if (plan.exitFile) fs.rmSync(plan.exitFile, { force: true });
        throw e;
      }
      if (!(await (d.joinJob ?? joinJobReal)(k.helper!, keeper.pid, caps === 'enforce' ? 'enforce' : 'warn'))) {
        keeper.kill();
        if (plan.exitFile) fs.rmSync(plan.exitFile, { force: true });
        throw refuse(503, `runs/start: could not put the run in a job of its own (pid ${keeper.pid}); not started`);
      }
      keeper.go(plan.env);
      const rec: LongRun = { id, name: plan.name, session: c.session, sandbox: c.sandbox!, pid: keeper.pid, startedAt: new Date().toISOString(), job: true, args: plan.argv.slice(1) };
      fs.mkdirSync(d.dir, { recursive: true });
      fs.writeFileSync(path.join(d.dir, `${id}.json`), JSON.stringify(rec));
      mine.set(id, { keeper, sandbox: c.sandbox! });
      keeper.onExit((code) => {
        mine.delete(id);
        fs.rmSync(path.join(d.dir, `${id}.json`), { force: true });
        if (plan.exitFile) fs.rmSync(plan.exitFile, { force: true }); // its code is known here (w8185)
        d.log(`long runs: ${id} (${plan.name}) of ${c.sandbox} ended: keeper pid ${keeper.pid} exit ${code ?? 'unknown'}${code === 124 ? ' (its time limit)' : code === 143 ? ' (runs/stop)' : ''} (w6367)`);
      });
      d.log(`long runs: started ${id} (${plan.name}) for ${c.session} in ${c.sandbox}: keeper pid ${keeper.pid}, ${said(plan)}, ${how} (w6367)`);
      return { mode: 'on', started: true, id, pid: keeper.pid, job: true };
    },
    'runs/stop': (c, b) => {
      // Through the keeper's own stdin, never a pid: a record outlives its process, and Windows reuses pids (finding 7).
      const run = typeof b.id === 'string' ? mine.get(b.id) : undefined;
      if (!run || run.sandbox !== c.sandbox) {
        // Review w7429 finding 4: a run an earlier daemon started is live but out of reach (its keeper's stdin went with it).
        const old = typeof b.id === 'string' ? liveRuns(d).find((r) => r.id === b.id && r.sandbox === c.sandbox) : undefined;
        const end = old ? Date.parse(old.startedAt) + MAX_RUN_S * 1000 : NaN;
        if (old) throw refuse(409, `runs/stop: ${old.id} was started by an earlier daemon, and only that daemon could tell its keeper to stop; it ends by itself or at its ${MAX_RUN_S / 3600} h limit${Number.isFinite(end) ? ` (${new Date(end).toISOString()})` : ''}`);
      }
      if (!run || run.sandbox !== c.sandbox) throw refuse(404, `runs/stop: no live long run ${String(b.id)} this daemon started for your sandbox (one from before the daemon's last start ends at its ${MAX_RUN_S / 3600} h limit)`);
      if (!run.keeper.stop()) throw refuse(409, `runs/stop: ${String(b.id)} can no longer be told to stop; it ends at its ${MAX_RUN_S / 3600} h limit`);
      d.log(`long runs: stop sent to ${String(b.id)} for ${c.session} in ${c.sandbox}: keeper pid ${run.keeper.pid} ends its run's tree (w6367)`);
      return { stopping: b.id };
    },
    'runs/status': (c) => ({ mode: d.mode(), runs: liveRuns(d).filter((r) => r.sandbox === c.sandbox) }),
  };
}
