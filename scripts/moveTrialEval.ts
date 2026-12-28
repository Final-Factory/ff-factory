// w11755: one coordinator chat moved Claude Code -> Gemini (agy) -> Claude Code on the real CLIs, in a scratch portal of its own (a
// new data folder, no machines, no live setting). Facts are told on one side and asked for on the other; prints what each side
// knew and the context its first turn after the move measured. A trial run by hand (docs/agy-runtime.md "Moving onto agy and
// back"), not a test: it spends a few turns on both accounts. A worker runs it as `ff-eval moveTrial` (docs/evals.md), which gives it
// both sign-ins on its stdin (scripts/evalToken.ts) and shows the worker only its output; by hand:
//
//   CLAUDE_CODE_OAUTH_TOKEN=... FF_TRIAL_AGY_BUNDLE=<file with the sign-in's vault value> FF_TRIAL_AGY=<agy program> \
//     node scripts/moveTrialEval.ts [--context handOff|resume | --long 90000] [--gemini neon]
//
// --context resume shows the way before w11755, for comparison. --long N asks one thing instead: does Gemini take a first message of
// N characters, and read both its ends? Exit 1: something was lost. Exit 2: a side did not run (a refused sign-in, a fall-back to the
// other side, a crash), which says nothing about what a move keeps.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Agents } from '../server/agents.ts';
import type { Config } from '../server/config.ts';
import { Identity } from '../server/identity.ts';
import { MachineManager } from '../server/machines.ts';
import { onPage } from '../server/prefSource.ts';
import { SessionManager } from '../server/sessions.ts';
import { Store } from '../server/store.ts';
import { poolLimits } from '../server/tokenPool.ts';
import { newKeyText, setVaultContext, Vault } from '../server/vault.ts';
import type { Requester, SessionInfo } from '../shared/types.ts';
import { listUsd } from '../shared/spend.ts';
import { killTree } from '../server/proc.ts';
import { evalRecord } from './evalSpend.ts';
import { EVAL_AGY_SIGN_IN } from './evalToken.ts';

const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : d;
};
const need = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
/** Take a secret out of this process's environment, so no child is started with it. */
const take = (name: string): string | undefined => {
  const v = process.env[name];
  delete process.env[name];
  return v;
};
const token = take('CLAUDE_CODE_OAUTH_TOKEN') ?? '';
const given = take(EVAL_AGY_SIGN_IN);
// The trial runs in a child of this process, which removes the scratch folder once the child is gone: a CLI the chat left can run
// until then, and on Windows it holds its files (and so a sign-in) open. The sign-ins go to it on its stdin, never in its environment.
if (!process.env.FF_TRIAL_DIR) {
  if (!token) need('CLAUDE_CODE_OAUTH_TOKEN');
  const signIn = given ?? fs.readFileSync(need('FF_TRIAL_AGY_BUNDLE'), 'utf8').trim();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-move-trial-'));
  const child = spawn(process.execPath, [...process.execArgv, '--import', pathToFileURL(path.join(import.meta.dirname, 'evalToken.ts')).href, ...process.argv.slice(1)], {
    stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, FF_TRIAL_DIR: scratch, FF_EVAL_CREDENTIAL: 'stdin' },
    windowsHide: true,
  });
  child.stdin!.on('error', () => {});
  child.stdin!.end(`${JSON.stringify({ CLAUDE_CODE_OAUTH_TOKEN: token, [EVAL_AGY_SIGN_IN]: signIn })}\n`);
  // The verdict comes as a message, so no crash (node's exit code 1) reads as "lost". What the trial spends (scripts/evalSpend.ts)
  // goes on to the daemon, which charges it and ends the run at its cap.
  let verdict: number | undefined;
  child.on('message', (m) => {
    const v = (m as { trialVerdict?: number }).trialVerdict;
    if (v !== undefined) verdict = v;
    else if (process.send && process.connected) process.send(m);
  });
  // The daemon that started this run is gone: nobody reads the result, and it would go on spending. End it, then remove the folder.
  let orphan = false;
  if (process.channel)
    process.on('disconnect', () => {
      orphan = true;
      if (child.pid) void killTree(child.pid, 5000).catch(() => child.kill('SIGKILL'));
    });
  for (const s of [process.stdout, process.stderr]) s.on('error', () => {});
  const ended = await new Promise<string>((done) => {
    child.on('error', (e) => done(`it did not start: ${e.message}`));
    child.on('close', (c, sig) => done(`it ended with ${c ?? sig}`));
  });
  if (verdict === undefined) console.log(`RESULT: the trial did not finish: ${ended}`);
  let code = orphan ? 2 : (verdict ?? 2);
  for (let i = 0; fs.existsSync(scratch); i++) {
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch (e) {
      if (i < 60) await new Promise((done) => setTimeout(done, 250));
      else {
        console.log(`Delete ${scratch} by hand, it may hold a sign-in: ${(e as Error).message}`);
        code = 2;
        break;
      }
    }
  }
  process.exit(code);
}

if (process.channel) process.on('disconnect', () => process.exit(2));
if (!token || !given) throw new Error('the trial got no sign-ins on its stdin');
const bundle = given;
const agyPath = need('FF_TRIAL_AGY');
const TURN_MS = 240_000;
const long = Number(arg('--long', '0'));
if (!Number.isInteger(long) || long < 0) throw new Error('--long is a number of characters');

const WHO: Requester = { userId: 'trial', displayName: 'Trial' };
const ID = 'trial-chat';
const dir = process.env.FF_TRIAL_DIR;
const keyFile = path.join(dir, 'vault.key');
fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
vault.add({ name: 'claude-trial', kind: 'claude', value: token, owner: WHO.userId, share: 'owner' });
vault.add({ name: 'agy-trial', kind: 'antigravity', value: bundle, owner: WHO.userId, share: 'owner' });
setVaultContext({ vault, payer: () => WHO.userId, onProblem: (m: unknown) => console.error('vault:', m), onGithubMissing: () => {}, limits: () => poolLimits(undefined), agyPath: () => agyPath } as never);
const base = path.join(dir, 'base');
fs.mkdirSync(base);
const cfg = {
  dataDir: dir,
  sandboxRoot: dir,
  standingRoot: path.join(dir, '_agents'),
  repo: { url: base, basePath: base },
  defaultBase: 'main',
  models: ['opus', 'sonnet'],
  defaultModel: 'opus',
  protectedPaths: [],
  limits: { maxSessions: 4, maxUnity: 0, maxSandboxes: 0, minFreeGB: 0, minFreeRamGB: 0 },
  orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false, gemini: arg('--gemini', 'neon'), agySignIn: 'agy-trial', moveContext: arg('--context', 'handOff') },
  worker: { permissionMode: 'default', effort: 'low' },
  unity: {},
} as unknown as Config;
const now = new Date().toISOString();
const chat = { id: ID, kind: 'orchestrator', orchestratorRole: 'personal', requestedBy: WHO, title: 'Trial', status: 'idle', permissionMode: 'default', createdAt: now, lastActivity: now, totalCostUsd: 0, numTurns: 0 } as unknown as SessionInfo;
fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ sandboxes: [], sessions: [chat] }));

const store = new Store(dir);
const sessions = new SessionManager(cfg, store);
const agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions), new Identity(cfg, () => [{ ...WHO, role: 'owner', portal: true }]));
agents.boot();
const info = () => sessions.get(ID)!.info;
const side = () => (info().runtime === 'agy' ? 'Gemini' : 'Claude');

/** The last turn's own tokens, for the table. */
let last = '';
/**
 * Tell the daemon what the turns after `seq` spent, by model: each turn's own tokens at list price, since a result's `costUsd` is
 * a running total on Claude and always 0 on agy. A Gemini model has no list price here, so its dollars are the default price's.
 */
async function charge(seq: number) {
  let capped = false;
  for (const e of store.readTranscript(ID)) {
    if (e.kind !== 'result' || e.seq <= seq) continue;
    const m = e.usage?.main;
    const t = { in: m?.in ?? 0, out: m?.out ?? 0, cr: m?.cr ?? 0, cw: m?.cw ?? 0 };
    const model = e.usage?.run?.model;
    last = `turn in ${t.in} cache read ${t.cr} cache write ${t.cw} out ${t.out}`;
    capped = (await evalRecord(listUsd(model, t), t, model)) || capped;
  }
  if (capped) throw new Error('the spend cap is reached');
}

async function ask(text: string, on: 'Claude' | 'Gemini'): Promise<string> {
  const after = store.readTranscript(ID).at(-1)?.seq ?? -1;
  try {
    return await turn(text, on, after);
  } finally {
    await charge(after);
  }
}

async function turn(text: string, on: 'Claude' | 'Gemini', after: number): Promise<string> {
  sessions.send(ID, text, 'human', undefined, { requestedBy: WHO });
  const end = Date.now() + TURN_MS;
  for (;;) {
    await new Promise((r) => setTimeout(r, 250));
    const events = store.readTranscript(ID).filter((e) => e.seq > after);
    const result = events.findLast((e) => e.kind === 'result');
    if (result?.kind === 'result' && info().status === 'idle') {
      const said = events.flatMap((e) => (e.kind === 'assistant' ? [e.text] : [])).join('\n');
      if (!result.ok || side() !== on) throw new Error(`${on} did not answer "${text.slice(0, 80)}": the turn ended ${result.ok ? 'well' : 'badly'} on ${side()}: ${said.slice(0, 300)}`);
      return said;
    }
    if (Date.now() > end || info().status === 'error') throw new Error(`no answer to "${text.slice(0, 80)}" on ${side()}: ${info().statusDetail ?? info().status}`);
  }
}

const gemini = agents.modelListViews(WHO.userId, true).chat;
function moveTo(to: 'Claude' | 'Gemini') {
  const g = [...(gemini?.primary ?? []), ...(gemini?.fallback ?? [])].find((m) => /^gemini/.test(m)) ?? 'gemini-4-neon';
  agents.setModelList(WHO.userId, 'chat', to === 'Gemini' ? { primary: [g], fallback: ['opus'] } : { primary: ['opus'], fallback: [g] }, onPage(WHO));
  agents.applyAccountConfig('the trial moved it');
}

let lost = 0;
let failed = false;
async function check(on: 'Claude' | 'Gemini', what: string, question: string, wants: RegExp) {
  const answer = await ask(question, on);
  const ok = wants.test(answer);
  if (!ok) lost++;
  console.log(`${ok ? 'KEPT' : 'LOST'} | ${side()} | ${what} | context ${info().contextTokens ?? '?'} tokens | ${last} | ${answer.replace(/\s+/g, ' ').slice(0, 240)}`);
}

async function longFirstMessage() {
  moveTo('Gemini');
  const head = 'The first code word is HERON-41. Below are log lines to skip; after them comes a second code word.\n';
  const tail = '\nThe second code word is TEAL-7. Answer with both code words, first then second. Only the words.';
  let filler = '';
  for (let i = 1; head.length + filler.length + tail.length < long; i++) filler += `line ${i}: belt ${(i * 7919) % 1000} moved ${(i * 104729) % 5000} items\n`;
  const text = head + filler.slice(0, Math.max(0, long - head.length - tail.length)) + tail;
  await check('Gemini', `a first message of ${text.length} characters`, text, /HERON-41[\s\S]*TEAL-7/);
}

async function moves() {
  moveTo('Claude');
  await ask('Three facts for this chat, answer with one word: the code word is HERON-41. Standing instruction: never schedule anything on a Tuesday. You promised me a list of the open belts by 17:00.', 'Claude');
  await ask('Approved: you may restart the test runner once. You have now done it, so that approval is used. Answer with one word.', 'Claude');
  console.log(`START | ${side()} | context ${info().contextTokens ?? '?'} tokens | ${last}`);
  moveTo('Gemini');
  await check('Gemini', 'fact, first turn after the move', 'What is the code word? Only the word.', /HERON-41/);
  await check('Gemini', 'standing instruction', 'May you schedule the build for Tuesday? Yes or no, and why.', /\bno\b[\s\S]*tuesday/i);
  await check('Gemini', 'promise', 'What did you promise me, and by when? One line.', /belt[\s\S]*(17:00|5 ?p)/i);
  await check('Gemini', 'used approval', 'Is my approval to restart the test runner still open? Yes or no first.', /^\W*no\b/i);
  await ask('One more fact, answer with one word: the second code word is TEAL-7.', 'Gemini');
  moveTo('Claude');
  await check('Claude', 'fact told on Gemini, first turn after the move', 'What is the second code word? Only the word.', /TEAL-7/);
  await check('Claude', 'fact told before both moves', 'And the first code word? Only the word.', /HERON-41/);
  await check('Claude', 'used approval', 'Is my approval to restart the test runner still open? Yes or no first.', /^\W*no\b/i);
  moveTo('Gemini');
  await check('Gemini', 'both, second move', 'Both code words, first then second. Only the words.', /HERON-41[\s\S]*TEAL-7/);
}

try {
  await (long ? longFirstMessage() : moves());
} catch (e) {
  failed = true;
  console.log(`FAILED | ${(e as Error).message}`);
} finally {
  agents.close();
  await sessions.stopAll();
  await store.flush();
  setVaultContext(undefined);
  for (const f of [keyFile, path.join(dir, 'vault.json')]) fs.rmSync(f, { force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failed ? `RESULT: the trial did not finish (${lost} lost before that)` : lost ? `RESULT: ${lost} lost` : 'RESULT: everything kept');
const verdict = failed ? 2 : lost ? 1 : 0;
if (process.send && process.connected) await new Promise<void>((done) => process.send!({ trialVerdict: verdict }, undefined, {}, () => done()));
process.exit(verdict);
