// ff-eval's preload (w8920; machine/evalRuns.ts): a model eval the daemon runs for a worker gets that worker's Claude credential
// on its stdin, as one JSON line, never in its starting environment block, its argv or a file. This module reads it before the
// eval's own code loads and keeps it in this process's memory (process.env, which a child is then started with: the Agent SDK
// hands it to claude on a pipe where server/tokenPipe.ts can, in its environment on Windows).
//
//   node --import ./scripts/evalToken.ts scripts/promptEval.ts ...   (with FF_EVAL_CREDENTIAL=stdin)
//
// Without FF_EVAL_CREDENTIAL=stdin it does nothing, so a person's own `node scripts/promptEval.ts` runs on their login as before.
import fs from 'node:fs';

/** The credentials an eval run may be given (the ones server/tokenPipe.ts PIPED_CREDENTIALS pipes). */
export const EVAL_CREDENTIALS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'] as const;

/**
 * The second sign-in one eval gets (w11759, scripts/moveTrialEval.ts): the vault value of a Google sign-in, beside the Claude
 * credential and never instead of it. The daemon sends it to that script alone (machine/evalRuns.ts).
 */
export const EVAL_AGY_SIGN_IN = 'FF_TRIAL_AGY_SIGNIN';

type EvalFields = Partial<Record<(typeof EVAL_CREDENTIALS)[number] | typeof EVAL_AGY_SIGN_IN, string>>;

/** The credential line's fields this process takes, from the text on its stdin; anything else is ignored. */
export function credentialsFrom(raw: string): EvalFields {
  const j = JSON.parse(raw.trim() || '{}') as Record<string, unknown>;
  const out: EvalFields = {};
  for (const name of [...EVAL_CREDENTIALS, EVAL_AGY_SIGN_IN] as const) if (typeof j[name] === 'string' && j[name]) out[name] = j[name] as string;
  return out;
}

if (process.env.FF_EVAL_CREDENTIAL === 'stdin') {
  delete process.env.FF_EVAL_CREDENTIAL;
  const got = credentialsFrom(fs.readFileSync(0, 'utf8'));
  if (!EVAL_CREDENTIALS.some((name) => got[name])) {
    process.stderr.write('eval: no Claude credential came on stdin\n');
    process.exit(2);
  }
  Object.assign(process.env, got);
}
