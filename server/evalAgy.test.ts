// w11759: who is given the Google sign-in for `ff-eval moveTrial` (server/evalAgy.ts), and which one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agents } from './agents.ts';
import type { Config } from './config.ts';
import { evalAgyRpc, type EvalAgyCaller } from './evalAgy.ts';
import { Identity } from './identity.ts';
import { MachineManager } from './machines.ts';
import { SessionManager } from './sessions.ts';
import { Store } from './store.ts';
import { poolLimits } from './tokenPool.ts';
import { Vault, newKeyText, setVaultContext, type VaultContext } from './vault.ts';
import type { Requester, SessionInfo, WorkItem } from '../shared/types.ts';

const bundle = (n: string) => JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from(JSON.stringify({ n })).toString('base64') } });

function ctxOf(t: { after: (fn: () => void) => void }, owners: string[]): VaultContext {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-evalagy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'vault.key');
  fs.writeFileSync(file, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file }) });
  for (const o of owners) vault.add({ name: `agy-${o}`, kind: 'antigravity', value: bundle(o), owner: o, share: 'owner' });
  return { vault, payer: () => 'ben', onProblem: () => {}, onGithubMissing: () => {}, limits: () => poolLimits(undefined) } as unknown as VaultContext;
}
const worker = (o: Partial<EvalAgyCaller> = {}): EvalAgyCaller => ({ session: 's1', sandboxWorker: true, open: ['w1'], untrusted: [], person: 'lothsahn', ...o });

test("w11759: a worker's trial gets its own person's Google sign-in, logged by name and never by value", (t) => {
  const ctx = ctxOf(t, ['ben', 'lothsahn']);
  const lines: string[] = [];
  const got = JSON.parse(evalAgyRpc({ script: 'moveTrial' }, worker({ log: (l) => lines.push(l) }), ctx)) as { bundle: string };
  assert.equal(got.bundle, bundle('lothsahn'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /agy-lothsahn .*moveTrial, session s1 on w1/);
  assert.ok(!lines[0].includes('"files"') && !lines[0].includes(Buffer.from(JSON.stringify({ n: 'lothsahn' })).toString('base64')));
});

test('w11759: everyone and everything else is refused', (t) => {
  const ctx = ctxOf(t, ['ben', 'lothsahn']);
  const refused = (args: Record<string, unknown>, c: EvalAgyCaller, re: RegExp, x: VaultContext | undefined = ctx) => assert.throws(() => evalAgyRpc(args, c, x), re);
  for (const script of ['promptEval', 'ownerAckEval', '', 7, undefined]) refused({ script }, worker(), /gets a Google sign-in/);
  refused({ script: 'moveTrial' }, worker({ sandboxWorker: false }), /worker in a sandbox/);
  refused({ script: 'moveTrial' }, worker({ untrusted: ['w9'] }), /players' text \(w9\)/);
  refused({ script: 'moveTrial' }, worker({ open: [] }), /no open request/);
  refused({ script: 'moveTrial' }, worker({ person: undefined }), /nobody's accounts/);
  // Another person's sign-in, kept to its owner, is never the answer.
  refused({ script: 'moveTrial' }, worker(), /no Antigravity sign-in|no Google sign-in/, ctxOf(t, ['ben']));
});

test("w11759: the portal answers a daemon's eval_agy from the session's own requests, and only for a session on that machine", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-evalagy-p-'));
  const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
  const cfg = {
    dataDir: dir, sandboxRoot: dir, standingRoot: path.join(dir, '_agents'), repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') }, defaultBase: 'main',
    models: ['opus'], defaultModel: 'opus', protectedPaths: [], limits: { maxSessions: 30, maxUnity: 0, maxSandboxes: 0, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false }, worker: { permissionMode: 'bypassPermissions', effort: 'low' }, unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => [{ ...LOTH, role: 'owner', portal: true }] as never));
  agents.boot();
  setVaultContext(ctxOf(t, ['lothsahn']));
  t.after(async () => {
    setVaultContext(undefined);
    agents.orchestrators.close();
    clearInterval(agents.placeAgainTick);
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const at = '2026-12-01T00:00:00.000Z';
  const info = (id: string, o: Partial<SessionInfo> = {}) =>
    ({ id, kind: 'worker', title: id, status: 'idle', permissionMode: 'default', createdAt: at, lastActivityAt: at, turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'm1', machineSandbox: 'agent1', requestedBy: LOTH, ...o }) as unknown as SessionInfo;
  const all = new Map([info('mine'), info('done'), info('player'), info('none'), info('nightly', { kind: 'standing', standingId: 'n' } as never)].map((s) => [s.id, s]));
  for (const s of all.values()) store.putSession(s);
  const work = (id: string, session: string, o: Partial<WorkItem> = {}) =>
    store.putWork({ id, title: id, brief: 'x', priority: 'normal', keys: [], requestedBy: LOTH, requesters: [], humanAsked: true, status: 'active', createdAt: at, updatedAt: at, sessionIds: [session], links: [], log: [], ...o } as unknown as WorkItem);
  work('w1', 'mine');
  work('w2', 'done', { status: 'done' });
  work('w3', 'player');
  work('w4', 'player', { status: 'done', source: { kind: 'discord-bug', untrusted: true } } as never);
  work('w5', 'nightly');
  const x = machines as unknown as {
    handle: (id: string) => unknown;
    reply: (machine: string, msg: Record<string, unknown>) => Promise<{ ok: boolean; text: string }>;
    answer: (machine: string, msg: Record<string, unknown>) => Promise<void>;
    post: (machine: string, msg: { text: string }) => void;
    answered: { seen: Map<string, unknown> };
  };
  x.handle = (id) => (all.has(id) ? { info: all.get(id) } : undefined);
  const ask = (sessionId: string, on = 'm1', script = 'moveTrial') => x.reply(on, { type: 'rpc', id: 'r', sessionId, method: 'eval_agy', args: { script } });

  const ok = await ask('mine');
  assert.equal(ok.ok, true, ok.text);
  assert.deepEqual(JSON.parse(ok.text), { bundle: bundle('lothsahn') });
  // The answer goes out and is not kept; another call's is, as before.
  const sent: string[] = [];
  x.post = (_m, msg) => void sent.push(msg.text);
  await x.answer('m1', { type: 'rpc', id: 'r1', sessionId: 'mine', method: 'eval_agy', args: { script: 'moveTrial' } });
  assert.deepEqual(JSON.parse(sent[0]), { bundle: bundle('lothsahn') });
  assert.equal(x.answered.seen.size, 0);
  await x.answer('m1', { type: 'rpc', id: 'r2', sessionId: 'mine', method: 'no_such_call', args: {} });
  assert.equal(x.answered.seen.size, 1);
  for (const [r, why] of [
    [await ask('mine', 'm2'), /unknown session/],
    [await ask('gone'), /unknown session/],
    [await ask('mine', 'm1', 'promptEval'), /gets a Google sign-in/],
    [await ask('done'), /no open request/],
    [await ask('none'), /no open request/],
    [await ask('player'), /players' text \(w4\)/],
    [await ask('nightly'), /worker in a sandbox/],
  ] as const) {
    assert.equal(r.ok, false);
    assert.match(r.text, why);
  }
});
