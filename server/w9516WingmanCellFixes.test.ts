import { page } from './orchestratorsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { Vault, newKeyText, setVaultContext, type VaultContext } from './vault.ts';
import { poolLimits } from './tokenPool.ts';
import { agentProviderFor, type Config } from './config.ts';
import { windowsInstaller } from './machineJoinHttp.ts';
import { matchCellPath } from './cellProxy.ts';
import type { Requester, SessionInfo, UserInfo } from '../shared/types.ts';

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const PEOPLE: UserInfo[] = [{ ...BEN, role: 'owner', portal: true }];
const B1 = `sk-ant-oat01-${'b'.repeat(48)}`;
const BUNDLE = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{}').toString('base64') } });

function setup(t: { after: (fn: () => void) => void }, extraCfg: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w9516-'));
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  const v = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  v.add({ name: 'vault-ben-1', kind: 'claude', value: B1, owner: 'ben', share: 'owner' });
  v.add({ name: 'agy-ben', kind: 'antigravity', value: BUNDLE, owner: 'ben', share: 'owner' });
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'main',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: true },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
    ...extraCfg,
  } as unknown as Config;
  const ctx: VaultContext = {
    vault: v,
    payer: () => 'ben',
    onProblem: () => {},
    onGithubMissing: () => {},
    limits: () => poolLimits(undefined),
    agyPath: () => '/opt/agy',
    providerOf: (role) => agentProviderFor(cfg, role),
  };
  setVaultContext(ctx);
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  t.after(() => {
    agents.close();
    setVaultContext(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { agents, sessions, store, dir };
}

test('w9516: agentProvider agy Auto chat stays on agy with FF_AGY_HOME and applyAccountConfig never stops it between turns', (t) => {
  const { agents, sessions, store, dir } = setup(t, { agentProvider: 'agy' });
  const view = agents.modelListViews('ben', true).chat!;
  assert.equal(view.auto, true);
  assert.deepEqual(view.primary, ['gemini-4-neon']);
  assert.deepEqual(view.fallback, ['opus']);
  assert.equal(view.model, 'gemini-4-neon');

  const chat = agents.orchestrators.personalFor(BEN);
  const env = agents.orchestratorEnv(BEN, chat.info.id);
  assert.equal(env.FF_AGY_BUNDLE, BUNDLE, 'runs on agy sign-in');
  assert.equal(env.FF_AGY_MODEL, 'gemini-4-neon', 'model set explicitly');
  assert.equal(env.FF_AGY_HOME, path.join(dir, 'agy-home', chat.info.id), 'persistent FF_AGY_HOME kept across turns');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);

  // Simulate a live idle orchestrator running on agy: repeated 30-second checks must NOT stop it.
  const h = sessions.sessions.get(chat.info.id)!;
  Object.defineProperty(h, 'live', { value: true, configurable: true });
  h.info.status = 'idle';
  h.info.account = 'agy:deadbeef1234';
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(agents.applyAccountConfig('the 30-second check'), []);
  }
  const sysLines = store.readTranscript(chat.info.id).filter((e) => e.kind === 'system').map((e) => (e as { text: string }).text);
  assert.equal(sysLines.filter((s) => s.includes('Stopped by FF Factory between turns')).length, 0);
});

test('w9516: on an agentProvider agy portal, explicit Claude chat list or agy fallback stays on Claude instead of flip-flopping via poolRunEnv', (t) => {
  const { agents, sessions } = setup(t, { agentProvider: 'agy' });
  const chat = agents.orchestrators.personalFor(BEN);

  // Explicit Claude list: orchestratorEnv must return Claude, never hijacked back to agy by poolRunEnv.
  agents.setModelList('ben', 'chat', { primary: ['opus'], fallback: [] }, page('Ben'));
  const claudeEnv = agents.orchestratorEnv(BEN, chat.info.id);
  assert.equal(claudeEnv.CLAUDE_CODE_OAUTH_TOKEN, B1);
  assert.equal(claudeEnv.FF_AGY_BUNDLE, undefined);

  // Live on Claude: applyAccountConfig does not stop it.
  const h = sessions.sessions.get(chat.info.id)!;
  Object.defineProperty(h, 'live', { value: true, configurable: true });
  h.info.status = 'idle';
  h.info.account = 'token:claude1234';
  assert.deepEqual(agents.applyAccountConfig('the 30-second check'), []);

  // Back to Auto (Gemini primary), but Gemini quota is out -> falls back to Claude without flip-flopping.
  agents.setModelList('ben', 'chat', null, page('Ben'));
  agents.agyQuota = () => ({ out: 'Gemini quota used up' });
  const fbEnv = agents.orchestratorEnv(BEN, chat.info.id);
  assert.equal(fbEnv.CLAUDE_CODE_OAUTH_TOKEN, B1);
  assert.equal(fbEnv.FF_AGY_BUNDLE, undefined);
  assert.deepEqual(agents.applyAccountConfig('the 30-second check'), []);
});

test('w9516: cell orchestrator guidance never hands a person shell commands, and add_machine join_code is refused on a cell', async (t) => {
  const { agents } = setup(t, { cellMode: { project: 'wingman', hubPeer: 'loopback', secretFile: '/nonexistent' } });
  const personal = (agents as unknown as { personalBrief: (o: Requester) => string }).personalBrief(BEN);
  assert.match(personal, /never give Ben a shell command/i);
  assert.match(personal, /All projects.*chat/i);
  assert.ok(!personal.includes('use ops_worker restart'), 'cell personalBrief does not instruct calling ops_worker locally');

  const rulesPersonal = agents.rulesText('machines', BEN);
  assert.match(rulesPersonal, /no ops_worker of its own/i);
  assert.match(rulesPersonal, /never hand Ben a curl\/irm join command/i);

  const rulesDisp = agents.rulesText('machines');
  assert.match(rulesDisp, /On a project cell/i);
  assert.match(rulesDisp, /Never hand a person a join command/i);

  // add_machine join_code must refuse on a cell instead of returning a curl .../join/unix.sh command.
  const specs = (agents as unknown as { toolSpecs: (kind: string, actor: Requester, ctx: { role: string }) => { name: string; handler: (a: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }> }[] })
    .toolSpecs('orchestrator', BEN, { role: 'dispatcher' });
  const addMachine = specs.find((s) => s.name === 'add_machine')!;
  assert.ok(addMachine);
  const res = await addMachine.handler({ id: 'm3', join_code: true });
  assert.equal(res.isError, true);
  assert.match(res.content[0]?.text ?? '', /project cell.*All projects chat/i);
});

test('w9516: cellProxy matches /p/<id>/join/* and windowsInstaller accepts cell /p/<id> portalUrl', () => {
  assert.deepEqual(matchCellPath('/p/wingman/join/unix.sh'), { id: 'wingman', kind: 'join', cellPath: '/join/unix.sh' });
  assert.deepEqual(matchCellPath('/p/wingman/join'), { id: 'wingman', kind: 'join', cellPath: '/join' });
  const cmd = windowsInstaller('curl __FF_PORTAL_URL__/join/windows.ps1 __FF_JOIN_CODE__', 'https://fff.tail1234.ts.net/p/wingman', 'ABCD-1234');
  assert.equal(cmd, 'curl https://fff.tail1234.ts.net/p/wingman/join/windows.ps1 ABCD-1234');
});
