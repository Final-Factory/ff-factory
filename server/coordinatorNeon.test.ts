import { page } from './orchestratorsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { AGY_FALLBACK_MS, Agents, agyMemoryIndex } from './agents.ts';
import { Identity } from './identity.ts';
import { Vault, newKeyText, setVaultContext, type VaultContext } from './vault.ts';
import { poolLimits } from './tokenPool.ts';
import { permissionRule } from './agyQuery.ts';
import { withCoordinators } from '../scripts/coordinatorContext.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo } from '../shared/types.ts';

/**
 * w8996: every coordinator (each person's orchestrator, the hub's, a project cell's, the dispatcher) runs on Gemini through
 * the Antigravity CLI when config orchestrator.gemini names a model, on the one sign-in orchestrator.agySignIn names; when
 * agy cannot start it answers on Claude and the chat says so (docs/agy-runtime.md "Coordinators on Neon").
 */

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner', portal: true },
  { ...LOTH, role: 'owner', portal: true },
];
const B1 = `sk-ant-oat01-${'b'.repeat(48)}`;
const L1 = `sk-ant-oat01-${'d'.repeat(48)}`;
const BUNDLE = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{}').toString('base64') } });

function setup(t: { after: (fn: () => void) => void }, orchestrator: Record<string, unknown>, agyPath: string | null = '/opt/agy') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-neon-'));
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  const v = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  v.add({ name: 'vault-ben-1', kind: 'claude', value: B1, owner: 'ben', share: 'owner' });
  v.add({ name: 'vault-lothsahn-1', kind: 'claude', value: L1, owner: 'lothsahn', share: 'owner' });
  v.add({ name: 'agy-ben', kind: 'antigravity', value: BUNDLE, owner: 'ben', share: 'owner' });
  const ctx: VaultContext = { vault: v, payer: () => 'ben', onProblem: () => {}, onGithubMissing: () => {}, limits: () => poolLimits(undefined), agyPath: () => agyPath ?? undefined };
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
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true, ...orchestrator },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  t.after(() => {
    agents.close();
    setVaultContext(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { agents, store, dir };
}

test('w8996: with orchestrator.gemini set, coordinators whose list picks Gemini run on agy on the one named sign-in, whoever it is for', (t) => {
  const { agents, dir } = setup(t, { gemini: 'neon', agySignIn: 'agy-ben' });
  // w9135: Auto chat is Primary opus / Fallback gemini-4-neon, while Auto dispatcher is Primary gemini-4-neon / Fallback opus.
  const autoChatEnv = agents.orchestratorEnv(BEN, 'ben-chat');
  assert.equal(autoChatEnv.CLAUDE_CODE_OAUTH_TOKEN, B1, 'Auto chat starts on Claude (opus)');
  assert.equal(autoChatEnv.FF_AGY_BUNDLE, undefined, 'Auto chat does not start on agy');
  assert.equal(agents.coordinatorGemini('ben-chat', BEN.userId), undefined);
  agents.setModelList('ben', 'chat', { primary: ['gemini-4-neon'], fallback: ['opus'] }, page('Ben'));
  agents.setModelList('lothsahn', 'chat', { primary: ['gemini-4-neon'], fallback: ['opus'] }, page('Lothsahn'));
  for (const [owner, id] of [[BEN, 'ben-chat'], [LOTH, 'loth-chat'], [undefined, 'dispatcher']] as const) {
    const env = agents.orchestratorEnv(owner, id);
    assert.equal(env.FF_AGY_BUNDLE, BUNDLE, `${id}: Ben's Google sign-in, no ownership split`);
    assert.equal(env.FF_AGY_MODEL, 'gemini-4-neon');
    assert.equal(env.FF_AGY_PATH, '/opt/agy');
    assert.equal(env.FF_AGY_HOME, path.join(dir, 'agy-home', id), `${id}: a home of its own that outlives a turn (resume)`);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined, `${id}: no Claude token`);
    assert.equal(agents.coordinatorOnAgy(id), true);
  }
});

test('w8996: no orchestrator.gemini, or off: coordinators stay on Claude as before', (t) => {
  const { agents } = setup(t, { gemini: 'off', agySignIn: 'agy-ben' });
  assert.equal(agents.orchestratorEnv(LOTH, 'loth-chat').CLAUDE_CODE_OAUTH_TOKEN, L1);
  assert.equal(agents.orchestratorEnv(LOTH, 'loth-chat').FF_AGY_BUNDLE, undefined);
  assert.equal(agents.coordinatorOnAgy('loth-chat'), false);
});

test('w8996, w9100: a coordinator sign-in the vault does not hold: its list skips Gemini, so it answers on Claude with no fall-back line, and the Settings view says why', (t) => {
  const { agents, store } = setup(t, { gemini: 'neon', agySignIn: 'agy-nobody' });
  agents.setModelList('ben', 'chat', { primary: ['gemini-4-neon'], fallback: ['opus'] }, page('Ben'));
  const env = agents.orchestratorEnv(BEN, 'ben-chat');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, B1, 'answers on Claude');
  assert.equal(env.FF_AGY_BUNDLE, undefined);
  assert.equal(store.readTranscript('ben-chat').filter((e) => e.kind === 'system').length, 0, 'a skip, not a failure: no line every window');
  assert.equal(agents.coordinatorOnAgy('ben-chat'), false);
  const view = agents.modelListViews('ben', true).chat!;
  assert.equal(view.model, 'opus');
  assert.equal(view.tier, 'fallback');
  assert.match(view.skipped[0]?.why ?? '', /no Antigravity sign-in in config orchestrator\.agySignIn \(agy-nobody\)/);
});

test("w9100: chat follows the Antigravity sign-in's quota: used up, it answers on its Claude fallback; usable with a sooner reset, Gemini wins a shared Primary", (t) => {
  const { agents } = setup(t, { gemini: 'neon', agySignIn: 'agy-ben' });
  agents.setModelList('ben', 'chat', { primary: ['gemini-4-neon'], fallback: ['opus'] }, page('Ben'));
  agents.agyQuota = () => ({ out: 'Gemini quota (Gemini Pro) used up until 12-14 09:00 UTC' });
  assert.equal(agents.orchestratorEnv(BEN, 'ben-chat').CLAUDE_CODE_OAUTH_TOKEN, B1, 'Neon used up, so Opus fallback');
  assert.equal(agents.coordinatorOnAgy('ben-chat'), false);
  assert.match(agents.modelListViews('ben', true).chat!.skipped[0].why, /used up/);
  // Ben lists Opus first, Neon second, both Primary: an unknown Claude reset loses to a known Gemini one
  agents.setModelList('ben', 'chat', { primary: ['opus', 'gemini-4-neon'] }, page('Ben'));
  agents.agyQuota = () => ({ resetsAt: new Date(Date.now() + 3600_000).toISOString() });
  assert.equal(agents.modelListViews('ben', true).chat!.model, 'gemini-4-neon');
  assert.equal(agents.orchestratorEnv(BEN, 'ben-chat').FF_AGY_MODEL, 'gemini-4-neon');
  // no reset known on either side: list order, Opus
  agents.agyQuota = () => ({});
  assert.equal(agents.modelListViews('ben', true).chat!.model, 'opus');
  assert.equal(agents.orchestratorEnv(BEN, 'ben-chat').CLAUDE_CODE_OAUTH_TOKEN, B1);
  // the dispatcher has its own list, owner-set: Lothsahn's view shows it, and it is Auto (Neon, then Opus) here
  const d = agents.modelListViews('lothsahn', true).dispatcher!;
  assert.equal(d.auto, true);
  assert.deepEqual(d.primary, ['gemini-4-neon']);
  assert.equal(agents.modelListViews('lothsahn', false).dispatcher, undefined, 'not shown to a non-owner');
});

test('w8996: a turn agy failed in falls back too (sessions.agyFailed), the other coordinators stay on Gemini', (t) => {
  const { agents } = setup(t, { gemini: 'neon', agySignIn: 'agy-ben' });
  agents.setModelList('ben', 'chat', { primary: ['gemini-4-neon'], fallback: ['opus'] }, page('Ben'));
  const line = agents.agyFellBack('dispatcher', 'RESOURCE_EXHAUSTED: quota');
  assert.match(line, /RESOURCE_EXHAUSTED: quota\. It answers on Claude \(opus\)/);
  assert.equal(agents.orchestratorEnv(undefined, 'dispatcher').CLAUDE_CODE_OAUTH_TOKEN, B1, 'the dispatcher never goes dead: Claude');
  assert.equal(agents.orchestratorEnv(BEN, 'ben-chat').FF_AGY_MODEL, 'gemini-4-neon');
  // a reason that names its retry time is kept to it
  const soon = new Date(Date.now() + 5 * 60_000).toISOString();
  agents.agyFellBack('ben-chat', 'quota', soon);
  assert.equal(agents.coordinatorOnAgy('ben-chat'), false);
  t.mock.method(Date, 'now', () => Date.parse(soon) + 1);
  assert.equal(agents.coordinatorOnAgy('ben-chat'), true);
});

test("w8996: just after a start the portal's agy may still be downloading: the start waits rather than fall back", (t) => {
  const { agents, store } = setup(t, { gemini: 'neon', agySignIn: 'agy-ben' }, null);
  agents.setModelList('ben', 'chat', { primary: ['gemini-4-neon'], fallback: ['opus'] }, page('Ben'));
  assert.throws(() => agents.orchestratorEnv(BEN, 'ben-chat'), /Antigravity CLI is not in place yet/);
  assert.equal(store.readTranscript('ben-chat').length, 0, 'no fall-back line');
});

test('w8996: with orchestrator.moveContext "resume", moving between Claude and agy keeps each runtime its own conversation to resume', (t) => {
  const { agents } = setup(t, { gemini: 'neon', agySignIn: 'agy-ben', moveContext: 'resume' });
  const settle = (info: SessionInfo, agy: boolean) => (agents as unknown as { settleRuntime: (i: SessionInfo, a: boolean) => void }).settleRuntime(info, agy);
  const info = { id: 'ben-chat', sdkSessionId: 'claude-1', model: 'opus' } as SessionInfo;
  settle(info, true);
  assert.equal(info.runtime, 'agy');
  assert.equal(info.sdkSessionId, undefined, 'agy starts a conversation of its own');
  assert.equal(info.otherRuntimeSession, 'claude-1');
  info.sdkSessionId = 'acp-7';
  info.model = 'gemini-4-neon';
  settle(info, true);
  assert.equal(info.sdkSessionId, 'acp-7', 'no move, no swap');
  settle(info, false);
  assert.equal(info.runtime, undefined);
  assert.equal(info.sdkSessionId, 'claude-1', 'back on Claude it resumes its Claude conversation');
  assert.equal(info.otherRuntimeSession, 'acp-7');
  assert.equal(info.model, undefined, 'a Gemini model is no Claude model');
  settle(info, true);
  assert.equal(info.sdkSessionId, 'acp-7');
});

test("w8996: a coordinator on agy reads its memory folder's index in its brief", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-neon-mem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.match(agyMemoryIndex(dir), /empty: no memories saved yet/);
  fs.writeFileSync(path.join(dir, 'MEMORY.md'), Array.from({ length: 250 }, (_, i) => `- line ${i}`).join('\n'));
  const idx = agyMemoryIndex(dir);
  assert.match(idx, /- line 0\n/);
  assert.match(idx, /- line 199/);
  assert.doesNotMatch(idx, /- line 200/);
});

test("w8998: every coordinator's own portal tools are in its allowedTools, so on agy they run unasked like on Claude; nothing else is", async () => {
  await withCoordinators((agents, kinds) => {
    for (const [kind, info] of kinds) {
      const o = agents.orchestratorOptions(info) as Parameters<typeof permissionRule>[1] & { allowedTools: string[]; mcpServers: Record<string, unknown> };
      assert.ok(o.allowedTools.includes('mcp__sandboxes'), `${kind}: its portal tools are allowed`);
      assert.deepEqual(Object.keys(o.mcpServers), ['sandboxes'], `${kind}: the one portal server`);
      assert.notEqual(o.permissionMode, 'bypassPermissions', `${kind}: not every tool`);
      for (const tool of ['list_work', 'message_agent', 'set_app_config']) assert.equal(permissionRule(`mcp__sandboxes__${tool}`, o), 'allow', `${kind}: ${tool}`);
      assert.equal(permissionRule('mcp__machine__read_work', o), undefined, `${kind}: another server's tool is still asked`);
      assert.equal(permissionRule('Bash', o), undefined, `${kind}: no shell`);
    }
  });
});
