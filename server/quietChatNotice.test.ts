import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, setQueryForTesting } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, TranscriptEvent, UserInfo } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { useFakeVault } from './testVault.ts';

// Every Claude process runs on a vault token (w1078): these tests start orchestrators.
useFakeVault();
setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

/**
 * w7859 review 2: a person's brief is built when their orchestrator starts, so set_app_config orchestrator.quietChat tells a
 * running orchestrator of each person whose setting changed, at once; nobody else, and no orchestrator is started for it.
 */
const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner' },
  { ...LOTH, role: 'member' },
];

async function until(what: string, cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('set_app_config orchestrator.quietChat tells the running orchestrator of the person it changed, on and off (w7859)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-quietchat-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ port: 8790 }, null, 2));
  const before = process.env.FFSB_CONFIG;
  process.env.FFSB_CONFIG = file;
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: 'https://github.com/Final-Factory/FinalFactory.git', basePath: path.join(dir, 'base') },
    defaultBase: 'origin/develop',
    models: ['opus', 'sonnet'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  const o = agents.orchestrators;
  t.after(async () => {
    if (before === undefined) delete process.env.FFSB_CONFIG;
    else process.env.FFSB_CONFIG = before;
    o.close();
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const call = async (info: SessionInfo, name: string, args: Record<string, unknown>) => {
    const tool = agents.orchestratorBelt(info).find((x) => x.name === name);
    if (!tool) throw new Error(`${info.title} has no ${name}`);
    const r = await tool.handler(args);
    return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
  };
  const settings = (id: string) => store.readTranscript(id).filter((e): e is Extract<TranscriptEvent, { kind: 'user' }> => e.kind === 'user' && e.from === 'system' && e.text.startsWith('[settings] Quiet chat'));

  // Lothsahn's orchestrator runs; Ben's does not yet.
  const loth = o.personalFor(LOTH);
  const ben = o.personalFor(BEN);
  ben.lastFrom = 'human';
  const on = await call(ben.info, 'set_app_config', { key: 'orchestrator.quietChat', value: { lothsahn: true }, user_asked: true });
  assert.equal(on.isError, false, on.text);
  assert.deepEqual(cfg.orchestrator.quietChat, { lothsahn: true });
  await until("Lothsahn's orchestrator is told", () => settings(loth.info.id).length === 1);
  assert.match(settings(loth.info.id)[0].text, /^\[settings\] Quiet chat is now on for Lothsahn\. .*reply "-" instead of the line you would relay/s);
  assert.equal(settings(ben.info.id).length, 0, 'Ben is not told: his did not change');

  // Setting it again changes nothing: no second notice. Off: told once more.
  await call(ben.info, 'set_app_config', { key: 'orchestrator.quietChat', value: { lothsahn: true }, user_asked: true });
  await call(ben.info, 'set_app_config', { key: 'orchestrator.quietChat', value: { lothsahn: false }, user_asked: true });
  await until('the off notice', () => settings(loth.info.id).length === 2);
  assert.match(settings(loth.info.id)[1].text, /^\[settings\] Quiet chat is now off for Lothsahn/);
});
