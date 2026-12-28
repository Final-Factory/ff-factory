/**
 * w11759: the Google sign-in for one eval, `ff-eval moveTrial` (machine/evalRuns.ts, scripts/moveTrialEval.ts): the move trial of w11755
 * talks to the real Claude Code and the real agy in one scratch portal, and a session's launch spec carries only one of the two.
 *
 * The caller's daemon asks for it (`eval_agy` on `rpc`) and hands it to that script alone, from its own deployed code, on the script's
 * stdin; the worker gets the run's output with the sign-in masked. So this decides who may start such a run, not what it does:
 * - the script is on the list here too, whatever the daemon asks;
 * - a sandbox worker with an open request: no standing agent, no session between requests;
 * - never a session whose requests quote players' text (`source.untrusted`), as for reading transcripts (w4528);
 * - the sign-in is the one an agy run for that session's person would get now (agySessionEnv: their pool setting, holds and caps).
 * The hand-out is logged with the account's name, never its value.
 */
import { agySessionEnv } from './secrets.ts';
import { vaultContext, type VaultContext } from './vault.ts';

/** The evals that get it. */
export const AGY_EVALS: readonly string[] = ['moveTrial'];

export interface EvalAgyCaller {
  session: string;
  /** A worker in a machine's sandbox, not a standing agent. */
  sandboxWorker: boolean;
  /** Its open requests. */
  open: string[];
  /** Its requests, of any status, that quote players' text. */
  untrusted: string[];
  /** Whose accounts its work runs on. */
  person: string | undefined;
  log?: (line: string) => void;
}

/** The answer to `eval_agy`: `{ bundle }` as JSON text, or an Error with why not. */
export function evalAgyRpc(args: Record<string, unknown>, c: EvalAgyCaller, ctx: VaultContext | undefined = vaultContext()): string {
  const script = typeof args.script === 'string' ? args.script : '';
  if (!AGY_EVALS.includes(script)) throw new Error(`no eval "${script.slice(0, 40)}" gets a Google sign-in`);
  if (!c.sandboxWorker) throw new Error('only a worker in a sandbox may run it');
  if (c.untrusted.length) throw new Error(`this session read players' text (${c.untrusted.join(', ')}), so it may not run it`);
  if (!c.open.length) throw new Error('this session has no open request to run it for');
  if (!c.person) throw new Error("nobody's accounts are named for this session's request");
  if (!ctx) throw new Error('this portal has no vault');
  const a = agySessionEnv(c.person, 'the chat-move trial', ctx, false, undefined, ctx.poolOf?.(c.person) ?? c.person);
  c.log?.(`eval_agy: ${a.account} given to the daemon for ff-eval ${script}, session ${c.session} on ${c.open.join(', ')}`);
  return JSON.stringify({ bundle: a.env.FF_AGY_BUNDLE });
}
