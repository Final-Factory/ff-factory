// w9350: handed-up follow-ups filed with file_follow_ups have a budget of their own (FOLLOW_UP_FILINGS_PER_MESSAGE), so
// the filings limit of 20 no longer holds a backlog of workers' briefs until the person writes (2026-12-16: nine FFU parity
// passes handed lothsahn about 140 bugs; 20 were filed and the rest held). A note or a priority on one's own request files
// no work and counts toward no limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FILINGS_PER_MESSAGE, FOLLOW_UP_FILINGS_PER_MESSAGE, notesOnly } from './orchestrators.ts';
import { setup, LOTH } from './orchestratorsTestKit.ts';
import type { Store } from './store.ts';

/** A request of lothsahn's whose worker handed up `n` follow-ups (as hand_up_requests leaves them). */
function handedUp(store: Store, id: string, n: number, tag: string) {
  const w = store.work.get(id)!;
  w.handedUp = {
    worker: 'parity1',
    at: new Date().toISOString(),
    count: n,
    items: Array.from({ length: n }, (_, i) => ({ title: `FFU parity ${tag} bug ${i + 1}`, brief: `Parity pass ${tag} found bug ${i + 1}.` })),
    to: ['lothsahn'],
    filed: [],
  };
  store.putWork(w);
}

const filedIn = (text: string) => (text.match(/: Filed w\d+/g) ?? []).length;

test('w9350: 60 handed-up follow-ups across six file_follow_ups calls file in one harness turn, and leave the filings limit whole', async (t) => {
  const { o, store, chat, call } = setup(t);
  const loth = chat(LOTH);
  loth.lastFrom = 'human';
  const parents: string[] = [];
  for (let p = 0; p < 6; p++) parents.push(/Filed (w\d+)/.exec((await call(loth.info, 'request_work', { title: `FFU parity pass ${p}`, brief: 'Compare FFU with FF1.' })).text)![1]);
  for (const [p, id] of parents.entries()) handedUp(store, id, 10, String(p));
  // The workers' reports arrive in harness turns: no message of lothsahn's starts the budgets again.
  o.personWrote(loth.info.id);
  loth.lastFrom = 'system';
  let filed = 0;
  for (const id of parents) {
    const r = await call(loth.info, 'file_follow_ups', { request: id });
    assert.equal(r.isError, false, r.text);
    assert.doesNotMatch(r.text, /refused/, r.text);
    filed += filedIn(r.text);
  }
  assert.equal(filed, 60, 'every follow-up filed in one non-timer turn');
  for (const id of parents) assert.equal(store.work.get(id)!.handedUp!.filed.length, 10, `${id}'s hand-up is settled`);
  // The filings limit is untouched: plain request_work keeps its 20, and the 21st is held as before.
  for (let i = 0; i < FILINGS_PER_MESSAGE; i++) assert.equal((await call(loth.info, 'request_work', { title: `Plain task ${i}`, brief: 'x' })).isError, false);
  assert.match((await call(loth.info, 'request_work', { title: 'One too many', brief: 'x' })).text, new RegExp(`${FILINGS_PER_MESSAGE} filings since Lothsahn last wrote`));
});

test('w9350: the follow-ups ceiling still holds: the one past it is held, FF Factory files one investigation bug, and the person writing starts it again', async (t) => {
  const { o, store, chat, call } = setup(t);
  const loth = chat(LOTH);
  loth.lastFrom = 'human';
  const big = /Filed (w\d+)/.exec((await call(loth.info, 'request_work', { title: 'FFU parity sweep', brief: 'Compare everything.' })).text)![1];
  handedUp(store, big, FOLLOW_UP_FILINGS_PER_MESSAGE + 5, 'sweep');
  o.personWrote(loth.info.id);
  loth.lastFrom = 'system';
  const before = store.work.size;
  const r = await call(loth.info, 'file_follow_ups', { request: big });
  assert.equal(filedIn(r.text), FOLLOW_UP_FILINGS_PER_MESSAGE, 'filed up to the ceiling, then stopped');
  assert.match(r.text, new RegExp(`${FOLLOW_UP_FILINGS_PER_MESSAGE + 1}\\. "FFU parity sweep bug ${FOLLOW_UP_FILINGS_PER_MESSAGE + 1}": refused: .*${FOLLOW_UP_FILINGS_PER_MESSAGE} handed-up follow-ups filed since Lothsahn last wrote \\(a ceiling against runaway hand-ups, w9350\\)`));
  const bugs = [...store.work.values()].filter((w) => /^Investigate: Lothsahn's orchestrator filed \d+ handed-up follow-ups/.test(w.title));
  assert.equal(bugs.length, 1, 'one investigation bug at the ceiling');
  assert.match(bugs[0].brief, /reached 200 handed-up follow-ups filed \(file_follow_ups, w9350\)/);
  assert.equal(store.work.size, before + FOLLOW_UP_FILINGS_PER_MESSAGE + 1, 'the follow-ups and the one bug, nothing more');
  // Held, not lost: once lothsahn writes, the rest file.
  o.personWrote(loth.info.id);
  const rest = await call(loth.info, 'file_follow_ups', { request: big });
  assert.equal(filedIn(rest.text), 5, rest.text);
  assert.equal(store.work.get(big)!.handedUp!.filed.length, FOLLOW_UP_FILINGS_PER_MESSAGE + 5);
});

test('w9350: update_work notes and priorities on the person\'s own requests use up no filing; a close in a harness turn still does', async (t) => {
  const { o, store, chat, call } = setup(t);
  const loth = chat(LOTH);
  loth.lastFrom = 'human';
  const ids: string[] = [];
  for (let i = 0; i < FILINGS_PER_MESSAGE; i++) ids.push(/Filed (w\d+)/.exec((await call(loth.info, 'request_work', { title: `Task ${i}`, brief: 'x' })).text)![1]);
  // The budget is spent in this stretch (no personWrote): notes and priorities still go through, in a harness turn too.
  loth.lastFrom = 'system';
  for (const id of ids) {
    const n = await call(loth.info, 'update_work', { id, note: 'more detail from the parity pass' });
    assert.equal(n.isError, false, n.text);
    const p = await call(loth.info, 'update_work', { id, priority: 'high' });
    assert.equal(p.isError, false, p.text);
    const both = await call(loth.info, 'update_work', { id, priority: 'normal', note: 'back to normal' });
    assert.equal(both.isError, false, both.text);
  }
  assert.equal(store.work.get(ids[0])!.priority, 'normal');
  assert.match((await call(loth.info, 'request_work', { title: 'One too many', brief: 'x' })).text, new RegExp(`${FILINGS_PER_MESSAGE} filings since Lothsahn last wrote`));
  assert.match((await call(loth.info, 'update_work', { id: ids[0], close: 'done', note: 'x' })).text, new RegExp(`${FILINGS_PER_MESSAGE} filings since Lothsahn last wrote`));
  o.personWrote(loth.info.id);
});

test('w9350: notesOnly: a note or a priority (with an answer, already_asked or words), nothing else', () => {
  assert.equal(notesOnly({ id: 'w1', note: 'x' }), true);
  assert.equal(notesOnly({ id: 'w1', priority: 'high' }), true);
  assert.equal(notesOnly({ id: 'w1', note: 'x', answers_question: 'all', words: 'yes' }), true);
  assert.equal(notesOnly({ id: 'w1', note: 'x', close: undefined, reopen: false }), true);
  assert.equal(notesOnly({ id: 'w1' }), false);
  assert.equal(notesOnly({ id: 'w1', note: 'x', close: 'done' }), false);
  assert.equal(notesOnly({ id: 'w1', note: 'x', reopen: true }), false);
  assert.equal(notesOnly({ id: 'w1', note: 'x', assign_to: 'ben' }), false);
  assert.equal(notesOnly({ id: 'w1', note: 'x', question_for: 'ben' }), false);
  assert.equal(notesOnly({ id: 'w1', note: 'x', report: 'design' }), false);
});
