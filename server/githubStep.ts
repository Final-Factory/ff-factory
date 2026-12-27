/**
 * One step of a deploy or set-up script that talks to GitHub (w11642, docs/vault.md 13.10): with the portal's vault token
 * first, then, when there is none or the step fails with it, once more with the login this computer already has. So a vault
 * that is locked, gone or holds a bad token never stops a deploy. Every step says which login it used, in lines that start
 * "github login: <step>:" and end "(w11642)".
 *
 *   node server/githubStep.ts "<step>" -- git fetch origin      (scripts/update-steps.ps1; the config is FFSB_CONFIG's)
 *
 * The token is read by a child process (server/deployToken.ts) with a time limit, so code there that breaks or hangs costs
 * the token, never the step. It goes in the environment of the one command. Bash has the same in deploy/vm/guest/lib.sh
 * (github_step). No npm package is imported: the updater runs before npm ci.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { markOnlyEnv } from '../shared/gitCredential.ts';

export const STEP_TAG = '(w11642)';
/** How long the vault may take to answer. */
const TOKEN_TIMEOUT_MS = 20_000;

type Env = Record<string, string | undefined>;
export type StepToken = { label: string; env: Record<string, string> } | { missing: string };

export function parseAnswer(text: string): StepToken {
  const [first = '', ...rest] = text.split('\n').filter(Boolean);
  if (first.startsWith('missing ')) return { missing: first.slice(8) };
  const env = Object.fromEntries(rest.filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  if (!first.startsWith('token ') || !env.GH_TOKEN) return { missing: 'the vault reader gave no answer' };
  return { label: first.slice(6), env };
}

/** The vault token of the portal whose config.json this is (undefined: the one FFSB_CONFIG or this checkout names). */
export function readToken(config: string | undefined, prior: Env = process.env, o: { cli?: string; timeoutMs?: number } = {}): StepToken {
  const r = spawnSync(process.execPath, [o.cli ?? path.join(import.meta.dirname, 'deployToken.ts')], {
    env: { ...prior, ...(config ? { FFSB_CONFIG: config } : {}), FF_TOKEN_FD: '3' },
    stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    windowsHide: true,
    timeout: o.timeoutMs ?? TOKEN_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  const text = (r.output?.[3] as string | null | undefined) ?? '';
  if (r.status === 0 && text) return parseAnswer(text);
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return { missing: 'the vault did not answer in time' };
  return { missing: `the vault reader failed (${r.error?.message ?? `exit ${r.status ?? r.signal}`})` };
}

export interface StepOptions {
  /** What the step is, for the log: "app: fetch". */
  step: string;
  log: (line: string) => void;
  /** The token, or why there is none; readToken(config). */
  token: () => StepToken;
  /** The environment the command would have had. */
  env?: Env;
}

/** What git noted it asked its helpers (MARKED_GITHUB_HELPER). */
const asked = (mark: string): string => {
  try {
    return fs.readFileSync(mark, 'utf8');
  } catch {
    return '';
  }
};

/** The passes of a step, in order; `end` logs how one went and says whether the step is over. */
function* passes(o: StepOptions): Generator<{ env: Env; end: (ok: boolean) => void }, void, void> {
  const say = (s: string) => o.log(`github login: ${o.step}: ${s} ${STEP_TAG}`);
  const base = o.env ?? process.env;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-ghstep-'));
  // Git runs its helpers in a shell of its own on Windows too: forward slashes.
  const mark = (n: string) => path.join(dir, n).replaceAll('\\', '/');
  try {
    let why: string;
    const t = o.token();
    if ('missing' in t) why = t.missing;
    else {
      const m = mark('vault');
      let ok: boolean | undefined;
      yield { env: { ...base, ...t.env, FF_GITHUB_MARK: m }, end: (r) => void (ok = r) };
      const said = asked(m);
      if (ok) return say(said ? `vault token ${t.label}` : `no login asked for (a public repository); vault token ${t.label} was ready`);
      why = said.includes('erase') ? `GitHub refused vault token ${t.label}` : `it failed with vault token ${t.label}${said ? '' : ', which was not asked for'}`;
    }
    say(`FALLBACK to this computer's own login: ${why}`);
    const m = mark('own');
    let ok: boolean | undefined;
    yield { env: { ...base, ...markOnlyEnv(base), FF_GITHUB_MARK: m }, end: (r) => void (ok = r) };
    const said = asked(m);
    if (ok) say(said.includes('store') ? "this computer's own login" : 'no login asked for (a public repository)');
    else say(said ? "failed with this computer's own login too" : 'failed, and no login was asked for');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs the step: `run` once or twice, until `ok`. A `run` that throws (a time limit) ends the step. */
export function githubStepSync<R>(o: StepOptions, run: (env: Env) => R, ok: (r: R) => boolean): R {
  let last!: R;
  for (const p of passes(o)) p.end(ok((last = run(p.env))));
  return last;
}

export async function githubStep<R>(o: StepOptions, run: (env: Env) => Promise<R>, ok: (r: R) => boolean): Promise<R> {
  let last!: R;
  for (const p of passes(o)) p.end(ok((last = await run(p.env))));
  return last;
}

if (import.meta.main) {
  const [step, dashes, cmd, ...args] = process.argv.slice(2);
  if (!step || dashes !== '--' || !cmd) {
    console.error('usage: node server/githubStep.ts "<step>" -- <command> [arguments]');
    process.exit(2);
  }
  const r = githubStepSync(
    { step, log: (l) => console.log(l), token: () => readToken(undefined) },
    (env) => spawnSync(cmd, args, { env: env as NodeJS.ProcessEnv, stdio: 'inherit', windowsHide: true }),
    (x) => x.status === 0,
  );
  if (r.error) console.error(r.error.message);
  process.exit(r.status ?? 1);
}
