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
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo } from '../shared/types.ts';
import { isPortalRepo, isPortalWork, portalWorkProblem } from '../shared/portalWork.ts';

// w8931 (docs/master-view.md §11): portal-wide work (FF Factory itself) is filed only for an owner of the hub's project or
// the admin, and never from a project cell.

test('isPortalRepo and isPortalWork: the repo decides when given; without one, FF Factory named in the title or brief', () => {
  for (const r of ['Final-Factory/ff-factory', 'final-factory/FF-FACTORY', 'https://github.com/Final-Factory/ff-factory.git', 'git@github.com:Final-Factory/ff-factory.git', ' Final-Factory/ff-factory/ ']) assert.ok(isPortalRepo(r), r);
  for (const r of ['Final-Factory/FinalFactory', 'Final-Factory/ffbox', 'someone/ff-factory', 'Final-Factory/ff-factory-fork', '', undefined]) assert.ok(!isPortalRepo(r), String(r));
  assert.ok(isPortalWork({ title: 'Tidy the hub tabs', brief: 'x', repo: 'Final-Factory/ff-factory' }));
  assert.ok(isPortalWork({ title: 'FF Factory: nicer chat box', brief: 'x' }));
  assert.ok(isPortalWork({ title: 'Chat box', brief: 'In ff-factory, the composer…' }));
  assert.ok(isPortalWork({ title: 'Chat box', brief: 'In FFFactory the composer…' }));
  assert.ok(!isPortalWork({ title: 'Fix the splitter desync', brief: 'Seen in FF Factory crash list', repo: 'Final-Factory/FinalFactory' }), 'a named game repo is game work');
  assert.ok(!isPortalWork({ title: 'Fix the splitter desync', brief: 'x' }));
});

test('portalWorkProblem: an owner at the hub may; a member may not; nobody in a cell', () => {
  const w = { title: 'FF Factory: nicer chat box', brief: 'x', repo: 'Final-Factory/ff-factory' };
  assert.equal(portalWorkProblem(w, { displayName: 'Ben', role: 'owner', cell: false }), undefined);
  assert.match(portalWorkProblem(w, { displayName: 'Juggler', role: 'member', cell: false })!, /only an owner of Final Factory or the portal's admin/);
  assert.match(portalWorkProblem(w, { displayName: 'Nobody', role: undefined, cell: false })!, /only an owner/);
  assert.match(portalWorkProblem(w, { displayName: 'Ben', role: 'owner', cell: true })!, /only at the hub/);
  assert.equal(portalWorkProblem({ title: 'Fix a crash', brief: 'x' }, { displayName: 'Juggler', role: 'member', cell: true }), undefined);
});

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const JUGGLER: Requester = { userId: 'juggler', displayName: 'Juggler' };
const PEOPLE: UserInfo[] = [
  { ...BEN, role: 'owner' },
  { ...JUGGLER, role: 'member' },
];

function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-portalwork-'));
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
  } as unknown as Config;
  const store = new Store(dir);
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const human = (r: Requester) => {
    const chat = o.personalFor(r);
    chat.lastFrom = 'human';
    o.personWrote(chat.info.id);
    return chat.info;
  };
  const call = async (info: SessionInfo, name: string, args: Record<string, unknown>) => {
    const tool = agents.orchestratorBelt(info).find((x) => x.name === name);
    if (!tool) throw new Error(`${info.title} has no ${name}`);
    const r = await tool.handler(args);
    return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
  };
  return { cfg, store, agents, call, human };
}

test("request_work: an owner's portal-wide request is filed at the hub; a member's is refused and nothing is stored", async (t) => {
  const { store, call, human } = setup(t);
  const filed = await call(human(BEN), 'request_work', { title: 'Nicer chat box on the hub', brief: 'Use the shared composer.', repo: 'Final-Factory/ff-factory' });
  assert.ok(!filed.isError, filed.text);
  const w = [...store.work.values()].at(-1)!;
  assert.equal(w.repo, 'Final-Factory/ff-factory');
  assert.equal(w.needs, 'agent');
  assert.equal(w.requestedBy.userId, 'ben');

  const before = store.work.size;
  const juggler = human(JUGGLER);
  for (const args of [
    { title: 'Nicer chat box on the hub', brief: 'x', repo: 'Final-Factory/ff-factory' },
    { title: 'Make the hub tabs blue', brief: 'x', repo: 'https://github.com/final-factory/FF-Factory.git' },
    { title: 'FF Factory: show my machines', brief: 'x' },
    { title: 'Show my machines', brief: 'In ff-factory, the Machines tab…', needs: 'agent' },
  ]) {
    const r = await call(juggler, 'request_work', args);
    assert.ok(r.isError, `refused: ${JSON.stringify(args)}`);
    assert.match(r.text, /only an owner of Final Factory or the portal's admin/);
  }
  assert.equal(store.work.size, before, 'nothing filed for the member');
  // The member's game work still files.
  const game = await call(juggler, 'request_work', { title: 'Tidy the research panel', brief: 'Seen while using FF Factory.', repo: 'Final-Factory/FinalFactory' });
  assert.ok(!game.isError, game.text);
});

test('request_work in a project cell refuses portal-wide work even for an owner', async (t) => {
  const { cfg, store, call, human } = setup(t);
  (cfg as { cellMode?: unknown }).cellMode = { project: 'wingman', hubPeer: 'loopback', secretFile: '/x' };
  const r = await call(human(BEN), 'request_work', { title: 'Nicer chat box', brief: 'x', repo: 'Final-Factory/ff-factory' });
  assert.ok(r.isError);
  assert.match(r.text, /only at the hub/);
  assert.equal(store.work.size, 0);
});

test("the orchestrator's brief tells an owner to file portal-wide work and a member that they cannot", (t) => {
  const { agents } = setup(t);
  const brief = (r: Requester) => (agents as unknown as { personalBrief: (o: Requester) => string }).personalBrief(r);
  assert.match(brief(BEN), /Portal-wide work \(w8931\).*File it here, with repo Final-Factory\/ff-factory/);
  assert.match(brief(JUGGLER), /Portal-wide work \(w8931\).*Juggler is not one: request_work refuses it/);
});
