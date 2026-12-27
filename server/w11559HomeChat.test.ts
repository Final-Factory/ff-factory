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
import { isPortalOnlyHub, type Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';
import { fakeQuery } from '../e2e/fakeAgent.ts';
import { setVaultContext } from './vault.ts';
import { useFakeVault } from './testVault.ts';
import { removeTmp } from './testTmp.ts';

/**
 * w11559: which of a person's two chats on the hub hears FF Factory. On a portal-only hub (Final Factory in its own cell) it
 * is their All projects chat; on a legacy hub their project's, as before. The FFBox and remote client callers are in
 * devRequests.test.ts and remoteChat.test.ts.
 */

setQueryForTesting(fakeQuery({ stepMs: 1 }) as never);

const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const CARA: Requester = { userId: 'cara', displayName: 'Cara' };
const PEOPLE: UserInfo[] = [
  { ...LOTH, role: 'owner', portal: true },
  { ...BEN, role: 'owner', portal: true },
  { ...CARA, role: 'member' },
];

async function until(what: string, cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeHub(t: { after: (fn: () => void | Promise<void>) => void }, portalOnly: boolean, before?: (store: Store) => void) {
  useFakeVault();
  t.after(() => setVaultContext(undefined));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11559-'));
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
    ...(portalOnly ? { hub: { finalFactoryCell: true } } : {}),
  } as unknown as Config;
  assert.equal(isPortalOnlyHub(cfg), portalOnly);
  const store = new Store(dir);
  before?.(store);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  const o = agents.orchestrators;
  t.after(async () => {
    o.close();
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    removeTmp(dir);
  });
  /** Both of a person's chats, made: the one that should hear, and the one that should not. */
  const chats = (r: Requester) => {
    const project = o.personalFor(r);
    const portal = o.personalFor(r, true);
    assert.notEqual(project.info.id, portal.info.id);
    return portalOnly ? { home: portal, other: project } : { home: project, other: portal };
  };
  const heard = (id: string, text: string) => store.readTranscript(id).some((e) => 'text' in e && typeof e.text === 'string' && e.text.includes(text));
  return { cfg, store, sessions, agents, o, chats, heard };
}

function addWork(store: Store, id: string, ledger?: 'portal'): WorkItem {
  const now = new Date().toISOString();
  const w: WorkItem = {
    id, title: `Test request ${id}`, brief: `Brief for ${id}`, requestedBy: LOTH, requesters: [LOTH], status: 'active', priority: 'normal', keys: [],
    humanAsked: false, sessionIds: [], overlaps: [], asks: 0, createdAt: now, updatedAt: now, log: [], ...(ledger ? { ledger } : {}),
  };
  store.putWork(w);
  return w;
}

for (const portalOnly of [true, false]) {
  const on = `w11559, ${portalOnly ? 'portal-only' : 'legacy'} hub`;

  test(`${on}: notices to people`, async (t) => {
    const { store, agents, o, chats, heard } = makeHub(t, portalOnly);
    const { home, other } = chats(LOTH);
    const news = agents as unknown as { notifyPeople(people: Requester[], text: string, portal?: boolean): void };
    addWork(store, 'w1');
    addWork(store, 'w2', 'portal');
    const to = async (text: string, chat = home, not = other) => {
      await until(text, () => heard(chat.info.id, text));
      assert.ok(!heard(not.info.id, text), `the other chat never hears "${text}"`);
    };
    o.toPeople([LOTH], '[portal deploy] names no request');
    await to('names no request');
    o.toPeople([LOTH], '[settings] only a chat that exists', true);
    await to('only a chat that exists');
    news.notifyPeople([LOTH], '[worker update] w1 has no ledger mark');
    await to('w1 has no ledger mark');
    news.notifyPeople([LOTH], '[worker update] the sender says project', false);
    await to('the sender says project');
    // A portal request's news goes to the All projects chat on both.
    const portal = o.personalFor(LOTH, true);
    news.notifyPeople([LOTH], '[ledger] w2 is the portal\'s');
    await to("w2 is the portal's", portal, o.personalFor(LOTH));
    assert.equal(o.chatAbout(LOTH, store.work.get('w1')).info.id, home.info.id);
    assert.equal(o.chatAbout(LOTH, undefined).info.id, home.info.id);
    assert.equal(o.chatAbout(LOTH, store.work.get('w2')).info.id, portal.info.id);
  });

  test(`${on}: a person's own words, the CI metrics alert and a message from another person`, async (t) => {
    const { agents, o, chats, heard } = makeHub(t, portalOnly);
    const { home, other } = chats(LOTH);
    const told = async (text: string) => {
      await until(text, () => heard(home.info.id, text));
      assert.ok(!heard(other.info.id, text), text);
    };
    agents.operatorTurn(LOTH, 'words through FFBox');
    await told('words through FFBox');
    agents.ciMetricsAlert('CI is slow today');
    await told('CI is slow today');
    o.messagePerson(chats(BEN).home, { to: 'lothsahn', text: 'hello from Ben' });
    await told('hello from Ben');
  });

  test(`${on}: the heartbeat`, async (t) => {
    const { store, agents, o, chats, heard } = makeHub(t, portalOnly);
    const { home, other } = chats(LOTH);
    store.putSettings({ heartbeat: { lothsahn: 5, cara: 5 } });
    store.putSession({ id: 'busy-1', kind: 'worker', title: 'busy worker', status: 'running', costUsd: 0, turns: 0, requestedBy: LOTH, createdAt: new Date().toISOString() } as unknown as SessionInfo);
    let now = Date.now();
    agents.waker.now = () => now;
    agents.beatHearts();
    now += 6 * 60_000;
    agents.beatHearts();
    await until('the heartbeat', () => heard(home.info.id, '[heartbeat] 1 worker(s) busy'));
    assert.ok(!heard(other.info.id, '[heartbeat]'));
    assert.deepEqual(o.chatsOf('cara'), [], 'a heartbeat makes no chat');
  });

  test(`${on}: who holds no portal grant keeps the one chat they have here`, async (t) => {
    const { agents, o, heard } = makeHub(t, portalOnly);
    assert.equal(o.homeOf('cara'), undefined);
    o.toPeople([CARA], '[settings] to nobody yet', true);
    assert.deepEqual(o.chatsOf('cara'), [], 'a notice for existing chats makes none');
    const cara = o.personalFor(CARA);
    assert.equal(o.homeFor(CARA).info.id, cara.info.id);
    assert.equal(o.homeOf('cara')?.info.id, cara.info.id);
    agents.operatorTurn(CARA, 'her words');
    await until('her words', () => heard(cara.info.id, 'her words'));
    o.toPeople([CARA], '[portal deploy] for everyone');
    await until('the notice', () => heard(cara.info.id, 'for everyone'));
    assert.deepEqual(o.chatsOf('cara').map((h) => h.info.id), [cara.info.id], 'and gets no All projects chat');
  });

  test(`${on}: homeOf finds and never makes`, (t) => {
    const { o } = makeHub(t, portalOnly);
    assert.equal(o.homeOf('lothsahn'), undefined);
    assert.deepEqual(o.chatsOf('lothsahn'), []);
    const made = o.homeFor(LOTH);
    assert.equal(!!made.info.portal, portalOnly);
    assert.equal(o.homeOf('lothsahn')?.info.id, made.info.id);
  });

  test(`${on}: an old shared orchestrator's split at boot`, (t) => {
    const old = { id: 'shared-1', kind: 'orchestrator', title: 'Orchestrator', status: 'idle', model: 'opus', createdAt: new Date().toISOString() } as unknown as SessionInfo;
    const { o } = makeHub(t, portalOnly, (store) => {
      store.putSession(old);
      store.orchestratorId = old.id;
    });
    assert.deepEqual(o.chatsOf('lothsahn').map((h) => !!h.info.portal), [portalOnly]);
    assert.deepEqual(o.chatsOf('cara').map((h) => !!h.info.portal), [false]);
  });
}

test('w11559: a new call that names no chat (personalFor(x), personalOf(x)) is caught: use homeFor or homeOf, or say which', () => {
  // What may name the project chat by leaving `portal` out: chatsOf lists both, login delete removes both, and the cell's
  // own reply reader runs where there is one chat a person.
  const known = ['index.ts: personalOf(me.userId)', 'index.ts: personalOf(u)', 'orchestrators.ts: personalOf(userId)'];
  const found: string[] = [];
  const dir = import.meta.dirname;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts') && !x.endsWith('TestKit.ts'))) {
    for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/orchestrators\.(personal(?:For|Of)\((?:[^(),]|\{[^}]*\})*\))|this\.(personal(?:For|Of)\([^(),]*\))/g)) found.push(`${f}: ${m[1] ?? m[2]}`);
  }
  assert.deepEqual(found.sort(), known);
});
