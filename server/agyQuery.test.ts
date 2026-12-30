import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSdkMcpServer, tool, type Options, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { agyCleanups, AGY_NO_MODEL, agyQuery, agyArgs, bridgeMcp, emptyTurnNudge, isAgyEnv, modelOptionFor, permissionRule, thoughtLevelFor, toolInputOf, toolNameOf, toolResultText, AGY_ASK_ALL, standingCallProblem } from './agyQuery.ts';
import { memoryGuard } from './orchestratorMemory.ts';
import { turnTroubleOf } from './ledgerRules.ts';
import { agentProviderFor, checkProviderConfig } from './config.ts';
import { CATALOG } from './launch.ts';
import { toolsOf } from './toolManifest.ts';
import { PINNED_AGY } from './uvGhPin.ts';
import { tmpDir } from './testTmp.ts';

/** w8912: sessions on the Antigravity CLI over ACP (server/agyQuery.ts), against a fake `agy acp` (testdata/fakeAcpAgent.mjs). */

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'testdata', 'fakeAcpAgent.mjs');
// As a sign-in made on the hub (Linux) holds it: the token, and agy's .config/antigravity beside it (w8946).
const BUNDLE = JSON.stringify({
  v: 1,
  files: {
    '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{"t":"x"}').toString('base64'),
    '.config/antigravity/credential-user-scope': Buffer.from('user').toString('base64'),
  },
});

/** Every session's clean-up so far has ended. */
const cleaned = async () => void (await Promise.all([...agyCleanups.values()].map((c) => c.done)));

function inputQueue() {
  const items: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  return {
    push(text: string) {
      items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '', uuid: `u-${text}` } as SDKUserMessage);
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (!items.length && !ended) await new Promise<void>((r) => (wake = r));
        if (!items.length) return;
        yield items.shift()!;
      }
    },
  };
}

function run(opts: Partial<Options> = {}, platform?: NodeJS.Platform) {
  const dir = tmpDir('agyq-');
  const logFile = path.join(dir, 'acp.log');
  const input = inputQueue();
  const q = agyQuery({
    tmpDir: dir,
    ...(platform ? { platform } : {}),
    spawn: (_cmd, args, o) => spawn(process.execPath, [FAKE, ...args], { cwd: o.cwd, env: { ...o.env, FAKE_ACP_LOG: logFile }, stdio: 'pipe' }),
  })({ prompt: input, options: { cwd: dir, env: { FF_AGY_BUNDLE: BUNDLE, CLAUDE_CODE_OAUTH_TOKEN: 'sk-should-not-pass', PATH: process.env.PATH ?? '' }, ...opts } as Options });
  const seen: SDKMessage[] = [];
  const it = q[Symbol.asyncIterator]();
  const until = async (pred: (m: SDKMessage) => boolean) => {
    for (;;) {
      const r = await it.next();
      if (r.done) throw new Error('the stream ended');
      seen.push(r.value);
      if (pred(r.value)) return r.value;
    }
  };
  const sent = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> }) : []);
  return { q, input, seen, until, sent, dir };
}

const isResult = (m: SDKMessage) => m.type === 'result';
const textOf = (m: SDKMessage) => (m as { result?: string }).result;

test('a turn on agy streams its words and ends with a result and idle, as Claude Code does', async () => {
  const r = run();
  const init = await r.until((m) => m.type === 'system');
  assert.equal((init as { session_id: string }).session_id, 'acp-1');
  r.input.push('hello');
  const res = await r.until(isResult);
  assert.equal(textOf(res), 'Hi there');
  assert.equal((res as { is_error: boolean }).is_error, false);
  const deltas = r.seen.filter((m) => m.type === 'stream_event').map((m) => (m as { event: { delta: { text: string } } }).event.delta.text);
  assert.deepEqual(deltas, ['Hi ', 'there']);
  const kinds = r.seen.filter((m) => m.type === 'assistant').flatMap((m) => (m as { message: { content: { type: string }[] } }).message.content.map((c) => c.type));
  assert.deepEqual(kinds, ['thinking', 'text']);
  const idle = await r.until((m) => m.type === 'system' && (m as { subtype?: string }).subtype === 'session_state_changed');
  assert.equal((idle as { state: string }).state, 'idle');
  assert.deepEqual(await r.q.getContextUsage(), { categories: [], totalTokens: 1234, maxTokens: 1000000, settings: {} } as never);
  r.q.close();
});

test('the sign-in reaches agy through --gemini-dir, never its environment, and no Claude token passes', async () => {
  const r = run();
  await r.until((m) => m.type === 'system');
  r.input.push('env');
  assert.equal(textOf(await r.until(isResult)), 'bundle=false claude=false signedIn=true');
  r.q.close();
});

test("a tool agy asks to run goes through the portal's guard and canUseTool; a refusal reaches agy as a rejection", async () => {
  const asked: string[] = [];
  let allow = true;
  const r = run({
    canUseTool: async (name, input) => {
      asked.push(`${name}:${String((input as { command?: string }).command)}`);
      return allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'no' };
    },
  });
  await r.until((m) => m.type === 'system');
  r.input.push('tool');
  assert.equal(textOf(await r.until(isResult)), 'ran it');
  const use = r.seen.find((m) => m.type === 'assistant' && JSON.stringify(m).includes('tool_use')) as { message: { content: { name: string; id: string }[] } };
  assert.equal(use.message.content[0].name, 'Bash');
  assert.ok(r.seen.some((m) => m.type === 'user' && JSON.stringify(m).includes('"tool_use_id":"t1"') && JSON.stringify(m).includes('clean')));
  allow = false;
  r.input.push('tool');
  assert.equal(textOf(await r.until(isResult)), 'not allowed');
  assert.deepEqual(asked, ['Bash:git status', 'Bash:git status']);
  r.q.close();
});

test('w8946: the session\'s permission mode and allowed tools answer before canUseTool, as Claude Code does', async () => {
  // A worker runs in bypassPermissions: the Neon planning worker 25592f94 asked a person to read its own request.
  const asked: string[] = [];
  const canUseTool = async (name: string, input: Record<string, unknown>) => {
    asked.push(name);
    return { behavior: 'allow' as const, updatedInput: input };
  };
  const bypass = run({ permissionMode: 'bypassPermissions', canUseTool, disallowedTools: ['mcp__ffsb'] });
  await bypass.until((m) => m.type === 'system');
  bypass.input.push('mcptool');
  assert.equal(textOf(await bypass.until(isResult)), 'ran it');
  const use = bypass.seen.find((m) => m.type === 'assistant' && JSON.stringify(m).includes('tool_use')) as { message: { content: { name: string }[] } };
  assert.equal(use.message.content[0].name, 'mcp__machine__read_work', 'the guards see Claude Code\'s name for the MCP tool');
  bypass.input.push('tool');
  assert.equal(textOf(await bypass.until(isResult)), 'ran it');
  assert.deepEqual(asked, []);
  bypass.q.close();

  // Default mode: a tool in allowedTools runs unasked, any other is asked; a disallowed one is refused even in bypass.
  const listed = run({ allowedTools: ['Read', 'mcp__machine'], canUseTool });
  await listed.until((m) => m.type === 'system');
  listed.input.push('mcptool');
  assert.equal(textOf(await listed.until(isResult)), 'ran it');
  listed.input.push('tool');
  assert.equal(textOf(await listed.until(isResult)), 'ran it');
  assert.deepEqual(asked, ['Bash']);
  listed.q.close();

  const fenced = run({ permissionMode: 'bypassPermissions', disallowedTools: ['mcp__machine'], canUseTool });
  await fenced.until((m) => m.type === 'system');
  fenced.input.push('mcptool');
  assert.equal(textOf(await fenced.until(isResult)), 'not allowed');
  assert.deepEqual(asked, ['Bash']);
  fenced.q.close();
});

test('w8946: agy MCP titles map to Claude Code names; permission rules match as Claude Code\'s do', () => {
  assert.equal(toolNameOf({ title: 'Run mcp_machine_read_work', kind: 'other' }), 'mcp__machine__read_work');
  assert.equal(toolNameOf({ title: 'mcp_machine_read_work' }, ['machine']), 'mcp__machine__read_work');
  assert.equal(toolNameOf({ title: 'Run mcp_unity_bridge_eval' }, ['unity_bridge', 'machine']), 'mcp__unity_bridge__eval');
  assert.equal(toolNameOf({ title: 'Run ls', kind: 'execute' }), 'Bash');
  // w8998: the shape agy 1.5.23 asked live on the portal: a shell-like call whose raw input names the MCP tool
  const live = { title: 'MCP Tool list_work', kind: 'execute', rawInput: { Arguments: { id: 'w8014' }, ServerName: 'sandboxes', ToolName: 'list_work', command: 'MCP Tool list_work' } };
  assert.equal(toolNameOf(live, ['sandboxes']), 'mcp__sandboxes__list_work');
  assert.deepEqual(toolInputOf(live), { id: 'w8014' }, 'the guards see the tool own arguments');
  assert.deepEqual(toolInputOf({ ...live, rawInput: { ...live.rawInput, Arguments: undefined } }), {});
  assert.equal(permissionRule('mcp__machine__read_work', { allowedTools: ['mcp__machine'] }), 'allow');
  assert.equal(permissionRule('mcp__machine__read_work', { allowedTools: ['mcp__machine__*'] }), 'allow');
  assert.equal(permissionRule('mcp__machinery__x', { allowedTools: ['mcp__machine'] }), undefined);
  assert.equal(permissionRule('Bash', { allowedTools: ['Read'] }), undefined);
  assert.equal(permissionRule('Edit', { permissionMode: 'acceptEdits' }), 'allow');
  assert.equal(permissionRule('mcp__ffsb__x', { permissionMode: 'bypassPermissions', disallowedTools: ['mcp__ffsb'] }), 'deny');
  assert.equal(permissionRule('Bash', undefined), undefined);
});

test('w11676: the guards are told that a shell call on Windows runs in PowerShell, and only there', async (t) => {
  for (const [platform, shell] of [['win32', 'PowerShell'], ['darwin', undefined]] as const) {
    const seen: unknown[] = [];
    const deny = { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: 'fenced' } };
    const r = run({ hooks: { PreToolUse: [{ hooks: [async (i) => (seen.push([(i as { tool_name?: string }).tool_name, (i as { shell?: string }).shell]), deny)] }] } }, platform);
    t.after(() => r.q.close());
    await r.until((m) => m.type === 'system');
    r.input.push('tool');
    await r.until(isResult);
    assert.deepEqual(seen[0], ['Bash', shell]);
  }
});

test('w11681: the guards judge every command and folder of a shell call, and one refusal refuses it', async (t) => {
  for (const [raw, count, answer] of [
    [{ CommandLine: 'ls', WaitMsBeforeAsync: 500 }, 1, 'ran it'],
    [{ CommandLine: 'ls', command: 'bad' }, 2, 'not allowed'],
    [{ CommandLine: 'ls', Cwd: 'fenced' }, 2, 'not allowed'],
    [{ CommandLine: 'ls', Cwd: 'free' }, 2, 'ran it'],
  ] as const) {
    const seen: string[] = [];
    const guard = async (i: unknown) => {
      const { cwd, tool_input } = i as { cwd: string; tool_input: { command: string } };
      seen.push(`${tool_input.command} in ${cwd}`);
      return tool_input.command === 'bad' || path.basename(cwd) === 'fenced' ? { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: 'fenced' } } : {};
    };
    const r = run({ permissionMode: 'bypassPermissions', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [guard] }] } });
    t.after(() => r.q.close());
    await r.until((m) => m.type === 'system');
    r.input.push(`shell ${JSON.stringify(raw)}`);
    assert.equal(textOf(await r.until(isResult)), answer);
    assert.equal(seen.length, count);
  }
});

test('a PreToolUse guard that denies stops the tool before canUseTool is asked', async () => {
  let asked = 0;
  const r = run({
    canUseTool: async (_n, input) => {
      asked++;
      return { behavior: 'allow', updatedInput: input };
    },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'fenced' } })] }] },
  });
  await r.until((m) => m.type === 'system');
  r.input.push('tool');
  assert.equal(textOf(await r.until(isResult)), 'not allowed');
  assert.equal(asked, 0);
  r.q.close();
});

test('interrupt cancels the turn over ACP: no result for it, and the next turn runs', async () => {
  const r = run();
  await r.until((m) => m.type === 'system');
  r.input.push('slow');
  await r.until((m) => m.type === 'stream_event');
  await r.q.interrupt();
  r.input.push('hello');
  const res = await r.until(isResult);
  assert.equal(textOf(res), 'Hi there');
  assert.equal(r.seen.filter(isResult).length, 1, 'the cancelled turn gave no result');
  assert.ok(r.sent().some((m) => m.method === 'session/cancel'));
  r.q.close();
});

test('a conversation resumes by its ACP id; one agy no longer has starts afresh', async () => {
  const a = run({ resume: 'acp-7' });
  const init = await a.until((m) => m.type === 'system');
  assert.equal((init as { session_id: string }).session_id, 'acp-7');
  assert.ok(a.sent().some((m) => m.method === 'session/resume' && m.params.sessionId === 'acp-7'));
  a.q.close();
  const b = run({ resume: 'gone' });
  const init2 = await b.until((m) => m.type === 'system');
  assert.equal((init2 as { session_id: string }).session_id, 'acp-1');
  b.q.close();
});

test("the portal's in-process MCP servers reach agy as stdio servers through the relay", async () => {
  const srv = createSdkMcpServer({ name: 'machine', version: '1', tools: [tool('read_work', 'reads', { id: z.string() }, async () => ({ content: [{ type: 'text', text: 'ok' }] }))] });
  const r = run({ mcpServers: { machine: srv } });
  await r.until((m) => m.type === 'system');
  r.input.push('mcp');
  assert.equal(textOf(await r.until(isResult)), 'machine: read_work');
  r.q.close();
});

test('the system prompt is appended through ACP _meta; the model a person picked is set', async () => {
  const r = run({ systemPrompt: { type: 'preset', preset: 'claude_code', append: 'You are on Wingman.' }, env: { FF_AGY_BUNDLE: BUNDLE, FF_AGY_MODEL: 'gemini-4-neon-pro', PATH: process.env.PATH ?? '' } });
  await r.until((m) => m.type === 'system');
  const created = r.sent().find((m) => m.method === 'session/new')!;
  assert.deepEqual((created.params._meta as { antigravity: unknown }).antigravity, { systemPrompt: { append: 'You are on Wingman.' } });
  assert.ok(r.sent().some((m) => m.method === 'session/set_model' && m.params.modelId === 'gemini-4-neon-pro'));
  r.q.close();
});

test("w8946: a worker started on a Gemini model runs on it at its effort as agy's thought level", async () => {
  const notes: string[] = [];
  const r = run({ model: 'gemini-4-neon', effort: 'high', stderr: (d: string) => notes.push(d), env: { FF_AGY_BUNDLE: BUNDLE, FF_AGY_MODEL: 'gemini-4-neon-pro', PATH: process.env.PATH ?? '' } } as Partial<Options>);
  await r.until((m) => m.type === 'system');
  assert.ok(r.sent().some((m) => m.method === 'session/set_model' && m.params.modelId === 'gemini-4-neon'), "the run's own model wins over the person's pick");
  assert.ok(r.sent().some((m) => m.method === 'session/set_config_option' && m.params.configId === 'thinking' && m.params.value === 'HIGH'));
  assert.ok(notes.some((n) => /thought level HIGH \(effort high\)/.test(n)));
  r.q.close();
});

test('w8946: thoughtLevelFor picks the thought_level option and the value of the same name, else the nearest end', () => {
  const opts = [{ id: 'mode', category: 'mode', options: [{ value: 'auto' }] }, { id: 't', name: 'Thinking', category: 'thought_level', options: [{ group: 'g', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] }] }];
  assert.deepEqual(thoughtLevelFor(opts, 'medium'), { configId: 't', value: 'medium' });
  assert.deepEqual(thoughtLevelFor(opts, 'max'), { configId: 't', value: 'high' });
  assert.deepEqual(thoughtLevelFor(opts, 'low'), { configId: 't', value: 'low' });
  assert.deepEqual(thoughtLevelFor([{ id: 'reasoning_effort', options: [{ value: 'HIGH' }] }], 'high'), { configId: 'reasoning_effort', value: 'HIGH' });
  assert.equal(thoughtLevelFor(undefined, 'high'), undefined);
  assert.equal(thoughtLevelFor([{ id: 'mode', category: 'mode', options: [] }], 'high'), undefined);
});

test('tool names and inputs map to the ones the portal guards know; agy args and the env marker', () => {
  assert.equal(toolNameOf({ kind: 'execute', title: 'ls' }), 'Bash');
  assert.equal(toolNameOf({ kind: 'edit' }), 'Edit');
  assert.equal(toolNameOf({ title: 'mcp__machine__read_work', kind: 'other' }), 'mcp__machine__read_work');
  assert.deepEqual(toolInputOf({ kind: 'execute', rawInput: { CommandLine: 'ls -la' } }), { CommandLine: 'ls -la', command: 'ls -la' });
  assert.deepEqual(agyArgs('/h').slice(0, 2), ['acp', '--gemini-dir']);
  // w8946: a home holding .config/antigravity (a hub sign-in) still gets no --app-data-dir, which agy takes as a name.
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'agyargs-'));
  fs.mkdirSync(path.join(h, '.config', 'antigravity'), { recursive: true });
  assert.deepEqual(agyArgs(h), ['acp', '--gemini-dir', path.join(h, '.gemini')]);
  fs.rmSync(h, { recursive: true, force: true });
  assert.equal(isAgyEnv({ FF_AGY_BUNDLE: 'x' }), true);
  assert.equal(isAgyEnv({}), false);
});

test('config agentProvider: one value, or per role; Claude by default; a bad one refused', () => {
  assert.equal(agentProviderFor({}, 'workers'), 'claude');
  assert.equal(agentProviderFor({ agentProvider: 'agy' }, 'dispatcher'), 'agy');
  assert.equal(agentProviderFor({ agentProvider: { workers: 'agy' } }, 'workers'), 'agy');
  assert.equal(agentProviderFor({ agentProvider: { workers: 'agy' } }, 'orchestrator'), 'claude');
  assert.equal(agentProviderFor({ agentProvider: 'agy' }, 'ops'), 'agy', 'w11734: the ops worker too, inside its own sandbox');
  assert.doesNotThrow(() => checkProviderConfig({ agentProvider: { ops: 'claude', standing: 'claude' } }));
  assert.doesNotThrow(() => checkProviderConfig({ agentProvider: { ops: 'agy', standing: 'claude' } }));
  assert.throws(() => checkProviderConfig({ agentProvider: 'gemini' as never }), /agentProvider is "claude" or "agy"/);
  assert.throws(() => checkProviderConfig({ agentProvider: { worker: 'agy' } as never }), /agentProvider\.worker: no such role/);
});

test("the Claude plugin marketplaces' Antigravity plugin lists reach agy's global plugins.json in the session's gemini dir", async () => {
  const { marketplacePluginLists, writePluginBridge } = await import('./agyQuery.ts');
  const root = tmpDir('agyb-');
  const claude = path.join(root, 'claude');
  fs.mkdirSync(path.join(claude, 'plugins', 'marketplaces', 'wingman-agents', '.agents'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'plugins', 'marketplaces', 'claude-only'), { recursive: true });
  const list = path.join(claude, 'plugins', 'marketplaces', 'wingman-agents', '.agents', 'plugins.json');
  fs.writeFileSync(list, '{"entries":[{"path":"../plugins"}]}');
  assert.deepEqual(await marketplacePluginLists({ CLAUDE_CONFIG_DIR: claude }), [list]);
  assert.deepEqual(await marketplacePluginLists({}), []);
  const gem = path.join(root, '.gemini');
  assert.equal(await writePluginBridge(gem, []), undefined);
  const file = (await writePluginBridge(gem, [list]))!;
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { inherits: [{ path: list.replace(/\\/g, '/') }] });
  await writePluginBridge(gem, [list]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).inherits.length, 1, 'no duplicate on a second write');
  fs.rmSync(root, { recursive: true, force: true });
});

test("w8996: the portal's /compact on agy: a summary turn the chat never sees, a new session seeded with it, and Claude Code's compaction messages", async () => {
  const r = run();
  await r.until((m) => m.type === 'system');
  r.input.push('hello');
  await r.until(isResult);
  const before = r.seen.length;
  r.input.push('/compact the open requests');
  const init = await r.until((m) => m.type === 'system' && (m as { subtype?: string }).subtype === 'init');
  assert.equal((init as { session_id: string }).session_id, 'acp-2');
  const boundary = await r.until((m) => m.type === 'system' && (m as { subtype?: string }).subtype === 'compact_boundary');
  const meta = (boundary as { compact_metadata: { trigger: string; pre_tokens: number; post_tokens: number } }).compact_metadata;
  assert.deepEqual([meta.trigger, meta.pre_tokens, meta.post_tokens], ['manual', 1234, 300]);
  const res = await r.until(isResult);
  assert.equal((res as { is_error: boolean }).is_error, false);
  assert.deepEqual((res as { user_message_uuids: string[] }).user_message_uuids, ['u-/compact the open requests']);
  // nothing of the summary turns reached the chat
  assert.ok(!r.seen.slice(before).some((m) => m.type === 'assistant' || m.type === 'stream_event'));
  const prompts = r.sent().filter((m) => m.method === 'session/prompt').map((m) => m.params as { sessionId: string; prompt: { text: string }[] });
  const ask = prompts.find((p) => p.prompt[0].text.startsWith('The portal is compacting'))!;
  assert.equal(ask.sessionId, 'acp-1');
  assert.match(ask.prompt[0].text, /Focus the summary on: the open requests$/);
  const seed = prompts.find((p) => p.prompt[0].text.startsWith('This conversation continues'))!;
  assert.equal(seed.sessionId, 'acp-2');
  assert.match(seed.prompt[0].text, /SUMMARY of acp-1/);
  // the next turn runs in the new session
  r.input.push('hello');
  assert.equal(textOf(await r.until(isResult)), 'Hi there');
  assert.equal(r.sent().filter((m) => m.method === 'session/prompt').at(-1)!.params.sessionId, 'acp-2');
  r.q.close();
});

test('w8996: a /compact that gets no summary fails as Claude Code says it, and the conversation stays the old one', async () => {
  const r = run();
  await r.until((m) => m.type === 'system');
  r.input.push('/compact nothing');
  const status = await r.until((m) => m.type === 'system' && (m as { subtype?: string }).subtype === 'status');
  assert.equal((status as { compact_result: string }).compact_result, 'failed');
  assert.match((status as { compact_error: string }).compact_error, /no summary/);
  const res = await r.until(isResult);
  assert.equal((res as { is_error: boolean }).is_error, true);
  assert.equal((res as { session_id: string }).session_id, 'acp-1');
  assert.equal(r.sent().filter((m) => m.method === 'session/new').length, 1);
  r.q.close();
});

test("w8996: a coordinator's agy home (FF_AGY_HOME) keeps its conversations after the process, never the sign-in", async () => {
  const home = path.join(tmpDir('agyhome-'), 'coord');
  const r = run({ env: { FF_AGY_BUNDLE: BUNDLE, FF_AGY_HOME: home, PATH: process.env.PATH ?? '' } });
  await r.until((m) => m.type === 'system');
  r.input.push('home');
  assert.equal(textOf(await r.until(isResult)), 'saved');
  r.q.close();
  await cleaned();
  assert.ok(fs.existsSync(path.join(home, '.gemini', 'antigravity-cli', 'conversations', 'acp-1.pb')));
  assert.ok(!fs.existsSync(path.join(home, '.gemini', 'antigravity-cli', 'oauth_token.json')));
  assert.ok(!fs.existsSync(path.join(home, '.config', 'antigravity', 'credential-user-scope')));
});

test("w8996: a session limited to some tools (a coordinator's) gets none of agy's others: its shell is refused before canUseTool", async () => {
  const asked: string[] = [];
  const r = run({
    tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'ToolSearch'],
    canUseTool: async (name, input) => {
      asked.push(name);
      return { behavior: 'allow', updatedInput: input };
    },
  });
  await r.until((m) => m.type === 'system');
  r.input.push('tool');
  assert.equal(textOf(await r.until(isResult)), 'not allowed');
  assert.deepEqual(asked, []);
  assert.ok(r.seen.some((m) => m.type === 'user' && JSON.stringify(m).includes("Bash is not among this session's tools")));
  r.input.push('mcptool');
  assert.equal(textOf(await r.until(isResult)), 'ran it');
  assert.deepEqual(asked, ['mcp__machine__read_work']);
  r.q.close();
});

test("w8998: a coordinator's portal tools (mcp__sandboxes__*) run call after call with nobody asked, as on Claude; others are still asked", async () => {
  // Ben: "clicking Allow only approves a single call and every subsequent mcp__sandboxes__* call blocks on a permission
  // prompt". The coordinator's allowedTools name the server (agents.ts orchestratorOptions), and the portal answers agy's
  // request_permission from them before canUseTool, so no profile setting or --dangerously-skip-permissions is needed.
  const asked: string[] = [];
  const r = run({
    tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'ToolSearch'],
    allowedTools: ['Read', 'Glob', 'Grep', 'ToolSearch', 'mcp__sandboxes'],
    mcpServers: { sandboxes: { type: 'stdio', command: 'none' } } as never,
    canUseTool: async (name, input) => {
      asked.push(name);
      return { behavior: 'allow', updatedInput: input };
    },
  });
  await r.until((m) => m.type === 'system');
  for (let turn = 0; turn < 2; turn++) {
    r.input.push('sandboxes3');
    assert.equal(textOf(await r.until(isResult)), 'ran 3');
  }
  assert.deepEqual(asked, [], 'six portal-tool calls, no prompt');
  const names = r.seen.flatMap((m) => (m.type === 'assistant' ? ((m as { message: { content: { type: string; name?: string }[] } }).message.content.filter((c) => c.type === 'tool_use').map((c) => c.name)) : []));
  assert.deepEqual(names.slice(0, 3), ['mcp__sandboxes__list_work', 'mcp__sandboxes__read_work', 'mcp__sandboxes__message_agent']);
  r.q.close();
});

test('w9251: PINNED_AGY is >= 1.5.26 so ACP client MCP servers lazy-load instead of dropping large machine tools', () => {
  // agy 1.5.23 loaded ACP mcpServers eagerly into a ~60 KB budget and silently dropped timed_place, blocked_on,
  // waiting_on_person, timed_run, request_pair, test_history, list_ffbox_files (and read_work beside UnityMCP).
  // agy 1.5.26+ switches ACP MCP servers to lazy loading through call_mcp_tool by default.
  const parts = PINNED_AGY.version.split('.').map(Number);
  assert.equal(parts.length, 3, `expected semver, got ${PINNED_AGY.version}`);
  const [major, minor, patch] = parts;
  const atLeast1526 = major > 1 || (major === 1 && minor > 5) || (major === 1 && minor === 5 && patch >= 26);
  assert.ok(atLeast1526, `PINNED_AGY.version (${PINNED_AGY.version}) must be >= 1.5.26 for ACP lazy MCP tool loading`);
});

test('w9251: bridgeMcp relays every worker machine tool intact and call_mcp_tool maps them to mcp__machine__*', async () => {
  const workerTools = toolsOf('worker');
  for (const required of ['timed_place', 'blocked_on', 'waiting_on_person', 'read_work', 'timed_run', 'request_pair']) {
    assert.ok(workerTools.includes(required as never), `worker manifest includes ${required}`);
    // Lazy call_mcp_tool shape from agy 1.5.26+: { ServerName, ToolName, Arguments }
    const call = { title: `MCP Tool ${required}`, kind: 'execute', rawInput: { ServerName: 'machine', ToolName: required, Arguments: { what: 'check' } } };
    assert.equal(toolNameOf(call, ['machine']), `mcp__machine__${required}`);
    assert.deepEqual(toolInputOf(call), { what: 'check' });
    assert.equal(permissionRule(`mcp__machine__${required}`, { permissionMode: 'bypassPermissions' }), 'allow');
  }
  const srv = createSdkMcpServer({
    name: 'machine',
    version: '1.0.0',
    tools: workerTools.map((name) => tool(name, `desc for ${name}`, CATALOG[name as keyof typeof CATALOG], async () => ({ content: [{ type: 'text', text: 'ok' }] }))),
  });
  const mcp = await bridgeMcp({ machine: srv });
  try {
    const entry = mcp.list[0] as { name: string; command: string; args: string[]; env: { name: string; value: string }[] };
    assert.equal(entry.name, 'machine');
    const relayEnv = Object.fromEntries(entry.env.map((e) => [e.name, e.value]));
    const child = spawn(entry.command, entry.args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...relayEnv } });
    try {
      const lines: Record<string, unknown>[] = [];
      let buf = '';
      child.stdout.setEncoding('utf8');
      // One reader for every wait: with one each, a reply that came in two chunks was put together twice.
      child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) lines.push(JSON.parse(line) as Record<string, unknown>);
        }
      });
      const waitForId = (id: number) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const check = () => {
            const found = lines.find((m) => m.id === id);
            if (found) resolve(found);
          };
          child.stdout.on('data', check);
          child.once('error', reject);
          child.once('exit', (code) => reject(new Error(`relay exited ${code}`)));
          check();
        });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }) + '\n');
      await waitForId(1);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
      const res = await waitForId(2);
      const listed = ((res.result as { tools?: { name: string }[] })?.tools ?? []).map((t) => t.name).sort();
      assert.deepEqual(listed, [...workerTools].sort(), 'every worker machine tool crosses agyMcpRelay intact');
    } finally {
      child.kill();
    }
  } finally {
    mcp.close();
  }
});

// w9497: worker 19e7a812 on beast (2026-12-17 01:00Z, gemini-4-neon) got agy's "⚠ failed to construct executor: plan model not
// specified" as its whole first turn, ended as a success, and the ledger filed the warning as the worker's report.
const ENV = { FF_AGY_BUNDLE: BUNDLE, PATH: process.env.PATH ?? '' };

test('w9497: the model is set even when the run and the person name none (agy is never left to find its own)', async () => {
  const r = run({ env: ENV });
  await r.until((m) => m.type === 'system');
  assert.ok(r.sent().some((m) => m.method === 'session/set_model' && m.params.modelId === 'gemini-4-neon'));
  r.q.close();
});

test('w9497: when agy refuses session/set_model, its model config option takes the id, and stderr says so', async () => {
  const notes: string[] = [];
  const r = run({ model: 'gemini-4-neon', stderr: (d: string) => notes.push(d), env: { ...ENV, FAKE_ACP_SET_MODEL: 'refuse' } } as Partial<Options>);
  await r.until((m) => m.type === 'system');
  assert.ok(r.sent().some((m) => m.method === 'session/set_config_option' && m.params.configId === 'model' && m.params.value === 'gemini-4-neon'));
  assert.ok(notes.some((n) => /set_model gemini-4-neon failed .*config option model/.test(n)), notes.join(''));
  r.q.close();
});

test('w9497: a turn agy runs without a model is sent once more with the model set again, and answers', async () => {
  const notes: string[] = [];
  const r = run({ model: 'gemini-4-neon', stderr: (d: string) => notes.push(d), env: { ...ENV, FAKE_ACP_NO_MODEL: '1' } } as Partial<Options>);
  await r.until((m) => m.type === 'system');
  r.input.push('hello');
  const res = await r.until(isResult);
  assert.equal(textOf(res), 'Hi there');
  assert.equal((res as { is_error: boolean }).is_error, false);
  assert.equal(r.seen.filter(isResult).length, 1, 'the warning is not filed as a finished turn');
  assert.equal(r.sent().filter((m) => m.method === 'session/prompt').length, 2);
  assert.equal(r.sent().filter((m) => m.method === 'session/set_model').length, 2, 'set at the start and again before the second send');
  assert.ok(notes.some((n) => /ran without a model .*sending the message once more/.test(n)), notes.join(''));
  r.q.close();
});

test('w9497: a second turn without a model fails the run (an error, not a finished turn)', async () => {
  const r = run({ model: 'gemini-4-neon', env: { ...ENV, FAKE_ACP_NO_MODEL: '5' } } as Partial<Options>);
  await r.until((m) => m.type === 'system');
  r.input.push('hello');
  await assert.rejects(r.until(isResult), /could not start a turn on gemini-4-neon: ⚠ failed to construct executor: plan model not specified/);
  assert.equal(r.seen.filter(isResult).length, 0);
  assert.equal(r.sent().filter((m) => m.method === 'session/prompt').length, 2);
  r.q.close();
});

test('w9497: modelOptionFor finds the model option by value or name; AGY_NO_MODEL matches agy 1.5.30 words only', () => {
  const offered = [
    { id: 'model', category: 'model', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { group: 'more', options: [{ value: 'm-argon', name: 'Gemini 4 Argon' }] }] },
    { id: 'thinking', category: 'thought_level', options: [{ value: 'LOW', name: 'Low' }] },
  ];
  assert.deepEqual(modelOptionFor(offered, 'gemini-4-neon'), { configId: 'model', value: 'gemini-4-neon' });
  assert.deepEqual(modelOptionFor(offered, 'gemini-4-argon'), { configId: 'model', value: 'm-argon' });
  assert.equal(modelOptionFor(offered, 'gemini-9'), undefined);
  assert.equal(modelOptionFor(undefined, 'gemini-4-neon'), undefined);
  assert.ok(AGY_NO_MODEL.test('⚠ failed to construct executor: plan model not specified; you must specify a valid model'));
  assert.ok(!AGY_NO_MODEL.test('I picked a model for the plan and ran the tests.'));
});

// w9509: Gemini workers on m5 (cc3fe005, cff1b819) ended turns silently ("ok", empty text) after a PreToolUse guard
// refused a Bash call; sibling Read calls in the same batch got empty tool_call_update errors.
test('w9509: toolResultText never returns an empty error for a failed tool_call_update', () => {
  assert.equal(toolResultText({ status: 'failed' }, 'Refused in daemon folder'), 'tool cancelled by agy after an earlier permission refusal in this turn (Refused in daemon folder)');
  assert.equal(toolResultText({ status: 'failed', content: [], rawOutput: {} }), 'tool failed (agy returned no error text)');
  assert.equal(toolResultText({ status: 'failed', error: { message: 'permission denied' } }), 'permission denied');
  assert.equal(toolResultText({ status: 'completed' }), '', 'completed tools may still have empty output');
  assert.match(emptyTurnNudge(['Refused in daemon folder']), /Refused in daemon folder/);
  assert.match(emptyTurnNudge([]), /no final reply/);
});

test('w9509: sibling failed Read gets a clear error and a turn aborted after refusal is nudged once with the guard reason', async () => {
  const notes: string[] = [];
  const r = run({
    stderr: (d: string) => notes.push(d),
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Refused in the FF Factory daemon folder' } })] }] },
  });
  await r.until((m) => m.type === 'system');
  r.input.push('refuse-batch');
  const res = await r.until(isResult);
  assert.equal((res as { is_error: boolean }).is_error, false);
  assert.match(textOf(res) ?? '', /recovered:.*Refused in the FF Factory daemon folder/);
  const readResult = r.seen
    .filter((m) => m.type === 'user')
    .flatMap((m) => (m as { message: { content: { tool_use_id: string; content: string; is_error?: boolean }[] } }).message.content)
    .find((b) => b.tool_use_id === 'r1');
  assert.ok(readResult, 'sibling Read emitted a tool_result');
  assert.equal(readResult.is_error, true);
  assert.match(readResult.content, /cancelled by agy after an earlier permission refusal.*Refused in the FF Factory daemon folder/);
  assert.equal(r.sent().filter((m) => m.method === 'session/prompt').length, 2, 'original prompt plus one nudge');
  assert.ok(notes.some((n) => /nudge 1 of this turn/.test(n)), notes.join(''));
  r.q.close();
});

test('w9509: a turn that stays empty even after the nudge is reported as failed (error_during_execution), never ok', async () => {
  const r = run({
    env: { ...ENV, FAKE_ACP_STAY_EMPTY: '1' },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'w3703 full clone refused' } })] }] },
  });
  await r.until((m) => m.type === 'system');
  r.input.push('refuse-batch');
  const res = await r.until(isResult);
  assert.equal((res as { is_error: boolean }).is_error, true);
  assert.equal((res as { subtype: string }).subtype, 'error_during_execution');
  assert.match(textOf(res) ?? '', /no final text after 2 nudges.*w3703 full clone refused/);
  assert.equal(r.sent().filter((m) => m.method === 'session/prompt').length, 3);
  r.q.close();
});

test('w9509: an empty turn without a permission refusal is also nudged once and fails if still empty; narration before a refusal still triggers the nudge', async () => {
  const silent = run({ env: { ...ENV, FAKE_ACP_STAY_EMPTY: '1' } });
  await silent.until((m) => m.type === 'system');
  silent.input.push('silent-empty');
  const res = await silent.until(isResult);
  assert.equal((res as { is_error: boolean }).is_error, true);
  assert.equal((res as { subtype: string }).subtype, 'error_during_execution');
  assert.match(textOf(res) ?? '', /no final text after 2 nudges/);
  const failedRead = silent.seen
    .filter((m) => m.type === 'user')
    .flatMap((m) => (m as { message: { content: { tool_use_id: string; content: string; is_error?: boolean }[] } }).message.content)
    .find((b) => b.tool_use_id === 'r2');
  assert.equal(failedRead?.content, 'tool failed (agy returned no error text)');
  silent.q.close();

  const narrated = run({
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'daemon guard' } })] }] },
  });
  await narrated.until((m) => m.type === 'system');
  narrated.input.push('narrate-then-refuse');
  const res2 = await narrated.until(isResult);
  assert.equal((res2 as { is_error: boolean }).is_error, false);
  assert.match(textOf(res2) ?? '', /recovered:.*daemon guard/);
  assert.equal(narrated.sent().filter((m) => m.method === 'session/prompt').length, 2);
  narrated.q.close();

  // w9509 follow-up: if agy narrated before a refusal (like cff1b819 turn 3) and then stays empty after the nudge,
  // stale pre-refusal narration in lastSaid must NOT mask the empty post-nudge turn as ok.
  const narratedEmpty = run({
    env: { ...ENV, FAKE_ACP_STAY_EMPTY: '1' },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'daemon guard' } })] }] },
  });
  try {
    await narratedEmpty.until((m) => m.type === 'system');
    narratedEmpty.input.push('narrate-then-refuse');
    const res3 = await narratedEmpty.until(isResult);
    assert.equal((res3 as { is_error: boolean }).is_error, true);
    assert.equal((res3 as { subtype: string }).subtype, 'error_during_execution');
    assert.match(textOf(res3) ?? '', /no final text after 2 nudges.*daemon guard/);
    assert.equal(narratedEmpty.sent().filter((m) => m.method === 'session/prompt').length, 3);
  } finally {
    narratedEmpty.q.close();
  }
});

// w11728: 1dd07484 and 07a22575 were refused twice in one turn with real work between, and the second refusal ended the turn:
// the one nudge was spent. A guard that refuses only `forbidden…` and names the command, as FF Factory's guards do.
const forbid = { PreToolUse: [{ matcher: 'Bash', hooks: [async (i: unknown) => {
  const command = String((i as { tool_input?: { command?: string } }).tool_input?.command ?? '');
  return command.startsWith('forbidden') ? { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: `w3784 guard refused: ${command}` } } : {};
}] }] };
async function scripted(steps: string) {
  const r = run({ hooks: forbid });
  try {
    await r.until((m) => m.type === 'system');
    r.input.push(`script ${steps}`);
    const res = (await r.until(isResult)) as unknown as { is_error: boolean; subtype: string; result: string; _agyStop?: string };
    const prompts = r.sent().filter((m) => m.method === 'session/prompt').map((m) => (m.params.prompt as { text: string }[])[0].text);
    return { res, prompts };
  } finally {
    r.q.close();
  }
}

test('w11728: a second refusal in one turn, after a tool call that succeeded, is nudged again and the turn carries on', async () => {
  const { res, prompts } = await scripted('RGGGD');
  assert.equal(res.is_error, false, res.result);
  assert.equal(res.result, 'final report');
  assert.equal(prompts.length, 5, 'the message and a nudge per refusal');
  for (const p of prompts.slice(1)) assert.match(p, /refused by FF Factory's guard \(w3784 guard refused: forbidden\)/);
});

test('w11728: text before a refusal of other words is progress too', async () => {
  const { res } = await scripted('NNNND');
  assert.equal(res.is_error, false, res.result);
});

test('w11728: the same refused call repeated (narrated or not), or new ones with nothing else done, stops after 2 nudges in a row, with the reason', async () => {
  for (const steps of ['R', 'T', 'F', 'TETETETD']) {
    const { res, prompts } = await scripted(steps);
    assert.equal(res.is_error, true, steps);
    assert.equal(res.subtype, 'error_during_execution');
    assert.match(res._agyStop ?? '', /^\(agy ended the turn with no final text after 2 nudges; last guard refusal: w3784 guard refused: forbidden(?: \d+)?\)$/);
    assert.equal(prompts.length, 3, `${steps}: the message and 2 nudges`);
    // What the session records of it (sessions.ts) is what the ledger reads.
    const t = turnTroubleOf({ status: 'idle', lastActivityAt: 'x', lastResult: `stopped: ${res.subtype}: ${res._agyStop}` } as never, []);
    assert.deepEqual(t?.kind === 'error' && [t.cause, /w3784 guard refused: forbidden/.test(t.reason)], ['error', true]);
  }
});

test('w11728: progress between refusals does not lift the cap of 10 nudges a turn', async () => {
  const { res, prompts } = await scripted('G');
  assert.equal(res.is_error, true);
  assert.equal(prompts.length, 11);
  assert.match(res._agyStop ?? '', /after 10 nudges; last guard refusal: w3784/);
});

test('w11728: a nudge after an empty reply does not blame a refusal that was answered before', async () => {
  const { res, prompts } = await scripted('RED');
  assert.equal(res.is_error, false);
  assert.match(prompts[1], /w3784 guard refused/);
  assert.match(prompts[2], /^Your previous turn ended with no final reply\. Continue/);
});

test('w11728: an interrupt after a nudge ends the turn with no result and no further nudge; the next turn has its own nudges', async () => {
  const r = run({ hooks: forbid });
  try {
    await r.until((m) => m.type === 'system');
    r.input.push('script RS');
    await r.until((m) => m.type === 'stream_event');
    await r.q.interrupt();
    r.input.push('script RRD');
    const res = await r.until(isResult);
    assert.equal(textOf(res), 'final report');
    assert.equal(r.seen.filter(isResult).length, 1, 'the cancelled turn gave no result');
    assert.equal(r.sent().filter((m) => m.method === 'session/prompt').length, 5);
  } finally {
    r.q.close();
  }
});

test("w11167: a coordinator's next session in its home waits for the last one's clean-up, which would take its sign-in away", async () => {
  const home = path.join(tmpDir('agyhome-'), 'coord');
  const env = { FF_AGY_BUNDLE: BUNDLE, FF_AGY_HOME: home, PATH: process.env.PATH ?? '' };
  const a = run({ env });
  await a.until((m) => m.type === 'system');
  a.q.close();
  assert.ok(agyCleanups.has(home), 'the clean-up runs beside the event loop');
  const b = run({ env });
  await b.until((m) => m.type === 'system');
  assert.ok(fs.existsSync(path.join(home, '.gemini', 'antigravity-cli', 'oauth_token.json')), 'its own sign-in is there');
  b.q.close();
  await cleaned();
  assert.ok(!agyCleanups.has(home));
  assert.ok(!fs.existsSync(path.join(home, '.gemini', 'antigravity-cli', 'oauth_token.json')));
});

test('w11167: a process that ends before a clean-up does removes the sign-in on its way out', async () => {
  const r = run();
  await r.until((m) => m.type === 'system');
  const token = () => (fs.readdirSync(r.dir, { recursive: true }) as string[]).filter((f) => f.endsWith('oauth_token.json'));
  assert.equal(token().length, 1);
  r.q.close();
  for (const c of agyCleanups.values()) c.now(); // what the exit handler calls
  assert.equal(token().length, 0);
  await cleaned();
});

test("w11167: at the portal's exit a session stopped before its start does not hide the last one in its home, still being ended", async () => {
  const home = path.join(tmpDir('agyhome-'), 'coord');
  const env = { FF_AGY_BUNDLE: BUNDLE, FF_AGY_HOME: home, PATH: process.env.PATH ?? '' };
  const a = run({ env });
  await a.until((m) => m.type === 'system');
  a.q.close();
  const first = agyCleanups.get(home)!;
  let ended = 0;
  const now = first.now;
  first.now = () => (ended++, now());
  run({ env }).q.close(); // waits for the first one's clean-up: no process yet
  assert.notEqual(agyCleanups.get(home), first);
  agyCleanups.get(home)!.now();
  assert.equal(ended, 1);
  await cleaned();
});

// ---- w11751: a standing agent on agy

const standingRun = (opts: Partial<Options> = {}) => run({ env: { FF_AGY_BUNDLE: BUNDLE, FF_STANDING_AGENT: 'pr-watcher', PATH: process.env.PATH ?? '' }, ...opts });
const settingsUnder = (dir: string) => fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith(path.join('antigravity-cli', 'settings.json'))).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));

test('w11751: a standing agent on agy starts with settings that ask before every tool; another session keeps its own', async () => {
  const r = standingRun();
  await r.until((m) => m.type === 'system');
  assert.deepEqual(settingsUnder(r.dir), [AGY_ASK_ALL]);
  r.q.close();
  const other = run();
  await other.until((m) => m.type === 'system');
  assert.deepEqual(settingsUnder(other.dir).filter((s) => s.toolPermission === 'request-review'), []);
  other.q.close();
});

test('w11751: a tool a standing agent started without asking ends its run', async () => {
  const r = standingRun();
  await r.until((m) => m.type === 'system');
  r.input.push(`unasked ${JSON.stringify({ toolCallId: 'x1', title: 'search_web', kind: 'fetch', status: 'in_progress', rawInput: { query: 'x' } })}`);
  await assert.rejects(r.until(isResult), /FF Factory ended this standing agent's agy/);
});

test('w11751: a standing agent never takes an "allow always", which would answer the next call for the guards', async () => {
  const allow = { canUseTool: (async (_n: string, input: Record<string, unknown>) => ({ behavior: 'allow', updatedInput: input })) as Options['canUseTool'] };
  const said = async (r: ReturnType<typeof run>) => {
    await r.until((m) => m.type === 'system');
    r.input.push(`always ${JSON.stringify({ command: 'git status' })}`);
    const text = textOf(await r.until(isResult));
    r.q.close();
    return text;
  };
  assert.equal(await said(run(allow)), 'ran it');
  assert.equal(await said(standingRun(allow)), 'not allowed');
});

test("w11751: a standing agent's run ends once agy reports its budget spent", async () => {
  const r = standingRun({ maxBudgetUsd: 1 });
  await r.until((m) => m.type === 'system');
  r.input.push('cost 1.25');
  await assert.rejects(r.until(isResult), /budget \(\$1\.25 of \$1\.00\)/);
});

test("w11751: a standing agent does not start beside a folder agy takes settings from", async () => {
  const cwd = tmpDir('agyq-own-');
  fs.mkdirSync(path.join(cwd, '.agents'));
  await assert.rejects(standingRun({ cwd }).until((m) => m.type === 'system'), /\.agents is there/);
});

test("w11751: a standing agent's calls outside its folder, its tools or its config fence are refused before the guards", () => {
  const cwd = path.resolve('/agents/watcher');
  const why = (name: string, input: Record<string, unknown> = {}, at = cwd) => standingCallProblem({ name, input, cwd: at }, cwd, ['machine']);
  const f = (p: string) => ({ file_path: path.join(cwd, p) });
  for (const p of [why('Bash'), why('Read', f('NOTES.md')), why('Read', { file_path: path.resolve('/elsewhere/a') }), why('Write', f('NOTES.md')), why('Edit', f('a/b.md')), why('mcp__machine__read_work')]) assert.equal(p, undefined);
  assert.match(why('mcp__other__x')!, /not among/);
  assert.match(why('Bash', {}, path.resolve('/agents'))!, /your own folder/);
  assert.match(why('Bash', {}, path.join(cwd, 'repo'))!, /your own folder/);
  assert.match(why('Write', { file_path: 'NOTES.md' })!, /whole path/);
  assert.match(why('Write', { file_path: `${cwd}/../x` })!, /whole path/);
  for (const d of ['.agents/hooks.json', '.Agents/x', '.gemini/settings.json', 'repo/.antigravity/x', '.agents./x', '.agent /x']) assert.match(why('Write', { file_path: `${cwd}/${d}` })!, /takes settings from/, d);
  assert.equal(why('Read', f('.agents/x')), undefined, 'reading one is fine');
});

// ---- w11850: PreToolUse permissionDecision: 'allow' (orchestrator memory writes on agy)

test('w11850: orchestrator memory edits on agy succeed without prompting in a person turn, stay blocked in non-person turns, and never take allow_always', async () => {
  const memDir = tmpDir('agyq-mem-');
  const memFile = path.join(memDir, 'MEMORY.md');
  const outsideFile = path.join(path.dirname(memDir), 'outside.md');
  let personTurn = true;
  const asked: string[] = [];
  const r = run({
    permissionMode: 'default',
    tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'ToolSearch'],
    allowedTools: ['Read', 'Glob', 'Grep', 'ToolSearch', 'mcp__sandboxes'],
    additionalDirectories: [memDir],
    hooks: { PreToolUse: [{ hooks: [memoryGuard(memDir, () => personTurn)] }] },
    canUseTool: async (name, input) => {
      asked.push(name);
      return { behavior: 'allow', updatedInput: input };
    },
  });
  await r.until((m) => m.type === 'system');

  // Person turn + inside own memory folder -> allowed via memoryGuard without canUseTool, using allow_once.
  r.input.push(`edit ${JSON.stringify({ Path: memFile, Target: 'old', Replacement: 'new' })}`);
  assert.equal(textOf(await r.until(isResult)), 'edited:a');
  assert.deepEqual(asked, [], 'memory write in person turn must not prompt user');

  // Hook-allowed call must never accept allow_always (otherwise a later non-person turn could bypass memoryGuard).
  r.input.push(`editalways ${JSON.stringify({ Path: memFile, Target: 'old', Replacement: 'new' })}`);
  assert.equal(textOf(await r.until(isResult)), 'not allowed');
  assert.deepEqual(asked, [], 'allow_always-only option must not fall back to prompting user');

  // Non-person turn -> denied by memoryGuard, never turned into a human permission prompt.
  personTurn = false;
  r.input.push(`edit ${JSON.stringify({ Path: memFile, Target: 'old', Replacement: 'new' })}`);
  assert.equal(textOf(await r.until(isResult)), 'not allowed');
  assert.deepEqual(asked, [], 'non-person turn memory write must be denied without prompting');

  // Person turn + outside memory folder -> denied by memoryGuard, never prompts.
  personTurn = true;
  r.input.push(`edit ${JSON.stringify({ Path: outsideFile, Target: 'old', Replacement: 'new' })}`);
  assert.equal(textOf(await r.until(isResult)), 'not allowed');
  assert.deepEqual(asked, []);

  // Person turn + secret inside agy multi-edit Edits[] -> denied by memoryGuard.
  // Built at runtime so gitleaks does not flag the test fixture.
  const fakePat = ['ghp_', 'Ab3dE6gH9jK2mN5pQ8rS1tU4vW7xY0zA1bC2'].join('');
  r.input.push(`edit ${JSON.stringify({ Path: memFile, Edits: [{ Target: 'x', Replacement: fakePat }] })}`);
  assert.equal(textOf(await r.until(isResult)), 'not allowed');
  assert.deepEqual(asked, []);

  r.q.close();
});

test('w11850: a later PreToolUse deny or disallowedTools still wins over an earlier PreToolUse allow', async () => {
  const memDir = tmpDir('agyq-mem-deny-');
  const memFile = path.join(memDir, 'MEMORY.md');
  const asked: string[] = [];
  const denyLater = async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: 'later guard denied' } });
  const r = run({
    permissionMode: 'default',
    tools: ['Read', 'Write', 'Edit'],
    allowedTools: ['Read'],
    hooks: { PreToolUse: [{ hooks: [memoryGuard(memDir, () => true), denyLater] }] },
    canUseTool: async (name, input) => {
      asked.push(name);
      return { behavior: 'allow', updatedInput: input };
    },
  });
  await r.until((m) => m.type === 'system');
  r.input.push(`edit ${JSON.stringify({ Path: memFile, Target: 'old', Replacement: 'new' })}`);
  assert.equal(textOf(await r.until(isResult)), 'not allowed');
  assert.deepEqual(asked, []);
  r.q.close();

  const asked2: string[] = [];
  const r2 = run({
    permissionMode: 'default',
    tools: ['Read', 'Write', 'Edit'],
    allowedTools: ['Read'],
    disallowedTools: ['Edit'],
    hooks: { PreToolUse: [{ hooks: [memoryGuard(memDir, () => true)] }] },
    canUseTool: async (name, input) => {
      asked2.push(name);
      return { behavior: 'allow', updatedInput: input };
    },
  });
  await r2.until((m) => m.type === 'system');
  r2.input.push(`edit ${JSON.stringify({ Path: memFile, Target: 'old', Replacement: 'new' })}`);
  assert.equal(textOf(await r2.until(isResult)), 'not allowed');
  assert.deepEqual(asked2, []);
  r2.q.close();
});
