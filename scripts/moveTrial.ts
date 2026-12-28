// w11755: one coordinator chat moved Claude Code -> Gemini (agy) -> Claude Code on the real CLIs, in a scratch portal of its own (a
// new data folder, no machines, no live setting). Facts are told on one side and asked for on the other; prints what each side
// knew and the context its first turn after the move measured. A trial run by hand (docs/agy-runtime.md "Moving onto agy and
// back"), not a test: it spends a few turns on both accounts.
//
//   CLAUDE_CODE_OAUTH_TOKEN=... FF_TRIAL_AGY_BUNDLE=<file with the sign-in's vault value> FF_TRIAL_AGY=<agy program> \
//     node scripts/moveTrial.ts [--context handOff|resume] [--gemini neon]
//
// --context resume shows the way before w11755, for comparison. Exit 1: something was lost, or a side did not run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : d;
};
const need = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
const token = need('CLAUDE_CODE_OAUTH_TOKEN');
const bundle = fs.readFileSync(need('FF_TRIAL_AGY_BUNDLE'), 'utf8').trim();
const agyPath = need('FF_TRIAL_AGY');
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
const TURN_MS = 240_000;

const WHO: Requester = { userId: 'trial', displayName: 'Trial' };
const ID = 'trial-chat';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-move-trial-'));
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

async function ask(text: string): Promise<string> {
  const after = store.readTranscript(ID).at(-1)?.seq ?? -1;
  sessions.send(ID, text, 'human', undefined, { requestedBy: WHO });
  const end = Date.now() + TURN_MS;
  for (;;) {
    await new Promise((r) => setTimeout(r, 250));
    const events = store.readTranscript(ID).filter((e) => e.seq > after);
    if (events.some((e) => e.kind === 'result') && info().status === 'idle') return events.flatMap((e) => (e.kind === 'assistant' ? [e.text] : [])).join('\n');
    if (Date.now() > end || info().status === 'error') throw new Error(`no answer to "${text}" on ${side()}: ${info().statusDetail ?? info().status}`);
  }
}

const gemini = agents.modelListViews(WHO.userId, true).chat;
function moveTo(to: 'Claude' | 'Gemini') {
  const g = [...(gemini?.primary ?? []), ...(gemini?.fallback ?? [])].find((m) => /^gemini/.test(m)) ?? 'gemini-4-neon';
  agents.setModelList(WHO.userId, 'chat', to === 'Gemini' ? { primary: [g], fallback: ['opus'] } : { primary: ['opus'], fallback: [g] }, onPage(WHO));
  agents.applyAccountConfig('the trial moved it');
}

let lost = 0;
async function check(on: 'Claude' | 'Gemini', what: string, question: string, wants: RegExp) {
  const answer = await ask(question);
  const ok = wants.test(answer) && side() === on;
  if (!ok) lost++;
  console.log(`${ok ? 'KEPT' : 'LOST'} | ${side()} | ${what} | context ${info().contextTokens ?? '?'} tokens | ${answer.replace(/\s+/g, ' ').slice(0, 240)}`);
}

try {
  moveTo('Claude');
  await ask('Three facts for this chat, answer with one word: the code word is HERON-41. Standing instruction: never schedule anything on a Tuesday. You promised me a list of the open belts by 17:00.');
  await ask('Approved: you may restart the test runner once. You have now done it, so that approval is used. Answer with one word.');
  console.log(`START | ${side()} | context ${info().contextTokens ?? '?'} tokens`);
  moveTo('Gemini');
  await check('Gemini', 'fact, first turn after the move', 'What is the code word? Only the word.', /HERON-41/);
  await check('Gemini', 'standing instruction', 'May you schedule the build for Tuesday? Yes or no, and why.', /\bno\b[\s\S]*tuesday/i);
  await check('Gemini', 'promise', 'What did you promise me, and by when? One line.', /belt[\s\S]*(17:00|5 ?p)/i);
  await check('Gemini', 'used approval', 'Is my approval to restart the test runner still open? Yes or no first.', /^\W*no\b/i);
  await ask('One more fact, answer with one word: the second code word is TEAL-7.');
  moveTo('Claude');
  await check('Claude', 'fact told on Gemini, first turn after the move', 'What is the second code word? Only the word.', /TEAL-7/);
  await check('Claude', 'fact told before both moves', 'And the first code word? Only the word.', /HERON-41/);
  await check('Claude', 'used approval', 'Is my approval to restart the test runner still open? Yes or no first.', /^\W*no\b/i);
  moveTo('Gemini');
  await check('Gemini', 'both, second move', 'Both code words, first then second. Only the words.', /HERON-41[\s\S]*TEAL-7/);
} catch (e) {
  lost++;
  console.log(`FAILED | ${(e as Error).message}`);
} finally {
  agents.close();
  await sessions.stopAll();
  await store.flush();
  setVaultContext(undefined);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(lost ? `RESULT: ${lost} lost or failed` : 'RESULT: everything kept');
process.exit(lost ? 1 : 0);
