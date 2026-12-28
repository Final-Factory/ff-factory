/**
 * w8920: a model eval on the calling worker's own Claude login, run by the daemon (`ff-eval`, docs/evals.md).
 *
 * A worker's Claude login is the vault token the portal puts in its launch spec (docs/vault.md); its claude has it, its shell
 * never does, so an eval that starts the Agent SDK from that shell (scripts/promptEval.ts, scripts/ownerAckEval.ts) answers
 * "Not logged in". This route runs one of a fixed list of eval scripts for the session the caller's FF_DAEMON_TOKEN names, on
 * the credential of that session's launch spec, which the daemon already holds:
 * - The script comes from the daemon's own installed FF Factory code (the deployed commit, which a worker cannot write), never
 *   from the worker's checkout: the token reaches only code the portal deployed. Its arguments are checked flag by flag
 *   (EVAL_SCRIPTS), files included: an --arm's text and the --json result cross in the call's body and answer, so the run
 *   reads and writes only its own folder.
 * - The credential goes to the run on its stdin (scripts/evalToken.ts reads it before the script loads), never in its starting
 *   environment, its argv or a file; the run's environment is the daemon's basics (EVAL_ENV_KEEP) with every credential
 *   variable taken out, and nothing of the worker's. The answer and the logs carry the run's output with the credential
 *   masked by value.
 * - Spend: each model call's cost comes back on the IPC channel (scripts/evalSpend.ts). The run stops at its cap
 *   (FF_EVAL_MAX_USD; the daemon ends its tree once the total reaches the cap, whatever the script does) and at MAX_RUN_MS, and
 *   when the caller hangs up. What it spent is charged to the session's request (`charge`: the portal's spend ledger, like the
 *   session's own turns) and logged.
 * - One run per session at a time.
 * - moveTrial (w11759) alone gets a second sign-in: the portal hands this daemon the Google sign-in of the session's person for
 *   that one script (server/evalAgy.ts decides), and it goes the same way: on the run's stdin, masked in what comes back.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RpcRefused, type Caller, type RpcHandler } from './daemonRpc.ts';
import { secretEnvNames } from '../shared/secretShapes.ts';
/** One model call's spend from the eval (scripts/evalSpend.ts EvalSpendMessage; the daemon's code imports nothing from scripts/, w8274). */
interface EvalSpendMessage {
  evalSpent: { usd: number; model?: string; in: number; out: number; cr: number; cw: number };
}

/** The FF Factory checkout this code runs from (the daemon's app folder in an install). */
export const CODE_ROOT = path.resolve(import.meta.dirname, '..');

/** The cap when the caller names none, and the most a caller may name (dollars per run). */
export const DEFAULT_MAX_USD = 20;
export const CEILING_USD = 60;
/** The longest one run may take. */
export const MAX_RUN_MS = 2 * 60 * 60 * 1000;
/** The most of an arm's text, and how many arms one run takes. */
export const MAX_ARM_BYTES = 256 * 1024;
export const MAX_ARMS = 4;
/** The call's body limit (daemonRpc's default is 16 KB): the arms' text crosses in it. */
export const EVAL_BODY_LIMIT = MAX_ARMS * MAX_ARM_BYTES + 64 * 1024;
/** The output an answer carries: the run's last bytes of stdout and stderr each. */
export const OUTPUT_TAIL = 64 * 1024;

const MODEL = /^[a-z0-9][a-z0-9.[\]-]{0,59}$/;
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const ARM_NAME = /^[A-Za-z0-9_-]{1,40}$/;

/** What one script takes. `build` turns the caller's checked arguments into the script's argv, or throws RpcRefused. */
interface EvalScript {
  file: string;
  /** Takes --arm texts and gives a --json result. */
  arms: boolean;
  json: boolean;
  /** Gets the Google sign-in of the session's person too, and the path of the machine's pinned agy (w11759). */
  agy?: boolean;
  build: (args: string[]) => string[];
}

const refuse = (why: string): never => {
  throw new RpcRefused(`eval/run: ${why}`);
};

/** promptEval's flags (scripts/promptEval.ts): --trials, --model, --effort, --only; --arm and --json come separately. */
function promptEvalArgs(args: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const v = args[i + 1];
    if (v === undefined) refuse(`${flag} needs a value`);
    if (seen.has(flag)) refuse(`${flag} is given twice`);
    seen.add(flag);
    if (flag === '--trials') {
      if (!/^\d{1,2}$/.test(v) || Number(v) < 1 || Number(v) > 10) refuse('--trials is a whole number from 1 to 10');
    } else if (flag === '--model') {
      if (!MODEL.test(v)) refuse(`--model "${v.slice(0, 60)}" is not a model name`);
    } else if (flag === '--effort') {
      if (!EFFORTS.has(v)) refuse(`--effort is one of ${[...EFFORTS].join(', ')}`);
    } else if (flag === '--only') {
      if (!/^S\d{1,3}(,S\d{1,3}){0,40}$/.test(v)) refuse('--only is scenario ids, comma-separated (S1,S5)');
    } else refuse(`promptEval takes --trials, --model, --effort, --only, --arm and --json here, not "${String(flag).slice(0, 40)}"`);
    out.push(flag, v);
  }
  return out;
}

/** ownerAckEval's one optional argument: the model. */
function ownerAckEvalArgs(args: string[]): string[] {
  if (args.length > 1) refuse('ownerAckEval takes one argument, the model');
  if (args.length && !MODEL.test(args[0])) refuse(`"${args[0].slice(0, 60)}" is not a model name`);
  return args;
}

/** moveTrialEval's one optional choice: which way of moving, or how long a first message. */
function moveTrialArgs(args: string[]): string[] {
  if (!args.length) return args;
  const [flag, v] = args;
  if (args.length !== 2 || (flag !== '--context' && flag !== '--long')) refuse('moveTrial takes --context handOff, --context resume or --long <characters>, one of them');
  if (flag === '--context' && v !== 'handOff' && v !== 'resume') refuse('--context is handOff or resume');
  if (flag === '--long' && (!/^[1-9]\d{0,5}$/.test(v) || Number(v) > 200_000)) refuse('--long is a number of characters from 1 to 200000');
  return args;
}

/** The scripts this route runs, and nothing else. */
export const EVAL_SCRIPTS: Record<string, EvalScript> = {
  promptEval: { file: 'scripts/promptEval.ts', arms: true, json: true, build: promptEvalArgs },
  ownerAckEval: { file: 'scripts/ownerAckEval.ts', arms: false, json: false, build: ownerAckEvalArgs },
  moveTrial: { file: 'scripts/moveTrialEval.ts', arms: false, json: false, agy: true, build: moveTrialArgs },
};

/** What a caller asks for (the call's body). */
export interface EvalRequest {
  script: string;
  args: string[];
  arms: { name: string; text: string }[];
  json: boolean;
  maxUsd: number;
}

/** The body, checked: what to run, or RpcRefused with why. */
export function readEvalRequest(body: Record<string, unknown>): EvalRequest {
  const script = typeof body.script === 'string' ? body.script : '';
  const def = Object.hasOwn(EVAL_SCRIPTS, script) ? EVAL_SCRIPTS[script] : undefined;
  if (!def) refuse(`no eval "${script.slice(0, 40)}": this route runs ${Object.keys(EVAL_SCRIPTS).join(', ')}`);
  const args = Array.isArray(body.args) ? body.args : [];
  if (args.length > 40 || !args.every((a): a is string => typeof a === 'string' && a.length <= 200)) refuse('args are at most 40 strings of 200 characters');
  const arms = Array.isArray(body.arms) ? body.arms : [];
  if (arms.length && !def!.arms) refuse(`${script} takes no --arm`);
  if (arms.length > MAX_ARMS) refuse(`at most ${MAX_ARMS} arms`);
  const names = new Set<string>();
  const checked = arms.map((a) => {
    const { name, text } = (a ?? {}) as { name?: unknown; text?: unknown };
    if (typeof name !== 'string' || !ARM_NAME.test(name)) refuse('an arm name is letters, digits, - and _ (at most 40)');
    if (names.has(name as string)) refuse(`two arms are called "${name as string}"`);
    names.add(name as string);
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > MAX_ARM_BYTES) refuse(`arm "${name as string}" is empty or over ${MAX_ARM_BYTES / 1024} KB`);
    return { name: name as string, text: text as string };
  });
  if (body.json === true && !def!.json) refuse(`${script} writes no --json`);
  const maxUsd = body.maxUsd === undefined ? DEFAULT_MAX_USD : Number(body.maxUsd);
  if (!Number.isFinite(maxUsd) || maxUsd <= 0 || maxUsd > CEILING_USD) refuse(`--max-usd is more than 0 and at most ${CEILING_USD}`);
  return { script, args: def!.build(args as string[]), arms: checked, json: body.json === true, maxUsd };
}

/**
 * The daemon variables a run keeps (what node, the Agent SDK and claude need to start); everything else is left out.
 *
 * CLAUDE_CODE_GIT_BASH_PATH is not one (w11616): the bash it named was the workers' own to write, and a claude that starts it
 * hands it the run's Claude credential (measured, claude 2.1.358). No eval lets its model run a command, and claude starts
 * no bash before one is allowed; it starts without the variable, and without any Git.
 */
export const EVAL_ENV_KEEP = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'SystemDrive', 'windir', 'ComSpec', 'COMSPEC', 'OS',
  'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'CommonProgramFiles', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'USER', 'USERNAME', 'LOGNAME',
  'SHELL', 'LANG', 'LC_ALL', 'TZ',
];

/** A run's environment: the kept basics with no credential, its own temp and Claude config folders, its cap, and the stdin mark. */
export function evalEnv(base: NodeJS.ProcessEnv, dir: string, maxUsd: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of EVAL_ENV_KEEP) if (typeof base[k] === 'string') out[k] = base[k]!;
  for (const k of secretEnvNames(out)) delete out[k];
  const tmp = path.join(dir, 'tmp');
  return {
    ...out,
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    CLAUDE_CONFIG_DIR: path.join(dir, 'claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    FF_EVAL_MAX_USD: String(maxUsd),
    FF_EVAL_CREDENTIAL: 'stdin',
  };
}

/** The credential a session's launch spec gives (the vault's Claude token, else an API key), as the stdin line's fields. */
export function credentialOf(specEnv: Record<string, string> | undefined): { CLAUDE_CODE_OAUTH_TOKEN: string } | { ANTHROPIC_API_KEY: string } | undefined {
  if (specEnv?.CLAUDE_CODE_OAUTH_TOKEN) return { CLAUDE_CODE_OAUTH_TOKEN: specEnv.CLAUDE_CODE_OAUTH_TOKEN };
  if (specEnv?.ANTHROPIC_API_KEY) return { ANTHROPIC_API_KEY: specEnv.ANTHROPIC_API_KEY };
  return undefined;
}

/** What a run spent: dollars and tokens, by model. */
export interface EvalSpend {
  usd: number;
  in: number;
  out: number;
  cr: number;
  cw: number;
  calls: number;
  models: Record<string, { usd: number; in: number; out: number; cr: number; cw: number }>;
}

/** A finished run, as the answer carries it. */
export interface EvalResult {
  id: string;
  script: string;
  code: number | null;
  /** Why it ended, when not by itself: "cap", "time", "caller" or "fence" (this machine stopped keeping workers out of the run's folder). */
  stopped?: 'cap' | 'time' | 'caller' | 'fence';
  stdout: string;
  stderr: string;
  json?: string;
  spend: EvalSpend;
  maxUsd: number;
  ms: number;
}

/**
 * Why a machine may not hold moveTrial's sign-ins in a run's folder (EvalRunsDeps.signInRefusal). Windows only: there the run's
 * processes end with the daemon (its kill-on-close job) and a kill takes the whole tree. The read fence alone is not enough:
 * its labels stop a fenced (Low) worker only, and it still reads "on" after `worker_fence off`.
 */
export function signInRefusalOf(platform: string, workersFenced: boolean, readFenceOn: boolean): string | undefined {
  if (platform !== 'win32') return 'it runs on Windows machines only (docs/evals.md)';
  if (!workersFenced) return 'the worker fence is off on this machine, so a worker could read the sign-ins';
  if (!readFenceOn) return "this machine's read fence is not enforced, so a worker could read the sign-ins";
  return undefined;
}

/** What the route needs from the daemon. */
export interface EvalRunsDeps {
  /** Where runs keep their folders (the daemon's own, which no worker reads). */
  dir: string;
  /** The credential of the session the caller's token names (its launch spec's), or undefined. */
  credential: (session: string) => ReturnType<typeof credentialOf>;
  /** The Google sign-in (its vault value) the portal gives `caller`'s session for `script`, or its refusal (RpcRefused). */
  agySignIn?: (caller: Caller, script: string) => Promise<string>;
  /**
   * Why this machine may not hold a Google sign-in in a run's folder, or undefined when it may: a run keeps both sign-ins there
   * while it goes, so only where no worker can read it. Left out: refused.
   */
  signInRefusal?: () => string | undefined;
  /** This machine's pinned agy, once it is placed. */
  agyPath?: () => string | undefined;
  /** Charge a run's spend to the session's request (the portal's spend ledger). */
  charge: (caller: Caller, r: EvalResult) => void;
  /** off: refused. Default on. */
  mode?: () => 'on' | 'off';
  node?: string;
  root?: string;
  env?: NodeJS.ProcessEnv;
  /** Ends a run's process tree (server/proc.ts killTree in the daemon). */
  killTree?: (child: ChildProcess) => void | Promise<void>;
  maxRunMs?: number;
  log?: (line: string) => void;
}

/** Keep the last `max` bytes of a growing text. */
const tail = (s: string, max = OUTPUT_TAIL) => (s.length > max ? `[... ${s.length - max} characters before]\n${s.slice(-max)}` : s);

/** Mask every occurrence of the credential in a text (the run's output is the caller's to read). */
export const maskSecret = (s: string, secret: string) => (secret.length >= 8 ? s.split(secret).join('[credential]') : s);

/** Everything secret in a Google sign-in's vault value: itself, each file in it as kept and as decoded, and each long text in those. */
export function signInSecrets(bundle: string): string[] {
  const out = new Set([bundle]);
  const leaves = (v: unknown): void => {
    if (typeof v === 'string') {
      if (v.length >= 16) out.add(v);
    } else if (v && typeof v === 'object') Object.values(v).forEach(leaves);
  };
  try {
    for (const b64 of Object.values((JSON.parse(bundle) as { files?: Record<string, unknown> }).files ?? {})) {
      if (typeof b64 !== 'string') continue;
      out.add(b64);
      const text = Buffer.from(b64, 'base64').toString('utf8');
      out.add(text);
      try {
        leaves(JSON.parse(text));
      } catch {
        // not JSON: masked whole, above
      }
    }
  } catch {
    // not the shape the vault keeps: masked whole
  }
  return [...out].filter((s) => s.length >= 8);
}

/** Mask each of `secrets`, the longest first (one can hold another). */
const maskAll = (s: string, secrets: string[]) => [...secrets].sort((a, b) => b.length - a.length).reduce(maskSecret, s);

/** Remove a run's folder; on Windows a program that is still ending holds its files for a moment. */
async function removeRunDir(dir: string, tries = 40): Promise<string | undefined> {
  for (let i = 1; ; i++) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
      return undefined;
    } catch (e) {
      if (i >= tries) return (e as Error).message;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

/** Remove the run folders no run of this process owns, as listed now. */
async function sweepRuns(d: EvalRunsDeps, own: Set<string>, tries: number): Promise<void> {
  let names: string[];
  try {
    const all = await fs.promises.readdir(d.dir);
    names = all.filter((n) => !own.has(n)); // after the read: a run is in `own` before its folder is made
  } catch {
    return; // no run yet
  }
  for (const n of names) {
    const why = await removeRunDir(path.join(d.dir, n), tries);
    if (why) d.log?.(`eval/run: the folder an earlier run left, ${n}, is not removed yet (it may hold a sign-in): ${why}`);
  }
}

const defaultKill = (child: ChildProcess) => {
  child.kill('SIGKILL');
};

/** Add one spend message to a run's total; anything malformed is ignored. */
export function addSpend(t: EvalSpend, m: unknown): boolean {
  const s = (m as EvalSpendMessage | undefined)?.evalSpent;
  if (!s || typeof s !== 'object') return false;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const d = { usd: n(s.usd), in: n(s.in), out: n(s.out), cr: n(s.cr), cw: n(s.cw) };
  t.usd += d.usd;
  t.in += d.in;
  t.out += d.out;
  t.cr += d.cr;
  t.cw += d.cw;
  t.calls++;
  const model = typeof s.model === 'string' && MODEL.test(s.model) ? s.model : 'unknown';
  const mm = (t.models[model] ??= { usd: 0, in: 0, out: 0, cr: 0, cw: 0 });
  mm.usd += d.usd;
  mm.in += d.in;
  mm.out += d.out;
  mm.cr += d.cr;
  mm.cw += d.cw;
  return true;
}

/** The route: `eval/run`. */
export function evalRunsRpcHandlers(d: EvalRunsDeps): Record<string, RpcHandler> {
  const running = new Set<string>();
  const dirs = new Set<string>();
  // What a daemon that stopped in the middle of a run left may hold its sign-ins: gone at the next start, not at the next eval.
  void sweepRuns(d, dirs, 40);
  return {
    'eval/run': async (caller, body, signal) => {
      if ((d.mode?.() ?? 'on') === 'off') throw new RpcRefused('eval/run: off on this machine (daemon.json evalRuns)', 403);
      const req = readEvalRequest(body);
      const cred = d.credential(caller.session);
      if (!cred) throw new RpcRefused(`eval/run: session ${caller.session} has no Claude credential the daemon holds (an agent the portal started this turn has one; after a daemon restart, ask again in your next turn)`, 403);
      const root = d.root ?? CODE_ROOT;
      const script = path.join(root, EVAL_SCRIPTS[req.script].file);
      if (!fs.existsSync(script)) throw new RpcRefused(`eval/run: ${EVAL_SCRIPTS[req.script].file} is not in this machine's FF Factory code yet (it ships with the deploy of the commit that adds it)`, 404);
      if (running.has(caller.session)) throw new RpcRefused('eval/run: this session already has an eval running', 409);
      running.add(caller.session);
      try {
        const both: Credentials = { ...cred };
        let agyExe: string | undefined;
        if (EVAL_SCRIPTS[req.script].agy) {
          if (!('CLAUDE_CODE_OAUTH_TOKEN' in cred)) throw new RpcRefused(`eval/run: ${req.script} needs a Claude subscription token, and this session runs on an API key`, 403);
          const no = d.signInRefusal ? d.signInRefusal() : 'this machine does not say who can read its run folders';
          if (no) throw new RpcRefused(`eval/run: ${req.script} does not run here: ${no}`, 403);
          agyExe = d.agyPath?.();
          if (!agyExe) throw new RpcRefused("eval/run: this machine's copy of the Antigravity CLI is not in place yet; try again in a minute", 503);
          if (!d.agySignIn) throw new RpcRefused(`eval/run: ${req.script} is not available on this machine`, 503);
          both.FF_TRIAL_AGY_SIGNIN = await d.agySignIn(caller, req.script);
          if (signal?.aborted) throw new RpcRefused('eval/run: the call was dropped before the run started', 409);
        }
        return await run(d, caller, req, root, script, both, agyExe, dirs, signal);
      } finally {
        running.delete(caller.session);
      }
    },
  };
}

/** The stdin line: the session's Claude credential, and for moveTrial the Google sign-in (scripts/evalToken.ts). */
type Credentials = { CLAUDE_CODE_OAUTH_TOKEN?: string; ANTHROPIC_API_KEY?: string; FF_TRIAL_AGY_SIGNIN?: string };

async function run(d: EvalRunsDeps, caller: Caller, req: EvalRequest, root: string, script: string, cred: Credentials, agyExe: string | undefined, dirs: Set<string>, signal?: AbortSignal): Promise<EvalResult> {
  const { FF_TRIAL_AGY_SIGNIN: signIn, ...claude } = cred;
  const secrets = [...Object.values(claude), ...(signIn ? signInSecrets(signIn) : [])];
  await sweepRuns(d, dirs, 1);
  const id = `${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${randomBytes(3).toString('hex')}`;
  const dir = path.join(d.dir, id);
  dirs.add(id);
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'claude'), { recursive: true });
  const argv = [...req.args];
  req.arms.forEach((a, i) => {
    const f = path.join(dir, `arm-${i}.txt`);
    fs.writeFileSync(f, a.text);
    argv.push('--arm', `${a.name}=${f}`);
  });
  const jsonFile = path.join(dir, 'result.json');
  if (req.json) argv.push('--json', jsonFile);
  const spend: EvalSpend = { usd: 0, in: 0, out: 0, cr: 0, cw: 0, calls: 0, models: {} };
  const started = Date.now();
  d.log?.(`eval/run ${id}: ${req.script} ${argv.join(' ')} for ${caller.session}${caller.sandbox ? ` in ${caller.sandbox}` : ''}, cap $${req.maxUsd}`);
  const child = spawn(d.node ?? process.execPath, ['--import', pathToFileURL(path.join(root, 'scripts', 'evalToken.ts')).href, script, ...argv], {
    cwd: dir,
    env: { ...evalEnv(d.env ?? process.env, dir, req.maxUsd), ...(agyExe ? { FF_TRIAL_AGY: agyExe } : {}) },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(`${JSON.stringify(cred)}\n`);
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (c: string) => (stdout = (stdout + c).slice(-4 * OUTPUT_TAIL)));
  child.stderr?.setEncoding('utf8').on('data', (c: string) => (stderr = (stderr + c).slice(-4 * OUTPUT_TAIL)));
  let stopped: EvalResult['stopped'];
  const stop = (why: NonNullable<EvalResult['stopped']>) => {
    if (stopped || child.exitCode !== null) return;
    stopped = why;
    d.log?.(`eval/run ${id}: stopping (${why}) at $${spend.usd.toFixed(2)}`);
    void (d.killTree ?? defaultKill)(child);
  };
  child.on('message', (m) => {
    if (addSpend(spend, m) && spend.usd >= req.maxUsd) stop('cap');
  });
  const timer = setTimeout(() => stop('time'), d.maxRunMs ?? MAX_RUN_MS);
  // Someone may turn a fence off while the sign-ins are on disk.
  const fence = signIn ? setInterval(() => d.signInRefusal?.() && stop('fence'), 250) : undefined;
  const onAbort = () => stop('caller');
  signal?.addEventListener('abort', onAbort);
  const code = await new Promise<number | null>((resolve) => {
    child.on('error', (e) => {
      stderr += `\n${e.message}`;
      resolve(null);
    });
    child.on('exit', (c) => resolve(c));
  });
  clearTimeout(timer);
  clearInterval(fence);
  signal?.removeEventListener('abort', onAbort);
  let json: string | undefined;
  try {
    json = req.json && fs.existsSync(jsonFile) ? maskAll(fs.readFileSync(jsonFile, 'utf8'), secrets) : undefined;
  } catch {
    json = undefined;
  }
  const result: EvalResult = {
    id,
    script: req.script,
    code,
    ...(stopped ? { stopped } : {}),
    stdout: tail(maskAll(stdout, secrets)),
    stderr: tail(maskAll(stderr, secrets)),
    ...(json !== undefined ? { json } : {}),
    spend,
    maxUsd: req.maxUsd,
    ms: Date.now() - started,
  };
  d.log?.(`eval/run ${id}: ended ${code}${stopped ? ` (${stopped})` : ''} after ${Math.round(result.ms / 1000)} s, ${spend.calls} model call(s), $${spend.usd.toFixed(2)}`);
  if (spend.usd > 0 || spend.calls > 0) d.charge(caller, result);
  const left = await removeRunDir(dir);
  dirs.delete(id);
  if (left) d.log?.(`eval/run ${id}: its folder ${dir} could not be removed (${left}); the next run removes it`);
  return result;
}
