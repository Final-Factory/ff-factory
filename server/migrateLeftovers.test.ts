// w11650: what BEAST's move left in migrate/stage, against the portals, and its removal.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { archiveFiles } from './leftoversArchive.ts';
import { each } from './leftoversUnused.ts';
import { compareLeftovers, describe, onlyHere, onlyMasked, recordsIn, removeLeftovers } from './migrateLeftovers.ts';

const SECRET = `ghp_${'b'.repeat(36)}`;
const TEXT = 'the words of a chat';
/** A portal that never deletes a chat by age. */
const KEEPS = { dataGuard: { deleteChats: false } };
let root: string;
const put = (rel: string, v: unknown) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, typeof v === 'string' || Buffer.isBuffer(v) ? v : JSON.stringify(v));
};
const event = (seq: number, text = TEXT) => `${JSON.stringify({ seq, t: `2026-10-01T00:00:0${seq}Z`, kind: 'user', text })}\n`;
const cli = (uuid: string, text = TEXT) => `${JSON.stringify({ type: 'user', uuid, text })}\n`;
const tail = (text: string) => `${JSON.stringify({ of: 5, whole: true })}\n${text}`;
const B = 'migrate/stage/beast/data';
const C = 'migrate/stage/claude/-srv-fff';
const CELL = 'projects/final-factory/data';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const blob = (s: string) => `attachments/blobs/${sha(s).slice(0, 2)}/${sha(s)}`;
const unpacked = (f: string) => zlib.gunzipSync(fs.readFileSync(f)).toString();
const held = async () => Object.fromEntries((await compareLeftovers(root))!.files.map((f) => [f.rel.replace('beast/data/', '').replace('claude/-srv-fff/', 'claude:'), f.held]));
/** Every path with its size and time, but the stage's. */
const tree = (at = root) =>
  (fs.readdirSync(at, { recursive: true }) as string[])
    .filter((p) => !p.split(path.sep).join('/').startsWith('migrate/stage'))
    .map((p) => `${p} ${fs.statSync(path.join(at, p)).isFile() ? `${fs.statSync(path.join(at, p)).size} ${fs.statSync(path.join(at, p)).mtimeMs}` : ''}`)
    .sort();

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11650-')));
  put('migrate/before-cutover-2026-10-06/data/state.json', {});
  put('migrate/report-cut-over-1.txt', 'x');
  put('data/state.json', { sessions: [{ id: 'hub1' }, { id: 'raw' }] });
  put(`${CELL}/state.json`, { sessions: [{ id: 'cell1' }] });
  for (const at of [`${B}/state.json`, 'data/kept/state.json']) put(at, { sessions: [{ id: 'hub1' }, { id: 'cell1' }] });
  for (const at of ['data', CELL]) put(`${at}/attachments/index.json`, { records: [] });
  for (const at of ['config', 'projects/final-factory/config']) put(`${at}/config.json`, KEEPS);
  put('data/data-guard-deleted.jsonl', `${JSON.stringify({ id: 'gone1', at: '2026-11-01T00:00:00Z', pictures: ['c.png'] })}\n`);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('each kind of file is found where a portal has it now', async () => {
  // Kept as it was, in the main portal, in the cell, and under another name.
  put(`${B}/uploads/hub1/a.png`, 'picture a');
  put('data/uploads/hub1/a.png', 'picture a');
  put(`${B}/uploads/cell1/b.png`, 'picture b');
  put(`${CELL}/kept/moved.png`, 'picture b');
  // Histories: grown since, packed since, a secret taken out since, and the last line cut short in both.
  put(`${B}/transcripts/hub1.jsonl`, event(1, 'h') + event(2));
  put('data/transcripts/hub1.jsonl', event(1, 'h') + event(2) + event(3));
  put(`${B}/transcripts/cell1.jsonl`, event(1, 'c') + event(2));
  put(`${CELL}/transcripts/cell1.jsonl.gz`, zlib.gzipSync(event(1, 'c') + event(2) + event(3)));
  put(`${B}/transcripts/scrubbed.jsonl`, event(1, `use ${SECRET} now`) + event(2));
  put('data/transcripts/scrubbed.jsonl', event(1, 'use ghp_[redacted …bbbb] now') + event(2) + event(3));
  put(`${B}/transcripts/cut.jsonl`, event(1) + event(2).slice(0, 20));
  put('data/transcripts/cut.jsonl', event(1) + event(2) + event(3));
  put(`${B}/transcripts/packed.jsonl.gz`, zlib.gzipSync(event(1)));
  put(`${B}/transcripts/packed.jsonl.gz.tail`, tail(event(1)));
  put('data/transcripts/packed.jsonl', event(1) + event(2));
  // Pictures a portal's own rules deleted.
  put(`${B}/uploads/hub1/old.png`, 'an old picture');
  put('data/uploads/hub1/.media-removed.json', { 'old.png': { at: '2026-11-01', days: 14, bytes: 3 } });
  put(`${B}/uploads/gone1/c.png`, 'picture c');
  put(`${B}/attachments/index.json`, { records: [{ id: 'att_1', sha256: sha('old attachment'), lastUsedAt: '2026-10-01T00:00:00Z' }] });
  put('data/old/index.json', fs.readFileSync(path.join(root, B, 'attachments/index.json')));
  put('migrate/stage/beast.manifest.json', []);
  const l = (await compareLeftovers(root))!;
  assert.deepEqual(l.problems, []);
  assert.deepEqual(await held(), {
    'uploads/hub1/a.png': 'same', 'uploads/cell1/b.png': 'same',
    'transcripts/hub1.jsonl': 'text', 'transcripts/cell1.jsonl': 'text', 'transcripts/scrubbed.jsonl': 'changed', 'transcripts/cut.jsonl': 'text',
    'transcripts/packed.jsonl.gz': 'text', 'transcripts/packed.jsonl.gz.tail': 'text',
    'uploads/hub1/old.png': 'deleted', 'uploads/gone1/c.png': 'deleted', 'attachments/index.json': 'same',
    'beast.manifest.json': 'tool', 'state.json': 'same',
  });
  const text = describe(l, true).join('\n');
  assert.match(text, /only here: 0\. Nothing was changed/);
  for (const s of [SECRET, TEXT]) assert.ok(!text.includes(s), 'no file text is printed');
});

test('what no portal has is named, with what of it is missing, and no text', async () => {
  put(`${B}/transcripts/hub1.jsonl`, event(1) + event(2) + event(3));
  put('data/transcripts/hub1.jsonl', event(1) + event(3));
  put(`${B}/transcripts/lost.jsonl`, event(1));
  put(`${B}/work.json`, { seq: 5, items: [{ id: 'w1' }, { id: 'w2' }] });
  put(`${CELL}/work.json`, { seq: 9, items: [{ id: 'w1' }] });
  put(`${B}/${blob('new attachment')}`, 'new attachment');
  put(`${B}/users.json`, [{ id: SECRET }]);
  put('data/users.json', [{ id: 'ben' }]);
  put(`${C}/nobody.jsonl`, cli('u1'));
  // Held only by the split's own backup, which goes one day too.
  put(`${B}/uploads/hub1/a.png`, 'picture a');
  put('data/backups/h4-20261225T000000Z/a.png', 'picture a');
  const l = (await compareLeftovers(root))!;
  const why = Object.fromEntries(onlyHere(l).map((f) => [f.rel.replace('beast/data/', ''), f.why]));
  assert.deepEqual(why, {
    'transcripts/hub1.jsonl': '1 of 3 lines',
    'transcripts/lost.jsonl': 'no portal has it',
    'work.json': '1 records: items/w2',
    [blob('new attachment')]: 'no portal has it, and the list of attachments beside it cannot be read',
    'users.json': 'it may hold secrets: the portal has no such file of its own now',
    'claude/-srv-fff/nobody.jsonl': 'no portal has it',
    'uploads/hub1/a.png': 'no portal has it',
  });
  const text = describe(l, true).join('\n');
  for (const s of [SECRET, TEXT, 'picture a']) assert.ok(!text.includes(s), 'no file text is printed');
});

test('text that is in no portal is kept, whatever a portal deleted or renamed', async () => {
  const why = async () => Object.fromEntries(onlyHere((await compareLeftovers(root))!).map((f) => [f.rel.replace('beast/data/', '').replace('claude/-srv-fff/', 'claude:'), f.why]));
  // A chat the guard deleted, and a picture it does not name; the pictures of a chat that is still there.
  put(`${B}/transcripts/gone1.jsonl`, event(1, 'a deleted chat'));
  put(`${B}/uploads/gone1/unnamed.png`, 'unnamed');
  put('data/data-guard-deleted.jsonl.1', `${JSON.stringify({ id: 'hub1', at: '2026-11-01T00:00:00Z', pictures: ['a.png'] })}\n`);
  put('data/transcripts/hub1.jsonl', event(9));
  put(`${B}/uploads/hub1/a.png`, 'picture of a chat');
  put('data/uploads/hub1/.media-removed.json', {});
  put(`${B}/uploads/hub1/constructor`, 'no tombstone');
  // Words changed, and an end that is nowhere else.
  put(`${B}/transcripts/reworded.jsonl`, event(1, 'the first words') + event(2));
  put('data/transcripts/reworded.jsonl', event(1, 'other words') + event(2));
  put(`${B}/transcripts/end.jsonl.gz`, zlib.gzipSync(event(1) + 'the end'));
  put('data/transcripts/end.jsonl', event(1));
  put(`${B}/transcripts/damaged.jsonl.gz`, zlib.gzipSync(event(1)).subarray(0, 12));
  put('data/transcripts/damaged.jsonl', event(1));
  // Claude Code's file of a chat a portal has, and its helper's.
  put(`${C}/sdk1.jsonl`, cli('u1'));
  put(`${C}/sdk1/subagents/agent.jsonl`, cli('u9'));
  // The same ids, other text; a bare text in a list.
  put(`${B}/work.json`, { items: [{ id: 'w1', text: 'before' }], notes: ['a private note'] });
  put('data/work.json', { items: [{ id: 'w1', text: 'after' }], notes: ['a private note'] });
  put(`${B}/max.json`, { notes: ['another private note'] });
  put('data/max.json', { notes: [] });
  // An old attachment, whether a portal has a record of it or not: nothing says that a portal deleted it.
  put(`${B}/${blob('kept attachment')}`, 'kept attachment');
  const records = { records: [{ id: 'att_2', sha256: sha('kept attachment'), lastUsedAt: '2026-10-01T00:00:00Z' }] };
  put(`${B}/attachments/index.json`, records);
  put(`${CELL}/attachments/index.json`, records);
  // Only what the split recovered has it.
  put(`${B}/transcripts/recovered.jsonl`, event(5));
  put('data/h4-recovered/transcripts/recovered.jsonl', event(5));
  const got = await why();
  assert.match(got['max.json']!, /^1 records: notes\/#[0-9a-f]{12}$/);
  delete got['max.json'];
  assert.deepEqual(got, {
    'transcripts/gone1.jsonl': 'no portal has it', 'uploads/gone1/unnamed.png': 'no portal has it', 'uploads/hub1/a.png': 'no portal has it', 'uploads/hub1/constructor': 'no portal has it',
    'transcripts/reworded.jsonl': '1 of 2 lines', 'transcripts/end.jsonl.gz': '1 of 2 lines', 'transcripts/damaged.jsonl.gz': 'it cannot be unpacked',
    'claude:sdk1.jsonl': 'no portal has it', 'claude:sdk1/subagents/agent.jsonl': 'no portal has it',
    'work.json': 'an older version: a portal has every record it names, their text was not compared',
    [blob('kept attachment')]: 'no portal has it, and its record is not whole', 'transcripts/recovered.jsonl': 'no portal has it',
  });
});

test('onlyMasked: a masked secret and nothing else', () => {
  const now = 'a ghp_[redacted …bbbb] b [redacted vault secret …cccc].';
  assert.ok(onlyMasked(`a ${SECRET} b hunter2cccc.`, now));
  assert.ok(!onlyMasked('a hunter2 b', 'a [redacted vault secret] b'), 'a mask that names no end says nothing');
  assert.ok(!onlyMasked('a the/only/link b', 'a [redacted …zzzz] b'));
  for (const gap of ['x\\ndeploy\\nbbbb', '我们不要部署bbbb', 'say"no"bbbb']) assert.ok(!onlyMasked(`a ${gap} b`, 'a [redacted …bbbb] b'), gap);
  for (const was of [`a ${SECRET} c hunter2cccc.`, `a ${SECRET} b two words cccc.`, `a ${SECRET} b hunter2cccc. more`, `a ghp_ b hunter2cccc.`, now]) assert.ok(!onlyMasked(was, now), was);
  assert.ok(!onlyMasked('was', 'now'));
});

test('a tail file is its chat\'s last lines: held only when a portal has them', async () => {
  const t = (id: string) => `${B}/transcripts/${id}.jsonl.gz`;
  // The packed chat beside it is damaged, or gone.
  put(t('cut'), zlib.gzipSync(event(1) + event(2, 'the end')).subarray(0, 30));
  put(`${t('cut')}.tail`, tail(event(1) + event(2, 'the end')));
  put('data/transcripts/cut.jsonl', event(1));
  put(`${t('alone')}.tail`, tail(event(3)));
  put(`${t('nohead')}.tail`, 'not a header\n');
  put('data/transcripts/nohead.jsonl', event(1));
  put(`${t('same')}.tail`, tail(event(4)));
  put('data/transcripts/same.jsonl.gz.tail', tail(event(4)));
  // A header counts as one only in the first line, and with nothing else in it.
  put(`${t('late')}.tail`, tail(tail('')));
  put('data/transcripts/late.jsonl', event(1));
  put(`${t('odd')}.tail`, `${JSON.stringify({ of: 5, whole: true, text: 'words' })}\n${event(1)}`);
  put('data/transcripts/odd.jsonl', event(1));
  const why = Object.fromEntries((await compareLeftovers(root))!.files.map((f) => [path.basename(f.rel), f.why ?? f.held]));
  delete why['state.json'];
  assert.deepEqual(why, {
    'cut.jsonl.gz': 'it cannot be unpacked', 'cut.jsonl.gz.tail': '1 of 2 lines', 'alone.jsonl.gz.tail': 'no portal has it',
    'nohead.jsonl.gz.tail': '1 of 1 lines', 'same.jsonl.gz.tail': 'no portal has it',
    'late.jsonl.gz.tail': '1 of 1 lines', 'odd.jsonl.gz.tail': '1 of 2 lines',
  });
});

test('an unfinished copy and the undo data of a portal hold nothing', async () => {
  put(`${B}/transcripts/c.jsonl`, event(1, 'c'));
  put(`${CELL}/.h4-chats-1/c.jsonl`, event(1, 'c'));
  put(`${B}/reports/d.md`, 'd\n');
  put('data/reports/.restore-9/d.md', 'd\n');
  for (const dir of ['backups/old', 'archive/old', 'h4-recovered', 'notes/.old']) {
    put(`${B}/${dir}/n.md`, `${dir}\n`);
    put(`data/${dir}/n.md`, `${dir}\nmore\n`);
  }
  const l = (await compareLeftovers(root))!;
  assert.deepEqual(l.files.filter((f) => f.held !== 'only').map((f) => f.rel), ['beast/data/state.json']);
});

test('a copy that a portal deletes or overwrites by itself, or set aside, holds nothing', async () => {
  const at = ['data/work.json.3', 'data/orchestrator-memory.backup/2/n.md', 'data/orchestrator-memory.backup/trash/n.md', 'data/transcripts/x.jsonl.1', 'data/n.tmp-12',
    'review/n.md', 'home/.claude/projects/-srv-fff/n.jsonl', 'projects/final-factory.failed-20261226T000000Z/data/n.md', 'projects/.new/data/n.md'];
  for (const [i, rel] of at.entries()) {
    put(`${B}/n${i}.md`, `note ${i}\n`);
    put(rel, `note ${i}\n`);
  }
  put(`${B}/transcripts/r.jsonl`, event(1));
  put('data/transcripts/r.jsonl.1', event(1) + event(2));
  put(`${C}/sdk.jsonl`, cli('u1'));
  put('home/.claude/projects/-srv-fff/sdk.jsonl', cli('u1') + cli('u2'));
  assert.deepEqual((await compareLeftovers(root))!.files.filter((f) => f.held !== 'only').map((f) => f.rel), ['beast/data/state.json']);
});

test('a chat whose portal may delete it by age is kept; one whose portal keeps every chat is not', async () => {
  const same = event(1, 'same');
  for (const [id, now] of [['same', same], ['grown', event(1, 'g') + event(2)], ['pics', event(1, 'p') + event(2)]]) {
    put(`${B}/transcripts/${id}.jsonl`, id === 'same' ? same : event(1, id[0]));
    put(`data/transcripts/${id}.jsonl`, now);
  }
  put(`${B}/transcripts/cell1.jsonl`, event(1, 'c'));
  put(`${CELL}/transcripts/cell1.jsonl`, event(1, 'c') + event(2));
  put('data/data-guard-deleted.jsonl', `${JSON.stringify({ id: 'pics', pictures: ['c.png'] })}\n`);
  put(`${B}/uploads/pics/c.png`, 'picture c');
  const chats = async () => Object.fromEntries(Object.entries(await held()).filter(([f]) => /^(transcripts|uploads)/.test(f)));
  const all = { 'transcripts/same.jsonl': 'same', 'transcripts/grown.jsonl': 'text', 'transcripts/pics.jsonl': 'text', 'transcripts/cell1.jsonl': 'text', 'uploads/pics/c.png': 'only' };
  assert.deepEqual(await chats(), all);
  const mainOnly = { 'transcripts/same.jsonl': 'only', 'transcripts/grown.jsonl': 'only', 'transcripts/pics.jsonl': 'only', 'transcripts/cell1.jsonl': 'text', 'uploads/pics/c.png': 'only' };
  put('config/config.json', {});
  assert.deepEqual(await chats(), all, 'unset keeps every chat (w11647)');
  put('config/config.json', { dataGuard: { deleteChats: true } });
  assert.deepEqual(await chats(), mainOnly);
  assert.match(onlyHere((await compareLeftovers(root))!).find((f) => f.rel.endsWith('grown.jsonl'))!.why!, /may delete it by age/);
  put('config/config.json', KEEPS);
  put('projects/final-factory/config/config.json', { dataGuard: { deleteChats: true } });
  assert.deepEqual(await chats(), { ...all, 'transcripts/cell1.jsonl': 'only' });
});

test('a chat that goes during the last look stops the removal', async () => {
  for (const id of ['one', 'two']) {
    put(`${B}/transcripts/${id}.jsonl`, event(1, id));
    put(`data/transcripts/${id}.jsonl`, event(1, id) + event(2));
  }
  for (const gone of ['one', 'two']) {
    const l = (await compareLeftovers(root))!;
    fs.appendFileSync(path.join(root, 'data/transcripts/two.jsonl'), event(3)); // so that the last look has a file to judge again
    const looking = l.lost(); // it runs up to its first wait: the first look at what changed is done
    fs.rmSync(path.join(root, `data/transcripts/${gone}.jsonl`));
    assert.ok((await looking).includes(`beast/data/transcripts/${gone}.jsonl`), gone);
    put(`data/transcripts/${gone}.jsonl`, event(1, gone) + event(2));
  }
});

test('a note is held only in its own order', async () => {
  put(`${B}/notes/a.md`, 'Do\nx\nNever\ny\n');
  put('data/notes/a.md', 'Do\ny\nNever\nx\n');
  put(`${B}/notes/b.md`, 'Do\nx\n');
  put('data/notes/b.md', 'Do\nx\nmore\n');
  const l = (await compareLeftovers(root))!;
  assert.deepEqual(l.files.filter((f) => f.rel.includes('notes/')).map((f) => f.why ?? f.held), ['its lines are in no portal\'s file in this order', 'text']);
});

test('only what has the shape of an id is printed', async () => {
  put(`${B}/notes.json`, { notes: { 'hunter2-Correct-Horse': {}, 'some words': {} }, items: [{ id: 'Tr0ub4dor_and_3' }, { id: 'w7' }], days: { '2026-10-01': 1 } });
  put(`${B}/list.json`, [{ id: 'hunter' }, { id: 'w8' }]);
  for (const f of ['notes', 'list']) put(`data/${f}.json`, {});
  const text = describe((await compareLeftovers(root))!, true).join('\n');
  for (const s of ['items/w7', 'days/2026-10-01', 'w8']) assert.ok(text.includes(s), s);
  for (const s of ['hunter', 'words', 'Tr0ub']) assert.ok(!text.includes(s), s);
});

test('nothing is removed when a copy is damaged, or a portal lost its own, while it was archived', async () => {
  put(`${B}/transcripts/lost.jsonl`, event(1, 'lost'));
  put(`${B}/transcripts/t.jsonl`, event(1, 't'));
  put(`${B}/uploads/hub1/a.png`, 'picture a');
  put('migrate/stage/beast/config.json', { url: 'old' });
  fs.utimesSync(path.join(root, 'migrate/stage/beast/config.json'), 1e9, 1e9);
  const fresh = () => {
    fs.rmSync(path.join(root, 'data/transcripts/t.jsonl.gz'), { force: true });
    // It went on since: held by its lines.
    put('data/transcripts/t.jsonl', event(1, 't') + event(2));
    put('data/uploads/hub1/a.png', 'picture a');
    put('config/config.json', { ...KEEPS, url: 'new' });
  };
  const during = async (what: (archive: string) => void) => {
    fresh();
    fs.rmSync(path.join(root, 'data/archive'), { recursive: true, force: true });
    const { seen } = (await compareLeftovers(root))!;
    const rename = fs.renameSync;
    const m = mock.method(fs, 'renameSync', (a: string, b: string) => {
      rename(a, b);
      what(b);
    });
    try {
      return await removeLeftovers(root, { seen, archive: 1 });
    } finally {
      m.mock.restore();
    }
  };
  const live = (rel: string) => path.join(root, rel);
  await assert.rejects(during((at) => fs.writeFileSync(path.join(at, 'files/beast/data/transcripts/lost.jsonl.gz'), zlib.gzipSync('x'))), /is not the same file/);
  for (const rel of ['data/transcripts/t.jsonl', 'data/uploads/hub1/a.png']) {
    for (const what of [() => fs.rmSync(live(rel)), () => fs.writeFileSync(live(rel), 'x'), () => fs.writeFileSync(live(rel), 'other words, and more of them than before. '.repeat(9))]) {
      await assert.rejects(during(what), /changed or deleted its own copy of 1 files meanwhile/, rel);
    }
    // Another file in its place, longer.
    await assert.rejects(during(() => {
      fs.writeFileSync(live(`${rel}.new`), 'z'.repeat(999));
      fs.rmSync(live(rel));
      fs.cpSync(live(`${rel}.new`), live(rel));
      fs.rmSync(live(`${rel}.new`));
    }), /changed or deleted its own copy of 1 files/, rel);
  }
  await assert.rejects(during(() => put('config/config.json', { ...KEEPS, url: '' })), /meanwhile \(beast\/config\.json\)/);
  assert.ok(fs.existsSync(live(`${B}/transcripts/t.jsonl`)));
  // A chat that only went on, and was packed, is no reason; nor is a picture written again as it was.
  await during(() => {
    fs.writeFileSync(live('data/transcripts/t.jsonl.gz'), zlib.gzipSync(event(1, 't') + event(2)));
    fs.rmSync(live('data/transcripts/t.jsonl'));
    put('data/uploads/hub1/a.png', 'picture a');
  });
  assert.ok(!fs.existsSync(live('migrate/stage')));
});

test('an archive a stopped run finished is compared, and taken only when it is whole', async () => {
  put(`${B}/transcripts/lost.jsonl`, event(1));
  put(`${B}/transcripts/lost.jsonl.gz`, zlib.gzipSync(event(2)));
  const stage = path.join(root, 'migrate/stage');
  const l = (await compareLeftovers(root))!;
  const o = { data: path.join(root, 'data'), stage, name: `beast-move-${l.seen}`, files: onlyHere(l), by: 'ben' };
  await assert.rejects(archiveFiles({ ...o, freeBytes: () => 9e8 }), /MB free, and the disk has 900/);
  const at = await archiveFiles(o);
  assert.deepEqual(fs.readdirSync(path.join(at, 'files/beast/data/transcripts')).sort(), ['lost.jsonl.gz', 'lost.jsonl.gz.gz']);
  const copy = path.join(at, 'files/beast/data/transcripts/lost.jsonl.gz');
  const good = fs.readFileSync(copy);
  const refused = (why: RegExp) => assert.rejects(removeLeftovers(root, { seen: l.seen, archive: 2 }), why);
  for (const bad of [zlib.gzipSync(event(3)), good.subarray(0, 15)]) {
    fs.writeFileSync(copy, bad);
    await refused(/the copy of beast\/data\/transcripts\/lost\.jsonl in .* is not the same file/);
  }
  fs.writeFileSync(copy, good);
  put(`data/archive/beast-move-${l.seen}/files/more`, 'x');
  await refused(/has 3 files, not 2/);
  fs.rmSync(path.join(at, 'files/more'));
  assert.ok(fs.existsSync(stage));
  assert.equal((await removeLeftovers(root, { seen: l.seen, archive: 2 })).archived, at);
  assert.ok(!fs.existsSync(stage));
});

test('the comparison writes nothing; the removal takes the stage and nothing beside it', async () => {
  put(`${B}/uploads/hub1/only.png`, 'picture');
  const before = tree();
  const l = (await compareLeftovers(root))!;
  assert.deepEqual(tree(), before);
  await assert.rejects(removeLeftovers(root, { seen: l.seen, lose: 0 }), /1 files are only here, and --lose says 0/);
  await assert.rejects(removeLeftovers(root, { seen: '0'.repeat(16), lose: 1 }), /is not what was seen/);
  put(`${B}/uploads/hub1/more.png`, 'another');
  await assert.rejects(removeLeftovers(root, { seen: l.seen, lose: 1 }), /is not what was seen/);
  const again = (await compareLeftovers(root))!;
  const r = await removeLeftovers(root, { seen: again.seen, lose: 2 });
  assert.equal(r.files, again.files.length);
  assert.ok(!fs.existsSync(path.join(root, 'migrate/stage')));
  assert.deepEqual(tree(), before);
  assert.equal(await compareLeftovers(root), undefined);
  await assert.rejects(removeLeftovers(root, { seen: again.seen, lose: 2 }), /nothing to remove/);
});

test('--archive keeps what is only there, whole and closed, before the stage goes', async () => {
  put(`${B}/transcripts/lost.jsonl`, event(1));
  put(`${B}/work.json.1`, { items: [{ id: 'w2' }] });
  put('data/work.json', { items: [{ id: 'w1' }] });
  put(`${B}/transcripts/kept.jsonl`, event(2));
  put('data/transcripts/kept.jsonl', event(2));
  const before = tree();
  const l = (await compareLeftovers(root))!;
  const only = onlyHere(l);
  assert.equal(only.length, 2);
  await assert.rejects(removeLeftovers(root, { seen: l.seen, archive: 1 }), /--archive says 1/);
  await assert.rejects(removeLeftovers(root, { seen: l.seen, archive: 2, lose: 2 }), /not both/);
  assert.deepEqual(tree(), before);
  // What a stopped run left is no copy: it is made again.
  put(`data/archive/beast-move-${l.seen}.partial/files/beast/data/transcripts/lost.jsonl`, event(1));
  assert.equal((await compareLeftovers(root))!.seen, l.seen);
  const r = await removeLeftovers(root, { seen: l.seen, archive: 2, by: 'lothsahn' });
  const at = path.join(root, 'data/archive', `beast-move-${l.seen}`);
  assert.equal(r.archived, at);
  assert.equal(unpacked(path.join(at, 'files/beast/data/transcripts/lost.jsonl.gz')), event(1));
  assert.equal(unpacked(path.join(at, 'files/beast/data/work.json.1.gz')), JSON.stringify({ items: [{ id: 'w2' }] }));
  assert.ok(!fs.existsSync(path.join(at, 'files/beast/data/transcripts/kept.jsonl.gz')));
  const list = JSON.parse(fs.readFileSync(path.join(at, 'archive.json'), 'utf8'));
  assert.equal(list.by, 'lothsahn');
  assert.deepEqual(list.files.map((f: { path: string }) => f.path).sort(), only.map((f) => f.rel).sort());
  assert.deepEqual(fs.readdirSync(path.dirname(at)), [path.basename(at)]);
  for (const f of only) assert.equal(Math.round(fs.statSync(path.join(at, 'files', `${f.rel}.gz`)).mtimeMs / 1000), Math.round(f.mtimeMs / 1000));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(at).mode & 0o777, 0o700);
    for (const p of fs.readdirSync(at, { recursive: true }) as string[]) assert.equal(fs.statSync(path.join(at, p)).mode & 0o077, 0, p);
  }
  assert.ok(!fs.existsSync(path.join(root, 'migrate/stage')));
  assert.deepEqual(tree().filter((p) => !p.startsWith(path.join('data', 'archive'))), before);
});

const PIC = (n: number) => `0000000${n}-1111-4222-8333-444444444444`;
/** Puts a file of the stage with the date of the move. */
const then = (rel: string, v: unknown, day = '2026-10-01') => {
  put(`${B}/${rel}`, v);
  fs.utimesSync(path.join(root, B, rel), new Date(day), new Date(day));
};
const NOW = Date.parse('2026-12-27T00:00:00Z');
const look = async () => {
  const l = (await compareLeftovers(root, NOW))!;
  return { l, by: Object.fromEntries(l.files.map((f) => [f.rel.replace(/^beast\/data\/(uploads\/gone1\/)?/, ''), f.held === 'only' ? f.why : f.held])) };
};

test('a picture is unused only when it is old and no text of a portal names it', async () => {
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) then(`uploads/gone1/${PIC(n)}.png`, `picture ${n}`);
  then(`uploads/gone1/${PIC(9)}.png`, 'young', '2026-12-10');
  then('uploads/gone1/a-sheet.png', 'a name that is no id');
  then(`uploads/gone1/${PIC(1)}.md`, 'a text');
  const listed = `beast/data/uploads/gone1/${PIC(1)}.png (1.0 kB, 2026-10-01): x`;
  // The list this comparison prints, across two parts of a long text, and a name cut by the parts' border.
  const pad = (n: number) => 'x'.repeat(n);
  put('data/transcripts/hub1.jsonl', `${event(1, `${listed}, no portal has it`)}${pad((1 << 20) - 700)}${listed}${pad(2 << 20)}`);
  put(`${CELL}/transcripts/cell1.jsonl`, `${pad((1 << 20) - 20)}${PIC(2).toUpperCase()}`);
  put('data/transcripts/packed.jsonl.gz', zlib.gzipSync(event(1, `uploads/gone1/${PIC(3)}.png`)));
  put('data/reports/r1.html', `<img src="${PIC(4)}.png">`);
  put('projects/final-factory/config/notes.md', PIC(5));
  // No lasting text of a portal: what the guard deleted, an older generation, the split's undo data, a rule's list.
  put('data/data-guard-deleted.jsonl.1', `${JSON.stringify({ id: 'x', names: [PIC(6)] })}\n`);
  put('data/orchestrator-memory/p/plan.old.md', PIC(8));
  put('data/backups/h4/state.json', [PIC(7)]);
  put('data/large-files/list.json', [PIC(7)]);
  // A portal still knows its chat, and that names no picture.
  then(`uploads/hub1/${PIC(1)}.webp`, 'of a chat that is there');
  then(`uploads/hub1/${PIC(2)}.webp`, 'named by its path');
  put('review/w1/index.html', `<img src="${PIC(1).replace('1111', '2222')}.png">`);
  then(`uploads/gone1/${PIC(1).replace('1111', '2222')}.png`, 'on a review page');
  put('projects/final-factory/agents/x/NOTES.md', PIC(1).replace('1111', '3333'));
  then(`uploads/gone1/${PIC(1).replace('1111', '3333')}.png`, 'in an agent\'s notes');
  const { l, by } = await look();
  const chat = 'no portal has it, and a chat kept now names it';
  const note = 'no portal has it, and a record or a note kept now names it';
  assert.deepEqual(by, {
    [`${PIC(1)}.png`]: 'unused', [`${PIC(2)}.png`]: chat, [`${PIC(3)}.png`]: chat, [`${PIC(4)}.png`]: note, [`${PIC(5)}.png`]: note,
    [`${PIC(6)}.png`]: 'unused', [`${PIC(7)}.png`]: 'unused', [`${PIC(8)}.png`]: note, [`uploads/hub1/${PIC(2)}.webp`]: chat,
    [`${PIC(1).replace('1111', '2222')}.png`]: note, [`${PIC(1).replace('1111', '3333')}.png`]: note,
    [`${PIC(9)}.png`]: 'used in the last 30 days', 'a-sheet.png': 'no portal has it', [`${PIC(1)}.md`]: 'no portal has it',
    [`uploads/hub1/${PIC(1)}.webp`]: 'unused', 'state.json': 'same',
  });
  assert.deepEqual(l.notes, []);
  const text = describe(l, true, 1000).join('\n');
  assert.match(text, /Would go for good: 4 files.*: 4 pictures and 0 attachments/);
  assert.match(text, new RegExp(`--seen ${l.seen} --archive 11 --unused 4\\n`));
  assert.match(text, /only here: 11, unused: 4\. Nothing was changed/);
});

test('a longer or an unreadable retention.days keeps the pictures, and a text that cannot be read is told', async () => {
  then(`uploads/gone1/${PIC(1)}.png`, 'picture');
  const is = async () => (await look()).by[`${PIC(1)}.png`];
  assert.equal(await is(), 'unused');
  const config = 'projects/final-factory/config/config.json';
  put(config, { ...KEEPS, retention: { days: 365 } });
  assert.equal(await is(), 'used in the last 365 days');
  put(config, { ...KEEPS, retention: { days: 'a year' } });
  assert.equal(await is(), 'a portal\'s retention.days cannot be read');
  put(config, { ...KEEPS, hostGuard: { cleanup: { mediaDays: 0 } } });
  const before = await look();
  assert.deepEqual(before.l.notes, ['projects/final-factory keeps its own pictures with no time limit (hostGuard.cleanup.mediaDays)']);
  put('data/transcripts/a.partial.gz', zlib.gzipSync(event(1).repeat(50)).subarray(0, 40));
  assert.equal((await look()).l.seen, before.l.seen);
  put('data/transcripts/torn.jsonl.gz', zlib.gzipSync(event(1).repeat(50)).subarray(0, 40));
  const { l, by } = await look();
  assert.match(by[`${PIC(1)}.png`]!, /a text of a portal could not be read to its end/);
  assert.ok(l.notes.includes('it could not be read to its end, so what it names is not known: data/transcripts/torn.jsonl.gz'));
  assert.notEqual(l.seen, before.l.seen);
  fs.rmSync(path.join(root, 'data/transcripts/torn.jsonl.gz'));
  // A test's file in a repository an agent checked out, and an empty one, say nothing; the same file elsewhere may be a note.
  put('data/transcripts/empty.jsonl.gz', '');
  put('agents/a1/repo/.git/HEAD', 'ref');
  put('agents/a1/repo/test/cut.bin.gz', zlib.gzipSync(event(1).repeat(50)).subarray(0, 40));
  assert.equal(await is(), 'unused');
  for (const note of ['agents/a1/notes.md.gz', 'agents/a1/repo/chat.jsonl.gz']) {
    put(note, zlib.gzipSync(event(1).repeat(50)).subarray(0, 40));
    assert.match((await is())!, /could not be read to its end/, note);
    fs.rmSync(path.join(root, note));
  }
  // A folder that cannot be listed, whatever its name.
  for (const name of ['plain', 'odd.save', 'x.tmp']) {
    const dir = path.join(root, 'data/notes', name);
    fs.mkdirSync(dir, { recursive: true });
    const read = fs.readdirSync;
    const m = mock.method(fs, 'readdirSync', (...a: Parameters<typeof read>) => {
      if (a[0] === dir) throw Object.assign(new Error('no'), { code: 'EIO' });
      return read(...a);
    });
    try {
      assert.match((await is())!, /could not be read to its end/, name);
    } finally {
      m.mock.restore();
    }
  }
});

test('a packed text is read whatever its name, and a folder setting that is a file is a text', async () => {
  then(`uploads/gone1/${PIC(1)}.png`, 'picture');
  const is = async () => (await look()).by[`${PIC(1)}.png`];
  put('projects/a-file', 'x');
  assert.equal(await is(), 'unused');
  for (const name of ['a.jsonl.gz.bak', 'portal.log.2026-12-01.gz', 'page.html.gz']) {
    put(`data/logs/${name}`, zlib.gzipSync(event(1, PIC(1))));
    assert.equal(await is(), 'no portal has it, and a record or a note kept now names it', name);
    fs.rmSync(path.join(root, 'data/logs', name));
  }
  put('standing', PIC(1));
  put('projects/final-factory/config/config.json', { ...KEEPS, standingRoot: path.join(root, 'standing') });
  assert.equal(await is(), 'no portal has it, and a record or a note kept now names it');
});

test('an attachment is unused only with a whole old record, and when no portal has one', async () => {
  const id = (n: number) => `att_aaaaaaaaaaa${n}`;
  const records = [1, 2, 3, 4, 5].map((n) => ({ id: id(n), sha256: sha(`file ${n}`), createdAt: '2026-10-01T00:00:00Z', lastUsedAt: '2026-10-02T00:00:00Z' }));
  records[1].lastUsedAt = '2026-12-20T00:00:00Z';
  for (const n of [1, 2, 3, 4, 5, 6]) then(blob(`file ${n}`), `file ${n}`);
  then(blob('file 7'), 'other content');
  put(`${B}/attachments/index.json`, { records });
  put(`${CELL}/attachments/index.json`, { records: [{ ...records[2], id: 'att_zzzzzzzzzzzz' }] });
  put('data/work.json', { items: [{ id: 'w1', attachments: [id(4)] }] });
  // The line this comparison prints of an older list of attachments.
  put('data/transcripts/hub1.jsonl', event(1, `  beast/data/attachments/index.json (1.0 kB, 2026-10-01): 2 records: records/${id(1)}, records/${id(5)}`));
  const { l, by } = await look();
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((n) => by[blob(`file ${n}`)]), [
    'unused', 'used in the last 30 days', 'no portal has it, and a portal\'s list of attachments names it',
    'no portal has it, and a record or a note kept now names it', 'unused', 'no portal has it, and no record of the time names it',
    'no portal has it, and its content is not what its name says',
  ]);
  assert.match(describe(l).join('\n'), /: 0 pictures and 2 attachments/);
  // A list longer than what is looked back at, and the portal's own list of what its rule removed.
  const many = Array.from({ length: 400 }, (_, i) => `records/att_b${String(i).padStart(11, '0')}`);
  put('data/transcripts/hub1.jsonl', event(1, `(1.0 kB, 2026-10-01): 402 records: ${[...many, `records/${id(1)}`, `records/${id(5)}`].join(', ')}`));
  put('data/attachments/removed.json', { records: [{ id: id(1), sha256: sha('file 1') }] });
  assert.equal((await look()).by[blob('file 1')], 'unused');
  assert.equal((await look()).by[blob('file 5')], 'unused');
  put(`${CELL}/attachments/index.json`, '{');
  assert.equal((await look()).by[blob('file 1')], 'a portal\'s list of attachments cannot be read');
});

test('unused files go only when --unused says how many, and are not archived', async () => {
  then(`uploads/gone1/${PIC(1)}.png`, 'picture');
  then('transcripts/gone1.jsonl', event(1));
  const before = tree();
  const l = (await compareLeftovers(root))!;
  await assert.rejects(removeLeftovers(root, { seen: l.seen, archive: 1 }), /1 unused .* --unused says 0/);
  await assert.rejects(removeLeftovers(root, { seen: l.seen, archive: 1, unused: 2 }), /--unused says 2/);
  await assert.rejects(removeLeftovers(root, { seen: l.seen, archive: 2, unused: 1 }), /--archive says 2/);
  assert.deepEqual(tree(), before);
  const r = await removeLeftovers(root, { seen: l.seen, archive: 1, unused: 1 });
  const list = JSON.parse(fs.readFileSync(path.join(r.archived!, 'archive.json'), 'utf8')) as { files: { path: string }[] };
  assert.deepEqual(list.files.map((f) => f.path), ['beast/data/transcripts/gone1.jsonl']);
});

test('--archive with both counts keeps the unused files too', async () => {
  then(`uploads/gone1/${PIC(1)}.png`, 'picture');
  then('transcripts/gone1.jsonl', event(1));
  const l = (await compareLeftovers(root))!;
  // A chat that names it meanwhile is no reason: it is archived.
  const rename = fs.renameSync;
  const m = mock.method(fs, 'renameSync', (from: string, to: string) => {
    rename(from, to);
    put('data/transcripts/new.jsonl', event(1, PIC(1)));
  });
  const r = await removeLeftovers(root, { seen: l.seen, archive: 2 }).finally(() => m.mock.restore());
  assert.equal(unpacked(path.join(r.archived!, `files/beast/data/uploads/gone1/${PIC(1)}.png.gz`)), 'picture');
});

test('ids are found whatever the parts a text comes in', async () => {
  const s = sha('x');
  const listed = `beast/data/uploads/s/${PIC(3)}.png (1.0 kB, 2026-10-01): x`;
  const text = Buffer.from(`${PIC(1)} é%2F${s.toUpperCase()}" att_abcdefghijk1/b ${listed} ${'ab'.repeat(3000)} a${PIC(2)} ${listed}beast/data/uploads/s/${PIC(4)}.png`);
  for (const size of [1, 7, 64, 159, 161, 500, 4095, 4097, 1e6]) {
    const got: string[] = [];
    await each((async function* () {
      for (let i = 0; i < text.length; i += size) yield text.subarray(i, i + size);
    })(), (i) => got.push(i));
    assert.deepEqual(got.filter((i) => !/^[ab]+$/.test(i) && !i.startsWith('2f')), [PIC(1), s, 'att_abcdefghijk1', PIC(2), PIC(4)], `in parts of ${size}`);
  }
});

test('a picture that a chat names while the archive is made stops the removal', async () => {
  then(`uploads/gone1/${PIC(1)}.png`, 'picture');
  then('transcripts/gone1.jsonl', event(1));
  for (const [file, text] of [['data/transcripts/new.jsonl', event(1, PIC(1))], ['data/transcripts/torn.jsonl.gz', zlib.gzipSync(event(1).repeat(50)).subarray(0, 40)]] as const) {
    const l = (await compareLeftovers(root))!;
    put(file, text);
    assert.deepEqual(await l.lost(), [`beast/data/uploads/gone1/${PIC(1)}.png`]);
    fs.rmSync(path.join(root, file));
    assert.deepEqual(await l.lost(), []);
  }
});

test('a conversation that Claude Code wrote on is archived, and says so', async () => {
  put(`${C}/s1.jsonl`, cli('u1'));
  put(`${C}/s2.jsonl`, cli('u2'));
  put('home/.claude/projects/-srv-fff-base/s1.jsonl', cli('u1') + cli('u3'));
  put('home/.claude/projects/-srv-fff-base/s2.jsonl', cli('u4') + cli('u2'));
  const why = Object.fromEntries(onlyHere((await compareLeftovers(root))!).map((f) => [path.posix.basename(f.rel), f.why]));
  assert.match(why['s1.jsonl']!, /has all of it, as the start of the same conversation/);
  assert.equal(why['s2.jsonl'], 'no portal has it');
});


test('the removal names the five largest files it removed, and how many more there were', async () => {
  const script = path.join(import.meta.dirname, 'migrateLeftovers.ts');
  for (const n of [0, 3, 8]) {
    fs.rmSync(path.join(root, 'migrate/stage'), { recursive: true, force: true });
    fs.mkdirSync(path.join(root, 'migrate/stage'), { recursive: true, mode: 0o700 });
    // File i is i kB, so the order by name is not the order by size.
    for (let i = 1; i <= n; i++) put(`${B}/transcripts/f${i}.jsonl`, 'x'.repeat(i * 1000));
    const { seen } = (await compareLeftovers(root))!;
    const r = spawnSync(process.execPath, [script, root, '--remove', '--by', 'ben', '--seen', seen, '--lose', String(n)], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const [totals, ...named] = r.stdout.trimEnd().split('\n');
    assert.match(totals, new RegExp(`^Removed .*: ${n} files, by ben\\.`));
    const want = Array.from({ length: Math.min(n, 5) }, (_, k) => `  beast/data/transcripts/f${n - k}.jsonl (${n - k}.0 kB)`);
    assert.deepEqual(named, n > 5 ? [...want, `  and ${n - 5} more`] : want);
  }
});

test('a failed archive removes nothing', async () => {
  put(`${B}/transcripts/lost.jsonl`, event(1));
  const l = (await compareLeftovers(root))!;
  const refused = (why: RegExp) => assert.rejects(removeLeftovers(root, { seen: l.seen, archive: 1 }), why);
  put('data/archive', 'a file');
  await refused(/nothing was removed: the archive failed: .*not a plain folder/);
  fs.rmSync(path.join(root, 'data/archive'));
  put(`data/archive/beast-move-${l.seen}/x`, 'x');
  await refused(/nothing was removed: the archive failed: .*is not a plain folder/);
  assert.equal(fs.readFileSync(path.join(root, B, 'transcripts/lost.jsonl'), 'utf8'), event(1));
  assert.deepEqual(fs.readdirSync(path.join(root, `data/archive/beast-move-${l.seen}`)), ['x']);
});

test('an old login file goes only when the portal\'s own is newer and has all it names', async () => {
  const old = (rel: string, v: unknown) => {
    put(`${B}/${rel}`, v);
    fs.utimesSync(path.join(root, B, rel), 1e9, 1e9);
  };
  put('config/config.json', { ...KEEPS, fff: { url: SECRET }, port: 2, pools: [{ id: 'one' }], prompt: '' });
  put('data/users.json', [{ username: 'ben', hash: 'n' }]);
  put(`${CELL}/users.json`, [{ username: 'kyled', hash: 'n' }]);
  put('data/api-keys.json', [{ name: 'a', sha256: 'n' }]);
  put('data/machine-tokens.json', { beast: 'n' });
  put('data/auth-sessions.json', {});
  put('data/push-subscriptions.json', []);
  put('migrate/stage/beast/config.json', { fff: { url: 'old' } });
  fs.utimesSync(path.join(root, 'migrate/stage/beast/config.json'), 1e9, 1e9);
  old('users.json', [{ username: 'ben', hash: SECRET }, { username: 'kyled', hash: SECRET }]);
  put(`${B}/users.json.2`, [{ username: 'ben', hash: SECRET }]);
  fs.utimesSync(path.join(root, B, 'users.json.2'), new Date(), new Date(Date.now() + 60_000));
  put('migrate/stage/beast/config.json.1', { fff: { url: 'old' }, pools: [{ id: 'one' }, { id: 'two' }], prompt: 'words' });
  fs.utimesSync(path.join(root, 'migrate/stage/beast/config.json.1'), 1e9, 1e9);
  // Another account in the same place of a list.
  put('migrate/stage/beast/config.json.2', { port: 2, pools: [{ id: 'other', x: 1 }] });
  fs.utimesSync(path.join(root, 'migrate/stage/beast/config.json.2'), 1e9, 1e9);
  old('users.json.1', [{ username: 'gone', hash: SECRET }]);
  old('api-keys.json', [{ name: 'a', sha256: SECRET }, { name: 'revoked', sha256: SECRET }]);
  old('machine-tokens.json', { beast: SECRET, 'was:m9': SECRET });
  old('auth-sessions.json', { [SECRET]: { username: 'ben', expires: 5 } });
  old('auth-sessions.json.1', { [SECRET]: { username: 'ben', expires: Date.now() + 1e9 } });
  old('push-subscriptions.json', [{ endpoint: SECRET }]);
  old('outside-watch.json', { topic: SECRET });
  put('data/vapid.json', { publicKey: 'n' });
  old('vapid.json', { publicKey: SECRET });
  old('password-links.json', { [SECRET]: {} });
  const l = (await compareLeftovers(root))!;
  const by = Object.fromEntries(l.files.map((f) => [f.rel.replace(/^beast\/(data\/)?/, ''), f.why ?? f.held]));
  delete by['state.json'];
  const kept = (w: string) => `it may hold secrets: ${w}`;
  assert.deepEqual(by, {
    'config.json': 'login', 'users.json': 'login', 'machine-tokens.json': 'login', 'auth-sessions.json': 'login',
    'users.json.2': kept('the portal\'s own is not newer'),
    'config.json.2': kept('2 of its 3 entries are in no portal\'s file now'),
    'config.json.1': kept('2 of its 4 entries are in no portal\'s file now'),
    'users.json.1': kept('1 of its 1 entries are in no portal\'s file now'),
    'api-keys.json': kept('1 of its 2 entries are in no portal\'s file now'),
    'auth-sessions.json.1': kept('1 of its 1 entries are in no portal\'s file now'),
    'push-subscriptions.json': kept('1 of its 1 entries are in no portal\'s file now'),
    'vapid.json': kept('nothing here can tell whether it is superseded'),
    'password-links.json': kept('nothing here can tell whether it is superseded'),
    'outside-watch.json': kept('the portal has no such file of its own now'),
  });
  assert.ok(!describe(l, true).join('\n').includes(SECRET));
});

test('it is not removed while a portal lost what the comparison saw there', async () => {
  put(`${B}/uploads/hub1/a.png`, 'picture a');
  put('data/uploads/hub1/a.png', 'picture a');
  const l = (await compareLeftovers(root))!;
  fs.rmSync(path.join(root, 'data/uploads/hub1/a.png'));
  await assert.rejects(removeLeftovers(root, { seen: l.seen, lose: 0 }), /is not what was seen/);
});

test('it is not removed with a move pending, without a cut-over, or without both portals', async () => {
  const refused = async (why: RegExp) => {
    const l = (await compareLeftovers(root))!;
    assert.match(l.problems.join('; '), why);
    assert.match(describe(l).join('\n'), /It would not be removed now/);
    await assert.rejects(removeLeftovers(root, { seen: l.seen, lose: onlyHere(l).length }), why);
    assert.ok(fs.existsSync(path.join(root, B, 'state.json')));
  };
  for (const f of ['migrate/dry-run.json', 'data/migrate-h4.request', 'data/migrate-h4.mutating']) {
    put(f, {});
    await refused(new RegExp(path.basename(f).replace(/\./g, '\\.')));
    fs.rmSync(path.join(root, f));
  }
  const h4 = fs.readFileSync(new URL('../deploy/vm/guest/fff-migrate-h4', import.meta.url), 'utf8');
  assert.match(h4, /^MARK_NAME=migrate-h4\.mutating\b/m);
  assert.match(h4, /^REQ_FILE=\$DATA\/migrate-h4\.request$/m);
  fs.renameSync(path.join(root, 'projects'), path.join(root, 'projects-away'));
  await refused(/Final Factory's own portal has no data/);
  fs.renameSync(path.join(root, 'projects-away'), path.join(root, 'projects'));
  fs.rmSync(path.join(root, 'migrate/before-cutover-2026-10-06'), { recursive: true });
  fs.rmSync(path.join(root, 'migrate/report-cut-over-1.txt'));
  await refused(/no sign of a cut-over/);
});

// Node on Windows calls a junction a folder; the portal's server is Linux.
test('a link in the stage, or in its place, stops it, and what it points at stays', { skip: process.platform === 'win32' }, async () => {
  const inside = path.join(root, B, 'uploads-link');
  fs.symlinkSync(path.join(root, 'data'), inside);
  const l = (await compareLeftovers(root))!;
  assert.match(l.problems.join(), /uploads-link is not a plain file or folder/);
  await assert.rejects(removeLeftovers(root, { seen: l.seen, lose: 0 }), /uploads-link/);
  fs.rmSync(inside);
  const stage = path.join(root, 'migrate/stage');
  fs.renameSync(stage, path.join(root, 'elsewhere'));
  fs.symlinkSync(path.join(root, 'elsewhere'), stage);
  const linked = (await compareLeftovers(root))!;
  await assert.rejects(removeLeftovers(root, { seen: linked.seen, lose: 0 }), /not a plain folder at its own path/);
  assert.ok(fs.existsSync(path.join(root, 'elsewhere/beast/data/state.json')));
  assert.ok(fs.existsSync(path.join(root, 'data/state.json')));
});

test('a stage another account may write in is not removed', { skip: process.platform === 'win32' }, async () => {
  fs.chmodSync(path.join(root, 'migrate/stage'), 0o770);
  const l = (await compareLeftovers(root))!;
  await assert.rejects(removeLeftovers(root, { seen: l.seen, lose: 0 }), /another account may write/);
});

test('recordsIn names records by id, else by what they hold', () => {
  assert.deepEqual([...recordsIn({ seq: 1, items: [{ id: 'w1' }], byDay: { d1: 2 }, tags: ['a'] })], ['seq', 'items/w1', 'byDay/d1', `tags/#${createHash('sha1').update('"a"').digest('hex').slice(0, 12)}`]);
  assert.match([...recordsIn({ x: [{ a: 1 }] })][0], /^x\/#[0-9a-f]{12}$/);
});

test('the command: the comparison ends with what the removal needs; any other word is refused', () => {
  const run = (...a: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, 'migrateLeftovers.ts'), ...a], { encoding: 'utf8' });
  const seen = /Seen: ([0-9a-f]{16}), only here: 0\./.exec(run(root).stdout)?.[1];
  assert.ok(seen);
  for (const bad of [[], [root, '--remove'], [root, '--remove', '--by', 'ben'], [root, '--remove', '--by', 'ben', '--seen', 'x'], [root, '--all', '--remove'], ['--remove', '--by', 'ben', '--seen', seen]]) assert.equal(run(...bad).status, 2, bad.join(' '));
  assert.ok(fs.existsSync(path.join(root, B)));
  const r = run(root, '--remove', '--by', 'lothsahn', '--seen', seen);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Removed .*stage: 1 files, by lothsahn\. The disk has /);
  assert.match(run(root).stdout, /nothing is left over/);
});
