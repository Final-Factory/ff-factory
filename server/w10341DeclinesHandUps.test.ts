// w10341: lothsahn's orchestrator cancelled w10339 (one of ten audit requests split by area, handed up by w10328's worker)
// to file it again with its attachments and as FFU work, both of which file_follow_ups had dropped. The cancel was kept as
// lothsahn's own decline (w7316), survived the reopen, and held the other nine. These are the cases behind each fix, and the
// rule none of them may weaken: work a person did decline stays held until their own words ask for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { AttachmentStore } from './attachments.ts';
import { declineMatches, declineStore, otherArea, type Decline } from './declines.ts';
import { handUpText } from './orchestrators.ts';
import { BEN, LOTH, setup } from './orchestratorsTestKit.ts';
import { z } from 'zod';
import { CATALOG } from './launch.ts';
import type { SessionHandle } from './sessions.ts';

/** w10328's real titles. */
const AUDITS = [
  "w10328 audit, joining and saving desyncs: check FF1's fixed desyncs against FFU (investigation only)",
  "w10328 audit, multiplayer during play: check FF1's fixed bugs against FFU (investigation only)",
  "w10328 audit, stability: check FF1's fixed stability bugs against FFU (investigation only)",
  "w10328 audit, logistics: check FF1's fixed inserter, connector, cargo and barge bugs against FFU (investigation only)",
  "w10328 audit, building and placement: check FF1's fixed bugs against FFU (investigation only)",
  "w10328 audit, blueprints and copy-paste: check FF1's fixed bugs against FFU (investigation only)",
  "w10328 audit, crafting, research, mining and objectives: check FF1's fixed bugs against FFU (investigation only)",
  "w10328 audit, power, heat and unsorted rows: check FF1's fixed bugs against FFU (investigation only)",
  "w10328 audit, combat and enemies: check FF1's fixed bugs against FFU (investigation only)",
  "w10328 audit, mobile stations, landing zones and routes: check FF1's fixed bugs against FFU (investigation only)",
  "w10328 audit, circuits: check FF1's fixed bugs against FFU (investigation only)",
  "w10328 audit, UI panels and text: check FF1's fixed bugs against FFU (investigation only)",
  "w10328 audit, controls, camera and settings: check FF1's fixed bugs against FFU (investigation only)",
  "w10328 audit, map, world, graphics and sound: check FF1's fixed bugs against FFU (investigation only)",
];

const WORDS = 'No, I do not want that one.';
const decline = (what: string, over: Partial<Decline> = {}): Decline => ({ id: 'd1', what, from: 'w1', words: WORDS, by: 'Lothsahn', userId: 'lothsahn', at: '2026-12-23T08:31:00.000Z', via: 'cancel', own: true, ...over });
const idOf = (text: string) => {
  const m = /Filed (w\d+)/.exec(text);
  assert.ok(m, text);
  return m[1];
};
type Env = ReturnType<typeof setup>;
/** The person writes to their orchestrator: the turn is theirs. */
const says = (store: Env['store'], h: SessionHandle, text: string) => {
  store.append(h.info.id, { kind: 'user', text, from: 'human', requestedBy: LOTH });
  h.lastFrom = 'human';
};
/** A harness message (a [dispatch], a hand-up) starts the turn. */
const harness = (h: SessionHandle) => void (h.lastFrom = 'system');

// ---- the title match

test('w10341: a decline of one audit holds that audit, and none of its siblings for another area', () => {
  for (const a of AUDITS) {
    for (const b of AUDITS) assert.equal(declineMatches([decline(a)], b, ['w10328'], 'lothsahn').length, a === b ? 1 : 0, `${a}\n${b}`);
  }
});

test('w10341: siblings are told apart by a label or by the one place that differs, in other wordings of a split too', () => {
  for (const [a, b] of [
    ["Audit circuits: check FF1's fixed bugs against FFU", "Audit blueprints: check FF1's fixed bugs against FFU"],
    ["FFU sweep (power): check fixed bugs against today's master", "FFU sweep (combat): check fixed bugs against today's master"],
    ['Audit the inserter code for unordered iteration in the simulation', 'Audit the conveyor code for unordered iteration in the simulation'],
  ]) {
    assert.equal(otherArea(a, b), true, a);
    assert.deepEqual(declineMatches([decline(a)], b), [], a);
    assert.equal(declineMatches([decline(a)], a).length, 1, a);
  }
});

test('w10341: the same declined idea under a new label, a reworded or a narrowed area is still held', () => {
  for (const [a, b] of [
    // a new label on the same work (the w7302 case, with and without a label before)
    ["Move one big flying station's buildings in parallel", "Circuit save: split one big flying station's per-building move across workers"],
    ['FFU: add a dark mode toggle to the settings', 'FFU UI: add a dark mode toggle to the settings'],
    ['Settings: add a dark mode toggle for players', 'Accessibility: add a dark mode toggle for players'],
    // the same audit: its area reworded, reordered or narrowed
    [AUDITS[0], "w10328 audit, desyncs when joining or saving: check FF1's fixed desyncs against FFU"],
    [AUDITS[0], "w10328 audit, saving: check FF1's fixed desyncs against FFU (investigation only)"],
    [AUDITS[10], "w10328 audit: check FF1's fixed bugs against FFU for circuits (investigation only)"],
    // only the filing says it is an audit
    ['Circuits: check the fixed bugs against FFU', 'Audit, circuits: check the fixed bugs against FFU'],
  ]) assert.equal(declineMatches([decline(a)], b).length, 1, `${a}\n${b}`);
});

// ---- cancel and reopen

test("w10341: an orchestrator's own cancel in a turn no person started is no decline, and the refile is not held", async (t) => {
  const { store, chat, call } = setup(t);
  const loth = chat(LOTH);
  harness(loth);
  const id = idOf((await call(loth.info, 'request_work', { title: AUDITS[0], brief: 'Check them.' })).text);
  const c = await call(loth.info, 'update_work', { id, close: 'cancelled', note: 'Cancelled to file it again with its attachments and the FFU repo.' });
  assert.equal(c.isError, false, c.text);
  assert.equal(store.work.get(id)!.status, 'cancelled');
  assert.deepEqual(store.declines.list(), []);
  assert.match(c.text, /not kept as Lothsahn's decline/);
  const again = await call(loth.info, 'request_work', { title: AUDITS[0], brief: 'Check them.' });
  assert.equal(again.isError, false, again.text);
});

test("w10341: a person's cancel is their decline: the same work stays held, in a later harness turn too, until their words ask for it", async (t) => {
  const { store, chat, call } = setup(t);
  const loth = chat(LOTH);
  says(store, loth, 'File the circuits audit.');
  const id = idOf((await call(loth.info, 'request_work', { title: AUDITS[10], brief: 'Check them.' })).text);
  says(store, loth, WORDS);
  await call(loth.info, 'update_work', { id, close: 'cancelled', note: WORDS });
  const [d] = store.declines.list();
  assert.deepEqual([d.from, d.via, d.own, d.words], [id, 'cancel', true, WORDS]);
  harness(loth);
  const held = await call(loth.info, 'request_work', { title: AUDITS[10], brief: 'Check them.' });
  assert.equal(held.isError, true, held.text);
  assert.match(held.text, /HELD, not filed \(w7316\)/);
  assert.ok(held.text.includes(WORDS));
  // Another area of the same split was never declined.
  assert.equal((await call(loth.info, 'request_work', { title: AUDITS[5], brief: 'Check them.' })).isError, false);
  says(store, loth, 'ok, do the circuits audit after all');
  const filed = await call(loth.info, 'request_work', { title: AUDITS[10], brief: 'Check them.', override_decline: 'Lothsahn: "ok, do the circuits audit after all"' });
  assert.equal(filed.isError, false, filed.text);
});

test('w10341: a relayed message that joins a person\'s turn does not lose their decline', async (t) => {
  const { store, chat, call } = setup(t);
  const loth = chat(LOTH);
  says(store, loth, 'File the circuits audit.');
  const id = idOf((await call(loth.info, 'request_work', { title: AUDITS[10], brief: 'Check them.' })).text);
  says(store, loth, WORDS);
  (loth as unknown as { relayedInTurn: boolean }).relayedInTurn = true;
  await call(loth.info, 'update_work', { id, close: 'cancelled', note: 'Lothsahn does not want it.' });
  assert.equal(store.declines.list().length, 1);
});

test("w10341: the person reopening a cancelled request withdraws its decline; an orchestrator's reopen on its own does not", async (t) => {
  const { store, chat, call } = setup(t);
  const loth = chat(LOTH);
  says(store, loth, 'File the circuits audit.');
  const id = idOf((await call(loth.info, 'request_work', { title: AUDITS[10], brief: 'Check them.' })).text);
  says(store, loth, WORDS);
  await call(loth.info, 'update_work', { id, close: 'cancelled', note: WORDS });
  // Declines of other ideas that came from it are not about it.
  await call(loth.info, 'record_decline', { what: 'Port the FF1 circuit tooltips to the FFU inspector', request: id, words: 'not the tooltips' });
  assert.equal(store.declines.list().length, 2);

  harness(loth);
  const auto = await call(loth.info, 'update_work', { id, reopen: true, note: 'Opening it again.' });
  assert.equal(auto.isError, false, auto.text);
  assert.equal(store.declines.list().length, 2, 'their decline is not the orchestrator\'s to withdraw');
  assert.ok(store.work.get(id)!.log.some((l) => /Lothsahn's decline d1 still holds/.test(l)), store.work.get(id)!.log.join('\n'));

  says(store, loth, 'cancel it');
  await call(loth.info, 'update_work', { id, close: 'cancelled', note: 'cancel it' });
  says(store, loth, 'reopen that one, I want it now');
  const mine = await call(loth.info, 'update_work', { id, reopen: true, note: 'reopen that one, I want it now' });
  assert.equal(mine.isError, false, mine.text);
  assert.deepEqual(store.declines.list().map((d) => d.what), ['Port the FF1 circuit tooltips to the FFU inspector']);
});

test('w10341: withdraw takes the declines of the request itself, only its person\'s when known to be theirs, and saves', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w10341-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'declines.json');
  const s = declineStore(file);
  const put = (what: string, over: Partial<Decline>) => {
    const { id: _id, ...d } = decline(what, over);
    return s.add(d).id;
  };
  const before = put(AUDITS[10], { own: undefined }); // from before w10341: not known to be theirs
  const theirs = put(AUDITS[10], {});
  const same = put(AUDITS[10], { via: 'record', own: undefined });
  const dropped = put('Another idea of its worker', { via: 'drop', own: undefined });
  const other = put(AUDITS[10], { from: 'w2' });
  const w = { id: 'w1', title: AUDITS[10] };
  assert.deepEqual(s.withdraw(w).gone.map((d) => d.id), [before]);
  assert.deepEqual(s.withdraw(w, 'ben'), { gone: [], kept: s.list().filter((d) => [theirs, same].includes(d.id)) });
  assert.deepEqual(s.withdraw(w, 'Lothsahn').gone.map((d) => d.id), [theirs, same]);
  assert.deepEqual(declineStore(file).list().map((d) => d.id), [dropped, other], 'kept on disk');
});

test("w10341: at load, a cancel from before the fix goes when its request was reopened after it (w10339), and only then", () => {
  const s = declineStore(undefined);
  const put = (from: string, over: Partial<Decline> = {}) => {
    const { id: _id, ...d } = decline(AUDITS[0], { from, own: undefined, ...over });
    s.add(d);
  };
  put('w10339');
  put('w2'); // never reopened
  put('w3'); // cancelled again after its reopen
  put('w4', { own: true });
  put('w5', { via: 'drop' });
  put('w6'); // pruned from the ledger
  const later = { reopenedAt: '2026-12-23T08:35:00.000Z' };
  const work = new Map<string, { reopenedAt?: string }>([['w10339', later], ['w2', {}], ['w3', { reopenedAt: '2026-12-23T08:00:00.000Z' }], ['w4', later], ['w5', later]]);
  assert.equal(s.withdrawReopened(work), 1);
  assert.deepEqual(s.list().map((d) => d.from), ['w2', 'w3', 'w4', 'w5', 'w6']);
  assert.equal(s.withdrawReopened(work), 0);
});

// ---- hand-ups: attachments and repo

/** A request of lothsahn's in `repo` with worker wk1 on it, and a store holding one file. */
async function parent(t: Parameters<typeof setup>[0], repo?: string) {
  const env = setup(t);
  const files = new AttachmentStore(env.dir);
  env.agents.attachments = files;
  const upload = async (name: string) => {
    const data = Buffer.from(`the bytes of ${name}`);
    const { uploadId } = files.begin({ name, size: data.length, uploadedBy: 'lothsahn' });
    return (await files.append(uploadId, 0, Readable.from([data]))).attachment!;
  };
  const loth = env.chat(LOTH);
  says(env.store, loth, 'Audit every fixed bug.');
  const id = idOf((await env.call(loth.info, 'request_work', { title: 'Check every closed bug thread', brief: 'Check them.', ...(repo ? { repo } : {}) })).text);
  const w = env.store.work.get(id)!;
  w.status = 'active';
  w.sessionIds = ['wk1'];
  env.store.putWork(w);
  harness(loth);
  const child = (title: string) => [...env.store.work.values()].find((x) => x.title === title)!;
  return { ...env, files, upload, loth, id, child };
}

test('w10341: hand_up_requests takes an item\'s repo and attachments', () => {
  const item = { title: 'T', brief: 'B', repo: 'Final-Factory/ffu', attachments: ['att_k2m9x0q7p3a1'] };
  assert.deepEqual(z.object(CATALOG.hand_up_requests).parse({ items: [item, { title: 'T2', brief: 'B2' }] }).items, [item, { title: 'T2', brief: 'B2' }]);
});

test("w10341: file_follow_ups files each item with its attachments and repo, the parent's repo when it names none, so FFU work needs only an agent slot", async (t) => {
  const { o, store, call, heard, upload, loth, id, child } = await parent(t, 'Final-Factory/ffu');
  const a = await upload('w10328-circuit.zip');
  const b = await upload('w10328-index.csv');
  // Neither title nor brief says FFU: the guess from its words alone would be a game sandbox.
  o.handUp('wk1', {
    items: [
      { title: 'Fix the circuit wire bugs', brief: 'See the table.', attachments: [a.id, b.id] },
      { title: 'Port the save fix', brief: 'In the game.', repo: 'Final-Factory/FinalFactory' },
      { title: 'Fix the barge route bugs', brief: 'See the table.' },
    ],
  });
  const told = heard(loth.info.id, '[follow-ups to file]')[0]?.text ?? '';
  assert.ok(told.includes(`[files ${a.id}, ${b.id}]`) && told.includes('[repo Final-Factory/FinalFactory]'), told);
  const r = await call(loth.info, 'file_follow_ups', { request: id });
  assert.equal(r.isError, false, r.text);
  const one = child('Fix the circuit wire bugs');
  assert.deepEqual(one.attachments?.map((x) => x.id), [a.id, b.id]);
  assert.deepEqual([one.repo, one.needs], ['Final-Factory/ffu', 'agent']);
  const two = child('Port the save fix');
  assert.deepEqual([two.repo, two.needs, two.attachments], ['Final-Factory/FinalFactory', 'game', undefined]);
  assert.deepEqual([child('Fix the barge route bugs').repo, child('Fix the barge route bugs').needs], ['Final-Factory/ffu', 'agent']);
  assert.equal(store.work.get(id)!.handedUp!.filed.length, 3);
});

test('w10341: a parent with no repo gives none, as before', async (t) => {
  const { o, call, loth, id, child } = await parent(t);
  o.handUp('wk1', { items: [{ title: 'Fix the inserter animation', brief: 'It jumps.' }] });
  await call(loth.info, 'file_follow_ups', { request: id });
  assert.deepEqual([child('Fix the inserter animation').repo, child('Fix the inserter animation').needs], [undefined, 'game']);
});

test('w10341: an unknown attachment id is refused at the hand-up; one deleted since is named and the item still filed', async (t) => {
  const { o, store, call, files, upload, loth, id, child } = await parent(t, 'Final-Factory/ffu');
  assert.throws(() => o.handUp('wk1', { items: [{ title: 'Fix it', brief: 'Now.', attachments: ['att_zzzzzzzzzzzz'] }] }), /no attachment "att_zzzzzzzzzzzz"/);
  assert.equal(store.work.get(id)!.handedUp, undefined);
  const a = await upload('kept.zip');
  const b = await upload('gone.zip');
  o.handUp('wk1', { items: [{ title: 'Fix the circuit wire bugs', brief: 'Now.', attachments: [a.id, b.id] }] });
  (files as unknown as { records: Map<string, unknown> }).records.delete(b.id);
  const r = await call(loth.info, 'file_follow_ups', { request: id });
  assert.ok(r.text.includes(`Without ${b.id}: no longer stored`), r.text);
  assert.deepEqual(child('Fix the circuit wire bugs').attachments?.map((x) => x.id), [a.id]);
});

test("w10341: the hand-up card's File carries them too, and a report-only hand-up is filed in its parent's repo", async (t) => {
  const { o, store, upload, id, child } = await parent(t, 'Final-Factory/ffu');
  const a = await upload('w10328-circuit.zip');
  o.handUp('wk1', { items: [{ title: 'Fix the circuit wire bugs', brief: 'See the table.', attachments: [a.id] }] });
  const card = () => {
    const w = store.work.get(id)!;
    w.handedUp!.card = new Date().toISOString();
    store.putWork(w);
  };
  card();
  await o.fileHandUps(id, LOTH);
  const c = child('Fix the circuit wire bugs');
  assert.deepEqual([c.repo, c.needs, c.attachments?.map((x) => x.id)], ['Final-Factory/ffu', 'agent', [a.id]]);

  const w = store.work.get(id)!;
  w.handedUp = { worker: 'wk1', at: new Date().toISOString(), count: 2, items: [], line: "I couldn't file the two requests myself.", to: ['lothsahn'], filed: [] };
  store.putWork(w);
  card();
  await o.fileHandUps(id, LOTH);
  const p = [...store.work.values()].find((x) => x.title.startsWith(`Follow-ups of ${id}`))!;
  assert.deepEqual([p.repo, p.needs], ['Final-Factory/ffu', 'agent']);
});

test('w10341: the [follow-ups to file] message is unchanged for an item with neither', () => {
  const text = handUpText({ id: 'w1', title: 'Parent' }, 'wk1', BEN.displayName, { count: 1, items: [{ title: 'T', brief: 'B' }] }, '');
  assert.ok(text.includes('\n\n1. T\nB\n\n'), text);
});
