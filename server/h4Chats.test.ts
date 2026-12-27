// w11564: Final Factory's chats its own data guard deleted, back from the split's off-VM backup.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { cellFiles, findFile } from './cellFilesCli.ts';
import { CHATS_RECORD, GUARD_RECORD, checkH4Chats, listedFile, planH4Chats, restoreH4Chats, undoH4Chats, type ChatsOptions } from './h4Chats.ts';
import { guardDeletes } from './h4KeepSettings.ts';
import { H4_REPORT } from './h4FinalFactoryCell.ts';
import { TOMBSTONE } from './mediaRetention.ts';
import { markReturnedChats } from './returnedChats.ts';

let base: string;
let hub: string;
let cell: string;
let scratch: string;
const GB = 1024 ** 3;
const SAFE: ChatsOptions = { guardDeletes: () => false, freeBytes: () => 100 * GB, now: new Date('2026-12-26T19:00:00Z') };

const put = (root: string, rel: string, v: unknown) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof v === 'string' || Buffer.isBuffer(v) ? v : JSON.stringify(v));
};
const chat = (name: string) => path.join(cell, 'data/transcripts', name);
const read = (name: string) => fs.readFileSync(chat(name), 'utf8');
const noPictures = { picturesRemoved: 0, picturesChangedSince: 0, picturesGone: 0 };
const refused = (re: RegExp) => (e: Error) => re.test(e.message);

/** One part of the archive as the shell hands it over: the listing, and what it fetches of it. */
function part(n: number, files: Record<string, string | Buffer>, fetched = files) {
  const lines = Object.entries(files).map(([f, v]) => `-rw------- fff/fff ${Buffer.byteLength(v)} 2026-12-25 21:00 data/transcripts/${f}`);
  fs.writeFileSync(path.join(scratch, `${n}.list`), ['drwx------ fff/fff 0 2026-12-25 21:00 data/transcripts/', ...lines, 'whole-archive', ''].join('\n'));
  for (const [f, v] of Object.entries(fetched)) put(scratch, `${n}/data/transcripts/${f}`, v);
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11564-chats-'));
  hub = path.join(base, 'hub');
  cell = path.join(hub, 'projects', 'final-factory');
  scratch = path.join(base, 'scratch');
  fs.mkdirSync(scratch);
  const backup = path.join(hub, 'data/backups/h4-20261225T223650Z');
  put(hub, `data/${H4_REPORT}`, `- Antigravity (\`agy-ben\`) owner: \`hub\`\n- Backup: \`${backup}\`\n`);
  put(hub, 'data/state.json', { sessions: [{ id: 's-hub' }] });
  const ff = ['s-gz', 's-plain', 's-tail', 's-here', 's-hand', 's-listed', 's-old'];
  put(backup, 'data/work.json', { items: [{ id: 'w1', status: 'done', ledger: 'portal', sessionIds: ['s-hub'] }, { id: 'w2', status: 'done', sessionIds: ff }] });
  put(backup, 'data/state.json', { sessions: [{ id: 's-hub', kind: 'worker' }, ...ff.map((id) => ({ id, kind: 'worker' }))] });
  put(cell, 'config/config.json', {});
  put(cell, 'data/state.json', { sessions: [{ id: 's-here' }, { id: 's-listed' }] });
  put(cell, 'data/spend.json', {
    sessions: {
      's-gz': { transcript: { state: 'pruned', prunedAt: '2026-12-26T03:00:00Z' } },
      's-never': { transcript: { state: 'pruned', prunedAt: '2026-12-26T03:00:00Z' } },
      's-old': { transcript: { state: 'pruned', prunedAt: '2026-12-20T03:00:00Z' } }, // before the split: its time was up
    },
  });
  // As w11603 writes it, with a torn last line.
  put(cell, `data/${GUARD_RECORD}.1`, `${JSON.stringify({ at: '2026-12-26T04:00:00Z', id: 's-plain', bytes: 5, pictures: [], pictureBytes: 0 })}\n`);
  put(cell, `data/${GUARD_RECORD}`, `${JSON.stringify({ at: '2026-12-26T05:00:00Z', id: 's-tail', bytes: 5, pictures: ['a.png'], pictureBytes: 9, kept: ['b.png'] })}\n{"at":"2026-`);
  put(cell, 'data/transcripts/s-here.jsonl', 'went on since\n');
  part(0, {
    's-gz.jsonl.gz': zlib.gzipSync('zipped\n'),
    's-plain.jsonl': 'an older copy\n',
    's-tail.jsonl.gz': zlib.gzipSync('head\n'),
    's-tail.jsonl.gz.tail': 'tail\n',
    's-here.jsonl': 'as it was\n',
    's-hand.jsonl': 'a person deleted me\n',
    's-listed.jsonl': 'listed\n',
    's-hub.jsonl': "the portal's own\n",
    's-old.jsonl': 'old\n',
  });
  part(1, { 's-plain.jsonl': 'plain\n' });
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe('w11564: chats back from the backup', () => {
  it('reads what GNU tar and a Mac list, and takes only plain files', () => {
    assert.deepEqual(listedFile('-rw------- fff/fff 123 2026-12-25 21:00 data/transcripts/a.jsonl'), { name: 'data/transcripts/a.jsonl', size: 123 });
    assert.deepEqual(listedFile('-rw-------  0 fff    fff       123 Dec 25 21:00 data/transcripts/a.jsonl'), { name: 'data/transcripts/a.jsonl', size: 123 });
    assert.equal(listedFile('lrwxrwxrwx fff/fff 0 2026-12-25 21:00 data/transcripts/a.jsonl -> /etc/shadow'), undefined);
    assert.equal(listedFile('drwx------ fff/fff 0 2026-12-25 21:00 data/transcripts/'), undefined);
  });

  it('counts by name and writes nothing', async () => {
    const before = fs.readdirSync(base, { recursive: true }).sort();
    const { counts, names } = await checkH4Chats(hub, cell, scratch);
    assert.deepEqual(names, { toRestore: ['s-gz', 's-listed', 's-plain', 's-tail'], notInBackup: ['s-never'], unexplained: ['s-hand', 's-old'], picturesToRestore: [], picturesNotInBackup: [] });
    assert.deepEqual(
      { ...counts, bytes: undefined },
      { chatsInBackup: 8, deletedSinceSplit: 4, listedWithoutChat: 1, alreadyThere: 0, toRestore: 4, bytes: undefined, notInBackup: 1, unexplained: 2, picturesMissing: 0, picturesToRestore: 0, pictureBytes: 0, picturesNotInBackup: 0, guardMayDelete: false }, // w11647: chats are kept unless the setting says otherwise
    );
    assert.deepEqual(fs.readdirSync(base, { recursive: true }).sort(), before);
  });

  it('names for the archive only the chats to restore, from the last part that has each', async () => {
    await planH4Chats(hub, cell, scratch, SAFE);
    assert.deepEqual(fs.readFileSync(path.join(scratch, '0.names'), 'utf8').trim().split('\n').sort(), ['s-gz.jsonl.gz', 's-listed.jsonl', 's-tail.jsonl.gz', 's-tail.jsonl.gz.tail'].map((f) => `data/transcripts/${f}`));
    assert.equal(fs.readFileSync(path.join(scratch, '1.names'), 'utf8'), 'data/transcripts/s-plain.jsonl\n');
  });

  it('refuses while the guard may delete, and on a short disk', async () => {
    put(cell, 'config/config.json', { dataGuard: { deleteChats: true } });
    await assert.rejects(planH4Chats(hub, cell, scratch, { freeBytes: SAFE.freeBytes }), refused(/may still delete chats/));
    await assert.rejects(restoreH4Chats(hub, cell, scratch, 'ben', { freeBytes: SAFE.freeBytes }), refused(/may still delete chats/));
    await assert.rejects(restoreH4Chats(hub, cell, scratch, 'ben', { ...SAFE, freeBytes: () => 2 * GB }), refused(/must stay free/));
    await assert.rejects(planH4Chats(hub, cell, scratch, { ...SAFE, freeBytes: () => 2 * GB }), refused(/must stay free/));
    assert.deepEqual(fs.readdirSync(path.join(cell, 'data/transcripts')), ['s-here.jsonl']);
    assert.ok(!fs.existsSync(path.join(scratch, '0.names')));
  });

  it("believes the setting only as this release's guard reads it", () => {
    const reads = (c: object) => ({ deleteChats: (c as { dataGuard?: { deleteChats?: unknown } }).dataGuard?.deleteChats !== false });
    assert.equal(guardDeletes(cell, reads), true);
    put(cell, 'config/config.json', { dataGuard: { deleteChats: false } });
    assert.equal(guardDeletes(cell, reads), false);
    assert.equal(guardDeletes(cell, () => ({ retainDays: 7 })), true, 'a guard that does not know the setting deletes');
  });

  it('adds them, never over a chat that is there, and once', async () => {
    const r = await restoreH4Chats(hub, cell, scratch, 'lothsahn', SAFE);
    assert.equal(r.restored, 4);
    assert.equal(read('s-plain.jsonl'), 'plain\n');
    assert.equal(zlib.gunzipSync(fs.readFileSync(chat('s-gz.jsonl.gz'))).toString(), 'zipped\n');
    assert.equal(read('s-tail.jsonl.gz.tail'), 'tail\n');
    assert.equal(read('s-here.jsonl'), 'went on since\n');
    assert.deepEqual(fs.readdirSync(path.join(cell, 'data/transcripts')).sort(), ['s-gz.jsonl.gz', 's-here.jsonl', 's-listed.jsonl', 's-plain.jsonl', 's-tail.jsonl.gz', 's-tail.jsonl.gz.tail']);
    assert.deepEqual(fs.readdirSync(path.join(cell, 'data')).filter((f) => f.startsWith('.')), []);
    const { runs } = JSON.parse(fs.readFileSync(path.join(cell, 'data', CHATS_RECORD), 'utf8'));
    assert.equal(runs.length, 1);
    assert.equal(runs[0].by, 'lothsahn');
    assert.deepEqual(runs[0].chats.find((c: { id: string }) => c.id === 's-gz'), { id: 's-gz', sha256: createHash('sha256').update('zipped\n').digest('hex') });
    assert.equal((await restoreH4Chats(hub, cell, scratch, 'lothsahn', SAFE)).restored, 0);
  });

  it('restores nothing when one chat did not come whole', async () => {
    fs.writeFileSync(path.join(scratch, '0/data/transcripts/s-listed.jsonl'), 'cut');
    await assert.rejects(restoreH4Chats(hub, cell, scratch, 'ben', SAFE), refused(/s-listed\.jsonl did not come whole/));
    const bad = zlib.gzipSync('zipped\n');
    bad[bad.length - 6] ^= 1; // same size, damaged
    fs.writeFileSync(path.join(scratch, '0/data/transcripts/s-listed.jsonl'), 'listed\n');
    fs.writeFileSync(path.join(scratch, '0/data/transcripts/s-gz.jsonl.gz'), bad);
    await assert.rejects(restoreH4Chats(hub, cell, scratch, 'ben', SAFE));
    assert.deepEqual(fs.readdirSync(path.join(cell, 'data/transcripts')), ['s-here.jsonl']);
    assert.ok(!fs.existsSync(path.join(cell, 'data', CHATS_RECORD)));
  });

  it('takes back only what still says the same, compressed since or not, and can restore again', async () => {
    await restoreH4Chats(hub, cell, scratch, 'ben', SAFE);
    fs.appendFileSync(chat('s-listed.jsonl'), 'a new turn\n');
    fs.writeFileSync(chat('s-plain.jsonl.gz'), zlib.gzipSync(read('s-plain.jsonl')));
    fs.rmSync(chat('s-plain.jsonl'));
    fs.rmSync(chat('s-gz.jsonl.gz'));
    assert.deepEqual(await undoH4Chats(cell), { removed: 2, changedSince: 1, gone: 1, ...noPictures });
    assert.deepEqual(fs.readdirSync(path.join(cell, 'data/transcripts')).sort(), ['s-here.jsonl', 's-listed.jsonl']);
    assert.deepEqual(await undoH4Chats(cell), { removed: 0, changedSince: 0, gone: 0, ...noPictures });
    assert.equal((await restoreH4Chats(hub, cell, scratch, 'ben', SAFE)).restored, 3);
  });

  describe('with the pictures neither portal has', () => {
    const uploads = () => path.join(cell, 'data/uploads');
    beforeEach(() => {
      const img = (sid: string, id: string) => `{"text":"/api/uploads/${sid}/${id}"}\n`;
      put(cell, 'data/transcripts/s-here.jsonl', ['here', 'hubhas', 'lost', 'one', 'two'].map((id) => img('s-here', id)).join('') + img('s-hub', 'own'));
      put(cell, 'data/uploads/s-here/here.png', 'HERE');
      put(hub, 'data/uploads/s-here/hubhas.png', 'HUB');
      const files = { 's-here/here.png': 'OLD', 's-here/hubhas.png': 'HUB', 's-here/one.png': 'ONE', 's-here/two.jpg': 'TWO!', 's-here/unnamed.png': 'X', 's-hub/own.png': 'OWN' };
      fs.appendFileSync(path.join(scratch, '0.list'), Object.entries(files).map(([f, v]) => `-rw------- fff/fff ${v.length} 2026-12-25 21:00 data/uploads/${f}\n`).join(''));
      for (const [f, v] of Object.entries(files)) put(scratch, `0/data/uploads/${f}`, v);
    });

    it("names only Final Factory's missing ones, with counts", async () => {
      const { counts, names } = await checkH4Chats(hub, cell, scratch, SAFE);
      assert.deepEqual([counts.picturesMissing, counts.picturesToRestore, counts.pictureBytes, counts.picturesNotInBackup], [3, 2, 7, 1]);
      assert.deepEqual(names.picturesToRestore, ['s-here/one.png', 's-here/two.jpg']);
      assert.deepEqual(names.picturesNotInBackup, ['s-here/lost']);
      await planH4Chats(hub, cell, scratch, SAFE);
      const fetched = fs.readFileSync(path.join(scratch, '0.names'), 'utf8').trim().split('\n');
      assert.deepEqual(fetched.filter((f) => f.startsWith('data/uploads/')), ['data/uploads/s-here/one.png', 'data/uploads/s-here/two.jpg']);
    });

    it('restores nothing when one did not come whole', async () => {
      put(scratch, '0/data/uploads/s-here/two.jpg', 'T');
      await assert.rejects(restoreH4Chats(hub, cell, scratch, 'ben', SAFE), refused(/two\.jpg did not come whole/));
      assert.deepEqual(fs.readdirSync(path.join(cell, 'data/transcripts')), ['s-here.jsonl']);
    });

    it('adds them beside what is there, also with no chat left to restore, and takes them back', async () => {
      await restoreH4Chats(hub, cell, scratch, 'ben', SAFE);
      fs.rmSync(path.join(uploads(), 's-here/one.png'));
      const again = await restoreH4Chats(hub, cell, scratch, 'ben', SAFE);
      assert.deepEqual([again.restored, again.picturesRestored], [0, 1]);
      assert.deepEqual(fs.readdirSync(path.join(uploads(), 's-here')).sort(), ['here.png', 'one.png', 'two.jpg']);
      assert.equal(fs.readFileSync(path.join(uploads(), 's-here/here.png'), 'utf8'), 'HERE');
      assert.ok(Date.now() - fs.statSync(path.join(uploads(), 's-here/one.png')).mtimeMs < 600_000);
      fs.writeFileSync(path.join(uploads(), 's-here/two.jpg'), 'ANOTHER');
      const u = await undoH4Chats(cell);
      assert.deepEqual([u.picturesRemoved, u.picturesChangedSince, u.picturesGone], [1, 1, 1]);
      assert.deepEqual(fs.readdirSync(path.join(uploads(), 's-here')).sort(), ['here.png', 'two.jpg']);
    });
  });

  it('the portal stops calling a returned chat deleted', () => {
    put(cell, 'data/transcripts/s-gz.jsonl.gz', zlib.gzipSync('zipped\n'));
    const sessions = new Map([['s-gz', { transcript: { state: 'pruned' } }], ['s-never', { transcript: { state: 'pruned' } }], ['s-here', { transcript: { state: 'full' } }]]);
    const set: unknown[] = [];
    const spend = { sessions, setTranscript: (id: string, t: { state: string }) => void set.push([id, t.state]) };
    assert.equal(markReturnedChats(path.join(cell, 'data/transcripts'), spend as never), 1);
    assert.deepEqual(set, [['s-gz', 'gz']]);
  });
});

describe('w11564: fffctl cell files', () => {
  it('counts the folders and the deleted chats, and prints no contents', () => {
    put(cell, 'review/w1/a.png', 'PLANTED');
    const out = cellFiles(cell);
    assert.deepEqual(out.folders.review, { files: 1, bytes: 7 });
    assert.deepEqual(out.folders.uploads, { files: 0, bytes: 0 });
    assert.equal(out.folders.transcripts.files, 1);
    const all = JSON.stringify(cellFiles(cell, true));
    for (const id of ['s-gz', 's-never', 's-old', 's-plain', 's-tail']) assert.ok(all.includes(`"${id}"`), id);
    assert.ok(!all.includes('PLANTED') && !all.includes('went on since'));
  });

  it('answers when it is started through a link, as fff-cell starts it (app/current)', () => {
    put(cell, 'review/w1/a.png', 'PLANTED');
    const current = path.join(base, 'current');
    fs.symlinkSync(path.resolve(import.meta.dirname, '..'), current, 'junction');
    const run = (...args: string[]) => spawnSync(process.execPath, [path.join(current, 'server', 'cellFilesCli.ts'), cell, ...args], { encoding: 'utf8' });
    const all = run();
    assert.equal(all.status, 0, all.stderr);
    assert.equal(JSON.parse(all.stdout).folders.review.files, 1);
    assert.equal(JSON.parse(run('--find', 'review/w1/a.png').stdout).exists, true);
    assert.ok(Array.isArray(JSON.parse(run('--deleted').stdout).deleted));
    assert.equal(run('--find', 'data/vault.json').status, 1);
  });

  it('finds one file, or says when the clean-up removed it', () => {
    put(cell, 'review/w1/a.png', 'PLANTED');
    put(cell, `review/w1/${TOMBSTONE}`, { 'b.png': { at: '2026-12-26T01:00:00Z', days: 14, bytes: 5 } });
    const a = findFile(cell, 'review/w1/a.png') as { exists: boolean; bytes: number; sha256: string };
    assert.deepEqual([a.exists, a.bytes, a.sha256], [true, 7, createHash('sha256').update('PLANTED').digest('hex')]);
    assert.deepEqual(findFile(cell, 'review/w1/b.png'), { name: 'review/w1/b.png', exists: false, removedByCleanUp: '2026-12-26T01:00:00Z', afterDays: 14, bytes: 5 });
    assert.deepEqual(findFile(cell, 'review/w1/c.png'), { name: 'review/w1/c.png', exists: false });
    for (const bad of ['review/../data/vault.json', 'data/vault.json', 'review', 'review//a', 'config/config.json', '/etc/passwd']) assert.throws(() => findFile(cell, bad), bad);
  });
});
