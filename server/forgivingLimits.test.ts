import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { CATALOG } from './launch.ts';
import { transcriptArgs } from './agents.ts';
import { clampArgs, withWarnings } from './forgiving.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import type { Config } from './config.ts';
import type { ProviderManager } from './providers.ts';
import type { Requester, UserInfo } from '../shared/types.ts';
import { useFakeVault } from './testVault.ts';

useFakeVault();
setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

/** w1869: a size or limit slip on a read-only tool is moved into range and warned about, never refused. */

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const PEOPLE: UserInfo[] = [{ ...BEN, role: 'owner' }];

function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-limits-'));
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
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    intake: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  t.after(async () => {
    agents.orchestrators.close();
    agents.close(); // w6152: Agents' timers stop before the folder goes (w5915: a release pass wrote into a removed transcript, ENOENT).
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const ben = agents.orchestrators.personalFor(BEN);
  const dispatcher = sessions.get(agents.orchestrators.dispatcherId!);
  /** The tool as a belt hands it out, called the way the MCP server does: its schema first, then its handler. */
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = [...agents.orchestratorBelt(ben.info), ...agents.orchestratorBelt(dispatcher.info)].find((x) => x.name === name);
    if (!tool) throw new Error(`no belt has ${name}`);
    const parsed = z.object(tool.schema).safeParse(args);
    assert.ok(parsed.success, `${name}: the schema refused ${JSON.stringify(args)}: ${parsed.success ? '' : parsed.error.message}`);
    const r = await tool.handler(parsed.data);
    return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
  };
  return { agents, ben, dispatcher, call };
}

test('w1869: clampArgs rounds and moves a number into its range, one warning for each that moved, and leaves the rest alone', () => {
  const c = clampArgs({ last: 1, limit: 9999, offset: -4, days: 7.4, q: 'x', gone: undefined }, { last: [5, 400], limit: [1, 50], offset: [0], days: [1, 120], gone: [1, 2], none: [1, 2] });
  assert.deepEqual(c.args, { last: 5, limit: 50, offset: 0, days: 7, q: 'x', gone: undefined });
  assert.equal(c.warnings.length, 3, c.warnings.join(' | '));
  assert.equal(clampArgs({ days: 7.6 }, { days: [1, 120] }).warnings.length, 0, 'rounding alone is no news');
  assert.match(c.warnings[0], /^last was 1, below the least allowed \(5\); used 5\.$/);
  assert.match(c.warnings[1], /^limit was 9999, over the most allowed \(50\); used 50\.$/);
  assert.match(c.warnings[2], /^offset was -4, below the least allowed \(0\); used 0\.$/);
  assert.equal(withWarnings('answer', []), 'answer');
  assert.equal(withWarnings('answer', ['a.', 'b.']), 'answer WARNING: a. b.');
});

test('w1869: agent_transcript with last: 1 succeeds, read as 5, and says so; last: 9999 reads 400; in range there is no warning', async (t) => {
  const env = setup(t);
  const id = env.ben.info.id;
  const low = await env.call('agent_transcript', { session_id: id, last: 1 });
  assert.equal(low.isError, false, low.text);
  assert.match(low.text, /WARNING: last was 1, below the least allowed \(5\); used 5\.$/);
  const high = await env.call('agent_transcript', { session_id: id, last: 9999 });
  assert.equal(high.isError, false, high.text);
  assert.match(high.text, /WARNING: last was 9999, over the most allowed \(400\); used 400\.$/);
  const fine = await env.call('agent_transcript', { session_id: id, last: 5 });
  assert.doesNotMatch(fine.text, /WARNING/);
  assert.doesNotMatch((await env.call('agent_transcript', { session_id: id })).text, /WARNING/);
});

test('w7018: agent_transcript takes session for session_id and limit for last; with neither id it says what it needs', async (t) => {
  const env = setup(t);
  const id = env.ben.info.id;
  const aliased = await env.call('agent_transcript', { session: id, limit: 1 });
  assert.equal(aliased.isError, false, aliased.text);
  assert.match(aliased.text, /WARNING: last was 1, below the least allowed \(5\); used 5\.$/);
  const both = await env.call('agent_transcript', { session_id: id, session: 'nobody', last: 5, limit: 9999 });
  assert.equal(both.isError, false, 'session_id and last win over their aliases');
  assert.doesNotMatch(both.text, /WARNING/);
  const none = await env.call('agent_transcript', { last: 5 });
  assert.equal(none.isError, true);
  assert.match(none.text, /session_id is required: the session id, from search_transcripts/);
  // A worker's (mcp__machine__) schema takes the aliases too, and the portal folds them in (agentTranscriptFor).
  assert.ok(z.object(CATALOG.agent_transcript as z.ZodRawShape).safeParse({ session: 'abc', limit: 50 }).success, 'the worker schema takes the aliases');
  assert.deepEqual(transcriptArgs({ session: 'abc', limit: 50 }), { session_id: 'abc', last: 50 });
  assert.deepEqual(transcriptArgs({ session_id: 'a', session: 'b', last: 5, limit: 9 }), { session_id: 'a', last: 5 });
});

test('w1869: search_transcripts, spend_report, cleanup_log, max_activity and ffbox_activity take a limit out of range and warn', async (t) => {
  const env = setup(t);
  const search = await env.call('search_transcripts', { query: 'anything', limit: 0 });
  assert.equal(search.isError, false, search.text);
  assert.match(search.text, /WARNING: limit was 0, below the least allowed \(1\); used 1\.$/);
  const spend = await env.call('spend_report', { days: 500, top: 0 });
  assert.equal(spend.isError, false, spend.text);
  assert.match(spend.text, /WARNING: days was 500, over the most allowed \(120\); used 120\. top was 0, below the least allowed \(1\); used 1\.$/);
  const log = await env.call('cleanup_log', { passes: 99 });
  assert.equal(log.isError, false, log.text);
  assert.match(log.text, /WARNING: passes was 99, over the most allowed \(20\); used 20\.$/);
  const max = await env.call('max_activity', { limit: 1000 });
  assert.match(max.text, /WARNING: limit was 1000, over the most allowed \(200\); used 200\.$/);
  const ffbox = await env.call('ffbox_activity', { limit: 0, offset: -1 });
  assert.match(ffbox.text, /WARNING: limit was 0, below the least allowed \(1\); used 1\. offset was -1, below the least allowed \(0\); used 0\.$/);
});

test("w1869: unity's log lines are a loose number in the schema", async (t) => {
  const env = setup(t);
  const tool = env.agents.orchestratorBelt(env.dispatcher.info).find((x) => x.name === 'unity')!;
  for (const lines of [0, 5000]) assert.ok(z.object(tool.schema).safeParse({ action: 'log', sandbox: 'x/y', lines }).success, `lines ${lines}`);
});

test('w1869: read_work, portal_logs and list_ffbox_files take a limit and offset out of range and warn; their schemas let them through', async (t) => {
  const env = setup(t);
  const slip = { limit: 0, offset: -2 };
  for (const name of ['read_work', 'portal_logs', 'list_ffbox_files'] as const) {
    assert.ok(z.object(CATALOG[name] as z.ZodRawShape).safeParse({ what: 'reports', ...slip, limit: 100000 }).success, `${name}: a slip passes the schema`);
  }
  const work = env.agents.readWorkFor(env.ben.info.id, { ...slip });
  assert.match(work, /WARNING: limit was 0, below the least allowed \(1\); used 1\. offset was -2, below the least allowed \(0\); used 0\.$/);
  assert.match(env.agents.readWorkFor(env.ben.info.id, { limit: 500 }), /WARNING: limit was 500, over the most allowed \(50\); used 50\.$/);
  const logs = await env.agents.portalLogsFor({ ...slip });
  assert.match(logs, /WARNING: limit was 0, below the least allowed \(1\); used 1\. offset was -2, below the least allowed \(0\); used 0\.$/);
  const asked: Record<string, number | string>[] = [];
  env.agents.providers = { query: async (_kind: string, args: Record<string, number | string>) => (asked.push(args), { live: true, at: 'now', data: { reports: [] } }) } as unknown as ProviderManager;
  const files = await (env.agents as unknown as { listFfboxFiles(a: Record<string, unknown>): Promise<string> }).listFfboxFiles({ what: 'reports', limit: 100000, offset: 100000000 });
  assert.match(files, /WARNING: limit was 100000, over the most allowed \(500\); used 500\. offset was 100000000, over the most allowed \(100000\); used 100000\.$/);
  assert.equal(asked[0].limit, 200, 'FFBox lists at most 200 reports a page, which ffboxReportsArgs holds to');
  assert.equal(asked[0].offset, 100000);
});

test("w1869: orchestrator_transcript (the remote API's) takes last: 1 as 5 and says so", async (t) => {
  const env = setup(t);
  const tool = env.agents.remoteToolSpecs('test', BEN, { who: BEN, keyName: 'test', bound: true } as never).find((x) => x.name === 'orchestrator_transcript')!;
  const args = { last: 1 };
  assert.ok(z.object(tool.schema).safeParse(args).success);
  const r = await tool.handler(args);
  assert.ok(!r.isError, r.content[0].text);
  assert.match(r.content[0].text, /WARNING: last was 1, below the least allowed \(5\); used 5\.$/);
});

test("w3581: orchestrator_transcript shows a person's message without FF Factory's notes for their orchestrator", async (t) => {
  const env = setup(t);
  const store = (env.agents as unknown as { store: Store }).store;
  store.append(env.ben.info.id, { kind: 'user', from: 'human', text: 'Please continue\n\n[FF Factory, not your person: held from earlier turns]\nCalls a gate refused in your earlier turns' } as never);
  const tool = env.agents.remoteToolSpecs('test', BEN, { who: BEN, keyName: 'test', bound: true } as never).find((x) => x.name === 'orchestrator_transcript')!;
  const r = await tool.handler({});
  assert.ok(!r.isError, r.content[0].text);
  assert.match(r.content[0].text, /> human: Please continue$/m);
  assert.doesNotMatch(r.content[0].text, /held from earlier turns/);
});

// w4499: portal_logs refuses a regex over 100 characters (its schema's max); its description must say so.
test('w4499: portal_logs says in its description that regex is at most 100 characters, as its schema enforces', () => {
  const agents = fs.readFileSync(new URL('./agents.ts', import.meta.url), 'utf8');
  const launch = fs.readFileSync(new URL('./launch.ts', import.meta.url), 'utf8');
  assert.match(launch, /regex: z\.string\(\)\.max\(100\)/);
  assert.match(agents, /const PORTAL_LOGS_TOOL = .*regex \(any case; at most 100 characters/);
});

test('w10887: agent_transcript with summary reads an orchestrator\'s compaction summary, secrets masked, and refuses another agent\'s', async (t) => {
  const env = setup(t);
  const claude = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-claude-'));
  const old = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claude;
  t.after(() => {
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = old;
    fs.rmSync(claude, { recursive: true, force: true });
  });
  const token = `ghp_${'a1B2'.repeat(9)}`;
  env.ben.info.sdkSessionId = 'summary-test-0001';
  fs.mkdirSync(path.join(claude, 'projects', 'any'), { recursive: true });
  const line = (text: string) => JSON.stringify({ type: 'user', isCompactSummary: true, message: { content: text } });
  fs.writeFileSync(path.join(claude, 'projects', 'any', 'summary-test-0001.jsonl'), `${line('the older one')}\n${line(`1. Holds:\nSam holds the lamps ${token}`)}\n`);
  const latest = await env.agents.agentTranscriptText({ session_id: env.ben.info.id, summary: 1 });
  assert.match(latest, /- Holds: about \d+ tokens \(100%\)/);
  assert.match(latest, /Sam holds the lamps/);
  assert.ok(!latest.includes(token), 'masked');
  assert.match(await env.agents.agentTranscriptText({ session_id: env.ben.info.id, summary: 2 }), /the older one$/);
  env.dispatcher.info.sdkSessionId = undefined;
  await assert.rejects(env.agents.agentTranscriptText({ session_id: env.dispatcher.info.id, summary: 1 }), /no Claude Code transcript/);
  env.ben.info.kind = 'worker' as never;
  await assert.rejects(env.agents.agentTranscriptText({ session_id: env.ben.info.id, summary: 1 }), /on its own machine/);
  env.ben.info.kind = 'orchestrator';
});
