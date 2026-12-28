// What a model eval spends (w8920), for the route that runs it on a worker's token (ff-eval, machine/evalRuns.ts): each model
// call's cost and tokens go to the daemon over the IPC channel it opened, which totals them, charges them to the worker's
// request and ends the run at its cap. FF_EVAL_MAX_USD is that cap here too: the eval stops itself before its next call once
// it is reached, and evalBudgetLeft() bounds one call (the Agent SDK's maxBudgetUsd). Run by a person in their own shell, with
// neither set, both do nothing but count.

export interface EvalTokens {
  in: number;
  out: number;
  cr: number;
  cw: number;
}

/** One model call's spend, as it crosses to the daemon. */
export interface EvalSpendMessage {
  evalSpent: { usd: number; model?: string } & EvalTokens;
}

let total = 0;

const cap = (): number | undefined => {
  const v = Number(process.env.FF_EVAL_MAX_USD);
  return Number.isFinite(v) && v > 0 ? v : undefined;
};

/** The Agent SDK result's usage as tokens: input, output, cache reads, cache writes. */
export function tokensOf(u: Record<string, number> | undefined): EvalTokens {
  return { in: u?.input_tokens ?? 0, out: u?.output_tokens ?? 0, cr: u?.cache_read_input_tokens ?? 0, cw: u?.cache_creation_input_tokens ?? 0 };
}

/** What this eval has spent so far, in dollars. */
export const evalTotal = () => total;

/** What is left of the cap, for one call's maxBudgetUsd; undefined when there is no cap. */
export function evalBudgetLeft(): number | undefined {
  const c = cap();
  return c === undefined ? undefined : Math.max(0.01, c - total);
}

/** Record one model call's spend and tell the daemon; true once the cap is reached. For an eval with something to clean up first. */
export async function evalRecord(usd: number, tokens: EvalTokens, model?: string): Promise<boolean> {
  const d = Number.isFinite(usd) && usd > 0 ? usd : 0;
  total += d;
  const msg: EvalSpendMessage = { evalSpent: { usd: d, ...tokens, ...(model ? { model } : {}) } };
  if (process.send && process.connected) await new Promise<void>((resolve) => process.send!(msg, undefined, {}, () => resolve()));
  const c = cap();
  return c !== undefined && total >= c;
}

/**
 * Record one model call's spend: told to the daemon when it started this eval (awaited, so the message is out before an exit),
 * and the eval ends with exit code 3 once the cap is reached.
 */
export async function evalSpent(usd: number, tokens: EvalTokens, model?: string): Promise<void> {
  if (await evalRecord(usd, tokens, model)) {
    process.stderr.write(`eval: the spend cap of $${cap()!.toFixed(2)} is reached ($${total.toFixed(2)} spent): stopping\n`);
    process.exit(3);
  }
}
