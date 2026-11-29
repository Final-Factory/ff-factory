// w6931: a request that needs a game sandbox is never placed in a light agent folder, and what a request needs of a computer
// can be changed after filing. w5403 (LothLaptop's fence checks 4 and 5: the Unity MCP tools and a slot player) was guessed
// "agent" at filing; three start_agent calls naming the FREE game sandbox lothlaptop/slot1 each started a worker in a new
// light agent folder without a word, and decide_work had no flag to mark it game.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noteAsksGame } from '../shared/capacity.ts';
import { agentsRoom, putRequests, setupOnMachine, until, LOTH } from './orchestratorsTestKit.ts';

const startIn = (wid: string, where: Record<string, unknown>) => ({ prompt: `${wid} work`, title: `${wid}: job`, work_id: wid, ...where });

test('w6931: start_agent naming a FREE game sandbox for agent-only work refuses and says why; decide_work seat game then places it there', async (t) => {
  const { store, sessions, agents, dispatcher, call } = await setupOnMachine(t);
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w5', needs: 'agent', title: 'w5377 lothlaptop: turn on the Low integrity fence' }, { id: 'w6', needs: 'agent' }]);
  const workers = () => [...sessions.sessions.values()].filter((s) => s.info.kind === 'worker').length;
  // w5403 as on 2026-11-29 03:57Z: the free game sandbox named outright, the request still marked agent.
  const refused = await call(dispatcher().info, 'start_agent', startIn('w5', { sandbox: 'pc/alpha' }));
  assert.equal(refused.isError, true, refused.text);
  assert.match(refused.text, /w5 needs an agent slot only \(marked needs agent when it was filed .*\), so it does not start in the game sandbox pc\/alpha/);
  assert.match(refused.text, /no Unity editor, no slot player and no game tree .*nothing was started/);
  assert.match(refused.text, /decide_work with id "w5", seat "game"/);
  assert.match(refused.text, /start it with machine "pc" and no sandbox/);
  assert.equal(workers(), 0, 'nothing was started, no light folder made');
  assert.equal(store.work.get('w5')!.status, 'new');
  // The dispatcher marks it game, as the light folder's unity refusal says ("decide_work seat game"), with no action.
  const marked = await call(dispatcher().info, 'decide_work', { id: 'w5', seat: 'game', note: 'Checks 4 and 5 need the editor and the slot player.' });
  assert.equal(marked.isError, false, marked.text);
  assert.match(marked.text, /w5 needs a game sandbox now \(w6931\)/);
  assert.equal(store.work.get('w5')!.needs, 'game');
  assert.match(store.work.get('w5')!.log.join('\n'), /dispatcher: needs a game sandbox .* now, said outright \(w6931; it needed an agent slot only\): Checks 4 and 5/);
  // The old words ("decide_work needs game") do the same: needs naming only game or agent, without queue, is the seat.
  const alias = await call(dispatcher().info, 'decide_work', { id: 'w6', needs: ['game'], note: 'It runs the game.' });
  assert.equal(alias.isError, false, alias.text);
  assert.equal(store.work.get('w6')!.needs, 'game');
  // Now the same start places its worker in pc/alpha.
  const placed = await call(dispatcher().info, 'start_agent', startIn('w5', { sandbox: 'pc/alpha' }));
  assert.equal(placed.isError, false, placed.text);
  assert.match(placed.text, /in sandbox pc\/alpha/);
  assert.doesNotMatch(placed.text, /light agent folder/);
});

test('w6931: agent-only work starts in a light folder by machine alone; game work is refused there by start_agent and message_agent', async (t) => {
  const { store, sessions, agents, dispatcher, call } = await setupOnMachine(t);
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w2', needs: 'agent' }, { id: 'w3' }]);
  const light = await call(dispatcher().info, 'start_agent', startIn('w2', { machine: 'pc' }));
  assert.equal(light.isError, false, light.text);
  assert.match(light.text, /in sandbox pc\/agent1/);
  const sid = /Started agent (\w+)/.exec(light.text)![1];
  await until('the light folder is listed', () => !!store.machines.get('pc')?.sandboxes?.some((x) => x.id === 'agent1'));
  // Game work named to the light folder: refused.
  const game = await call(dispatcher().info, 'start_agent', startIn('w3', { sandbox: 'pc/agent1', extra_agent: true }));
  assert.equal(game.isError, true, game.text);
  assert.match(game.text, /w3 needs a game sandbox, and pc\/agent1 is a light agent folder .*game work never starts there \(w6931\)/);
  // w2 re-marked game while its worker sits in the light folder: it is told to start a new worker, and the old one is not resumed there.
  const marked = await call(dispatcher().info, 'decide_work', { id: 'w2', seat: 'game', note: 'It needs the editor after all.' });
  assert.match(marked.text, new RegExp(`${sid} is in a light folder and cannot open an editor there: start a new worker in a game sandbox`));
  await until('the worker is idle', () => !['running', 'starting'].includes(sessions.get(sid).info.status));
  const resumed = await call(dispatcher().info, 'message_agent', { session_id: sid, work_id: 'w2', text: 'Run checks 4 and 5.' });
  assert.equal(resumed.isError, true, resumed.text);
  assert.match(resumed.text, new RegExp(`Worker ${sid} is in that folder: start a new worker for w2 with start_agent \\(work_id "w2"\\) in a FREE game sandbox`));
});

test("w6931: a requester's note saying it needs game marks the request game", async (t) => {
  const { store, chat, call } = await setupOnMachine(t);
  putRequests(store, [{ id: 'w3', needs: 'agent' }, { id: 'w4', needs: 'agent' }, { id: 'w7', needs: 'agent' }]);
  const loth = chat(LOTH).info;
  const note = await call(loth, 'update_work', { id: 'w3', note: 'This request needs game: checks 4 and 5 must run in the game sandbox lothlaptop/slot1. Please re-mark it needs game.' });
  assert.equal(note.isError, false, note.text);
  assert.equal(store.work.get('w3')!.needs, 'game');
  assert.match(note.text, /w3 needs a game sandbox now/);
  const flag = await call(loth, 'update_work', { id: 'w4', note: 'It requires the game sandbox.' });
  assert.equal(flag.isError, false, flag.text);
  assert.equal(store.work.get('w4')!.needs, 'game');
  assert.match(store.work.get('w4')!.log.join('\n'), /Lothsahn: needs a game sandbox .* said outright \(w6931/);
  const plain = await call(loth, 'update_work', { id: 'w7', note: 'It does not need a game sandbox; gameplay is fine as is.' });
  assert.equal(plain.isError, false, plain.text);
  assert.equal(store.work.get('w7')!.needs, 'agent', 'a note that says it does not need game changes nothing');
});

test('w6931: which notes read as "needs game"', () => {
  for (const yes of ['re-mark it needs game', 'This request needs game: checks 4 and 5', 'it needs a game sandbox', 'Requires the game sandbox slot1']) assert.ok(noteAsksGame(yes), yes);
  for (const no of ['needs gameplay testing', 'it does not need a game sandbox', "doesn't need game", 'needs an agent slot only', '', undefined]) assert.ok(!noteAsksGame(no), String(no));
});
