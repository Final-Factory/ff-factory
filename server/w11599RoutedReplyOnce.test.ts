// w11599: one turn of a project's orchestrator is handed back to the All projects chat once, however many routed messages
// it answers; a different answer always arrives.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TranscriptEvent } from '../shared/types.ts';
import { checkRouteBody, ROUTE_CLOSED_POLL_MS, ROUTE_FOLLOWUP_MAX, ROUTE_FOLLOWUP_WINDOW_MS, ROUTE_LATE_MS, ROUTE_LATE_POLL_MS, ROUTE_WAIT_MS, routeLine, routeNoAnswer, routeReplyBody, routeReplyRead } from '../shared/projectRoute.ts';
import type { Auth } from './auth.ts';
import { cellInternal, CellIdentity } from './cellIdentity.ts';
import { CellProxy } from './cellProxy.ts';
import type { Projects } from './projects.ts';
import { ProjectRoutes } from './projectRoute.ts';
import { fileWrites } from './writeLane.ts';

/** The project's side: its orchestrator's transcript, and the two calls its portal answers. */
function cell() {
  const events: TranscriptEvent[] = [];
  const t = '2026-12-26T16:39:00Z';
  const c = {
    /** 0: down. */
    status: 200,
    /** Reply reads the project's portal answered. */
    reads: 0,
    user: (text: string) => void events.push({ seq: events.length + 1, t, kind: 'user', from: 'system', text }),
    say: (text: string) => void events.push({ seq: events.length + 1, t, kind: 'assistant', text }),
    end: () => void events.push({ seq: events.length + 1, t, kind: 'result', ok: true, text: '', costUsd: 0, turns: 1, durationMs: 1 }),
    /** A whole turn. */
    turn: (text: string, trigger = '[worker update] something finished') => {
      c.user(trigger);
      c.say(text);
      c.end();
    },
    route: (raw: unknown) => {
      const b = checkRouteBody(raw);
      if (typeof b === 'string') return { status: 400, body: { error: b } };
      c.user(routeLine({ id: b.id, displayName: 'Loth', message: b.message }));
      return { status: 200, body: { ok: true } };
    },
    routeReply: (raw: unknown) => {
      const b = checkRouteBody(raw, false);
      return typeof b === 'string' ? { status: 400, body: { error: b } } : { status: 200, body: routeReplyBody(events, b) };
    },
    call: async (_project: string, p: string, body: unknown) => {
      if (c.status !== 200) return { status: c.status, body: '' };
      if (p !== '/internal/route') c.reads++;
      const r = p === '/internal/route' ? c.route(body) : c.routeReply(body);
      return { status: r.status, body: JSON.stringify(r.body) };
    },
  };
  return c;
}

/** The main portal's side. */
function hub(t: TestContext, call: (project: string, p: string, body: unknown) => Promise<{ status: number; body: string }>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11599-'));
  t.after(async () => {
    await fileWrites.idle();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const timers: (() => void | Promise<void>)[] = [];
  const sent: string[] = [];
  const start = (): ProjectRoutes =>
    new ProjectRoutes({
      dataDir: dir,
      tabs: () => [{ id: 'final-factory', name: 'Final Factory' }],
      call,
      send: (_session, text) => void sent.push(text),
      now: (): number => h.now,
      later: (fn) => void timers.push(fn),
    });
  const h = {
    now: 1_000_000,
    timers,
    /** What arrived since the last look. */
    news: () => sent.splice(0),
    routes: start(),
    async route(message = 'look at this') {
      const said = await h.routes.route({ username: 'loth', displayName: 'Loth', askerSession: 's-master', askerPortal: true, project: 'final-factory', message });
      return said.match(/ as (r[0-9a-f]{10})\./)![1]!;
    },
    async tick(times = 1) {
      for (let i = 0; i < times; i++) for (const fn of timers.splice(0)) await fn();
    },
    async restart() {
      await fileWrites.idle();
      timers.length = 0;
      h.routes = start();
    },
  };
  return h;
}

/** `n` routed messages, each answered in a turn of its own and handed back. */
async function openThreads(h: ReturnType<typeof hub>, c: ReturnType<typeof cell>, n: number) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    ids.push(await h.route(`task ${i}`));
    c.say(`Started task ${i}.`);
    c.end();
    await h.tick();
    assert.equal(h.news().length, 1);
  }
  return ids;
}

test('several open threads, one reply naming them all: one line, under the newest, naming the others', async (t) => {
  const c = cell();
  const h = hub(t, c.call);
  const ids = await openThreads(h, c, 4);
  assert.equal(h.timers.length, 1, 'one poll for the whole lane');
  c.turn(`Four of the five backup copies are in. (${ids.join(', ')})`);
  await h.tick(3);
  const got = h.news();
  assert.equal(got.length, 1);
  assert.match(got[0]!, new RegExp(`^\\[routed follow-up ${ids[3]}\\].* It also answers ${ids[2]}, ${ids[1]}, ${ids[0]}, and comes only once\\.`));
  assert.match(got[0]!, /Four of the five backup copies are in\./);
});

test('a new message answered in a turn that names older ones: one reply, under the new id', async (t) => {
  const c = cell();
  const h = hub(t, c.call);
  const [a, b] = await openThreads(h, c, 2);
  // The routed text itself names an old thread, as an orchestrator writes it.
  const id = await h.route(`About ${a}: thanks`);
  c.say(`Three copies are in. (${b})`);
  c.end();
  await h.tick(3);
  const got = h.news();
  assert.equal(got.length, 1);
  assert.match(got[0]!, new RegExp(`^\\[routed reply ${id}\\].* It also answers ${b}, ${a},`));
});

test('two messages answered in one turn get one line that names both; one routed mid-turn gets the whole turn', async (t) => {
  const c = cell();
  const h = hub(t, c.call);
  const a = await h.route('first');
  c.say('On the first.');
  const b = await h.route('second');
  c.say('Both done.');
  c.end();
  await h.tick(3);
  const got = h.news();
  assert.equal(got.length, 1);
  assert.match(got[0]!, new RegExp(`^\\[routed reply ${b}\\].* It also answers ${a},`));
  assert.match(got[0]!, /On the first\.\n\nBoth done\./);
});

test('two different replies both arrive, in order, also when both ended between two polls', async (t) => {
  const c = cell();
  const h = hub(t, c.call);
  const [a, b] = await openThreads(h, c, 2);
  c.turn(`Two copies are in. (${a}, ${b})`);
  c.turn(`Two copies are in! (${a}, ${b})`);
  await h.tick();
  let got = h.news();
  assert.equal(got.length, 2);
  assert.match(got[0]!, /Two copies are in\. /);
  assert.match(got[1]!, /Two copies are in! /);
  c.turn(`w1 merged. (${a})`);
  c.turn(`w2 merged. (${b})`);
  await h.tick(2);
  got = h.news();
  assert.deepEqual(got.map((s) => s.slice(0, 30)), [a, b].map((id) => `[routed follow-up ${id}]`));
});

test('the same words again are a copy for the same thread, and news for one that never got them', async (t) => {
  const c = cell();
  const h = hub(t, c.call);
  const [a, b] = await openThreads(h, c, 2);
  c.turn('Merged.', `[wake_me] tell ${a}`);
  await h.tick();
  assert.equal(h.news().length, 1);
  c.turn('Merged.', `[wake_me] tell ${a}`);
  await h.tick();
  assert.deepEqual(h.news(), []);
  c.turn('Merged.', `[wake_me] tell ${b}`);
  await h.tick();
  assert.match(h.news().join('|'), new RegExp(`^\\[routed follow-up ${b}\\][^|]*Merged\\.[^|]*$`));
  const id = await h.route('merge the third');
  c.say('Merged.');
  c.end();
  await h.tick();
  assert.match(h.news().join('|'), new RegExp(`^\\[routed reply ${id}\\][^|]*$`));
});

test('a "-" or empty turn is no follow-up and does not end the watch; as the first reply it says it was empty', async (t) => {
  for (const s of ['', ' \n', '-', '–', '—', '-\n\n-']) assert.equal(routeNoAnswer(s), true, JSON.stringify(s));
  for (const s of ['0', 'ok', '👍', '- done', '?']) assert.equal(routeNoAnswer(s), false, s);
  const c = cell();
  const h = hub(t, c.call);
  const [a] = await openThreads(h, c, 1);
  for (let i = 0; i < ROUTE_FOLLOWUP_MAX + 2; i++) {
    c.turn('-', `[wake_me] check on ${a}`);
    await h.tick();
  }
  assert.deepEqual(h.news(), []);
  c.turn(`It is done. (${a})`);
  await h.tick();
  assert.equal(h.news().length, 1);

  const id = await h.route('anything to say?');
  c.say('-');
  c.end();
  await h.tick();
  const got = h.news();
  assert.equal(got.length, 1);
  assert.match(got[0]!, new RegExp(`^\\[routed reply ${id}\\][^]*\\(an empty reply\\)`));
});

test('after a portal restart: a reply handed back before it is not repeated, a new one arrives once', async (t) => {
  const c = cell();
  let failFor: string | undefined;
  // The project's portal fails for one thread only, so that thread finds the turn after the restart.
  const h = hub(t, async (p, u, body) => ((body as { id: string }).id === failFor ? { status: 0, body: '' } : c.call(p, u, body)));
  const [a, b] = await openThreads(h, c, 2);
  failFor = a;
  c.turn(`Copies are in. (${a}, ${b})`);
  await h.tick();
  assert.equal(h.news().length, 1);
  await h.restart();
  failFor = undefined;
  await h.tick(2);
  assert.deepEqual(h.news(), []);

  // And one that ended while the portal was down, past the threads' window.
  c.turn(`All copies are in. (${a}, ${b})`);
  h.now += ROUTE_FOLLOWUP_WINDOW_MS + 1;
  await h.restart();
  await h.tick(2);
  assert.match(h.news().join('|'), /^[^|]*All copies are in\.[^|]*$/);
});

test('a first reply found late, in a turn handed back without its id, is a short line and not the text again', async (t) => {
  const c = cell();
  let failFor: string | undefined;
  const h = hub(t, async (p, u, body) => ((body as { id: string }).id === failFor && u === '/internal/route-reply' ? { status: 0, body: '' } : c.call(p, u, body)));
  const a = await h.route('first');
  const b = await h.route('second');
  c.say('Both are filed.');
  c.end();
  failFor = a;
  await h.tick();
  assert.equal(h.news().length, 1);
  failFor = undefined;
  await h.tick(3);
  const got = h.news();
  assert.equal(got.length, 1);
  assert.match(got[0]!, new RegExp(`^\\[routed reply ${a}\\].*in the same turn as ${b}: you have that text already`));
  assert.doesNotMatch(got[0]!, /Both are filed/);
});

test('a thread closes after its window or its own follow-ups; copies do not use up an older one; a closed one still gets a reply that names only it', async (t) => {
  const c = cell();
  const h = hub(t, c.call);
  const [a, b] = await openThreads(h, c, 2);
  for (let i = 0; i < ROUTE_FOLLOWUP_MAX; i++) {
    c.turn(`Step ${i}. (${a}, ${b})`);
    await h.tick();
  }
  assert.equal(h.news().length, ROUTE_FOLLOWUP_MAX);
  // The newest is full; the older one still takes its own answer.
  c.turn(`Only the first thread. (${a})`);
  await h.tick();
  assert.match(h.news().join('|'), new RegExp(`^\\[routed follow-up ${a}\\]`));
  h.now += ROUTE_FOLLOWUP_WINDOW_MS;
  await h.tick();

  // Closed: read every 5 minutes, and only for a reply that names it.
  let reads = c.reads;
  await h.tick(5);
  assert.equal(c.reads, reads, 'no read between two slow polls');
  c.turn('w1 merged.', `[worker update] w1, filed for ${a}`);
  h.now += ROUTE_CLOSED_POLL_MS;
  await h.tick();
  assert.deepEqual(h.news(), [], 'a turn that only started from its id is none');
  await h.restart();
  c.turn(`Late, but done. (${a}, ${b})`);
  h.now += ROUTE_CLOSED_POLL_MS;
  await h.tick(3);
  assert.match(h.news().join('|'), new RegExp(`^\\[routed follow-up ${b}\\].* It also answers ${a},[^|]*Late, but done\\.[^|]*$`));

  // An open thread takes the turn: the closed ones are not named and send no copy.
  const [open] = await openThreads(h, c, 1);
  c.turn(`All of it. (${a}, ${b}, ${open})`);
  await h.tick();
  h.now += ROUTE_CLOSED_POLL_MS;
  await h.tick(2);
  const got = h.news();
  assert.equal(got.length, 1);
  assert.match(got[0]!, new RegExp(`^\\[routed follow-up ${open}\\]`));
  assert.doesNotMatch(got[0]!, /It also answers/);

  h.now += ROUTE_FOLLOWUP_WINDOW_MS;
  await h.tick();
  h.now += ROUTE_LATE_MS;
  await h.tick();
  assert.equal(h.timers.length, 0, 'nothing is watched after the outer limit');
  reads = c.reads;
  c.turn(`Too late. (${a}, ${b})`);
  await h.tick();
  assert.deepEqual(h.news(), []);
  assert.equal(c.reads, reads);
});

test('a first reply that takes hours: "no reply yet" once, then the reply once, also over a portal restart', async (t) => {
  const c = cell();
  const h = hub(t, c.call);
  const id = await h.route('a long job');
  c.say('Looking.');
  h.now += ROUTE_WAIT_MS;
  await h.tick();
  const said = h.news();
  assert.equal(said.length, 1);
  assert.match(said[0]!, new RegExp(`^\\[routed reply ${id}\\] Final Factory: no reply yet\\..*Looking\\..*within 12 hours: do not send the message again`));

  const reads = c.reads;
  await h.tick(5);
  assert.equal(c.reads, reads, 'read once a minute, not at every step');
  h.now += 3 * 60 * 60_000;
  await h.tick();
  await h.restart();
  await h.tick(2);
  assert.deepEqual(h.news(), [], 'not said again after a restart');

  c.say('The long job is done.');
  c.end();
  h.now += ROUTE_LATE_POLL_MS;
  await h.tick(3);
  assert.match(h.news().join('|'), new RegExp(`^\\[routed reply ${id}\\][^|]*The long job is done\\.[^|]*$`));
  // Its thread is open like any other now.
  c.turn(`And merged. (${id})`);
  await h.tick(2);
  assert.match(h.news().join('|'), new RegExp(`^\\[routed follow-up ${id}\\][^|]*And merged\\.[^|]*$`));
});

test('late messages do not block new ones, and a turn that answers a late and a new one comes once', async (t) => {
  const c = cell();
  const h = hub(t, c.call);
  const late: string[] = [];
  for (let i = 0; i < 6; i++) late.push(await h.route(`job ${i}`));
  await assert.rejects(h.route('a seventh'), 'six are in flight');
  h.now += ROUTE_WAIT_MS;
  await h.tick();
  assert.equal(h.news().length, 6);
  await h.restart();
  const id = await h.route('a new one');
  c.say('All seven are done.');
  c.end();
  await h.tick(); // the restart lets the late ones be read at once; the next look is a minute on
  h.now += ROUTE_LATE_POLL_MS;
  await h.tick(2);
  const got = h.news();
  assert.equal(got.length, 1);
  assert.match(got[0]!, new RegExp(`^\\[routed reply ${id}\\].* It also answers ${[...late].reverse().join(', ')},`));
});

test('a late one between two slow looks is named in the line of the new one that found the turn', async (t) => {
  const c = cell();
  const h = hub(t, c.call);
  const late = await h.route('slow');
  h.now += ROUTE_WAIT_MS;
  await h.tick();
  h.news();
  const id = await h.route('new');
  c.say('Both are done.');
  c.end();
  await h.tick();
  assert.match(h.news().join('|'), new RegExp(`^\\[routed reply ${id}\\].* It also answers ${late},[^|]*$`));
});

test('a late one is given up after the outer limit, but a reply that came while the main portal was down still arrives', async (t) => {
  const c = cell();
  const h = hub(t, c.call);
  await h.route('never answered');
  h.now += ROUTE_WAIT_MS;
  await h.tick();
  assert.equal(h.news().length, 1);
  h.now += ROUTE_LATE_MS;
  await h.tick();
  assert.deepEqual(h.news(), []);
  assert.equal(h.timers.length, 0);

  const id = await h.route('answered overnight');
  h.now += ROUTE_WAIT_MS;
  await h.tick();
  h.news();
  c.say('Here it is.');
  c.end();
  h.now += ROUTE_LATE_MS + ROUTE_WAIT_MS;
  await h.restart();
  await h.tick();
  assert.match(h.news().join('|'), new RegExp(`^\\[routed reply ${id}\\][^|]*Here it is\\.[^|]*$`));
});

test("the project's portal finds a first reply whose routed message left the usual tail, and searches further back only when a turn ended", () => {
  const t = '2026-12-26T16:39:00Z';
  const id = 'r0123456789';
  const events: TranscriptEvent[] = [{ seq: 1, t, kind: 'user', from: 'system', text: routeLine({ id, displayName: 'Loth', message: 'go' }) }];
  for (let i = 0; i < 50; i++) events.push({ seq: events.length + 1, t, kind: 'assistant', text: `step ${i}` });
  const asked: number[] = [];
  const read = (n: number) => (asked.push(n), events.slice(-n));
  const gone = new Set<string>();
  assert.equal(routeReplyRead(read, 10, { id }, gone).done, false);
  assert.deepEqual(asked.splice(0), [10], 'the turn still runs');
  events.push({ seq: events.length + 1, t, kind: 'result', ok: true, text: '', costUsd: 0, turns: 1, durationMs: 1 });
  const got = routeReplyRead(read, 10, { id }, gone);
  assert.deepEqual([got.done, got.seq, got.text.startsWith('step 0')], [true, 52, true]);
  asked.length = 0;
  for (let i = 0; i < 3; i++) assert.equal(routeReplyRead(read, 10, { id: 'r9999999999' }, gone).missing, true);
  assert.equal(asked.length, 4, 'an unknown id is searched for further back once');
});

test('between two portals, over the signed channel: one reply for three threads arrives once, the next different one too', async (t) => {
  const c = cell();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w11599-cell-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const secret = randomBytes(32).toString('hex');
  fs.mkdirSync(path.join(dir, 'cells'), { mode: 0o700 });
  const secretFile = path.join(dir, 'cells', 'final-factory');
  fs.writeFileSync(secretFile, secret, { mode: 0o600 });
  const identity = new CellIdentity({ project: 'final-factory', hubPeer: 'loopback', secretFile }, () => true);
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readJson = async (req: http.IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const b of req) chunks.push(b as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  };
  const srv = http.createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0]!;
    const v = identity.verify(req, pathname);
    if (!v.ok) return send(res, v.status, { error: v.why });
    void cellInternal({ project: 'final-factory', readJson, send, route: c.route, routeReply: c.routeReply } as unknown as Parameters<typeof cellInternal>[0], req, res, pathname);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  const target = { id: 'final-factory', protocol: 'http:' as const, host: '127.0.0.1', port: (srv.address() as { port: number }).port, remote: false };
  const proxy = new CellProxy({
    auth: { accounts: () => [], roleIn: () => 'owner' } as unknown as Auth,
    projects: { list: () => [], cells: () => [target], cellOf: () => target } as unknown as Projects,
    secretsDir: dir,
    machineLinkMode: () => 'off',
    publicUrl: () => 'https://hub.example',
    send,
    log: () => undefined,
  });
  const h = hub(t, (_project, p, body) => proxy.call(target, 'POST', p, body, true));
  const ids = await openThreads(h, c, 3);
  c.turn(`Four of five are in. (${ids.join(', ')})`);
  await h.tick(3);
  assert.equal(h.news().length, 1);
  c.turn(`Five of five are in. (${ids.join(', ')})`);
  await h.tick(3);
  assert.match(h.news().join('|'), /^[^|]*Five of five are in\.[^|]*$/);
});
