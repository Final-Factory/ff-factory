/**
 * `ff-eval` (w8920, docs/evals.md): run a model eval on this worker's own Claude login, through the daemon (machine/evalRuns.ts).
 *
 *   ff-eval promptEval --trials 5 --json "$TMPDIR/eval.json" [--arm name=file]... [--only S1,S5] [--model opus] [--effort medium]
 *   ff-eval ownerAckEval [model]
 *   ff-eval moveTrial [--context handOff|resume | --long 90000]   (w11759: on your person's Google sign-in too)
 *   ff-eval --max-usd 30 promptEval ...      (the run's spend cap: $20 unless named, at most $60)
 *
 * The daemon runs the script from this machine's installed FF Factory code (the deployed commit, not your checkout) on the
 * credential of your session's launch spec, which never comes here: this shell gets the run's output, its --json result and
 * what it spent, which is charged to your request. An --arm file is read here and its text sent; --json is written here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { RpcRefused, RpcTimedOut, RpcUnavailable, rpcAvailable, rpcCallLong } from './daemonRpc.ts';
import { isMainModule } from './isMain.ts';
import { MAX_RUN_MS, type EvalResult } from './evalRuns.ts';

export const USAGE = `usage: ff-eval [--max-usd <dollars>] <script> [args]
  ff-eval promptEval --trials 5 --json <out.json> [--arm name=file]... [--only S1,S5] [--model m] [--effort e]
  ff-eval ownerAckEval [model]
  ff-eval moveTrial [--context handOff|resume | --long <characters>]
Runs the eval on your session's Claude login, in the daemon, from this machine's deployed FF Factory code (docs/evals.md).`;

/** What the command line asks for: the call's body, and where the --json result goes here. */
export interface EvalCall {
  body: { script: string; args: string[]; arms: { name: string; text: string }[]; json: boolean; maxUsd?: number };
  jsonOut?: string;
}

/** Read the command line (reading --arm files with `read`); throws an Error with the reason when it is wrong. */
export function parseEvalArgs(argv: string[], read: (f: string) => string = (f) => fs.readFileSync(f, 'utf8')): EvalCall {
  const a = [...argv];
  let maxUsd: number | undefined;
  while (a[0]?.startsWith('--')) {
    const flag = a.shift()!;
    if (flag === '--max-usd') {
      maxUsd = Number(a.shift());
      if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw new Error('--max-usd is a number of dollars');
    } else if (flag === '--help' || flag === '-h') throw new Error(USAGE);
    else throw new Error(`unknown option ${flag}\n${USAGE}`);
  }
  const script = a.shift();
  if (!script) throw new Error(USAGE);
  const args: string[] = [];
  const arms: { name: string; text: string }[] = [];
  let jsonOut: string | undefined;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--arm') {
      const spec = a[++i] ?? '';
      const eq = spec.indexOf('=');
      if (eq < 1) throw new Error('--arm is name=file');
      arms.push({ name: spec.slice(0, eq), text: read(spec.slice(eq + 1)) });
    } else if (a[i] === '--json') {
      jsonOut = a[++i];
      if (!jsonOut) throw new Error('--json needs a file');
    } else if (a[i] === '--max-usd') {
      maxUsd = Number(a[++i]);
      if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw new Error('--max-usd is a number of dollars');
    } else if (a[i] === '--dump') {
      throw new Error('--dump calls no model: run `node scripts/promptEval.ts --dump <file>` in your own checkout');
    } else args.push(a[i]);
  }
  return { body: { script, args, arms, json: !!jsonOut, ...(maxUsd !== undefined ? { maxUsd } : {}) }, ...(jsonOut ? { jsonOut } : {}) };
}

/** One line of what a run spent. */
export function spendLine(r: Pick<EvalResult, 'spend' | 'maxUsd' | 'ms' | 'stopped' | 'id'>): string {
  const s = r.spend;
  const k = (n: number) => `${Math.round(n / 1000)}k`;
  const why = r.stopped === 'cap' ? ', stopped at its cap' : r.stopped === 'time' ? ', stopped at its time limit' : r.stopped === 'fence' ? ', stopped: a fence was turned off on this machine' : r.stopped === 'caller' ? ', stopped: the call was dropped' : '';
  return `ff-eval: run ${r.id}: ${s.calls} model call(s), $${s.usd.toFixed(2)} of a $${r.maxUsd} cap, tokens in ${k(s.in)} out ${k(s.out)} cache read ${k(s.cr)} cache write ${k(s.cw)}, ${Math.round(r.ms / 1000)} s${why}; charged to your request`;
}

export async function evalMain(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let call: EvalCall;
  try {
    call = parseEvalArgs(argv);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 2;
  }
  let asks: boolean;
  try {
    asks = rpcAvailable(env);
  } catch (e) {
    process.stderr.write(`ff-eval: ${(e as Error).message}\n`);
    return 2;
  }
  if (!asks) {
    process.stderr.write('ff-eval: no daemon to ask (FF_DAEMON_RPC and FF_DAEMON_TOKEN are set only in an FF Factory agent\'s shell); in your own shell run the script with node\n');
    return 2;
  }
  let r: EvalResult;
  try {
    r = await rpcCallLong<EvalResult>('eval/run', call.body as unknown as Record<string, unknown>, env, MAX_RUN_MS + 10 * 60_000);
  } catch (e) {
    const why = e instanceof RpcRefused || e instanceof RpcUnavailable || e instanceof RpcTimedOut ? e.message : String(e);
    process.stderr.write(`ff-eval: ${why}\n`);
    return 2;
  }
  if (r.stdout) process.stdout.write(r.stdout.endsWith('\n') ? r.stdout : `${r.stdout}\n`);
  if (r.stderr) process.stderr.write(r.stderr.endsWith('\n') ? r.stderr : `${r.stderr}\n`);
  if (call.jsonOut) {
    if (r.json !== undefined) {
      fs.mkdirSync(path.dirname(path.resolve(call.jsonOut)), { recursive: true });
      fs.writeFileSync(call.jsonOut, r.json);
      process.stderr.write(`ff-eval: wrote ${call.jsonOut}\n`);
    } else process.stderr.write('ff-eval: the run wrote no --json result\n');
  }
  process.stderr.write(`${spendLine(r)}\n`);
  return exitCodeOf(r);
}

/** The run's own exit code. moveTrial's 1 means "something was lost", so a run that did not get to its RESULT line is 2, never 1. */
export function exitCodeOf(r: Pick<EvalResult, 'script' | 'code' | 'stopped' | 'stdout'>): number {
  if (r.script === 'moveTrial' && (r.stopped || r.code === null || !/^RESULT: /m.test(r.stdout))) return 2;
  return r.code ?? 1;
}

/** Write the ff-eval shim (sh, and .cmd for Windows) into `bin`, starting this file with `node`. */
export function installEvalShim(bin: string, node = process.execPath, nodeArgs = process.execArgv.filter((a) => /strip-types|transform-types/.test(a)), script = import.meta.filename): void {
  const fwd = (p: string) => p.replace(/\\/g, '/');
  const q = (s: string) => `"${s.replace(/(["$`\\])/g, '\\$1')}"`;
  fs.mkdirSync(bin, { recursive: true });
  const sh = path.join(bin, 'ff-eval');
  fs.writeFileSync(`${sh}.tmp`, `#!/bin/sh\n# FF Factory: a model eval on this worker's Claude login, run by the daemon (machine/evalCli.ts, w8920). Written by the machine daemon at start.\nexec ${[fwd(node), ...nodeArgs, fwd(script)].map(q).join(' ')} "$@"\n`);
  fs.chmodSync(`${sh}.tmp`, 0o755);
  fs.renameSync(`${sh}.tmp`, sh);
  fs.writeFileSync(`${sh}.cmd`, `@echo off\r\nrem FF Factory: a model eval on this worker's Claude login (machine/evalCli.ts, w8920).\r\n${[node, ...nodeArgs, script].map((s) => `"${s}"`).join(' ')} %*\r\n`);
}

if (isMainModule(import.meta.filename)) {
  evalMain(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: Error) => {
      process.stderr.write(`ff-eval: ${e.message}\n`);
      process.exit(2);
    },
  );
}
