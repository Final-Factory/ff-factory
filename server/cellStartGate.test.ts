// w11544: who may have a project's stopped portal started, through the real orchestrators' turn gate (opsWorker.test.ts has
// the grant itself), and which proposals a 👍 covers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { grantCovers } from '../shared/reactionGrant.ts';
import { OPS_CELL_START_GRANT, OPS_ID } from './opsWorker.ts';
import { LOTH, setupOnMachine, until } from './orchestratorsTestKit.ts';

test("w11544: a cell start passes in its person's own turn, and in a harness turn not even with their earlier words quoted", async (t) => {
  const env = await setupOnMachine(t);
  const { sessions, chat, call, agents } = env;
  agents.startableCells = () => [{ id: 'legal', name: 'Legal' }];
  const grant = path.join(path.dirname((agents as unknown as { ops: { d: { file: string } } }).ops.d.file), OPS_CELL_START_GRANT);
  const loth = chat(LOTH);
  const said = "Start the legal project's portal please";
  sessions.send(loth.info.id, said, 'human', undefined, { requestedBy: LOTH });
  assert.equal(loth.turnFrom, 'human');
  const own = await call(loth.info, 'ops_worker', { action: 'cell_start', cell: 'legal', text: said });
  assert.ok(!own.isError, own.text);
  assert.equal(JSON.parse(fs.readFileSync(grant, 'utf8')).cell, 'legal');
  fs.rmSync(grant);
  await until('both turns end', () => loth.info.status === 'idle' && sessions.sessions.get(OPS_ID)?.info.status === 'idle');

  sessions.send(loth.info.id, '[worker update] w1 finished a turn', 'system');
  assert.notEqual(loth.turnFrom, 'human');
  for (const words of [undefined, said, "Start the legal project's portal"]) {
    const r = await call(loth.info, 'ops_worker', { action: 'cell_start', cell: 'legal', text: said, ...(words ? { words } : {}) });
    assert.ok(r.isError, `a harness turn started it (words: ${words})`);
    assert.match(r.text, /a project portal start needs Lothsahn's own words/);
    assert.doesNotMatch(r.text, /in the last \d+ hours/, 'the refusal offers no earlier quote');
    assert.ok(!fs.existsSync(grant), 'a refusal leaves no grant');
  }
});

test("w11544: a 👍 starts a project's portal only on a sentence that offers exactly that", () => {
  const covers = (text: string, id = 'legal') => !!grantCovers({ seq: 1, emoji: '👍', yes: true, at: 0, text, used: [] }, { verb: 'cell_start', refs: [id] });
  for (const text of [
    'Shall I start the stopped portal of the legal project?',
    "The project is down. Shall I start the legal project's portal?",
    "Do you want me to restart legal's portal now?",
    'Should I start the portal for `legal` again?',
    'Shall I start cell legal?',
    "It gave up at 03:10, so shall I start the legal project's portal?",
    "I can start the legal project's portal now.",
    "**Shall I start the legal project's portal with a memory cap of 2G?**",
  ]) assert.ok(covers(text), text);
  assert.ok(covers("Shall I start the final-factory project's portal?", 'final-factory'));
  for (const text of [
    'Shall I start a worker on the legal page wording?',
    'Shall I start a worker on the legal portal?',
    'I have started the legal review. Want a summary when it is done?',
    "I started the legal project's portal. Do you want the report?",
    'Should I leave the legal portal down and not start it until the memory fix ships?',
    'The legal portal is down and is not started by itself. Do you want me to look at the logs first?',
    "Shall I start the legal project's portal once the memory fix is out?",
    "Shall I start the legal project's portal build?",
    "Shall I start the shop project's portal, now that legal is up?",
    "Shall I start the legal-two project's portal?",
    'Shall I restart the hub portal now?',
    'Shall I avoid starting the legal portal?',
    'Shall I hold off starting the legal portal?',
    'Shall I refuse to start the legal portal?',
    'Shall I ask lothsahn to start the legal portal?',
    'Shall I explain why nobody can start the legal portal?',
    'Is it safe to start the legal portal?',
    'Who should start the legal portal?',
    'Should I merge w1 first? Then Ben can start the legal portal.',
    'Shall I start the legal portal with a wiped database?',
    'Shall I start the legal portal, with a wiped database?',
    'Shall I start the legal portal from the backup?',
    'Shall I start the legal portal and delete its old data?',
    'Shall I start the legal portal; its old data goes?',
  ]) assert.ok(!covers(text), text);
  assert.ok(!covers('Ready to restart the final-factory build in the queue?', 'final-factory'));
  assert.ok(!covers("Shall I start the legal project's portal?", 'final-factory'));
});
