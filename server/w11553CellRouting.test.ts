// w11553: a message for a project goes to its cell whenever it has one, Final Factory's too. The targets come from the
// real registry (Projects.tabsFor): w9008's and w8936's own tests set `builtIn` by hand, so they missed that it never did.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Auth } from './auth.ts';
import { Projects } from './projects.ts';
import { ProjectAsks } from './projectAsk.ts';
import { PROJECT_ROUTES_FILE, ProjectRoutes } from './projectRoute.ts';
import { KEEP_MS } from './keptSends.ts';
import { MasterInbox } from './masterMessage.ts';
import { fileWrites } from './writeLane.ts';
import { movedChatBrief } from '../shared/movedChat.ts';

const PW = 'a-long-password-1';
const FF_CELL = { id: 'final-factory', name: 'Final Factory', cell: { port: 4701 } };

/** A hub whose registry and logins are real, and whose cell answers as `cell` says. */
async function hub(t: TestContext, projects: object[], finalFactoryCell: boolean) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11553-'));
  t.after(async () => {
    await fileWrites.idle();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify({ projects }));
  const registry = new Projects(dir, () => 'Final Factory', { finalFactoryCell });
  const auth = new Auth(dir, { trustProxy: false });
  await auth.setUser('ben', PW, { role: 'owner' });
  auth.setGrants('ben', { projects: { 'final-factory': 'owner', wingman: 'owner' } });
  const h = {
    dir,
    registry,
    auth,
    now: 1_000_000,
    /** What the cell does with a call: its status (0: down). */
    status: 200,
    /** The cell takes the message, and its answer is lost. */
    loseAnswer: false,
    got: [] as { project: string; path: string; body: { id: string; message?: string; question?: string } }[],
    oldChat: [] as string[],
    sent: [] as { session: string; text: string }[],
    timers: [] as (() => void)[],
    async tick() {
      for (const fn of h.timers.splice(0)) fn();
      await new Promise((r) => setTimeout(r, 5));
    },
  };
  const has = (id: string) => h.got.some((g) => g.body.id === id);
  const deps = {
    dataDir: dir,
    tabs: (u: string) => registry.tabsFor(auth, u),
    call: async (project: string, p: string, raw: unknown) => {
      if (!registry.cellOf(project)) return { status: 0, body: 'no cell' };
      const body = raw as { id: string };
      if (h.status !== 200) return { status: h.status, body: h.status ? '{"error":"paused for an update"}' : 'connect ECONNREFUSED' };
      if (p === '/internal/route-reply' || p === '/internal/ask-answer') {
        return { status: 200, body: JSON.stringify(has(body.id) ? { done: true, text: `the cell's answer` } : { done: false, text: '', missing: true }) };
      }
      h.got.push({ project, path: p, body });
      return h.loseAnswer ? { status: 0, body: 'timed out' } : { status: 200, body: '{"ok":true}' };
    },
    send: (session: string, text: string) => void h.sent.push({ session, text }),
    now: () => h.now,
    later: (fn: () => void) => void h.timers.push(fn),
  };
  const local = {
    localRoute: (a: { message: string }) => {
      h.oldChat.push(a.message);
      return { status: 200, body: { ok: true } };
    },
    localReply: () => ({ done: true, text: 'the old chat' }),
  };
  return { h, routes: () => new ProjectRoutes({ ...deps, ...local }), asks: () => new ProjectAsks(deps) };
}

const routeTo = (project: string, message = 'fix the belt') => ({ username: 'ben', displayName: 'Ben', askerSession: 's-master', askerPortal: true, project, message });
const askOf = (project: string) => ({ username: 'ben', displayName: 'Ben', askerSession: 's-master', project, question: 'what is running?' });

for (const flag of [true, false]) {
  test(`(a) Final Factory in a live cell (finalFactoryCell ${flag}): a route and a question reach the cell, never the old chat`, async (t) => {
    const { h, routes, asks } = await hub(t, [FF_CELL], flag);
    assert.match(await routes().route(routeTo('final-factory')), /^routed to Ben's own orchestrator in Final Factory/);
    assert.match(await asks().ask(askOf('final-factory')), /^sent to Ben's own orchestrator in Final Factory/);
    assert.deepEqual(h.got.map((g) => [g.project, g.path]), [['final-factory', '/internal/route'], ['final-factory', '/internal/ask']]);
    await h.tick();
    assert.equal(h.sent.length, 2);
    for (const s of h.sent) assert.match(s.text, /the cell's answer/);
    assert.deepEqual(h.oldChat, []);
  });
}

test('(b) a project without a cell: the hub serves its own built-in one in-process, and any other is kept, not misdelivered', async (t) => {
  const legacy = await hub(t, [{ id: 'wingman', name: 'Wingman' }], false);
  assert.match(await legacy.routes().route(routeTo('final-factory')), /^routed to Ben's own orchestrator/);
  assert.deepEqual(legacy.h.oldChat, ['fix the belt']);
  assert.match(await legacy.asks().ask(askOf('final-factory')), /is this project: answer from your own tools/);
  assert.match(await legacy.routes().route(routeTo('wingman')), /^NOT delivered to Wingman yet: it has no running portal of its own/);
  assert.equal(legacy.h.oldChat.length, 1);

  const moved = await hub(t, [{ id: 'final-factory', name: 'Final Factory' }], true);
  assert.match(await moved.routes().route(routeTo('final-factory')), /^NOT delivered to Final Factory yet/);
  assert.deepEqual(moved.h.oldChat, []);
});

for (const [name, status, why] of [['down', 0, /its portal is not answering/], ['refusing', 503, /it refused \(503\): paused for an update/]] as const) {
  test(`(c) a cell that is ${name}: the sender is told, the message is kept across a restart and delivered once it answers`, async (t) => {
    const { h, routes, asks } = await hub(t, [FF_CELL], true);
    h.status = status;
    const r = await routes().route(routeTo('final-factory'));
    const q = await asks().ask(askOf('final-factory'));
    for (const said of [r, q]) {
      assert.match(said, /^NOT delivered to Final Factory yet/);
      assert.match(said, why);
      assert.match(said, /do not send it again/);
    }
    await h.tick();
    assert.deepEqual([h.got, h.oldChat, h.sent], [[], [], []]);

    // The hub restarts: the old process's timers are gone.
    await fileWrites.idle();
    h.timers.length = 0;
    routes();
    asks();
    h.status = 200;
    await h.tick();
    assert.deepEqual(h.got.map((g) => g.body.message ?? g.body.question), ['fix the belt', 'what is running?']);
    assert.match(r, new RegExp(h.got[0]!.body.id));
    await h.tick();
    assert.equal(h.sent.filter((s) => s.session === 's-master' && /the cell's answer/.test(s.text)).length, 2);
    assert.deepEqual(h.oldChat, []);
  });
}

test('(c) a message the cell took while its answer was lost is not delivered twice', async (t) => {
  const { h, routes, asks } = await hub(t, [FF_CELL], true);
  h.loseAnswer = true;
  assert.match(await routes().route(routeTo('final-factory')), /^NOT delivered/);
  assert.match(await asks().ask(askOf('final-factory')), /^NOT delivered/);
  h.loseAnswer = false;
  await h.tick();
  await h.tick();
  assert.equal(h.got.length, 2);
  assert.equal(h.sent.length, 2);
});

test('(c) a message no cell ever took is given up aloud, and one whose person lost the project is not delivered', async (t) => {
  const { h, routes } = await hub(t, [FF_CELL, { id: 'wingman', name: 'Wingman', cell: { port: 4702 } }], true);
  h.status = 0;
  const all = routes();
  await all.route(routeTo('final-factory', 'the first'));
  h.now += KEEP_MS;
  await h.tick();
  assert.match(h.sent[0]!.text, /NEVER delivered and is no longer kept: its portal is not answering\. What it said: the first/);

  await all.route(routeTo('wingman', 'the second'));
  h.auth.setGrants('ben', { projects: { 'final-factory': 'owner' } });
  h.status = 200;
  await h.tick();
  assert.match(h.sent[1]!.text, /NEVER delivered .*Ben no longer holds that project/);
  assert.deepEqual(h.got, []);
});

test('a route left waiting on the old chat when its project moved ends saying so, and reads nothing from that chat', async (t) => {
  const { h, routes } = await hub(t, [FF_CELL], true);
  const left = { id: 'rabcdef1234', project: { id: 'final-factory', name: 'Final Factory' }, username: 'ben', askerSession: 's-master', until: h.now + 60_000, local: true };
  fs.writeFileSync(path.join(h.dir, PROJECT_ROUTES_FILE), JSON.stringify({ active: [left, { ...left, id: 'rabcdef5678', deliveredSeq: 3, followUpUntil: h.now + 60_000 }] }));
  routes();
  await h.tick();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!.text, /rabcdef1234.*moved to its own portal/);
  assert.equal(h.timers.length, 0);
});

test("the master's reply to a cell that is down is kept and arrives once it is back", async () => {
  const timers: (() => void)[] = [];
  const got: unknown[] = [];
  let status = 0;
  const inbox = new MasterInbox({
    tabs: () => [{ id: 'final-factory', name: 'Final Factory' }],
    holdsPortal: () => true,
    displayName: () => 'Ben',
    sendToMaster: () => 's-master',
    readMasterReply: () => ({ done: true, text: 'done at the hub' }),
    callCell: async (_p, _path, body) => {
      if (status === 200) got.push(body);
      return { status, body: '{}' };
    },
    now: () => 1_000_000,
    later: (fn) => void timers.push(fn),
  });
  const tick = async () => {
    for (const fn of timers.splice(0)) fn();
    await new Promise((r) => setTimeout(r, 5));
  };
  await inbox.receiveFromCell('final-factory', 'Final Factory', { seq: 1, id: 'mabcdef1234', at: 1_000_000, person: 'ben', message: 'restart it' });
  await tick();
  assert.deepEqual(got, []);
  status = 200;
  await tick();
  assert.deepEqual(got, [{ id: 'mabcdef1234', person: 'ben', text: 'done at the hub' }]);
  await tick();
  assert.equal(got.length, 1);
});

test('the old chat’s orchestrator is told the project moved, where, and not to answer for it', () => {
  const b = movedChatBrief('Final Factory');
  assert.match(b, /Final Factory moved to its own portal/);
  assert.match(b, /\/p\/final-factory\//);
  assert.match(b, /You do not speak for Final Factory/);
});
