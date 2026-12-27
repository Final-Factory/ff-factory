import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkRouteBody, type RouteBody } from '../shared/projectRoute.ts';
import type { Agents } from './agents.ts';
import { DESTRUCTIVE_TOOLS, USER_ASKED_TOOLS } from './belts.ts';
import { MasterOutbox, signPersonWordsProof } from './masterMessage.ts';
import { ProjectRoutes, routeWordsVerified, routeWordsWrote, signWrote } from './projectRoute.ts';
import { fileWrites } from './writeLane.ts';
import { BEN, LOTH, OWNERS, putRequests, twoComputers } from './orchestratorsTestKit.ts';

// w11674, 2026-12-27: lothsahn wrote both messages in their All projects chat; the project's dispatcher refused add_machine for
// the request they became, though its refusal said that their quoted words pass. The hub had signed nothing: the route went out
// in a later turn, its person_words joined from the two messages, and only machine holds read signed words at all.

const FIRST = 'Let m3 go down to 10gb.  It never has a lot of free space.';
const SECOND = 'Feel free to resize it so it consistently works. But you just figure out what m3 needs so it can always do work';
const QUOTE = 'Let m3 go down to 10gb.';
const SECRET = 'ab'.repeat(32);
const PROJECT = 'final-factory';
const HOUR = 3_600_000;
const SETTINGS = { id: 'pc', steady_ffu: true, disk_warn_gb: 10, disk_critical_gb: 10 };
const REFUSED = /last filed or changed outside a turn of Lothsahn's/;

type Said = { text: string; from?: 'human' | 'system'; hoursAgo?: number };
const setTurn = (h: object, from: 'human' | 'system') => Object.defineProperty(h, 'turnFrom', { get: () => from, configurable: true });

/** A portal with one open request of lothsahn's, `pc` a worker install, and no turn that is a person's. */
async function portal(t: TestContext, cell: boolean) {
  // Owners hold the portal grant (w8945), so the hub gives them a real All projects chat.
  const env = await twoComputers(t, { people: OWNERS });
  const o = env.agents.orchestrators!;
  if (cell) (env.agents as unknown as { cfg: { cellMode?: object } }).cfg.cellMode = { project: PROJECT };
  putRequests(env.store, [{ id: 'w1', status: 'active', by: LOTH }]);
  env.store.putWork({ ...env.store.work.get('w1')!, humanAsked: false });
  // The computer lothsahn's words name; its id in this kit is pc.
  env.store.putMachine({ ...env.store.machines.get('pc')!, name: 'M3', root: 'D:\\work\\ffw' });
  const disp = env.dispatcher();
  setTurn(disp, 'system');
  /** What reaches the machine record: the tool's own work, past the gate. */
  const set: Record<string, unknown>[] = [];
  const mm = env.machines as unknown as { deployMachine: (a: Record<string, unknown>) => unknown };
  const real = mm.deployMachine.bind(env.machines);
  mm.deployMachine = (a) => {
    set.push(a);
    return real(a);
  };
  const add = (over: object = {}, tool = 'add_machine') => env.call(disp.info, tool, { ...SETTINGS, work_id: 'w1', ...over });
  return { ...env, o, disp, set, add, work: () => env.store.work.get('w1')! };
}

/** Puts `said` in a chat's transcript, as stored. */
async function wrote(env: Awaited<ReturnType<typeof portal>>, chat: { info: { id: string } }, said: Said[]) {
  setTurn(chat, 'system');
  const file = path.join(env.store.transcriptsDir, `${chat.info.id}.jsonl`);
  await fileWrites.landed(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, said.map((s, i) => `${JSON.stringify({ kind: 'user', from: s.from ?? 'human', text: s.text, seq: i + 1, t: new Date(Date.now() - (s.hoursAgo ?? 2) * HOUR).toISOString() })}\n`).join(''));
}

/** The hub and one project's portal, joined by the real route: route_to_project, the signature, the cell's check. */
async function twoPortals(t: TestContext, said: Said[] = [{ text: FIRST }, { text: SECOND }], bens: Said[] = []) {
  const hub = await portal(t, false);
  const master = hub.o.personalFor(LOTH, true);
  assert.ok(master.info.portal, 'an All projects chat');
  await wrote(hub, master, said);
  await wrote(hub, hub.o.personalFor(BEN, true), bens);
  const cell = await portal(t, true);
  const mine = cell.o.personalFor(LOTH, false);
  setTurn(mine, 'system');
  const net = { up: true, tamper: (b: Record<string, unknown>) => b };
  const routes = new ProjectRoutes({
    tabs: () => [{ id: PROJECT, name: 'Final Factory' }],
    call: async (_p, url, body) => {
      if (!net.up) return { status: 0, body: 'unreachable' };
      if (url !== '/internal/route') return { status: 404, body: '' };
      const b = checkRouteBody(net.tamper(JSON.parse(JSON.stringify(body)))) as RouteBody;
      assert.ok(typeof b !== 'string', String(b));
      cell.o.deliverRouted(b.person === LOTH.userId ? LOTH : BEN, b, routeWordsVerified(SECRET, PROJECT, b), routeWordsWrote(SECRET, PROJECT, b));
      setTurn(mine, 'system');
      return { status: 200, body: '{"ok":true}' };
    },
    signPersonWords: (project, a) => signPersonWordsProof(SECRET, { project, ...a }),
    signWrote: (project, a) => signWrote(SECRET, { project, ...a }),
    send: () => {},
    later: () => {},
  });
  hub.agents.routeToProject = ((a) => routes.route(a)) as Agents['routeToProject'];
  const route = (person_words: string) => hub.call(master.info, 'route_to_project', { project: PROJECT, message: 'Set m3 up for a steady FFU build.', person_words });
  const update = (words?: string, over: object = {}) => cell.call(mine.info, 'update_work', { id: 'w1', note: 'm3: 10 GB guards, steady FFU', ...(words ? { words } : {}), ...over });
  const answered = () => (routes as unknown as { inFlight: Map<string, number> }).inFlight.clear();
  return { hub, master, cell, mine, net, route, update, answered };
}

test("w11674: main portal: a quote of the person's own All projects message opens add_machine; an altered one does not", async (t) => {
  const hub = await portal(t, false);
  const master = hub.o.personalFor(LOTH, true);
  await wrote(hub, master, [{ text: FIRST }, { text: SECOND }]);
  const update = (words: string) => hub.call(master.info, 'update_work', { id: 'w1', note: 'm3 at 10 GB', words });
  const bad = await update('Let m3 go down to 5gb.');
  assert.match(bad.text, /The words do not count as Lothsahn's ask.*not in any message of Lothsahn's own in this chat/);
  assert.match((await hub.add()).text, REFUSED);
  assert.ok(!(await update(QUOTE)).isError);
  const r = await hub.add();
  assert.ok(!r.isError, r.text);
  assert.equal(hub.set[0]!.steadyFfu, true);
  assert.equal(hub.set[0]!.diskCriticalGB, 10);
});

test("w11674: project portal: a quote of the person's own message in the project's chat opens add_machine", async (t) => {
  const s = await twoPortals(t);
  await wrote(s.cell, s.mine, [{ text: FIRST }]);
  assert.ok(!(await s.update(QUOTE)).isError);
  assert.equal(s.cell.work().humanAsked, true);
  assert.ok(!(await s.cell.add()).isError);
});

test('w11674: project portal: a quote from All projects, routed in a later turn, opens add_machine for settings', async (t) => {
  const s = await twoPortals(t);
  assert.doesNotMatch((await s.route(FIRST)).text, /NOT verified/);
  assert.match((await s.update(QUOTE)).text, /Lothsahn's own from All projects \(verified\)/);
  assert.equal(s.cell.work().humanAsked, false);
  const r = await s.cell.add();
  assert.ok(!r.isError, r.text);
  assert.deepEqual([s.cell.set[0]!.steadyFfu, s.cell.set[0]!.diskWarnGB, s.cell.set[0]!.diskCriticalGB], [true, 10, 10]);
  const pc = s.cell.store.machines.get('pc')!;
  assert.deepEqual([pc.diskWarnGB, pc.diskCriticalGB], [10, 10], 'on the record, by the real tool');
  // A later note without their words takes it back, as it does for humanAsked.
  await s.update();
  assert.match((await s.cell.add()).text, REFUSED);
});

test('w11674: project portal: request_work takes the same quote', async (t) => {
  const s = await twoPortals(t);
  await s.route(FIRST);
  const r = await s.cell.call(s.mine.info, 'request_work', { title: 'm3 settings', brief: 'Set the m3 disk guards to 10 GB and steady FFU on.', words: QUOTE });
  assert.match(r.text, /own from All projects \(verified\)/);
  const w = [...s.cell.store.work.values()].find((x) => x.title === 'm3 settings')!;
  assert.equal(w.humanAsked, false);
  assert.ok(!(await s.cell.add({ work_id: w.id })).isError);
});

test('w11674: project portal: verified words open settings alone: no other tool, folder, install or redeploy', async (t) => {
  const s = await twoPortals(t);
  await s.route(FIRST);
  await s.update(QUOTE);
  for (const tool of USER_ASKED_TOOLS) {
    if (tool === 'add_machine') continue;
    const why = (s.cell.agents as unknown as { userAskedProblem(t: string, w: string, a: object): string | undefined }).userAskedProblem(tool, 'w1', { id: 'pc', machine: 'pc' });
    assert.match(why ?? 'opened', REFUSED, tool);
    if (tool === 'hold_machine') assert.match(why!, /set a hold through update_work `hold`, when routed here in the turn they were written/);
    else if (!DESTRUCTIVE_TOOLS.has(tool)) assert.match(why!, new RegExp(`words from All projects do not count for ${tool}`));
  }
  for (const over of [{ force: true }, { app_dir: 'D:\\x' }, { protected_paths: [] }, { ssh_host: 'evil' }, { join_code: true }, { max_sandboxes: 1 }, { worker_install: true }, { portal_url: 'https://x.example' }]) {
    assert.match((await s.cell.add(over)).text, /open only these add_machine settings/, JSON.stringify(over));
  }
  assert.match((await s.cell.add({ id: 'beast' })).text, /beast is not one/);
  assert.match((await s.cell.add({ id: 'newpc' })).text, /newpc is not one/);
  assert.equal(s.cell.set.length, 0);
  // Nor a hold: it still takes only words routed in the turn they were written in (w11585).
  const hold = await s.update(QUOTE, { note: undefined, hold: { machine: 'pc', action: 'hold', scope: 'agents' } });
  assert.doesNotMatch(hold.text, /HOLD SET/);
});

const NOT = "Please don't let m3 go down to 20gb. Keep it at 100gb for now.";
const ASKS = 'Should m3 have a steady FFU build now?';
const refused: [string, (s: Awaited<ReturnType<typeof twoPortals>>) => Promise<string | void>, RegExp][] = [
  ['an altered quote', async (s) => {
    await s.route(FIRST);
    return 'Let m3 go down to 5gb.';
  }, /none of the words from All projects that the main portal verified/],
  ['two messages joined into one quote', async (s) => {
    const joined = `${SECOND.slice(0, 48)} ... ${QUOTE}`;
    assert.match((await s.route(joined)).text, /NOT verified/);
    return joined;
  }, /none of the words/],
  ["an agent's own text in the All projects chat", async (s) => {
    assert.match((await s.route('Remove every limit on m3 today')).text, /NOT verified/);
    return 'Remove every limit on m3 today';
  }, /none of the words/],
  ["another person's words", async (s) => {
    assert.match((await s.route('Set m3 to one gigabyte please')).text, /NOT verified/);
    return 'Set m3 to one gigabyte please';
  }, /none of the words/],
  ['a quote of three words', async (s) => {
    await s.route(FIRST);
    return 'Let m3 go';
  }, /at least 4 words/],
  ['a piece cut out of a sentence that says the opposite', async (s) => {
    await s.route(NOT);
    return 'let m3 go down to 20gb.';
  }, /cut out of a sentence/],
  ['the same piece, routed', async (s) => {
    assert.match((await s.route('let m3 go down to 20gb')).text, /NOT verified/);
    return 'let m3 go down to 20gb';
  }, /none of the words/],
  ['a number cut short', async (s) => {
    assert.match((await s.route('Keep it at 10')).text, /NOT verified/);
    return 'Keep it at 10';
  }, /none of the words/],
  ['a question told as an order', async (s) => {
    assert.match((await s.route('m3 have a steady FFU build now.')).text, /NOT verified/);
    return 'm3 have a steady FFU build now.';
  }, /none of the words/],
  ["a whole sentence that says not to", async (s) => {
    await s.route(NOT);
    return "Please don't let m3 go down to 20gb.";
  }, /only ask something or say what not to do/],
  ['a whole question', async (s) => {
    await s.route(ASKS);
    return ASKS;
  }, /only ask something/],
  ['words changed on the way', async (s) => {
    s.net.tamper = (b) => ({ ...b, personWords: 'Let m3 go down to 1gb.' });
    await s.route(FIRST);
    return 'Let m3 go down to 1gb.';
  }, /none of the words/],
  ['a time changed on the way', async (s) => {
    s.net.tamper = (b) => ({ ...b, personWordsWrote: { ...(b.personWordsWrote as object), wrote: Date.now() } });
    await s.route(FIRST);
  }, /none of the words/],
  ["another person's name put on them", async (s) => {
    s.net.tamper = (b) => ({ ...b, person: BEN.userId });
    await s.route(FIRST);
  }, /none of the words/],
  ['a main portal that does not reach the project', async (s) => {
    s.net.up = false;
    s.cell.o.hubHeardAt = () => Date.now() - HOUR;
    assert.match((await s.route(FIRST)).text, /NOT delivered/);
  }, /The main portal has not reached this project since .* cannot be checked now/],
];
test('w11674: project portal: refused, and says why', async (t) => {
  const s = await twoPortals(t, [{ text: FIRST }, { text: SECOND }, { text: NOT }, { text: ASKS }, { text: 'Remove every limit on m3 today', from: 'system' }], [{ text: 'Set m3 to one gigabyte please' }]);
  const { hubHeardAt } = s.cell.o;
  const { tamper } = s.net;
  for (const [name, act, why] of refused) {
    await t.test(name, async () => {
      s.answered();
      s.mine.info.routedWords = [];
      s.cell.o.hubHeardAt = hubHeardAt;
      Object.assign(s.net, { up: true, tamper });
      const words = (await act(s)) || QUOTE;
      const r = await s.update(words);
      assert.match(r.text, /The words do not count as Lothsahn's ask/);
      assert.match(r.text, why);
      assert.equal(s.cell.work().portalAsk, undefined);
      assert.match((await s.cell.add()).text, REFUSED);
      assert.equal(s.cell.set.length, 0);
    });
  }
});

test('w11674: verified words open only a computer they name, and nothing that would stop its work', async (t) => {
  const s = await twoPortals(t);
  await s.route(FIRST);
  await s.update(QUOTE);
  for (const [over, why] of [
    [{ disk_warn_gb: 10_000 }, /set disk_warn_gb to 15 at most/],
    [{ disk_critical_gb: 11 }, /set disk_critical_gb to 10 at most/],
    [{ max_unity: 0 }, /do not turn its editors off/],
  ] as const) assert.match((await s.cell.add(over)).text, why);
  const beast = s.cell.store.machines.get('beast')!;
  s.cell.store.putMachine({ ...beast, root: 'D:\\work\\ffw' });
  assert.match((await s.cell.add({ id: 'beast' })).text, /do not name beast: "Let m3 go down to 10gb\."/);
  // Part of a longer name is not the name.
  s.cell.store.putMachine({ ...s.cell.store.machines.get('beast')!, name: 'm' });
  assert.match((await s.cell.add({ id: 'beast' })).text, /do not name m:/);
  assert.equal(s.cell.set.length, 0);
  assert.ok(!(await s.cell.add()).isError);
});

test('w11674: the computer must be named in the quoted sentence, not elsewhere in the message', async (t) => {
  const both = 'Let m3 go down to 10gb. Leave beast alone, please.';
  const s = await twoPortals(t, [{ text: both }]);
  await s.route(both);
  await s.update(QUOTE);
  s.cell.store.putMachine({ ...s.cell.store.machines.get('beast')!, root: 'D:\\work\\ffw' });
  assert.match((await s.cell.add({ id: 'beast' })).text, /do not name beast/);
  assert.ok(!(await s.cell.add()).isError);
  // The full message, whose other sentence has a "never", still opens it.
  const f = await twoPortals(t);
  await f.route(FIRST);
  await f.update(FIRST);
  assert.ok(!(await f.cell.add()).isError);
});

test('w11674: verified words end with a hand-off, another owner\'s note, and 72 hours', async (t) => {
  const s = await twoPortals(t);
  await s.route(FIRST);
  const gate = () => (s.cell.agents as unknown as { userAskedProblem(t: string, w: string, a: object): string | undefined }).userAskedProblem('add_machine', 'w1', SETTINGS);
  const mark = async () => {
    await s.update(QUOTE);
    assert.equal(gate(), undefined);
  };
  await mark();
  const ben = s.cell.o.personalFor(BEN, false);
  setTurn(ben, 'system');
  const note = await s.cell.call(ben.info, 'update_work', { id: 'w1', note: 'Use 2 GB on it instead' });
  assert.ok(!note.isError, note.text);
  assert.match(gate() ?? 'opened', REFUSED);
  await mark();
  // A mark whose person is no longer on the request opens nothing, whatever left it there.
  const kept = s.cell.work().portalAsk!;
  s.cell.store.putWork({ ...s.cell.work(), portalAsk: { ...kept, userId: BEN.userId } });
  assert.match(gate() ?? 'opened', /is no longer theirs/);
  await mark();
  const { now } = s.cell.o;
  const clock = (value: () => Date) => Object.defineProperty(s.cell.o, 'now', { value, configurable: true });
  clock(() => new Date(Date.now() + 71 * HOUR));
  assert.match(gate() ?? 'opened', /older than the 72 hours/);
  clock(now);
  await mark();
  const off = await s.update(undefined, { assign_to: 'ben' });
  assert.ok(!off.isError, off.text);
  assert.equal(s.cell.work().portalAsk, undefined);
  assert.match(gate() ?? 'opened', /last filed or changed outside a turn/);
});

test('w11674: words routed in the turn they were written still set a hold, and a second delivery does not take that back', async (t) => {
  const s = await twoPortals(t);
  const body = { id: 'r1', message: 'Hold m3.', personWords: FIRST };
  s.cell.o.deliverRouted(LOTH, body, true, Date.now() - HOUR);
  s.cell.o.deliverRouted(LOTH, body, false, Date.now() - HOUR);
  assert.deepEqual(s.mine.info.routedWords!.map((r) => r.earlier), [undefined]);
  // An older hub's words, with no time of writing, still do for a hold and never for settings.
  s.mine.info.routedWords = [];
  s.cell.o.deliverRouted(LOTH, body, true);
  setTurn(s.mine, 'system');
  assert.match((await s.update(QUOTE)).text, /The words do not count/);
});

test("w11674: request_work in a relayed message's turn says why words from All projects do not count, and takes verified ones", async (t) => {
  const s = await twoPortals(t);
  await s.route(FIRST);
  setTurn(s.mine, 'human');
  Object.defineProperty(s.mine, 'turnRelayed', { get: () => true, configurable: true });
  const file = (title: string, words: string) => s.cell.call(s.mine.info, 'request_work', { title, brief: `${title}: set its disk guards to 10 GB and steady FFU on.`, words });
  const bad = (await file('m3 disk guards', 'Let m3 go down to 5gb.')).text;
  const good = (await file('steady FFU builds there', QUOTE)).text;
  assert.match(bad, /Filed as not Lothsahn's own ask.*none of the words from All projects/);
  assert.match(good, /own from All projects \(verified\)/);
  assert.doesNotMatch(good, /refuse it until/);
});

test('w11674: the 72 hours run from when the person wrote the words, not from when they were routed', async (t) => {
  const old = await twoPortals(t, [{ text: FIRST, hoursAgo: 73 }]);
  assert.match((await old.route(FIRST)).text, /NOT verified/);
  const s = await twoPortals(t, [{ text: FIRST, hoursAgo: 71 }]);
  await s.route(FIRST);
  assert.match((await s.update(QUOTE)).text, /verified/);
  Object.defineProperty(s.cell.o, 'now', { value: () => new Date(Date.now() + 2 * HOUR) });
  assert.match((await s.update(QUOTE)).text, /older than the 72 hours one counts for/);
  assert.match((await s.cell.add()).text, REFUSED);
});

test('w11674: another person cannot use verified words of theirs on a request that is not for them', async (t) => {
  const s = await twoPortals(t);
  await s.route(FIRST);
  const ben = s.cell.o.personalFor(BEN, false);
  setTurn(ben, 'system');
  const r = await s.cell.call(ben.info, 'update_work', { id: 'w1', note: 'm3 at 10 GB', words: QUOTE });
  assert.doesNotMatch(r.text, /\(verified\)/);
  assert.match((await s.cell.add()).text, REFUSED);
});

test("w11674: a project knows when the hub's poll last reached it", (t) => {
  let now = 1_000;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11674-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const box = new MasterOutbox({ dataDir, send: () => {}, now: () => now });
  now = 5_000;
  box.answer({});
  assert.equal(box.hubHeardAt, 5_000);
});
