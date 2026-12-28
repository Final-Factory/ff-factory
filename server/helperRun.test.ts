import './orchestratorsTestKit.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Options, query } from '@anthropic-ai/claude-agent-sdk';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { agyQuery } from './agyQuery.ts';
import { sdkJudge } from './bugThreads.ts';
import { CardCritic, sdkCardCritic } from './cardCritic.ts';
import { MasterRouter, sdkRouteModel } from './masterRouter.ts';
import { helperTurn, type HelperDeps, type HelperSpend } from './helperRun.ts';
import { AGY_TOKEN_FILE } from './opsAgyProxy.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { Vault, newKeyText, setVaultContext, type VaultContext } from './vault.ts';
import type { Config } from './config.ts';
import type { Requester, UserInfo } from '../shared/types.ts';

/** w11737: the card critic, master router and bug-thread judge on Claude-only, Gemini-only and mixed account pools. */

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'testdata', 'fakeAcpAgent.mjs');
const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' }];
const CLAUDE = 'sk-ant-oat01-loth-1-' + 'a'.repeat(50);
const BUNDLE = JSON.stringify({ v: 1, files: { [AGY_TOKEN_FILE]: Buffer.from(JSON.stringify({ token: { access_token: 'a', refresh_token: 'r' } })).toString('base64') } });
const GEMINI = 'gemini-4-neon';

interface Call {
  runtime: 'claude' | 'agy';
  prompt: string;
  options: Options;
}
type Say = (c: Call) => AsyncIterable<unknown>;

async function* answer(result: string): AsyncGenerator<unknown> {
  yield { type: 'assistant', message: { content: [{ type: 'text', text: result }] } };
  yield { type: 'result', subtype: 'success', result, total_cost_usd: 0.01, modelUsage: { m: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 3, cacheCreationInputTokens: 2, costUSD: 0.01 } } };
}

interface Pool {
  pool: ('claude' | 'agy')[];
  list?: string[];
  config?: Record<string, unknown>;
  gemini?: string;
  claudeUsedUp?: boolean;
}

/** A portal with this pool; `calls` are the runs its helper roles started. */
function world(t: TestContext, o: Pool, say: Say) {
  const dir = tmpDir('ffsb-helper-');
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  if (o.pool.includes('claude')) vault.add({ name: 'vault-loth-1', kind: 'claude', owner: 'lothsahn', value: CLAUDE, share: 'owner' });
  if (o.pool.includes('agy')) vault.add({ name: 'agy-loth', kind: 'antigravity', owner: 'lothsahn', value: BUNDLE, share: 'owner' });
  const soon = new Date(Date.now() + 3_600_000).toISOString();
  const ctx: VaultContext = {
    vault,
    payer: () => 'lothsahn',
    agyPath: () => 'agy',
    usageOf: () => ({ available: true, asOf: new Date().toISOString(), models: [], session: { label: '5-hour', percent: o.claudeUsedUp ? 100 : 5, resetsAt: soon }, weekly: { label: 'Weekly', percent: 5, resetsAt: soon } }),
  };
  setVaultContext(ctx);
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'develop',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, ...(o.gemini ? { gemini: o.gemini } : {}) },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    ...o.config,
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const agents = new Agents(cfg, store, sessions, new MachineManager(cfg, store, sessions), new Identity(cfg, () => PEOPLE));
  agents.boot();
  if (o.list) store.putSettings({ modelLists: { lothsahn: { chat: { primary: o.list.slice(0, 1), fallback: o.list.slice(1) } } } } as never);
  t.after(async () => {
    setVaultContext(undefined);
    agents.orchestrators.close();
    sessions.stopAll();
    store.flush();
    await store.saved();
    removeTmp(dir);
  });
  const calls: Call[] = [];
  const logs: string[] = [];
  const spent: Parameters<HelperSpend>[] = [];
  const runtime = (name: Call['runtime']) =>
    (({ prompt, options }: { prompt: string | AsyncIterable<{ message: { content: string } }>; options: Options }) =>
      (async function* () {
        let text = '';
        if (typeof prompt === 'string') text = prompt;
        else for await (const m of prompt) text += m.message.content;
        const c: Call = { runtime: name, prompt: text, options };
        calls.push(c);
        // agy answers a stream only: a string would start a session and ask nothing.
        if (name === 'agy') assert.notEqual(typeof prompt, 'string');
        yield* say(c);
      })()) as unknown as typeof query;
  const deps: HelperDeps = { ...agents.helperDeps, log: (l) => logs.push(l), claude: runtime('claude'), agy: runtime('agy') };
  return { dir, cfg, deps, calls, logs, spent, onSpend: ((...a) => void spent.push(a)) as HelperSpend };
}
type World = ReturnType<typeof world>;

const ASK = { question: 'Which color?', about: 'The button', options: [{ label: 'Red' }, { label: 'Blue' }] } as never;
const INPUT = { title: 'Crash', report: 'It crashes', earlier: [], owner: 'Lothsahn', message: 'Confirmed, a real bug' };
const HELD = [
  { id: 'ff', name: 'Final Factory' },
  { id: 'other', name: 'Other Game' },
];

/** The three roles: how each is called, an answer its caller accepts, its Claude model and what the caller makes of it. */
const ROLES = [
  { role: 'card-critic', model: 'haiku', reply: '{"ok": false, "reason": "unclear"}', run: async (w: World) => (await new CardCritic(sdkCardCritic(w.cfg, w.deps, w.onSpend), () => {}).review('s1', 'lothsahn', ASK)).ok, good: false, onFailure: true },
  { role: 'master-router', model: 'haiku', reply: '{"projects": ["ff"], "sure": true, "why": "it fits"}', run: async (w: World) => (await new MasterRouter(sdkRouteModel(w.cfg, w.deps, w.onSpend), () => {}).route('lothsahn', 'the belts jam', HELD, {})).projects.join(), good: 'ff', onFailure: '' },
  { role: 'bug-thread-judge', model: 'judge-model', reply: '{"acknowledged": true, "reason": "said so"}', run: async (w: World) => (await sdkJudge(w.cfg, w.deps, () => 'judge-model', w.onSpend)(INPUT, 'lothsahn')).acknowledged, good: true, onFailure: 'throws' },
];

const POOLS: { name: string; o: Pool; on: 'claude' | 'agy' }[] = [
  { name: 'a Claude-only pool', o: { pool: ['claude'] }, on: 'claude' },
  { name: 'a Claude-only pool, Gemini first in the list', o: { pool: ['claude'], list: [GEMINI, 'opus'] }, on: 'claude' },
  { name: 'a Gemini-only pool', o: { pool: ['agy'] }, on: 'agy' },
  { name: 'a Gemini-only pool, only Claude in the list', o: { pool: ['agy'], list: ['opus'] }, on: 'agy' },
  { name: 'a Gemini-only pool with agentProvider agy', o: { pool: ['agy'], config: { agentProvider: 'agy' } }, on: 'agy' },
  { name: 'a mixed pool, Claude first', o: { pool: ['claude', 'agy'], list: ['opus', GEMINI] }, on: 'claude' },
  { name: 'a mixed pool, Gemini first', o: { pool: ['claude', 'agy'], list: [GEMINI, 'opus'] }, on: 'agy' },
  { name: 'a mixed pool, Claude first but used up', o: { pool: ['claude', 'agy'], list: ['opus', GEMINI], claudeUsedUp: true }, on: 'agy' },
];

for (const r of ROLES) {
  for (const p of POOLS) {
    test(`w11737: the ${r.role} on ${p.name} runs on ${p.on}`, async (t) => {
      const w = world(t, p.o, () => answer(r.reply));
      assert.equal(await r.run(w), r.good, w.logs.join('\n'));
      assert.equal(w.calls.length, 1);
      const { runtime, prompt, options } = w.calls[0]!;
      assert.equal(runtime, p.on);
      assert.ok(prompt.length > 20);
      assert.deepEqual([options.tools, options.allowedTools, options.maxTurns, options.persistSession, options.settingSources], [[], [], 1, false, []]);
      assert.equal(options.mcpServers, undefined);
      const env = options.env!;
      if (p.on === 'claude') {
        assert.equal(options.model, r.model);
        assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, CLAUDE);
        assert.equal(env.FF_AGY_BUNDLE, undefined);
      } else {
        assert.equal(options.model, GEMINI);
        assert.equal(env.FF_AGY_BUNDLE, BUNDLE);
        assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
        assert.equal(env.FF_AGY_HOME, undefined, 'a sign-in folder of its own');
        assert.notEqual(options.cwd, w.dir, 'never the data folder');
        assert.equal(env.CLAUDE_CONFIG_DIR, options.cwd, 'no marketplace plugins');
        assert.equal(fs.existsSync(options.cwd!), false, 'its folder is gone');
      }
      const [usd, models, login, account] = w.spent[0]!;
      assert.deepEqual([usd, models, login], [0.01, { m: { in: 10, out: 5, cr: 3, cw: 2, usd: 0.01 } }, 'lothsahn']);
      assert.match(account ?? '', p.on === 'agy' ? /agy-loth/ : /vault-loth-1/);
      assert.match(w.logs.join('\n'), new RegExp(`^helper ${r.role} for lothsahn: answered on ${p.on === 'agy' ? 'Gemini' : 'Claude'} \\(${options.model}, `));
    });
  }

  test(`w11737: a tool call on Gemini ends the ${r.role}'s run and its answer is not used`, async (t) => {
    const w = world(t, { pool: ['claude', 'agy'], list: [GEMINI, 'opus'] }, async function* () {
      yield { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } };
      yield* answer(r.reply);
    });
    assert.equal(await r.run(w).catch(() => 'throws'), r.onFailure);
    assert.match(w.logs.join('\n'), /FAILED \(Gemini called Bash/);
    await r.run(w).catch(() => undefined);
    assert.deepEqual(w.calls.map((c) => c.runtime), ['agy', 'agy'], 'agy itself is fine');
  });

  test(`w11737: Gemini failing sends the ${r.role}'s next turn to Claude, and back to Gemini when only that can run`, async (t) => {
    const fail: Say = (c) => (c.runtime === 'agy' ? (async function* () { throw new Error('quota exhausted'); })() : answer(r.reply));
    const w = world(t, { pool: ['claude', 'agy'], list: [GEMINI, 'opus'] }, fail);
    assert.equal(await r.run(w).catch(() => 'throws'), r.onFailure);
    assert.equal(await r.run(w), r.good);
    assert.deepEqual(w.calls.map((c) => c.runtime), ['agy', 'claude']);
    const only = world(t, { pool: ['agy'] }, fail);
    await r.run(only).catch(() => undefined);
    await r.run(only).catch(() => undefined);
    assert.deepEqual(only.calls.map((c) => c.runtime), ['agy', 'agy']);
  });
}

test('w11737: config orchestrator.gemini "off" keeps a list without Gemini on Claude', async (t) => {
  const w = world(t, { pool: ['claude', 'agy'], list: ['opus'], gemini: 'off', claudeUsedUp: true }, () => answer('x'));
  await assert.rejects(helperTurn(w.cfg, w.deps, { role: 'r', login: 'lothsahn', claudeModel: 'haiku', system: 's', prompt: 'p', timeoutMs: 1000 }));
  assert.equal(w.calls.length, 0);
});

test('w11737: an empty pool starts nothing', async (t) => {
  const w = world(t, { pool: [] }, () => answer('x'));
  await assert.rejects(helperTurn(w.cfg, w.deps, { role: 'r', login: 'lothsahn', claudeModel: 'haiku', system: 's', prompt: 'p', timeoutMs: 1000 }));
  assert.equal(w.calls.length, 0);
});

test('w11737: the time limit ends a turn on either runtime', async (t) => {
  for (const pool of ['claude', 'agy'] as const) {
    const w = world(t, { pool: [pool] }, async function* (c) {
      await new Promise((_, no) => c.options.abortController!.signal.addEventListener('abort', () => no(new Error('aborted'))));
      yield undefined;
    });
    const keep = setTimeout(() => {}, 5000); // the limit's own timer does not hold the process
    await assert.rejects(helperTurn(w.cfg, w.deps, { role: 'r', login: 'lothsahn', claudeModel: 'haiku', system: 's', prompt: 'p', timeoutMs: 50 }), /no answer within 0.05 s/);
    clearTimeout(keep);
  }
});

test('w11737: the real agy adapter answers a helper turn, refuses its tools and stops on the time limit', async (t) => {
  const w = world(t, { pool: ['agy'] }, () => answer('unused'));
  const log = path.join(w.dir, 'acp.log');
  const agy = agyQuery({
    tmpDir: w.dir,
    spawn: (_cmd, args, o) => spawn(process.execPath, [FAKE, ...args], { cwd: o.cwd, env: { ...o.env, FAKE_ACP_LOG: log }, stdio: 'pipe' }),
  }) as unknown as typeof query;
  const turn = (prompt: string, timeoutMs = 60_000) => helperTurn(w.cfg, { ...w.deps, agy }, { role: 'r', login: 'lothsahn', claudeModel: 'haiku', system: 'BE STRICT', prompt, timeoutMs });
  assert.ok((await turn('hello')).length > 0);
  assert.match(fs.readFileSync(log, 'utf8'), /BE STRICT/);
  await assert.rejects(turn('tool'), /Gemini called/);
  await assert.rejects(turn('unasked {"command":"ls"}'), /Gemini called/);
  await assert.rejects(turn('slow', 3000), /no answer within 3 s/);
});
