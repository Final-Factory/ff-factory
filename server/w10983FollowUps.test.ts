// w10983: filing a follow-up compares it with every recent request, worker and commit. Their texts were read again for each
// one filed (2.2 s of the portal's main thread); now only what changed is read. By count, never by time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, LOTH } from './orchestratorsTestKit.ts';
import { textKeys } from './work.ts';

test('w10983: filing follow-ups reads only the texts that are new since the last filing', async (t) => {
  const { o, store, chat, call } = setup(t);
  const loth = chat(LOTH);
  loth.lastFrom = 'human';
  const file = async (title: string) => /Filed (w\d+)/.exec((await call(loth.info, 'request_work', { title, brief: 'Do it.' })).text)![1];
  const parent = await file('Conveyor parity pass');
  for (let i = 0; i < 12; i++) await file(`Unrelated job number ${String.fromCharCode(97 + i).repeat(5)}`);
  const w = store.work.get(parent)!;
  const titles = ['Inserter arm stalls', 'Smelter smoke missing', 'Radar sweep flickers', 'Turret ammo count wrong'];
  w.handedUp = { worker: 'x1', at: new Date().toISOString(), count: 4, items: titles.map((title) => ({ title, brief: 'Found it.' })), to: ['lothsahn'], filed: [] };
  store.putWork(w);
  o.personWrote(loth.info.id);
  const before = { subjects: o.poolReads.subjects.made, words: o.poolReads.words.made };
  const r = await call(loth.info, 'file_follow_ups', { request: parent });
  assert.equal(r.text.match(/: Filed w\d+/g)?.length, 4, r.text);
  // Each filing leaves itself out: the four read the last job of the loop and the three filed before them.
  assert.equal(o.poolReads.subjects.made - before.subjects, 4);
  assert.equal(o.poolReads.words.made - before.words, 4);
});

test('w10983: a changed title is read again, and what is kept finds the same repeats', async (t) => {
  const { store, chat, call } = setup(t);
  const loth = chat(LOTH);
  loth.lastFrom = 'human';
  const file = async (title: string) => (await call(loth.info, 'request_work', { title, brief: 'Do it.' })).text;
  const first = /Filed (w\d+)/.exec(await file('Belt splitter jams'))![1];
  assert.doesNotMatch(await file('Radar sweep flickers'), /Possible overlap/);
  const thread = '1554582984567562253';
  store.putWork({ ...store.work.get(first)!, title: `Reactor hum too loud, thread ${thread}` });
  assert.match(await file('Reactor hum too loud at night'), new RegExp(`Possible overlap: ${first} `));
  // The same record, changed in place.
  store.work.get(first)!.title = 'Asteroid miner idles';
  assert.match(await file('Asteroid miner idles forever'), new RegExp(`Possible overlap: ${first} `));
});

test('w10983: a branch is a key only where it first appears as a word of its own, whatever characters it has', () => {
  const branches = ['sandbox/foo-1', 'fix+belt-2', 'Docs/Up', 'main', 'audio'];
  assert.deepEqual(textKeys('on Sandbox/Foo-1, fix+belt-2 and docs/up; audio in main', branches), ['branch:sandbox/foo-1', 'branch:fix+belt-2', 'branch:docs/up']);
  assert.deepEqual(textKeys('sandbox/foo-10 before sandbox/foo-1', branches), [], 'its first place is inside another name');
});

test('w10983: follow-ups are filed one per turn of the event loop, and what is dropped or filed meanwhile is not filed', async (t) => {
  const { o, store, chat, call } = setup(t);
  const loth = chat(LOTH);
  loth.lastFrom = 'human';
  const parent = /Filed (w\d+)/.exec((await call(loth.info, 'request_work', { title: 'Conveyor parity pass', brief: 'Do it.' })).text)![1];
  const titles = ['Inserter arm stalls', 'Smelter smoke missing', 'Radar sweep flickers', 'Turret ammo count wrong'];
  const w = store.work.get(parent)!;
  w.handedUp = { worker: 'x1', at: new Date().toISOString(), count: 4, items: titles.map((title) => ({ title, brief: 'Found it.' })), to: ['lothsahn'], filed: [] };
  store.putWork(w);
  o.personWrote(loth.info.id);
  const made = () => [...store.work.values()].filter((x) => titles.includes(x.title)).map((x) => x.title);

  const first = o.fileFollowUps(loth, { request: parent });
  assert.deepEqual(made(), titles.slice(0, 1), 'the first is filed before the loop is let go');
  // While it is let go: the person's card files too, and one is dropped.
  const beside = o.fileFollowUps(loth, { request: parent });
  assert.deepEqual(made(), titles.slice(0, 2));
  await o.fileFollowUps(loth, { request: parent, drop: true, items: [4], reason: 'Not wanted: the count is right.' });
  const said = `${await first}\n${await beside}`;
  assert.deepEqual(made(), titles.slice(0, 3), 'each once, and the dropped one not at all');
  assert.equal(said.match(/: Filed w\d+/g)?.length, 3, said);
  assert.equal(said.match(/dropped already, not filed/g)?.length, 2, said);
});
