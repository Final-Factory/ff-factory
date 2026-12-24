// w7316: work a person decided against is kept as a decline, and request_work holds a filing that matches it, with the
// person's words, until their own words ask for it (override_decline). The w6780 / w7302 case: lothsahn decided on
// 2026-11-30 not to file w6780's leftover follow-up ("move one big flying station's buildings in parallel"); seven hours
// later the same idea was filed as w7302, and the overlap check named w6780 only as "related".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { declineMatches, declineStore, type Decline } from './declines.ts';
import { BEN, LOTH, T0, setup } from './orchestratorsTestKit.ts';
import type { WorkItem } from '../shared/types.ts';

const W6780_ITEM = "Move one big flying station's buildings in parallel";
const W7302_TITLE = "Circuit save: split one big flying station's per-building move across workers (StationAutomaticTransfer)";
const LOTH_WORDS = "No, don't file that one: it adds a lot of complexity for 3 ms.";

const decline = (what: string, over: Partial<Decline> = {}): Decline => ({ id: 'd1', what, from: 'w6780', words: LOTH_WORDS, by: 'Lothsahn', userId: 'lothsahn', at: '2026-11-30T17:15:00.000Z', via: 'record', ...over });

test('w7316: the match: w7302\'s title matches w6780\'s declined follow-up; other work on the same save does not', () => {
  const ds = [decline(W6780_ITEM)];
  const [m] = declineMatches(ds, W7302_TITLE);
  assert.ok(m, 'w7302 repeats the declined idea');
  assert.deepEqual(m.shared.sort(), ['big', 'build', 'fly', 'station']);
  assert.equal(declineMatches(ds, W7302_TITLE, ['w6780'])[0].namesSource, true);
  // Conservative: work that shares a word or two is not held.
  for (const t of ['Fix the flying station build menu tooltip', 'Rank the heartbeat job chain on the Deck save', 'Big station power graph', 'Station automatic transfer: profile one heartbeat']) {
    assert.deepEqual(declineMatches(ds, t), [], t);
  }
  // Another person's filing matches only when asked for anyone's.
  assert.deepEqual(declineMatches(ds, W7302_TITLE, [], 'ben'), []);
  assert.equal(declineMatches(ds, W7302_TITLE, [], 'lothsahn').length, 1);
});

test('w7316: declines are kept on disk and read back', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-declines-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'declines.json');
  const a = declineStore(file);
  const { id: _id, ...d } = decline(W6780_ITEM);
  assert.equal(a.add(d).id, 'd1');
  const b = declineStore(file);
  assert.equal(b.list().length, 1);
  assert.equal(b.list()[0].words, LOTH_WORDS);
  assert.equal(b.add(d).id, 'd2');
  // Older than the keep window: gone.
  assert.equal(declineStore(file, () => Date.parse('2027-12-01T00:00:00Z')).list().length, 0);
});

/** A closed request in the ledger, as w6780 was. */
function closedRequest(id: string, title: string, extra: Partial<WorkItem> = {}): WorkItem {
  return { id, title, brief: title, priority: 'normal', keys: [`work:${id}`], requestedBy: LOTH, requesters: [LOTH], humanAsked: true, status: 'done', createdAt: T0, updatedAt: new Date().toISOString(), sessionIds: [], needs: 'agent', overlaps: [], asks: 0, log: [], ...extra } as WorkItem;
}

test('w7316: a follow-up lothsahn dropped is held when filed again, with his words; override_decline with his words files it', async (t) => {
  const { store, chat, call, heard, dispatcher } = setup(t);
  const loth = chat(LOTH).info;
  store.putWork(
    closedRequest('w6780', 'Rank and shorten the heartbeat job chain on the Deck save', {
      handedUp: { worker: 'a', at: T0, count: 1, items: [{ title: W6780_ITEM, brief: 'Split the per-building move across workers.' }], to: ['lothsahn'], filed: [] },
    }),
  );
  const drop = await call(loth, 'file_follow_ups', { request: 'w6780', drop: true, reason: `Lothsahn: "${LOTH_WORDS}"` });
  assert.equal(drop.isError, false, drop.text);
  assert.equal(store.declines.list().length, 1, 'the drop is kept as a decline');

  const held = await call(loth, 'request_work', { title: W7302_TITLE, brief: 'From the new profile ranking: split the move across workers.', related_ids: ['w6780'] });
  assert.equal(held.isError, true, held.text);
  assert.match(held.text, /HELD, not filed \(w7316\)/);
  assert.match(held.text, /Lothsahn declined "Move one big flying station's buildings in parallel" \(from w6780\) on \d{4}-\d\d-\d\d/);
  assert.ok(held.text.includes(LOTH_WORDS), 'his words are shown');
  assert.match(held.text, /File it only if Lothsahn's own words in this turn ask for it: call request_work again with override_decline/);
  assert.ok(![...store.work.values()].some((w) => w.title === W7302_TITLE), 'nothing filed');

  const filed = await call(loth, 'request_work', { title: W7302_TITLE, brief: 'Split the move across workers.', related_ids: ['w6780'], override_decline: 'Lothsahn: "ok, do the parallel move after all"' });
  assert.equal(filed.isError, false, filed.text);
  const w = [...store.work.values()].find((x) => x.title === W7302_TITLE)!;
  assert.ok(w.declined?.[0].includes(LOTH_WORDS));
  assert.match(w.declineOverride!, /parallel move after all/);
  assert.ok(w.log.some((l) => l.includes('override_decline')));
  // The dispatcher's notice says so too.
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(heard(dispatcher().info.id, '[work request]').some((e) => e.text.includes('DECIDED AGAINST EARLIER') && e.text.includes(LOTH_WORDS)));
});

test('w7316: record_decline keeps a decline heard in chat on a closed request (the w6780 gap); another person\'s filing is noted, not held', async (t) => {
  const { store, chat, call } = setup(t);
  const loth = chat(LOTH).info;
  store.putWork(closedRequest('w6780', 'Rank and shorten the heartbeat job chain on the Deck save'));
  const none = await call(loth, 'record_decline', {});
  assert.match(none.text, /no recorded declines/);
  const rec = await call(loth, 'record_decline', { what: W6780_ITEM, request: 'w6780', words: LOTH_WORDS });
  assert.equal(rec.isError, false, rec.text);
  assert.match(rec.text, /Recorded d1/);
  assert.ok(store.work.get('w6780')!.log.some((l) => l.includes('declined')), 'logged on the closed request');
  const listed = await call(loth, 'record_decline', {});
  assert.ok(listed.text.includes(LOTH_WORDS));

  const held = await call(loth, 'request_work', { title: W7302_TITLE, brief: 'Split it.' });
  assert.equal(held.isError, true);
  assert.ok(held.text.includes(LOTH_WORDS));

  const ben = await call(chat(BEN).info, 'request_work', { title: W7302_TITLE, brief: 'Split it.' });
  assert.equal(ben.isError, false, ben.text);
  assert.match(ben.text, /Declined earlier \(w7316\): Lothsahn declined/);
});

test('w7316: a person\'s cancel with a reason is kept as a decline', async (t) => {
  const { store, chat, call } = setup(t);
  const loth = chat(LOTH).info;
  const f = await call(loth, 'request_work', { title: W7302_TITLE, brief: 'Split it.' });
  const id = /Filed (w\d+)/.exec(f.text)![1];
  chat(LOTH).lastFrom = 'human'; // his own turn (w10341)
  const c = await call(loth, 'update_work', { id, close: 'cancelled', note: 'I thought we decided not to do this. Doesn\'t that add a lot of complexity?' });
  assert.equal(c.isError, false, c.text);
  const [d] = store.declines.list();
  assert.equal(d.from, id);
  assert.equal(d.via, 'cancel');
  const again = await call(loth, 'request_work', { title: W7302_TITLE, brief: 'Split it.' });
  assert.equal(again.isError, true);
  assert.match(again.text, /add a lot of complexity/);
});
