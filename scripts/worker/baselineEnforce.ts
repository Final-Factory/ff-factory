/**
 * The baseline runner's ENFORCE step on Windows (w7327; docs/worker-install.md "The baseline runner (w7248)"). The runner
 * (baselineRunner.ps1, SYSTEM, hourly) runs this under effective mode enforce only, with the node the fetched commit's own
 * server/agentNodePin.ts pins, from the code it extracted into its admin-only folder:
 *
 *   node <Dir>\code\<sha>\scripts\worker\baselineEnforce.ts --dir <Dir> --sha <sha> --log <Dir>\enforce.log
 *
 * It makes at most two of the installer's existing administrator steps, each only when the machine is off the fetched code,
 * and each from inputs no worker can write (the folder is Administrators' and SYSTEM's; a SYSTEM task's registration is
 * only an administrator's to make):
 * - E2 `read-log-task add <SID>`: the registered FFFactoryReadLog task, once readLogTaskVerdict says it runs as SYSTEM from
 *   the admin-only folder, with its own SID (from its `--serve ffw-readlog <SID>` argument, checked by SID_RE), when its
 *   helper is not the one the fetched winReadLog.cs builds, or its folder is not admin-only. A missing task, or one a user
 *   runs, is the update's prompt's, never this step's: it only refreshes what a person approved.
 * - E1 `baseline-runner add <machine>`: the runner refreshed to the fetched commit's, `machine=` from runner.conf, when its
 *   hash differs from the installed one and it parses. Last, so the run's words are out before the task is re-registered.
 * Nothing needed (the common hour) runs nothing: installReadLogTask ends and restarts the read log's server, so it is never
 * run when current. No firewall, key, dev-drive or removal step: those keep the prompt (w7327).
 *
 * Prints one line the runner copies into its status: `FFW-ENFORCE nothing-needed`, or
 * `FFW-ENFORCE made=<kind:name; ...> skipped=<kind:why; ...> failed=<kind:why; ...>`.
 *
 * Elevated, this module imports only node's own modules and the ELEVATED_CODE files (baselineEnforce.test.ts).
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SID_RE, type ElevatedStep } from './elevatedCheck.ts';
import { baselineStep, readLogStep, runElevatedSteps } from './elevatedRun.ts';
import { MACHINE_RE } from './baselineRunner.ts';
import { elevatedTools, readLogTaskReadPs, readLogTaskVerdict, stepEnv, systemDirectory } from './readLogTask.ts';
import { READ_LOG_SESSION, READ_LOG_TASK } from '../../machine/readLogNames.ts';

/** The files this module and the runner's enforce branch need besides ELEVATED_CODE's (the static import test reads them). */
export const RUNNER_ENFORCE_CODE = ['scripts/worker/baselineEnforce.ts'];

const RUNNER_NAME_RE = /^runner-([0-9a-f]{12})\.ps1$/;
const LOG_MAX = 200_000;

/** What the planner reads, each only when it needs it; the real ones are below, tests give their own. */
export type EnforceReaders = {
  /** runner.conf's text. */
  conf: () => string | undefined;
  /** The names in the runner's folder that are runner-<12 hex>.ps1: the installed runner (one, once refreshes finish). */
  runners: () => string[];
  /** The first 12 hex of the SHA-256 of the fetched commit's baselineRunner.ps1; undefined when it has none. */
  candidateRunner: () => string | undefined;
  /** Whether that file parses as PowerShell (read only when it differs from the installed runner). */
  candidateParses: () => { ok: boolean; why: string };
  /** What readLogTaskReadPs printed for the FFFactoryReadLog task. */
  taskStdout: () => string;
  /** The first 12 hex of the SHA-256 of the fetched commit's machine/winReadLog.cs (as csHelper names a build); undefined when it has none. */
  helper: () => string | undefined;
};

/** The two steps enforce makes. */
export type EnforceStep = Extract<ElevatedStep, { kind: 'read-log-task' | 'baseline-runner' }>;

export type EnforcePlan = {
  /** In the order they run: the read log's task first, the runner last. */
  steps: EnforceStep[];
  /** What each step makes, by kind (its `made=` words). */
  names: Partial<Record<EnforceStep['kind'], string>>;
  /** What was due but left alone, and why: `kind:why`. */
  skipped: string[];
};

/** The task's own `--serve ffw-readlog <SID>` arguments in its XML (base64 in readLogTaskReadPs' FFW-TASK line), and its program's file name. */
function registeredTask(stdout: string): { sid?: string; exe?: string } {
  const b64 = /^FFW-TASK (\S*)$/m.exec(stdout)?.[1];
  if (b64 === undefined) return {};
  const x = Buffer.from(b64, 'base64').toString('utf8');
  const actions = /<Actions\b[^>]*>([\s\S]*)<\/Actions>/.exec(x)?.[1] ?? '';
  const a = [...actions.matchAll(/<Arguments>\s*([^<]*?)\s*<\/Arguments>/g)].map((m) => /^--serve\s+(\S+)\s+(\S+)$/.exec(m[1]!));
  const cmd = [...actions.matchAll(/<Command>\s*([^<]*?)\s*<\/Command>/g)].map((m) => m[1]!.replace(/&quot;/g, '"').replace(/^"(.*)"$/, '$1'));
  const one = a.length === 1 ? a[0] : undefined;
  return { ...(one && one[1] === READ_LOG_SESSION && SID_RE.test(one[2]!) ? { sid: one[2]! } : {}), ...(cmd.length === 1 ? { exe: path.win32.basename(cmd[0]!).toLowerCase() } : {}) };
}

/**
 * Which of E1 and E2 are due. Pure but for the readers. E2 comes first and E1 last (a run that re-registers the runner's own
 * task should have done everything else).
 */
export function planEnforce(r: EnforceReaders): EnforcePlan {
  const steps: EnforceStep[] = [];
  const names: EnforcePlan['names'] = {};
  const skipped: string[] = [];

  // E2: only the installer's task (verdict ok, or only its folder off), refreshed with the SID it already carries
  const stdout = r.taskStdout();
  const v = readLogTaskVerdict(stdout);
  if (v.ok || v.drift === 'folder-not-admin-only') {
    const helper = r.helper();
    const t = registeredTask(stdout);
    if (!helper) skipped.push('read-log-task:the fetched code has no machine/winReadLog.cs');
    else if (!t.sid) skipped.push('read-log-task:the registered task\'s account is not a SID');
    else if (!v.ok || t.exe !== `ffreadlog-${helper}.exe`) {
      steps.push({ kind: 'read-log-task', action: 'add', sid: t.sid });
      names['read-log-task'] = `ffreadlog-${helper}`;
    }
  }

  // E1: the fetched runner, when it is not the installed one and it parses
  const cand = r.candidateRunner();
  if (!cand) skipped.push('baseline-runner:the fetched code has no scripts/worker/baselineRunner.ps1');
  else {
    const have = r.runners();
    if (!(have.length === 1 && have[0] === `runner-${cand}.ps1`)) {
      const machine = /^machine=(\S+)\s*$/m.exec(r.conf() ?? '')?.[1];
      if (!machine || !MACHINE_RE.test(machine)) skipped.push('baseline-runner:runner.conf names no machine');
      else {
        const p = r.candidateParses();
        if (!p.ok) skipped.push(`baseline-runner:the fetched runner does not parse${p.why ? ` (${p.why})` : ''}`);
        else {
          steps.push({ kind: 'baseline-runner', action: 'add', machine });
          names['baseline-runner'] = `runner-${cand}`;
        }
      }
    }
  }
  return { steps, names, skipped };
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 300);

/** The printed result line. */
export function enforceLine(made: string[], skipped: string[], failed: string[]): string {
  if (!made.length && !skipped.length && !failed.length) return 'FFW-ENFORCE nothing-needed';
  return `FFW-ENFORCE made=${made.map(oneLine).join('; ')} skipped=${skipped.map(oneLine).join('; ')} failed=${failed.map(oneLine).join('; ')}`;
}

const sha12 = (bytes: Buffer | string) => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12);

/** The readers over this folder and this commit's code. PowerShell and its environment are System32's, as worker.ts's readLogTaskThere. */
export function realReaders(dir: string, sha: string, d: { sys?: string } = {}): EnforceReaders {
  const code = path.join(dir, 'code', sha);
  const candidate = path.join(code, 'scripts', 'worker', 'baselineRunner.ps1');
  const source = path.join(code, 'machine', 'winReadLog.cs');
  const ps = (script: string, extra: Record<string, string> = {}) => {
    const sys = d.sys ?? systemDirectory();
    if (!sys) throw new Error('could not find the System32 folder Windows loaded kernel32.dll from');
    const psExe = elevatedTools(sys).powershell;
    return spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 120_000, env: { ...stepEnv(sys), ...extra } });
  };
  const read = (f: string) => {
    try {
      return fs.readFileSync(f);
    } catch {
      return undefined;
    }
  };
  return {
    conf: () => read(path.join(dir, 'runner.conf'))?.toString('utf8'),
    runners: () => fs.readdirSync(dir).filter((f) => RUNNER_NAME_RE.test(f)),
    candidateRunner: () => {
      const b = read(candidate);
      return b ? sha12(b) : undefined;
    },
    // the file's path goes in the environment, never into the script's text
    candidateParses: () => {
      const r = ps("$t = $null; $e = $null; [void][Management.Automation.Language.Parser]::ParseFile($env:FFW_PARSE, [ref]$t, [ref]$e); if ($e -and $e.Count) { 'FFW-PARSE-ERR ' + $e[0].Message; exit 1 }; 'FFW-PARSE-OK'", { FFW_PARSE: candidate });
      return { ok: r.status === 0 && /^FFW-PARSE-OK$/m.test(r.stdout ?? ''), why: oneLine(/^FFW-PARSE-ERR (.*)$/m.exec(r.stdout ?? '')?.[1] ?? r.stderr ?? '') };
    },
    taskStdout: () => ps(readLogTaskReadPs(READ_LOG_TASK)).stdout ?? '',
    // csHelper hashes the source read as utf8 text
    helper: () => {
      try {
        return sha12(fs.readFileSync(source, 'utf8'));
      } catch {
        return undefined;
      }
    },
  };
}

/** The log kept to a size: the older half goes once it passes LOG_MAX. */
function trimLog(log: string): void {
  try {
    if (fs.statSync(log).size > LOG_MAX) fs.writeFileSync(log, fs.readFileSync(log).subarray(-LOG_MAX / 2));
  } catch {
    // none yet
  }
}

/**
 * Plans, then runs the steps in this process (it is SYSTEM already, from the runner's admin-only folder: no protected copy to
 * make) with elevatedRun.ts's own runElevatedSteps, `--check enforce`. Resolves to the line to print.
 */
export async function enforceRun(o: { dir: string; sha: string; log: string; readers?: EnforceReaders; readLog?: typeof readLogStep; baseline?: typeof baselineStep }): Promise<string> {
  const plan = planEnforce(o.readers ?? realReaders(o.dir, o.sha));
  if (!plan.steps.length) {
    if (plan.skipped.length) fs.appendFileSync(o.log, `${new Date().toISOString()} enforce ${o.sha}: nothing run; skipped ${plan.skipped.join('; ')}\n`);
    return enforceLine([], plan.skipped, []);
  }
  trimLog(o.log);
  fs.appendFileSync(o.log, `${new Date().toISOString()} enforce ${o.sha}: running ${plan.steps.map((s) => `${s.kind} ${s.action}`).join(', ')}\n`);
  const made: string[] = [];
  const failed: string[] = [];
  const mark = (kind: 'read-log-task' | 'baseline-runner', r: { ok: boolean; why: string }) => {
    if (r.ok) made.push(`${kind}:${plan.names[kind] ?? ''}`);
    else failed.push(`${kind}:${r.why}`);
  };
  const before = fs.statSync(o.log).size;
  const code = await runElevatedSteps(plan.steps, o.log, {
    check: 'enforce',
    readLog: async (s, note) => {
      const r = await (o.readLog ?? readLogStep)(s, note);
      mark('read-log-task', r);
      return r;
    },
    baseline: async (s, note) => {
      const r = await (o.baseline ?? baselineStep)(s, note);
      mark('baseline-runner', r);
      return r;
    },
  });
  // a step the check refused, or one that threw outside its own handling: the log has its FAILED line
  if (code === 1) failed.push(`steps:${/^FAILED: (.*)$/m.exec(fs.readFileSync(o.log).subarray(before).toString('utf8'))?.[1] ?? 'exit 1'}`);
  return enforceLine(made, plan.skipped, failed);
}

const real = (f: string) => {
  try {
    return fs.realpathSync(f).toLowerCase();
  } catch {
    return path.resolve(f).toLowerCase();
  }
};

/** `--dir <Dir> --sha <40 hex> --log <file in Dir>`, and this file where the runner extracted that commit's code. Throws otherwise. */
export function parseEnforceArgs(argv: string[], here = path.dirname(fileURLToPath(import.meta.url))): { dir: string; sha: string; log: string } {
  const o: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k !== '--dir' && k !== '--sha' && k !== '--log') throw new Error(`unexpected argument "${k}"`);
    if (v === undefined || k.slice(2) in o) throw new Error(`${k} needs one value`);
    o[k.slice(2)] = v;
  }
  const { dir, sha, log } = o;
  if (!dir || !sha || !log) throw new Error('usage: baselineEnforce.ts --dir <folder> --sha <40 hex> --log <file>');
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`"${sha}" is not a commit sha`);
  if (!path.win32.isAbsolute(dir)) throw new Error(`"${dir}" is not an absolute folder`);
  const norm = (p: string) => path.win32.normalize(p).replace(/[\\/]+$/, '').toLowerCase();
  if (norm(here) !== norm(path.win32.join(dir, 'code', sha, 'scripts', 'worker'))) throw new Error(`${here} is not ${dir}\\code\\${sha}\\scripts\\worker`);
  if (norm(path.win32.dirname(log)) !== norm(dir)) throw new Error(`${log} is not a file in ${dir}`);
  return { dir, sha, log };
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  try {
    if (process.platform !== 'win32') throw new Error('this step is for Windows only (Linux and macOS enforce is not on: review w7275 N1)');
    const a = parseEnforceArgs(process.argv.slice(2));
    process.stdout.write(`${await enforceRun(a)}\n`);
  } catch (e) {
    process.stderr.write(`ffw-enforce: ${(e as Error).message}\n`);
    process.exitCode = 2;
  }
}
