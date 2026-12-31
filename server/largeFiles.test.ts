import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';
import { AttachmentStore } from './attachments.ts';
import { Auth, HUB_PROJECT } from './auth.ts';
import { cellInternal, type CellInternalDeps } from './cellIdentity.ts';
import { CellProxy } from './cellProxy.ts';
import { copyH4Files, readRuns, undoH4Files } from './h4Files.ts';
import { H4Forward, hubMedia } from './h4Forward.ts';
import { originalsRemoved } from './h4FreeOriginals.ts';
import { askCopy, type CopyQuestion, describeList, LARGE_FILES_CALL, LargeFiles, swapWords, type MovedFiles } from './largeFiles.ts';
import { takeMediaLock } from './mediaLock.ts';
import { readTombstone } from './mediaRetention.ts';
import { Projects } from './projects.ts';
import { retentionSettings } from './retention.ts';
import { REVIEW_DEFAULTS, ReviewStore } from './review.ts';
import { turnOf } from './whileCleaning.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2027-01-27T12:00:00Z');
type Cfg = NonNullable<Parameters<typeof retentionSettings>[0]>;

function portal(t: { after(fn: () => void): void }, cfg: Cfg = {}, other?: string, moved?: MovedFiles, splitAt?: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'large-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  const clock = { now: NOW };
  const use = { sessions: [] as object[], work: [] as object[], standing: [] as object[], reports: [] as object[], kept: [] as string[] };
  const lines: string[] = [];
  const attachments = new AttachmentStore(data, () => ({}), () => clock.now);
  const make = () =>
    new LargeFiles({
      dataDir: data,
      uploadsDir: path.join(data, 'uploads'),
      reviewRoot: path.join(root, 'review'),
      reportsRoot: path.join(data, 'reports'),
      attachments,
      uses: {
        sessions: () => use.sessions as never,
        work: () => use.work as never,
        standing: () => use.standing,
        reports: () => use.reports as never,
        keptAttachments: () => use.kept,
        jsonFiles: [path.join(data, 'timers.json')],
        memoryRoots: [path.join(data, 'memory')],
        transcript: (id) => path.join(data, 'transcripts', `${id}.jsonl`),
      },
      settings: () => retentionSettings(cfg),
      ...(other ? { other } : {}),
      ...(moved ? { moved } : {}),
      ...(splitAt ? { splitAt: () => splitAt } : {}),
      log: (l) => lines.push(l),
      now: () => clock.now,
      readRate: 1e12,
    });
  const put = (rel: string, age: number, bytes: number | Buffer = 100) => {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, typeof bytes === 'number' ? Buffer.alloc(bytes, 1) : bytes);
    const at = new Date(clock.now - age * DAY);
    fs.utimesSync(f, at, at);
    return f;
  };
  const upload = async (name: string, body: Buffer, extra: object = {}) => {
    const { uploadId } = attachments.begin({ name, size: body.length, uploadedBy: 'x', ...extra } as never);
    return (await attachments.append(uploadId, 0, Readable.from([body]))).attachment!;
  };
  const worker = (id: string, age: number, over: object = {}) => ({ id, kind: 'worker', status: 'idle', lastActivityAt: new Date(NOW - age * DAY).toISOString(), ...over });
  const request = (id: string, status: string, age: number, over: object = {}) => ({ id, status, sessionIds: [], updatedAt: new Date(NOW - age * DAY).toISOString(), ...over });
  return { root, data, cfg, clock, use, lines, attachments, files: make(), make, put, upload, worker, request, deleted: () => (fs.existsSync(path.join(data, 'large-files', 'deleted.jsonl')) ? fs.readFileSync(path.join(data, 'large-files', 'deleted.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}
const every = (root: string) => (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => !f.includes('large-files') && fs.statSync(path.join(root, f)).isFile()).sort();
const names = (l: { due: { file: string }[] }) => l.due.map((d) => path.basename(d.file));

test('w11647: list-only by default: says what 30 days would remove, by place and age, and touches nothing', async (t) => {
  const p = portal(t);
  p.use.sessions = [p.worker('s1', 40), p.worker('s2', 5)];
  p.use.work = [p.request('w9', 'done', 100)];
  p.use.reports = [{ id: 'r1', workId: 'w9', updatedAt: new Date(NOW - 95 * DAY).toISOString() }];
  p.put('data/uploads/s1/a.png', 50);
  p.put('data/uploads/s2/b.png', 50);
  p.put('data/uploads/s1/notes.txt', 300);
  p.put('review/w9-x/clip.webm', 100, 700);
  p.put('review/w9-x/.preview/clip.webm.mp4', 100, 300);
  p.put('review/w9-x/notes.md', 300);
  p.put('data/reports/r1/media/pic.png', 95);
  p.put('data/voice-debug/v.wav', 200);
  p.clock.now = NOW - 45 * DAY;
  const a = await p.upload('old.zip', randomBytes(50));
  p.clock.now = NOW;
  fs.utimesSync(p.attachments.blobPath(a.sha256), new Date(NOW - 45 * DAY), new Date(NOW - 45 * DAY));
  const before = every(p.root);
  const l = await p.files.list();
  assert.equal(await p.files.batch(), undefined);
  assert.deepEqual(every(p.root), before);
  assert.deepEqual(names(l), ['v.wav', 'pic.png', 'clip.webm', a.sha256, 'a.png'].sort((x, y) => names(l).indexOf(x) - names(l).indexOf(y)));
  assert.equal(l.due.length, 5);
  assert.equal(l.places.review.due.bytes, 1000, 'a video with its preview');
  assert.deepEqual(l.places.review.byAge, { '90-180': { files: 1, bytes: 1000 } });
  assert.deepEqual(l.places.uploads.young, { files: 1, bytes: 100 }, 'its worker spoke 5 days ago');
  assert.deepEqual(l.places.uploads.weeks.slice(0, 1), [100]);
  assert.equal(l.places.uploads.weeks[3], 100, 'b.png comes due in 25 days');
  assert.match(p.lines[0], /^large files: would remove \(list only, nothing is deleted\): 5 file\(s\)/);
});

test('w11647: the keep-everything values (mediaDays 0, retentionDays 3650) delete nothing, even with deleting switched on', async (t) => {
  const p = portal(t, { retention: { delete: true }, hostGuard: { cleanup: { mediaDays: 0 } }, attachments: { retentionDays: 3650 } });
  p.use.sessions = [p.worker('s1', 400)];
  p.put('data/uploads/s1/a.png', 400);
  p.put('review/topic/b.mp4', 400);
  p.put('data/voice-debug/v.wav', 400);
  p.clock.now = NOW - 400 * DAY;
  const a = await p.upload('old.zip', randomBytes(50));
  p.clock.now = NOW;
  const at = new Date(NOW - 400 * DAY);
  fs.utimesSync(p.attachments.blobPath(a.sha256), at, at);
  const before = every(p.root);
  const l = await p.files.list();
  assert.equal(l.due.length, 4, 'the list still says what 30 days would clear');
  assert.ok(l.due.every((d) => d.held));
  assert.equal(await p.files.batch(), undefined);
  p.attachments.prune();
  assert.deepEqual(every(p.root), before);
  assert.ok(p.attachments.get(a.id));
  // Only the attachments' own value lifted: only attachments go.
  delete p.cfg.attachments;
  assert.deepEqual([(await p.files.batch())?.files, p.deleted().map((d) => d.place)], [1, ['attachments']]);
  assert.throws(() => p.attachments.resolve([a.id]), /\[attachment removed: old\.zip, 27 Jan 2027, unused for 30 days\]/);
});

test('w11647: an own value: longer keeps until then, shorter lists earlier', async (t) => {
  const p = portal(t, { retention: { delete: true }, hostGuard: { cleanup: { mediaDays: 60 } } });
  p.put('review/topic/a.png', 50);
  p.put('review/topic/b.png', 70);
  assert.deepEqual((await p.files.list()).due.map((d) => [path.basename(d.file), d.held]), [['b.png', undefined], ['a.png', true]]);
  await p.files.batch();
  assert.deepEqual(p.deleted().map((d) => d.name), ['b.png']);
  p.cfg.hostGuard = { cleanup: { mediaDays: 14 } };
  p.put('review/topic/c.png', 20);
  assert.deepEqual(names(await p.files.list()), ['a.png', 'c.png']);
});

test('w11647: every kind of use keeps its files with deleting on', async (t) => {
  const p = portal(t, { retention: { delete: true } });
  p.use.sessions = [p.worker('run', 90, { status: 'running' }), p.worker('ofopen', 90), p.worker('done', 90), p.worker('ask', 90, { openAsks: [{ id: 'q', question: 'this? review/asked/f.mp4' }] })];
  p.use.work = [p.request('w1', 'active', 90, { sessionIds: ['ofopen'], text: 'see review/named/f.png' }), p.request('w2', 'stalled', 90), p.request('w3', 'blocked', 90), p.request('w4', 'merged', 90, { text: 'review/closed/f.png' })];
  p.use.standing = [{ brief: 'review/standing/f.png' }];
  p.use.reports = [{ id: 'r1', workId: 'w1', updatedAt: new Date(NOW - 90 * DAY).toISOString() }, { id: 'r2', workId: 'w4', updatedAt: new Date(NOW - 90 * DAY).toISOString() }];
  fs.writeFileSync(path.join(p.data, 'timers.json'), JSON.stringify([{ text: 'review/timer/f.png' }]));
  fs.mkdirSync(path.join(p.data, 'memory'));
  fs.writeFileSync(path.join(p.data, 'memory', 'm.md'), 'review/memory/f.png');
  fs.mkdirSync(path.join(p.data, 'transcripts'));
  fs.writeFileSync(path.join(p.data, 'transcripts', 'run.jsonl'), '{"text":"/api/image?path=%2Fx%2Freview%2Fshown%2Ff.png"}\n');
  const kept = ['data/uploads/run/a.png', 'data/uploads/ofopen/a.png', 'data/uploads/ask/a.png', 'review/w1-x/a.png', 'review/w2-x/a.png', 'review/w3-x/a.png', 'data/reports/r1/media/a.png', 'review/asked/f.mp4', ...['named', 'standing', 'timer', 'memory', 'shown'].map((n) => `review/${n}/f.png`), 'review/named/its-neighbour.png'].map((f) => p.put(f, 90));
  const gone = ['data/uploads/done/a.png', 'review/w4-x/a.png', 'data/reports/r2/media/a.png', 'review/closed/f.png', 'review/misc/plain.png'].map((f) => p.put(f, 90));
  await p.files.list();
  await p.files.batch();
  assert.deepEqual(kept.filter((f) => !fs.existsSync(f)), []);
  assert.deepEqual(gone.filter((f) => fs.existsSync(f)), []);
});

test('w11647: 30 days from the end of the use, when that is later than the file; also for a use nothing dates', async (t) => {
  const p = portal(t, { retention: { delete: true } });
  p.use.work = [p.request('w4', 'done', 29)];
  p.use.standing = [{ brief: 'review/misc/s.png' }];
  p.put('review/w4-x/a.png', 200);
  p.put('review/misc/s.png', 200);
  assert.deepEqual(names(await p.files.list()), []);
  p.use.standing = []; // its agent dropped it today; also across a restart
  p.clock.now += 20 * DAY;
  p.files = p.make();
  assert.deepEqual(names(await p.files.list()), ['a.png']);
  p.clock.now += 11 * DAY;
  assert.deepEqual(names(await p.files.list()).sort(), ['a.png', 's.png']);
});

test('w11647: what cannot be told is kept: an unreadable source, an owner no portal knows, a lost memory', async (t) => {
  const p = portal(t, { retention: { delete: true } });
  const f = p.put('data/uploads/nobody/a.png', 90);
  p.put('review/misc/b.png', 90);
  let l = await p.files.list();
  assert.deepEqual(names(l), ['b.png'], 'a session nobody knows counts from when that was first seen');
  assert.equal(l.places.uploads.ownerGone.files, 1);
  fs.writeFileSync(path.join(p.data, 'timers.json'), '{half');
  const r = await p.files.batch();
  assert.match(r!.stopped!, /timers\.json/);
  l = await p.files.list();
  assert.deepEqual([l.due.length, l.places.review.unknown.files], [0, 1]);
  assert.match(p.lines.at(-1)!, /nothing can go until this is known: timers\.json/);
  assert.equal(p.deleted().length, 0);
  fs.rmSync(path.join(p.data, 'timers.json'));
  p.clock.now += 31 * DAY;
  assert.ok(names(await p.files.list()).includes(path.basename(f)));
  fs.writeFileSync(path.join(p.data, 'large-files', 'in-use.json'), '{half');
  p.files = p.make();
  assert.deepEqual(names(await p.files.list()), [], 'the record of uses is lost: 30 days from now');
  assert.ok(p.lines.some((x) => /what was in use before is lost/.test(x)));
});

test('w11647: a file several places share goes only when none needs it, and a hard link frees nothing until its last name', async (t) => {
  const p = portal(t, { retention: { delete: true } });
  p.use.work = [p.request('w1', 'active', 90, { text: '' })];
  p.clock.now = NOW - 90 * DAY;
  const body = randomBytes(500);
  const a = await p.upload('a.zip', body);
  const b = await p.upload('b.zip', body);
  p.clock.now = NOW;
  const blob = p.attachments.blobPath(a.sha256);
  const old = new Date(NOW - 90 * DAY);
  fs.utimesSync(blob, old, old);
  (p.use.work[0] as { text: string }).text = b.id;
  const x = p.put('review/one/x.png', 90, 400);
  fs.mkdirSync(path.join(p.root, 'review', 'two'));
  fs.linkSync(x, path.join(p.root, 'review', 'two', 'x.png'));
  const lone = p.put('review/one/y.png', 90, 300);
  fs.linkSync(lone, path.join(p.root, 'the-other-portals-y.png'));
  const l = await p.files.list();
  assert.equal(l.places.attachments.inUse.files, 1, 'one record of it is in an open request');
  assert.equal(l.places.review.due.bytes, 400, 'two names here, counted once; one with a name elsewhere, not at all');
  assert.deepEqual(l.places.review.linked, { files: 1, bytes: 300 });
  const r = await p.files.batch();
  assert.deepEqual([r!.files, r!.bytes], [3, 400]);
  assert.ok(fs.existsSync(path.join(p.root, 'the-other-portals-y.png')) && fs.existsSync(blob));
});

test('w11647: a batch: oldest first, up to its cap, a bigger file alone; each file logged; the first pass is exactly the list', async (t) => {
  const p = portal(t, { retention: { delete: true, batchMB: 1, batchFiles: 3 } });
  const MB = 1024 * 1024;
  for (const [n, age, bytes] of [['a', 90, 1.5 * MB], ['b', 80, 0.6 * MB], ['c', 70, 0.6 * MB], ['d', 60, 10], ['e', 50, 10], ['f', 40, 10]] as const) p.put(`review/t/${n}.png`, age, Math.round(bytes));
  const l = await p.files.list();
  assert.deepEqual(names(l), ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png']);
  const passes: string[][] = [];
  for (let n = 0; n < 4; n++) {
    const had = p.deleted().length;
    await p.files.batch();
    p.clock.now += 3_600_000;
    passes.push(p.deleted().slice(had).map((d) => d.name));
  }
  assert.deepEqual(passes, [['a.png'], ['b.png'], ['c.png', 'd.png', 'e.png'], ['f.png']]);
  assert.deepEqual(p.deleted().map((d) => [path.join(p.data, d.file), d.bytes]), l.due.map((d) => [d.file, d.bytes]));
  assert.equal(readTombstone(path.join(p.root, 'review', 't'))['a.png'].days, 30);
  assert.equal((await p.files.list()).due.length, 0);
});

test('w11647: the switch off stops a batch between two files; a held media lock, a changed file, a new use and other days stop it too', async (t) => {
  const p = portal(t, { retention: { delete: true } });
  p.put('review/t/a.png', 90);
  p.put('review/u/b.png', 80);
  p.put('review/t/c.png', 70);
  await p.files.list();
  const release = takeMediaLock(p.data, 'the duplicates pass', p.clock.now)!;
  assert.equal(await p.files.batch(), undefined);
  assert.match(p.lines.at(-1)!, /no batch this hour, .*the duplicates pass/);
  release();
  p.cfg.retention!.days = 45;
  assert.equal(await p.files.batch(), undefined, 'the list was made for other days');
  p.cfg.retention!.days = 30;
  p.put('review/t/a.png', 90, 555); // written again since the list
  p.use.standing = [{ brief: 'review/u/b.png' }];
  const r = await p.files.batch();
  assert.deepEqual([r!.files, r!.skipped, p.deleted().map((d) => d.name)], [1, 2, ['c.png']]);
  p.use.standing = [];
  p.put('review/t/d.png', 90);
  p.put('review/t/e.png', 89);
  await p.files.list();
  const append = fs.promises.appendFile;
  t.after(() => void (fs.promises.appendFile = append));
  fs.promises.appendFile = (async (...a: Parameters<typeof append>) => {
    await append(...a);
    p.cfg.retention!.delete = false;
  }) as typeof append;
  const s = await p.files.batch();
  assert.deepEqual([s!.files, s!.stopped], [1, 'the setting changed']);
});

test('w11647: a symlinked folder or file is never followed', async (t) => {
  const p = portal(t, { retention: { delete: true } });
  const out = p.put('elsewhere/a.png', 90);
  fs.mkdirSync(path.join(p.root, 'review', 'real'), { recursive: true });
  fs.symlinkSync(path.join(p.root, 'elsewhere'), path.join(p.root, 'review', 'linked'), 'junction');
  if (process.platform !== 'win32') fs.symlinkSync(out, path.join(p.root, 'review', 'real', 'a.png'));
  assert.deepEqual(names(await p.files.list()), []);
  await p.files.batch();
  assert.ok(fs.existsSync(out));
});

test('w11647: the two halves of a split portal: nothing goes until the other has said what it uses, and what it uses stays', async (t) => {
  const hub = portal(t, { retention: { delete: true } }, 'the Final Factory portal');
  const cell = portal(t, {}, 'the main portal');
  const pic = randomBytes(200);
  for (const p of [hub, cell]) {
    p.put('data/uploads/moved/a.png', 90, pic);
    p.put('review/w5-x/b.png', 90);
    p.put('review/misc/c.png', 90);
  }
  hub.put('review/misc/only-here.png', 90, 77);
  cell.use.sessions = [cell.worker('moved', 90)];
  cell.use.work = [cell.request('w5', 'active', 90)];
  let l = await hub.files.list();
  assert.equal(l.due.length, 0);
  assert.match(l.unread.join(), /the Final Factory portal has not said lately/);

  const call = async (body: unknown) => {
    const bad = await cell.files.take(body);
    return bad ? { status: 400, body: JSON.stringify({ error: bad }) } : { status: 200, body: JSON.stringify((await cell.files.word()) ?? {}) };
  };
  await swapWords(hub.files, call); // the cell has no word yet
  assert.equal((await hub.files.list()).due.length, 0);
  await cell.files.list();
  await hub.files.compare();
  await cell.files.compare();
  await swapWords(hub.files, call);
  l = await hub.files.list();
  assert.deepEqual(names(l).sort(), ['a.png', 'c.png', 'only-here.png'], 'w5 is open there; the moved session is known there and long idle');
  assert.deepEqual([l.places.review.alsoInOther?.files, l.places.review.weeksWithoutCopies?.[0]], [2, 77]);
  assert.match(describeList(l, retentionSettings(hub.cfg)).join('\n'), /the same without files the other portal has too/);

  // Its word survives a restart, but is good for a deletion for 3 hours only.
  hub.files = hub.make();
  assert.equal((await hub.files.list()).due.length, 3);
  hub.clock.now += 4 * 3_600_000;
  assert.match((await hub.files.batch())!.stopped!, /has not said lately/);
  cell.clock.now = hub.clock.now;
  await cell.files.refresh();
  await hub.files.refresh();
  await swapWords(hub.files, call);
  await hub.files.batch();
  assert.ok(fs.existsSync(path.join(hub.root, 'review/w5-x/b.png')));
  assert.equal(hub.deleted().length, 3);
  assert.equal(await hub.files.take({ gz: 'AAAA' }) === undefined, false, 'garbage is refused');

  // The other cannot read one of its own sources: nothing goes here either.
  fs.writeFileSync(path.join(cell.data, 'timers.json'), '{half');
  await cell.files.refresh();
  await swapWords(hub.files, call);
  hub.put('review/misc/late.png', 90);
  l = await hub.files.list();
  assert.deepEqual([l.due.length, l.places.review.unknown.files], [0, 2]);
});

test('w11647: a file the move gave a new date counts from the date of the main portal’s copy, only where that is the same file', async (t) => {
  const run = { at: new Date(NOW - 2 * DAY).toISOString(), attachments: [] as string[] };
  let splitAt: number | undefined = NOW - 2 * DAY;
  let unreadable = false;
  const hub = portal(t, {}, 'the Final Factory portal');
  const cell = portal(t, { retention: { delete: true } }, 'the main portal', {
    splitAt: () => splitAt,
    runs: () => {
      if (unreadable) throw new Error('half a file');
      return [run];
    },
  });
  const both = (name: string, main: number, here: number, other?: Buffer) => {
    const b = randomBytes(150);
    hub.put(`review/misc/${name}`, main, b);
    cell.put(`review/misc/${name}`, here, other ?? b);
  };
  both('old.png', 50, 3);
  both('younger.png', 20, 3);
  both('after-the-move.png', 50, 1);
  both('other-content.png', 50, 3, randomBytes(150));
  both('w5-used.png', 50, 3);
  cell.put('review/misc/only-here.png', 3, 151);
  hub.put('review/elsewhere/same.png', 50, Buffer.alloc(152, 7));
  cell.put('review/misc/same.png', 3, Buffer.alloc(152, 7));
  cell.use.work = [cell.request('w5', 'active', 1, { title: 'see w5-used.png' })];

  // Attachments: the main portal's records keep their dates, the copies were made "used" by the run.
  const kinds = ['old', 'sent-on', 'gone-from-main', 'made-again', 'other-record'];
  for (const k of kinds) {
    const body = randomBytes(160);
    const at = NOW - 45 * DAY;
    hub.clock.now = cell.clock.now = at;
    const a = await hub.upload(`${k}.zip`, body);
    const b = await cell.upload(`${k}.zip`, body);
    hub.clock.now = cell.clock.now = NOW;
    const rec = cell.attachments.all().find((r) => r.id === b.id)!;
    rec.lastUsedAt = run.at;
    run.attachments.push(b.id);
    // The copy keeps the ids.
    if (k !== 'other-record') hub.attachments.all().find((r) => r.id === a.id)!.id = b.id;
    if (k === 'sent-on') cell.attachments.touch([b.id]);
    if (k === 'made-again') await cell.upload(`${k}.zip`, body);
    if (k === 'gone-from-main') hub.attachments.all().find((r) => r.id === b.id)!.sha256 = 'f'.repeat(64);
  }

  const call = async (body: unknown) => {
    const bad = await cell.files.take(body);
    return bad ? { status: 400, body: bad } : { status: 200, body: JSON.stringify((await cell.files.word()) ?? {}) };
  };
  const swapped = async () => {
    for (const p of [hub, cell]) await p.files.refresh();
    await swapWords(hub.files, call);
    for (const p of [hub, cell]) await p.files.refresh();
    await swapWords(hub.files, call);
  };
  await swapped();
  assert.deepEqual(names(await cell.files.list()), [], 'no dates before the main portal compared');
  for (const p of [hub, cell]) await p.files.compare();
  await swapped();
  const l = await cell.files.list();
  const sha = cell.attachments.all().find((r) => r.name === 'old.zip')!.sha256;
  assert.deepEqual(names(l).sort(), [sha, 'old.png'].sort());
  assert.deepEqual([l.places.review.byAge['30-60'].files, l.places.review.dated.files, l.places.review.undated.files], [1, 3, 3]);
  assert.deepEqual([l.places.attachments.dated.files, l.places.attachments.undated.files], [1, 2]);
  assert.equal(l.places.review.weeks[1], 150, 'younger.png in ten days');
  const said = describeList(l, retentionSettings(cell.cfg)).join('\n');
  assert.match(said, /the move gave new dates to 9 file\(s\).*: 4 file\(s\).* count from the date of the other portal's copy, 5 file\(s\).* from the move/);
  assert.match(said, /the other portal has a copy of 9 file\(s\).*; 1 file\(s\).* are in use here/);

  // Nothing is dated earlier when the move's own time or record is not known.
  splitAt = Infinity;
  unreadable = true;
  assert.deepEqual(names(await cell.files.list()), []);
  splitAt = undefined;
  assert.deepEqual(names(await cell.files.list()), []);
  assert.match(cell.lines.join('\n'), /what the move copied cannot be read/);
  [splitAt, unreadable] = [NOW - 2 * DAY, false];
  await cell.files.list();
  await cell.files.batch();
  assert.equal(cell.deleted().length, 2);
  assert.ok(fs.existsSync(path.join(cell.root, 'review/misc/w5-used.png')) && !fs.existsSync(path.join(cell.root, 'review/misc/old.png')));
});

test('w11647: an attachment the real copy moved: its own record in the main portal dates it, and a send while a batch runs keeps it', async (t) => {
  const runAt = NOW - 2 * DAY;
  /** Both portals after the real copy of attachment `a` (made 60 days ago), with `b` of the same content in the main portal only. */
  const moved = async (usedAt: number) => {
    const hub = portal(t, {}, 'the Final Factory portal');
    const cell = portal(t, { retention: { delete: true } }, 'the main portal', { splitAt: () => runAt, runs: () => readRuns(cell.data) });
    const body = randomBytes(170);
    hub.clock.now = NOW - 90 * DAY;
    await hub.upload('b.zip', body);
    hub.clock.now = NOW - 60 * DAY;
    const { id } = await hub.upload('a.zip', body);
    hub.clock.now = usedAt;
    hub.attachments.touch([id]);
    hub.clock.now = NOW;
    const saved = path.join(hub.data, 'attachments', 'index.json');
    while (!fs.existsSync(saved) || !fs.readFileSync(saved, 'utf8').includes(new Date(usedAt).toISOString())) await new Promise((r) => setTimeout(r, 5));
    fs.writeFileSync(path.join(cell.data, 'work.json'), JSON.stringify({ items: [{ id: 'w1', title: 'x', description: id, sessionIds: [] }] }));
    assert.equal((await copyH4Files(hub.root, cell.root, { ownerOf: () => 'ff', now: new Date(runAt) })).copied.attachments, 1);
    await cell.attachments.takeImports();
    assert.equal(cell.attachments.all().find((r) => r.id === id)!.lastUsedAt, new Date(runAt).toISOString());
    const swapped = async () => {
      for (const p of [hub, cell]) await p.files.refresh();
      for (const p of [hub, cell]) await p.files.compare();
      for (let n = 0; n < 2; n++) {
        await swapWords(hub.files, async (b) => {
          const bad = await cell.files.take(b);
          return bad ? { status: 400, body: bad } : { status: 200, body: JSON.stringify((await cell.files.word()) ?? {}) };
        });
        for (const p of [hub, cell]) await p.files.refresh();
      }
    };
    await swapped();
    return { hub, cell, id, swapped };
  };

  // Used 45 days ago: due. Sent on after the batch read the files: stays.
  const sent = await moved(NOW - 45 * DAY);
  assert.deepEqual((await sent.cell.files.list()).due.map((d) => d.usedAt), [new Date(NOW - 45 * DAY).toISOString()]);
  const files = sent.cell.files as unknown as { items(): Promise<unknown> };
  const items = files.items.bind(files);
  files.items = async () => {
    const all = await items();
    sent.cell.attachments.touch([sent.id]);
    return all;
  };
  await sent.cell.files.batch();
  assert.ok(sent.cell.attachments.get(sent.id) && !sent.cell.deleted().length);

  // Control: with no send it goes.
  const old = await moved(NOW - 45 * DAY);
  await old.cell.files.list();
  await old.cell.files.batch();
  assert.equal(old.cell.deleted().length, 1);

  // Used 7 days ago, and the main portal then drops that record: the older one of the same content says nothing about it.
  const gone = await moved(NOW - 7 * DAY);
  assert.equal((await gone.cell.files.list()).due.length, 0);
  gone.hub.attachments.forget([gone.id]);
  await gone.swapped();
  const l = await gone.cell.files.list();
  assert.deepEqual([l.due.length, l.places.attachments.undated.files], [0, 1]);

  // Copied, undone and copied again: a use in between is not known.
  const twice = await moved(NOW - 45 * DAY);
  assert.equal((await twice.cell.files.list()).due.length, 1);
  const file = path.join(twice.cell.data, 'h4-files-copied.json');
  const { runs } = JSON.parse(fs.readFileSync(file, 'utf8')) as { runs: object[] };
  const first = { ...runs[0], at: new Date(NOW - 20 * DAY).toISOString() };
  for (const earlier of [{ ...first, undone: new Date(NOW - 3 * DAY).toISOString() }, first]) {
    fs.writeFileSync(file, JSON.stringify({ runs: [earlier, ...runs] }));
    assert.equal((await twice.cell.files.list()).due.length, 0);
  }

  // Any change of a record during the batch counts, also with a clock that was behind the copy's.
  const two = await moved(NOW - 45 * DAY);
  await two.cell.files.list();
  const rec = two.cell.attachments.all().find((r) => r.id === two.id)!;
  const twoFiles = two.cell.files as unknown as { items(): Promise<unknown> };
  const read = twoFiles.items.bind(twoFiles);
  twoFiles.items = async () => {
    const all = await read();
    rec.lastUsedAt = new Date(runAt - 1).toISOString();
    return all;
  };
  await two.cell.files.batch();
  assert.equal(two.cell.deleted().length, 0);

  // A record of the copy that is half right: nothing is dated earlier, and the list is still made.
  fs.writeFileSync(path.join(old.cell.data, 'h4-files-copied.json'), JSON.stringify({ runs: [{ at: new Date(runAt).toISOString() }] }));
  assert.equal((await old.cell.files.list()).due.length, 0);
  assert.match(old.cell.lines.join('\n'), /what the move copied cannot be read/);
});

test('w11647: over the real call to the cell, a word that names thousands of files arrives whole', async (t) => {
  const hub = portal(t, {}, 'the Final Factory portal');
  const cell = portal(t, {}, 'the main portal');
  hub.put('review/misc/old.png', 90);
  await hub.files.list();
  // Checksums do not compress: 4,000 files are about 200 KB, and every other answer of a cell is held to 64 KB.
  const contents = Array.from({ length: 4000 }, (_, i) => `${i}:${randomBytes(32).toString('hex')}`);
  await cell.files.list();
  const word = JSON.parse(gunzipSync(Buffer.from((await cell.files.word())!.gz, 'base64')).toString('utf8')) as object;
  const gz = gzipSync(JSON.stringify({ ...word, contents })).toString('base64');
  assert.ok(gz.length > 128 * 1024);

  const server = http.createServer((req, res) => {
    req.resume().on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ gz }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as { port: number };
  fs.writeFileSync(path.join(hub.data, 'projects.json'), JSON.stringify({ projects: [{ id: HUB_PROJECT, name: 'Final Factory', cell: { port } }] }));
  const projects = new Projects(hub.data, () => 'Final Factory', { finalFactoryCell: true });
  const proxy = new CellProxy({
    auth: new Auth(hub.data, { trustProxy: false, portalOnly: true, onTailnet: () => true }),
    projects, secretsDir: path.join(hub.root, 'secrets'), send: () => {}, machineLinkMode: () => 'off', publicUrl: () => 'http://127.0.0.1',
  });
  const over = (o?: object) => (body: unknown) => proxy.call(projects.cellOf(HUB_PROJECT)!, 'POST', '/internal/large-files', body, true, o);
  await assert.rejects(swapWords(hub.files, over()), /no answer: an answer over 65536 bytes/, 'the reason is in the log');
  await swapWords(hub.files, over(LARGE_FILES_CALL));
  assert.doesNotMatch((await hub.files.list()).unread.join(), /has not said lately/);
});

test('w11647: with deleting on in both portals, what a stopped worker that did not finish or an open, blocked or stalled request points at stays in both, and goes once that ends', async (t) => {
  const main = portal(t, { retention: { delete: true } }, 'the Final Factory portal');
  const ff = portal(t, { retention: { delete: true } }, 'the main portal');
  const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
  const sides = [
    { p: main, n: 'm', w: 1 },
    { p: ff, n: 'f', w: 2 },
  ];
  const kept: string[] = [];
  const free: string[] = [];
  const attached: string[] = [];
  for (const { p, n } of sides) {
    p.clock.now = NOW - 200 * DAY;
    const a = await p.upload(`${n}-save.zip`, randomBytes(40));
    p.clock.now = NOW;
    fs.utimesSync(p.attachments.blobPath(a.sha256), new Date(ago(200)), new Date(ago(200)));
    kept.push(p.attachments.blobPath(a.sha256));
    attached.push(a.id);
  }
  const say = (p: (typeof sides)[0]['p'], id: string, folder: string) => {
    fs.mkdirSync(path.join(p.data, 'transcripts'), { recursive: true });
    fs.writeFileSync(path.join(p.data, 'transcripts', `${id}.jsonl`), `${JSON.stringify({ text: `/api/image?path=%2Fx%2Freview%2F${folder}%2Ff.png and the picture ${folder}-alone.png` })}\n`);
  };
  const open = ['active', 'blocked', 'stalled'];
  // Stopped, and not finished: a turn cut off (its mark is gone since the link dropped), or on no request and never said it is done.
  const unfinished = ['cut', 'none', 'failed'];
  // Finished: every request of it is closed, it said DONE, or a person stopped it.
  const over = ['over', 'done', 'told'];
  for (const { p, n, w } of sides) {
    p.use.work = open.map((s, i) => p.request(`w${w}${i}`, s, 200, { sessionIds: [`${n}-${s}`], text: `see review/${n}-${s}-named/f.png` }));
    p.use.work.push(p.request(`w${w}8`, 'merged', 200, { sessionIds: [`${n}-over`, `${n}-cut`] }));
    if (n === 'm') p.use.work.push(p.request('w17', 'blocked', 200, { sessionIds: ['both'], text: `needs ${attached.join(' and ')}` }));
    p.use.reports = [
      { id: `r${w}1`, workId: `w${w}0`, updatedAt: ago(200) },
      { id: `r${w}2`, workId: `w${w}8`, updatedAt: ago(200) },
    ];
    p.use.sessions = [
      p.worker(`${n}-active`, 200, { status: 'stopped' }),
      p.worker(`${n}-blocked`, 200, { status: 'error' }),
      p.worker(`${n}-stalled`, 200, { status: 'stopped', stoppedOnPurpose: true }),
      p.worker(`${n}-cut`, 200, { status: 'stopped', cutOffSince: ago(200), lastResultAt: ago(201) }),
      p.worker(`${n}-none`, 200, { status: 'stopped' }),
      p.worker(`${n}-failed`, 200, { status: 'error' }),
      p.worker(`${n}-over`, 200, { status: 'stopped' }),
      p.worker(`${n}-done`, 200, { status: 'stopped', saidDone: true }),
      p.worker(`${n}-told`, 200, { status: 'stopped', stoppedOnPurpose: true }),
      p.worker('both', 200, { status: 'stopped', stoppedOnPurpose: true }), // both portals know it; its open request is in main only
    ];
    for (const s of [...open, ...unfinished, ...over]) say(p, `${n}-${s}`, `${n}-${s}-shown`);
    say(p, 'both', `both-${n}-shown`);
  }
  // Every file is in both portals: what one side's worker or request points at must stay on the other side too.
  for (const { p } of sides) {
    kept.push(p.put('data/uploads/both/a.png', 200));
    for (const { n, w } of sides) {
      for (const s of [...open, ...unfinished, ...over]) {
        const to = over.includes(s) ? free : kept;
        to.push(p.put(`data/uploads/${n}-${s}/a.png`, 200), p.put(`review/${n}-${s}-shown/f.png`, 200), p.put(`review/loose-${n}-${s}/${n}-${s}-shown-alone.png`, 200));
      }
      kept.push(p.put(`review/both-${n}-shown/f.png`, 200), p.put(`review/loose-both-${n}/both-${n}-shown-alone.png`, 200));
      for (const s of open) kept.push(p.put(`review/${n}-${s}-named/f.png`, 200));
      for (let i = 0; i < 3; i++) kept.push(p.put(`review/w${w}${i}-x/a.png`, 200));
      kept.push(p.put(`data/reports/r${w}1/media/pic.png`, 200));
      // A finished report only the other portal has: this one counts its copy from the day it first missed the report.
      (p === sides[w - 1].p ? free : kept).push(p.put(`data/reports/r${w}2/media/pic.png`, 200));
    }
  }
  const call = async (body: unknown) => {
    const bad = await ff.files.take(body);
    return bad ? { status: 400, body: JSON.stringify({ error: bad }) } : { status: 200, body: JSON.stringify((await ff.files.word()) ?? {}) };
  };
  const hours = async (n: number) => {
    for (let i = 0; i < n; i++) {
      for (const { p } of sides) await p.files.refresh();
      await swapWords(main.files, call);
      for (const { p } of sides) {
        await p.files.list();
        await p.files.batch();
      }
    }
  };
  await hours(1);
  assert.deepEqual([...main.deleted(), ...ff.deleted()], [], 'neither has read its own transcripts of the other’s workers yet');
  await hours(3);
  assert.deepEqual(kept.filter((f) => !fs.existsSync(f)), []);
  assert.deepEqual(free.filter((f) => fs.existsSync(f)), [], 'deleting was on: what only finished workers showed is gone');

  // All of it ends now. 29 days on everything is still there; 31 days on it goes, in both: neither holds a worker for the other for good.
  for (const { p } of sides) {
    for (const w of p.use.work as { status: string; updatedAt: string }[]) Object.assign(w, { status: 'merged', updatedAt: ago(0) });
    for (const s of p.use.sessions) Object.assign(s, { saidDone: true, cutOffSince: undefined });
    p.clock.now = NOW + 29 * DAY;
  }
  await hours(3);
  assert.deepEqual(kept.filter((f) => !fs.existsSync(f)), []);
  for (const { p } of sides) p.clock.now = NOW + 61 * DAY;
  await hours(3);
  assert.deepEqual(kept.filter((f) => fs.existsSync(f)), []);
});

test('w11647: a packed game player and an attachment in use right now are not this rule’s', async (t) => {
  const p = portal(t, { retention: { delete: true } });
  p.clock.now = NOW - 90 * DAY;
  const player = await p.upload(`player-${'b'.repeat(40)}-win.tar.gz`, randomBytes(60));
  p.clock.now = NOW;
  const at = new Date(NOW - 90 * DAY);
  fs.utimesSync(p.attachments.blobPath(player.sha256), at, at);
  const l = await p.files.list();
  assert.deepEqual([l.due.length, l.places.attachments.inUse.files], [0, 1]);
});

test('w11647: the project portal answers POST /internal/large-files, and nothing else on that path', async () => {
  const sent: { status: number; body: unknown }[] = [];
  let read: number | undefined;
  const deps: CellInternalDeps = {
    project: 'final-factory',
    writePeople: () => ({ removed: [], changed: false }),
    closeUser: () => undefined,
    applySettings: () => undefined,
    readJson: async (_req: unknown, max?: number) => ((read = max), { words: ['a'] }),
    send: (_res, status, body) => void sent.push({ status, body }),
    largeFiles: { maxBytes: 7, answer: async (body) => ({ status: 200, body: { got: body } }) },
  };
  const call = (d: CellInternalDeps, method: string) => cellInternal(d, { method } as never, {} as never, '/internal/large-files');
  await call(deps, 'POST');
  await call(deps, 'GET');
  await call({ ...deps, largeFiles: undefined }, 'POST');
  assert.equal(read, 7);
  assert.deepEqual(sent.map((s) => s.status), [200, 404, 404]);
  assert.deepEqual(sent[0].body, { got: { words: ['a'] } });
});

const ON: Cfg = { retention: { delete: true } };

test('w11647: an open request keeps the review folders its workers published to, and a picture any text names alone', async (t) => {
  const p = portal(t, ON);
  p.put('review/look-a/1.png', 60);
  p.put('review/look-b/before.png', 60);
  p.put('review/look-c/other.png', 60);
  p.use.work = [p.request('w5', 'active', 60, { reviewTopics: ['Look-A'], note: 'compare with before.png' })];
  assert.deepEqual(names(await p.files.list()), ['other.png']);
});

test('w11647: a use that starts during a batch keeps its file', async (t) => {
  const p = portal(t, ON);
  const [first, second] = [p.put('review/x/1.png', 61), p.put('review/x/2.png', 60)];
  await p.files.list();
  let reads = 0;
  const work = p.request('w5', 'active', 0, { note: 'x/2.png' });
  // The request is filed once the first file has gone.
  Object.defineProperty(p.use, 'work', { get: () => (reads++, fs.existsSync(first) ? [] : [work]) });
  const b = await p.files.batch();
  assert.deepEqual([fs.existsSync(first), fs.existsSync(second), b!.files, b!.skipped], [false, true, 1, 1]);
  assert.ok(reads >= 3, 'before each file');
});

test('w11647: what a worker showed counts to its end, also when it ended before the first list or while the portal was down', async (t) => {
  const p = portal(t, ON);
  const say = (id: string, text: string) => p.put(`data/transcripts/${id}.jsonl`, 0, Buffer.from(JSON.stringify({ text })));
  p.put('review/x/late.png', 60);
  p.put('review/x/early.png', 60);
  p.put('review/x/down.png', 60);
  say('s1', 'x/late.png');
  say('s2', 'x/early.png');
  p.use.sessions = [p.worker('s1', 10), p.worker('s2', 45)];
  assert.deepEqual(names(await p.files.list()).sort(), ['down.png', 'early.png']);
  say('s3', 'x/down.png');
  p.use.sessions.push(p.worker('s3', 2));
  assert.deepEqual(names(await p.make().list()), ['early.png'], 'a worker that came and went between two starts');
  p.clock.now += 25 * DAY;
  assert.deepEqual(names(await p.make().list()).sort(), ['early.png', 'late.png'], '30 days after its end');
});

test('w11647: a finished worker whose transcript cannot be read keeps everything', async (t) => {
  const p = portal(t, ON);
  const f = p.put('review/x/1.png', 60);
  p.use.sessions = [p.worker('s1', 3)];
  fs.mkdirSync(path.join(p.data, 'transcripts', 's1.jsonl'), { recursive: true });
  const l = await p.files.list();
  assert.ok(l.unread.some((u) => /transcript of s1/.test(u)));
  await p.files.batch();
  assert.ok(fs.existsSync(f));
});

test('w11647: the hour’s cap holds across a restart', async (t) => {
  const p = portal(t, { retention: { delete: true, batchFiles: 2 } });
  for (let i = 0; i < 6; i++) p.put(`review/x/${i}.png`, 60 + i);
  await p.files.list();
  assert.equal((await p.files.batch())!.files, 2);
  assert.equal((await p.make().batch())!.files, 0, 'the same hour');
  p.clock.now += 3_600_000;
  assert.equal((await p.make().batch())!.files, 2);
});

test('w11647: a removal the log cannot take is in the portal’s log, and is the last one', async (t) => {
  const p = portal(t, ON);
  const [a, b] = [p.put('review/x/1.png', 61), p.put('review/x/2.png', 60)];
  await p.files.list();
  const append = fs.promises.appendFile;
  t.after(() => void (fs.promises.appendFile = append));
  fs.promises.appendFile = () => Promise.reject(new Error('ENOSPC'));
  const r = await p.files.batch();
  assert.deepEqual([fs.existsSync(a), fs.existsSync(b), r!.files, r!.failed], [false, true, 1, 0]);
  assert.ok(p.lines.some((l) => /removed \{.*1\.png.*ENOSPC/.test(l)));
});

test('w11647: the other portal lost its memory of uses: every file counts from then', async (t) => {
  const [hub, cell] = [portal(t, ON, 'the cell'), portal(t, ON, 'the hub')];
  hub.put('review/x/1.png', 60);
  fs.mkdirSync(path.join(cell.data, 'large-files'), { recursive: true });
  fs.writeFileSync(path.join(cell.data, 'large-files', 'in-use.json'), 'damaged');
  await cell.files.refresh();
  assert.equal(await hub.files.take(await cell.files.word()), undefined);
  assert.deepEqual(names(await hub.files.list()), []);
});

test('w11647: a stopped worker is judged by every request it was on: one it was moved off, one the ledger has forgotten', async (t) => {
  const p = portal(t, { retention: { delete: true } });
  const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
  p.use.work = [
    ...['active', 'blocked', 'stalled'].map((s, i) => p.request(`w5${i}`, s, 200, { movedOff: { [`moved-${s}`]: ago(200) } })),
    p.request('w53', 'merged', 200, { movedOff: { 'moved-merged': ago(200) } }),
    p.request('w54', 'merged', 200),
  ];
  const stop = { status: 'stopped' };
  p.use.sessions = [
    ...['active', 'blocked', 'stalled'].map((s) => p.worker(`moved-${s}`, 200, { ...stop, stoppedOnPurpose: true })),
    p.worker('moved-merged', 200, stop),
    p.worker('closed', 200, { ...stop, requestsClosedAt: ago(40) }),
    p.worker('closed-lately', 200, { ...stop, requestsClosedAt: ago(10) }),
    p.worker('forgotten', 200, { ...stop, title: 'w12: an old thing' }), // the ledger is past w12 and forgets closed ones only
    p.worker('newer', 200, { ...stop, title: 'w99: not here yet' }),
    p.worker('unknown', 200, { ...stop, title: 'help with w12' }),
  ];
  const at = Object.fromEntries((p.use.sessions as { id: string }[]).map(({ id }) => [id, p.put(`data/uploads/${id}/a.png`, 200)]));
  await p.files.list();
  await p.files.batch();
  assert.deepEqual(Object.keys(at).filter((id) => !fs.existsSync(at[id])).sort(), ['closed', 'forgotten', 'moved-merged']);
});

test('w11647: a worker both portals know runs again: nothing goes until the other has read its own transcript of it', async (t) => {
  const main = portal(t, { retention: { delete: true } }, 'the Final Factory portal');
  const ff = portal(t, { retention: { delete: true } }, 'the main portal');
  const idle = main.worker('both', 200, { status: 'stopped', saidDone: { at: '', on: [] } });
  main.use.sessions = [idle];
  ff.use.sessions = [{ ...idle }];
  fs.mkdirSync(path.join(ff.data, 'transcripts'));
  fs.writeFileSync(path.join(ff.data, 'transcripts', 'both.jsonl'), `${JSON.stringify({ text: '/api/image?path=%2Fx%2Freview%2Fin-ff%2Ff.png' })}\n`);
  const call = async (body: unknown) => {
    const bad = await ff.files.take(body);
    return bad ? { status: 400, body: JSON.stringify({ error: bad }) } : { status: 200, body: JSON.stringify((await ff.files.word()) ?? {}) };
  };
  const hour = async () => {
    for (const p of [main, ff]) p.clock.now += 3_600_000;
    for (const p of [ff, main]) await p.files.refresh();
    await swapWords(main.files, call);
  };
  await hour();
  await hour();
  await hour();
  const named = main.put('review/in-ff/f.png', 200);
  const other = main.put('review/topic/g.png', 200);
  main.use.sessions = [{ ...idle, status: 'running', saidDone: undefined }];
  await hour();
  main.files = main.make(); // a restart forgets nothing of this
  assert.match((await main.files.list()).unread.join(), /has not yet read its own transcripts/);
  await main.files.batch();
  assert.ok(fs.existsSync(named) && fs.existsSync(other));
  await hour();
  await hour();
  await main.files.list();
  await main.files.batch();
  assert.deepEqual([fs.existsSync(named), fs.existsSync(other)], [true, false]);
});

/** Both halves after the split, 20 days ago, with every setting that could delete switched on. */
function halves(t: { after(fn: () => void): void }) {
  const split = NOW - 20 * DAY;
  const on = () => ({ retention: { delete: true } });
  const hub = portal(t, on(), 'the Final Factory portal', undefined, split);
  const cell = portal(t, on(), 'the main portal', { splitAt: () => split, runs: () => [] });
  const call = async (body: unknown) => {
    const bad = await cell.files.take(body);
    return bad ? { status: 400, body: JSON.stringify({ error: bad }) } : { status: 200, body: JSON.stringify((await cell.files.word()) ?? {}) };
  };
  const talk = async () => {
    await cell.files.refresh();
    await hub.files.refresh();
    await swapWords(hub.files, call);
    await cell.files.refresh();
    await swapWords(hub.files, call);
  };
  const read = async () => {
    await talk();
    await cell.files.compare();
    await hub.files.compare();
    await talk();
  };
  const both = (rel: string, age: number, body = randomBytes(100)) => {
    hub.put(rel, age, body);
    return cell.put(rel, Math.min(age, 20), body);
  };
  const went = (l: { copies?: { files: { file: string }[] } }) => l.copies?.files.map((f) => path.basename(f.file)).sort();
  return { hub, cell, talk, read, both, went };
}

test('w11647: copies: main lists a file only Final Factory uses and keeps, by content and place; no batch deletes it, and Final Factory lists none', async (t) => {
  const { hub, cell, talk, read, both, went } = halves(t);
  cell.use.sessions = [cell.worker('ff', 0, { status: 'running' }), cell.worker('shared', 0, { status: 'running' })];
  // The split left main an old record of it, cut off in a turn.
  hub.use.sessions = [hub.worker('shared', 21, { status: 'stopped', turnOpenSince: new Date(NOW - 21 * DAY).toISOString() }), hub.worker('mine', 90, { status: 'running' })];
  for (const n of ['go', 'differs', 'gone-there']) both(`data/uploads/ff/${n}.png`, 25);
  both('data/uploads/shared/shared.png', 25);
  both('data/uploads/mine/mine.png', 60);
  hub.put('data/uploads/ff/only-here.png', 25);
  // The same name, size and date with other bytes; and the same bytes in another place.
  cell.put('data/uploads/ff/differs.png', 20, randomBytes(100));
  const moved = randomBytes(100);
  hub.put('data/uploads/ff/elsewhere.png', 25, moved);
  cell.put('data/uploads/ff/other-name.png', 20, moved);

  let l = await hub.files.list();
  assert.equal(l.copies, undefined, 'not before both have read their files');
  await read();
  assert.equal(hub.files.owesCopies, true);
  fs.rmSync(path.join(cell.data, 'uploads/ff/gone-there.png'));
  await talk();
  l = await hub.files.list();
  assert.equal(hub.files.owesCopies, false);
  assert.deepEqual(went(l), ['go.png', 'shared.png']);
  assert.deepEqual(l.copies!.go, { files: 2, bytes: 200 });
  assert.deepEqual(l.copies!.inUseThere, { files: 2, bytes: 200 });
  assert.deepEqual(l.copies!.stays, { 'in use here': { files: 1, bytes: 100 } });
  assert.deepEqual(l.copies!.noCopy, { files: 4, bytes: 400 });
  assert.match(describeList(l, retentionSettings(hub.cfg)).join('\n'), /copies the other portal keeps too \(list only, nothing deletes these\): 2 file\(s\)/);

  // Deleting is on in both: nothing of this goes, and the other portal never lists what main has.
  const before = [every(hub.root), every(cell.root)];
  await hub.files.batch();
  const c = await cell.files.list();
  await cell.files.batch();
  assert.deepEqual([every(hub.root), every(cell.root)], before);
  assert.equal(c.copies, undefined);
  assert.equal(cell.files.owesCopies, false);
});

test('w11647: copies: what main itself uses, used lately, owns, got since the split or cannot place stays', async (t) => {
  const { hub, cell, read, both, went } = halves(t);
  cell.use.sessions = [cell.worker('ff', 0, { status: 'running' })];
  cell.use.work = [cell.request('w5', 'active', 0, { text: 'review/w5-x/a.png review/w5-x/b.png review/w5-x/c.png review/w5-x/d.png' })];
  hub.use.work = [hub.request('w7', 'active', 0, { text: 'look at review/w5-x/a.png' }), hub.request('w8', 'done', 10, { text: 'x uploads/ff/lately.png' }), hub.request('w9', 'done', 25)];
  both('review/w5-x/a.png', 25);
  both('review/w6-gone/whose.png', 25);
  both('review/w9-y/own.png', 25);
  both('data/uploads/ff/lately.png', 25);
  both('data/uploads/ff/free.png', 25);
  both('data/uploads/ff/since.png', 5);
  await read();
  const l = await hub.files.list();
  assert.deepEqual(went(l), ['free.png']);
  assert.deepEqual(l.copies!.stays, {
    'in use here': { files: 1, bytes: 100 },
    'used here in the last days': { files: 3, bytes: 300 },
    'whose it is not known': { files: 1, bytes: 100 },
  });
});

test('w11647: copies: a use of main’s own that ended counts from its end, also after a restart; Final Factory’s does not', async (t) => {
  const { hub, cell, talk, read, both, went } = halves(t);
  cell.use.sessions = [cell.worker('ff', 0, { status: 'running' })];
  both('data/uploads/ff/card.png', 25);
  both('data/uploads/ff/shown.png', 25);
  fs.mkdirSync(path.join(hub.data, 'transcripts'));
  fs.writeFileSync(path.join(hub.data, 'transcripts', 'mine.jsonl'), '{"text":"uploads/ff/shown.png"}\n');
  hub.use.sessions = [hub.worker('mine', 3, { status: 'stopped', saidDone: new Date(NOW).toISOString() })];
  hub.use.standing = [{ brief: 'uploads/ff/card.png' }];
  await read();
  assert.deepEqual(went(await hub.files.list()), []);
  hub.use.standing = [];
  for (const p of [hub, cell]) p.clock.now += 10 * DAY;
  hub.files = hub.make();
  await hub.files.compare();
  await talk();
  assert.deepEqual(went(await hub.files.list()), []);
  for (const p of [hub, cell]) p.clock.now += 18 * DAY;
  await talk();
  assert.deepEqual(went(await hub.files.list()), ['shown.png'], 'its worker ended 31 days ago, the card 28');
});

for (const [name, was] of [
  ['main’s own pass before the other’s first word', undefined],
  ['the version before this one', {}],
  ['an older version that ran for a while in between', { here: {}, hereAt: NOW - 2 * DAY }],
] as const)
  test(`w11647: copies: a use of main’s own that ended is known from ${name}`, async (t) => {
    const { hub, cell, read, both, went } = halves(t);
    cell.use.sessions = [cell.worker('ff', 0, { status: 'running' })];
    both('data/uploads/ff/card.png', 45);
    both('data/uploads/ff/free.png', 45);
    if (was) {
      fs.mkdirSync(path.join(hub.data, 'large-files'), { recursive: true });
      fs.writeFileSync(path.join(hub.data, 'large-files/in-use.json'), JSON.stringify({ seen: { 'x:card': NOW - DAY, 'f:ff/card.png': NOW - DAY }, gone: {}, read: {}, ...was }));
    } else {
      hub.use.standing = [{ brief: 'uploads/ff/card.png' }];
      await hub.files.list();
      hub.use.standing = [];
      for (const p of [hub, cell]) p.clock.now += DAY;
    }
    await read();
    assert.deepEqual(went(await hub.files.list()), ['free.png']);
  });

for (const [name, days, over] of [
  ['idle, worked in main 2 days ago', 2, { status: 'idle' }],
  ['cut off in a turn in main yesterday', 1, { status: 'stopped', turnOpenSince: new Date(NOW - DAY).toISOString() }],
  ['whose request in main closed 10 days ago', 10, { status: 'stopped', requestsClosedAt: new Date(NOW - 10 * DAY).toISOString() }],
] as const)
  test(`w11647: copies: what a worker both portals know used in main since the split stays: ${name}`, async (t) => {
    const { hub, cell, read, both, went } = halves(t);
    cell.use.sessions = [cell.worker('shared', 25, { status: 'stopped', saidDone: 'x' }), cell.worker('ff', 0, { status: 'running' })];
    hub.use.sessions = [hub.worker('shared', days, over)];
    both('data/uploads/shared/pic.png', 45);
    both('data/uploads/ff/named.png', 45);
    both('data/uploads/ff/free.png', 45);
    fs.mkdirSync(path.join(hub.data, 'transcripts'));
    fs.writeFileSync(path.join(hub.data, 'transcripts/shared.jsonl'), '{"text":"uploads/ff/named.png"}\n');
    await read();
    assert.deepEqual(went(await hub.files.list()), ['free.png']);
  });

test('w11647: copies: an old file of nobody known, and a voice recording under another name, stay', async (t) => {
  const { hub, cell, read, both, went } = halves(t);
  both('data/uploads/lost/x.png', 45);
  both('review/w6-gone/whose.png', 45);
  const body = randomBytes(100);
  hub.put('data/voice-debug/x.wav', 25, body);
  cell.put('data/voice-debug/other.wav', 20, body);
  cell.use.standing = [{ brief: 'play voice-debug/x.wav' }];
  await read();
  const l = await hub.files.list();
  assert.deepEqual(went(l), []);
  assert.equal(l.copies!.stays['whose it is not known']?.files, 2);
});

test('w11647: copies: what Final Factory keeps has a date of its own, and a source it cannot read asks for no list every hour', async (t) => {
  const { hub, cell, talk, read, both } = halves(t);
  cell.use.sessions = [cell.worker('ff', 0, { status: 'running' })];
  both('data/uploads/ff/a.png', 45);
  await read();
  const w = JSON.parse(gunzipSync(Buffer.from((await cell.files.word())!.gz, 'base64')).toString());
  for (const keepsAt of [NOW - 27 * 3_600_000, undefined, 'x']) {
    await hub.files.take({ gz: gzipSync(JSON.stringify({ ...w, keepsAt })).toString('base64') });
    assert.equal((await hub.files.list()).copies, undefined, String(keepsAt));
  }
  fs.writeFileSync(path.join(cell.data, 'timers.json'), '{');
  await talk();
  assert.equal((await hub.files.list()).copies, undefined);
  assert.equal(hub.files.owesCopies, false);
});

test('w11647: copies: a copy that Final Factory may delete, or that nothing vouches for lately, is no copy', async (t) => {
  const { hub, cell, talk, read, both, went } = halves(t);
  cell.use.sessions = [cell.worker('ff', 0, { status: 'running' })];
  both('data/uploads/ff/a.png', 25);
  await read();
  assert.deepEqual(went(await hub.files.list()), ['a.png']);
  // A day without its word.
  hub.clock.now += 27 * 3_600_000;
  assert.equal((await hub.files.list()).copies, undefined);
  // It ended its use: both count the same days and neither waits for the other.
  cell.clock.now = hub.clock.now;
  cell.use.sessions = [cell.worker('ff', 0, { status: 'stopped', saidDone: 'x' })];
  await talk();
  assert.deepEqual(went(await hub.files.list()), ['a.png'], 'it keeps it 30 days more');
  for (const p of [hub, cell]) p.clock.now += 40 * DAY;
  await talk();
  const l = await hub.files.list();
  assert.deepEqual([went(l), names(l)], [[], ['a.png']], 'then it goes by its days, not as a copy');
  // Something it cannot read: its word keeps everything.
  fs.writeFileSync(path.join(cell.data, 'timers.json'), '{');
  await talk();
  assert.equal((await hub.files.list()).copies, undefined);
});

test('w11647: copies: an attachment needs every record there, and bytes that are what its name says', async (t) => {
  const { hub, cell, read } = halves(t);
  for (const p of [hub, cell]) p.clock.now = NOW - 25 * DAY;
  const put = async (name: string) => {
    const a = await hub.upload(name, randomBytes(80));
    return a;
  };
  const [one, twice, bad] = [await put('one.zip'), await put('twice.zip'), await put('bad.zip')];
  const again = await hub.upload('again.zip', fs.readFileSync(hub.attachments.blobPath(twice.sha256)));
  assert.equal(again.sha256, twice.sha256);
  // The move copies records and files as they are.
  fs.cpSync(path.join(hub.data, 'attachments'), path.join(cell.data, 'attachments'), { recursive: true });
  const index = path.join(cell.data, 'attachments', 'index.json');
  const all = JSON.parse(fs.readFileSync(index, 'utf8'));
  assert.ok(JSON.stringify(all).includes(again.id));
  const without = Array.isArray(all) ? all.filter((r: { id: string }) => r.id !== again.id) : { ...all, records: (all.records ?? []).filter((r: { id: string }) => r.id !== again.id) };
  fs.writeFileSync(index, JSON.stringify(without));
  const cellStore = new AttachmentStore(cell.data, () => ({}), () => cell.clock.now);
  Object.assign((cell.files as unknown as { d: { attachments: AttachmentStore } }).d, { attachments: cellStore });
  assert.deepEqual(cellStore.all().map((r) => r.id).sort(), [one.id, twice.id, bad.id].sort());
  fs.writeFileSync(cellStore.blobPath(bad.sha256), randomBytes(80));
  for (const p of [hub, cell]) {
    p.clock.now = NOW;
    for (const r of p === hub ? hub.attachments.all() : cellStore.all()) fs.utimesSync((p === hub ? hub.attachments : cellStore).blobPath(r.sha256), new Date(NOW - 25 * DAY), new Date(NOW - 25 * DAY));
  }
  cell.use.work = [cell.request('w5', 'active', 0, { text: [one.id, twice.id, bad.id].join(' ') })];
  await read();
  const l = await hub.files.list();
  assert.deepEqual(l.copies!.files.map((f) => f.sha256), [one.sha256]);
  assert.equal(l.copies!.noCopy.files, 2);
});

/** A transcript of a worker both portals know, and main's own record of it from before the split. */
const oldTranscript = (p: ReturnType<typeof portal>, text: string) => {
  fs.mkdirSync(path.join(p.data, 'transcripts'), { recursive: true });
  fs.writeFileSync(path.join(p.data, 'transcripts', 'shared.jsonl'), `${JSON.stringify({ text })}\n`);
};

for (const [name, over] of [['first start', {}], ['after an older version ran', { here: {}, hereAt: NOW - 2 * DAY }]] as const) {
  test(`w11647: copies: what main showed until yesterday stays though a worker of Final Factory’s names it too: ${name}`, async (t) => {
    const { hub, cell, talk, read, both, went } = halves(t);
    cell.use.sessions = [cell.worker('shared', 0, { status: 'running' })];
    hub.use.sessions = [hub.worker('shared', 25, { status: 'stopped', saidDone: 'x' })];
    oldTranscript(hub, 'uploads/shared/card.png');
    for (const n of ['card', 'free']) both(`data/uploads/shared/${n}.png`, 45);
    await talk();
    fs.writeFileSync(path.join(hub.data, 'large-files', 'in-use.json'), JSON.stringify({ seen: { 'f:shared/card.png': NOW - DAY }, gone: {}, read: {}, ...over }));
    hub.files = hub.make();
    await read();
    assert.deepEqual(went(await hub.files.list()), ['free.png']);
  });
}

for (const [name, open] of [['its turn left open before the split', true], ['read as Final Factory’s alone before', false]] as const) {
  test(`w11647: copies: what a shared worker of a closed request of main’s names stays: ${name}`, async (t) => {
    const { hub, cell, talk, read, both, went } = halves(t);
    cell.use.sessions = [cell.worker('shared', 25, { status: 'stopped', saidDone: 'x' }), cell.worker('ff', 0, { status: 'running' })];
    hub.use.sessions = [hub.worker('shared', 25, open ? { status: 'stopped', turnOpenSince: new Date(NOW - 25 * DAY).toISOString() } : { status: 'stopped', saidDone: 'x' })];
    oldTranscript(hub, 'uploads/ff/named.png');
    for (const n of ['named', 'free']) both(`data/uploads/ff/${n}.png`, 45);
    if (!open) {
      await read();
      assert.deepEqual(went(await hub.files.list()), ['free.png', 'named.png']);
      for (const p of [hub, cell]) p.clock.now += 3_600_000;
    }
    hub.use.work = [hub.request('w5', 'done', open ? 3 : 0, { sessionIds: ['shared'] })];
    await (open ? read : talk)();
    assert.deepEqual(went(await hub.files.list()), ['free.png']);
  });
}

test('w11647: copies: a shared worker without a date is main’s too, and a source main cannot read asks for no list every hour', async (t) => {
  const { hub, cell, read, both, went } = halves(t);
  cell.use.sessions = [cell.worker('shared', 25, { status: 'stopped', saidDone: 'x' }), cell.worker('ff', 0, { status: 'running' })];
  hub.use.sessions = [{ ...hub.worker('shared', 25, { status: 'stopped', saidDone: 'x' }), lastActivityAt: undefined as unknown as string }];
  both('data/uploads/shared/pic.png', 45);
  await read();
  assert.deepEqual(went(await hub.files.list()), []);
  hub.files = hub.make();
  fs.writeFileSync(path.join(hub.data, 'timers.json'), '{');
  await read();
  assert.equal((await hub.files.list()).copies, undefined);
  assert.equal(hub.files.owesCopies, false);
});

/** Both halves with the switch on in main, and main's question to the other as the portal asks it. */
function dropping(t: { after(fn: () => void): void }) {
  const h = halves(t);
  h.hub.cfg.retention = { deleteCopies: true };
  h.cell.cfg.retention = { deleteCopies: true };
  const asked: CopyQuestion[] = [];
  const hook: { before?: () => void; after?: () => void } = {};
  const ask = (q: CopyQuestion) => {
    asked.push(q);
    return askCopy(q, async (body) => {
      hook.before?.();
      const copy = await h.cell.files.confirmCopy((JSON.parse(JSON.stringify(body)) as { copy: unknown }).copy);
      hook.after?.();
      return { status: 200, body: JSON.stringify({ copy }) };
    });
  };
  const drop = (leads = true) => h.hub.files.batchCopies(ask, () => leads);
  h.cell.use.sessions = [h.cell.worker('ff', 0, { status: 'running' })];
  const at = (n: string) => path.join(h.hub.data, 'uploads/ff', n);
  return { ...h, asked, hook, ask, drop, at };
}

test('w11647: copies: main removes only what the list names, with its own switch and settings, and every old link opens Final Factory’s copy', async (t) => {
  const { hub, cell, read, both, drop, ask } = dropping(t);
  cell.use.work = [cell.request('w5', 'active', 0, { text: 'review/w5-x/a.png review/w5-y/b.mp4' })];
  hub.use.work = [hub.request('w7', 'active', 0, { text: 'look at review/w5-x/a.png' })];
  const upload = both('data/uploads/ff/go.png', 25);
  both('review/w5-x/a.png', 25);
  const video = both('review/w5-y/b.mp4', 25);
  hub.put('review/w5-y/.preview/b.mp4.mp4', 25, 10);
  both('review/w6-gone/whose.png', 25);
  both('data/reports/r5/media/r.png', 25);
  cell.use.reports = [{ id: 'r5', workId: 'w5', updatedAt: new Date(NOW).toISOString() }];
  const body = randomBytes(300);
  hub.clock.now = NOW - 25 * DAY;
  const a = await hub.upload('save.zip', body);
  hub.clock.now = NOW;
  fs.utimesSync(hub.attachments.blobPath(a.sha256), new Date(NOW - 25 * DAY), new Date(NOW - 25 * DAY));
  const bring = (p: typeof hub, name: string, records: unknown, blob: string) => {
    const dir = path.join(p.data, 'attachments/import', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(blob, path.join(dir, a.sha256));
    fs.writeFileSync(path.join(dir, 'records.json'), JSON.stringify({ records }));
    return p.attachments.takeImports();
  };
  await bring(cell, 'split', hub.attachments.all(), hub.attachments.blobPath(a.sha256));
  cell.use.kept = [a.id];

  await read();
  const l = await hub.files.list();
  assert.deepEqual(l.copies!.files.map((f) => path.basename(f.file)).sort(), ['b.mp4', 'go.png', a.sha256].sort());
  assert.deepEqual(l.copies!.stays['no old link leads to the copy'], { files: 1, bytes: 100 });
  assert.match(describeList(l, retentionSettings(hub.cfg)).join('\n'), /keeps too \(to remove, within the hourly batch\): 3 file/);

  const before = [every(hub.root), every(cell.root)];
  const same = () => assert.deepEqual([every(hub.root), every(cell.root)], before);
  hub.cfg.retention = { delete: true };
  assert.equal(await drop(), undefined);
  same();
  hub.cfg.retention = { deleteCopies: true };
  assert.equal(await drop(false), undefined, 'no link would lead there');
  same();
  Object.assign(hub.cfg, { hostGuard: { cleanup: { mediaDays: 0 } }, attachments: { retentionDays: 3650 } });
  assert.deepEqual((await hub.files.list()).copies!.heldBySetting, { files: 3, bytes: 500 });
  assert.equal((await drop())!.files, 0);
  same();
  Object.assign(hub.cfg, { hostGuard: undefined, attachments: undefined });
  await cell.files.list();
  assert.equal(await cell.files.batchCopies(ask, () => true), undefined, 'the other portal never does this');
  assert.deepEqual(await hub.files.confirmCopy({ place: 'uploads', places: ['uploads/ff/go.png'], bytes: 100, sha256: 'a'.repeat(64) }), { ok: false, why: 'this portal keeps no copies for another' });
  same();
  assert.equal(originalsRemoved(hub.root), false);

  // Old links, as both portals serve them.
  const serve = async (p: typeof hub, first?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean>) => {
    const server = http.createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url!, 'http://x');
        if (await first?.(req, res, url)) return;
        const [, , kind, x, y] = url.pathname.split('/');
        const f = kind === 'uploads' ? path.join(p.data, 'uploads', x, `${y}.png`) : kind === 'image' ? path.join(p.root, 'review', url.searchParams.get('path')!.split(/[\\/]review[\\/]/)[1]) : p.attachments.get(x) && p.attachments.pathOf(p.attachments.get(x)!);
        res.writeHead(f && fs.existsSync(f) ? 200 : 404, { 'x-from': p === hub ? 'main' : 'cell' });
        res.end(f && fs.existsSync(f) ? fs.readFileSync(f) : '{}');
      })();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => void (server.closeAllConnections(), server.close()));
    return (server.address() as { port: number }).port;
  };
  const port = await serve(cell);
  fs.writeFileSync(path.join(hub.data, 'projects.json'), JSON.stringify({ projects: [{ id: HUB_PROJECT, name: 'Final Factory', cell: { port } }] }));
  const projects = new Projects(hub.data, () => 'Final Factory', { finalFactoryCell: true });
  const auth = { user: () => 'ben', roleIn: () => 'admin', ownsPortal: () => true, sessionKey: () => 'k' } as never;
  const send = (res: http.ServerResponse, status: number, b: unknown) => void (res.writeHead(status), res.end(JSON.stringify(b)));
  const cellProxy = new CellProxy({ auth, projects, secretsDir: path.join(hub.root, 'secrets'), send, machineLinkMode: () => 'off', publicUrl: () => 'http://127.0.0.1' });
  const review = new ReviewStore(() => ({ ...REVIEW_DEFAULTS, root: path.join(hub.root, 'review') }));
  const store = { imagePath: (s: string, id: string) => [path.join(hub.data, 'uploads', s, `${id}.png`)].find((f) => fs.existsSync(f)) };
  const forward = new H4Forward({ cfg: () => ({ cellMode: false, hub: { portalOnly: true, finalFactoryCell: true } }) as never, auth, projects, cellProxy, send, hasHubLiveView: () => false, hasHubReport: () => false, hubMedia: (url) => hubMedia(url, { store, attachments: hub.attachments, review }), ownerUserId: () => 'ben', log: () => {} });
  assert.equal(forward.active(), true);
  const base = `http://127.0.0.1:${await serve(hub, (q, s, u) => forward.handle(q, s, u))}`;
  const links: [string, Buffer][] = [
    ['/api/uploads/ff/go', fs.readFileSync(upload)],
    [`/api/image?path=${encodeURIComponent(path.join(hub.root, 'review/w5-y/b.mp4'))}`, fs.readFileSync(video)],
    [`/api/attachments/${a.id}/download`, body],
  ];
  const open = async (from: string | null) => {
    for (const [link, bytes] of links) {
      const r = await fetch(`${base}${link}`);
      assert.deepEqual([r.status, r.headers.get('x-from')], [200, from], link);
      assert.ok(Buffer.from(await r.arrayBuffer()).equals(bytes), link);
    }
  };
  await open('main');

  const done = await hub.files.batchCopies(ask, () => forward.active());
  assert.deepEqual({ ...done }, { files: 3, bytes: 510, skipped: 0, failed: 0 });
  assert.deepEqual(before[0].filter((f) => !every(hub.root).includes(f)).map((f) => path.basename(f)).sort(), ['b.mp4', 'b.mp4.mp4', 'go.png', a.sha256].sort());
  assert.deepEqual(every(cell.root), before[1], 'the other portal loses nothing');
  await open(null); // the proxy passes no header of the cell's on

  // No "removed" words: it is not gone. On record, with what brings it back.
  assert.equal(hub.attachments.removedByRule(a.id), undefined);
  assert.deepEqual([readTombstone(path.join(hub.data, 'uploads/ff')), readTombstone(path.join(hub.root, 'review/w5-y'))], [{}, {}]);
  assert.equal(originalsRemoved(hub.root), true, 'a rollback knows that only the other portal has them');
  const lines = hub.deleted();
  assert.deepEqual(lines.map((x: { copy: { places: string[] } }) => x.copy.places[0]).sort(), [`attachments/${a.id}`, 'review/w5-y/b.mp4', 'uploads/ff/go.png']);
  const line = lines.find((x: { records?: unknown }) => x.records) as { records: unknown };
  await bring(hub, 'back', line.records, cell.attachments.blobPath(a.sha256));
  assert.deepEqual(hub.attachments.get(a.id), cell.attachments.get(a.id));
  assert.ok(fs.readFileSync(hub.attachments.blobPath(a.sha256)).equals(body));

  // The other's own rule goes on as before: what it uses stays.
  cell.cfg.retention = { delete: true };
  await cell.files.list();
  await cell.files.batch();
  assert.deepEqual(every(cell.root).filter((f) => before[1].includes(f)), before[1]);
});

test('w11647: copies: both are read again right before, and what changed on either side stays', async (t) => {
  const { hub, cell, read, both, drop, at, hook } = dropping(t);
  const names = ['changed-here.png', 'changed-there.png', 'gone-there.png', 'free.png'];
  for (const n of names) both(`data/uploads/ff/${n}`, 25);
  await read();
  assert.equal((await hub.files.list()).copies!.files.length, 4);
  // Other bytes under the same size and date: only a full read sees it.
  hub.put('data/uploads/ff/changed-here.png', 25, randomBytes(100));
  cell.put('data/uploads/ff/changed-there.png', 20, randomBytes(100));
  fs.rmSync(path.join(cell.data, 'uploads/ff/gone-there.png'));
  const done = await drop();
  assert.deepEqual([done!.files, done!.skipped], [1, 3]);
  assert.deepEqual(names.map((n) => fs.existsSync(at(n))), [true, true, true, false]);
  assert.match(hub.lines.at(-1)!, /its bytes here changed.*the copy (is not there|has other bytes).*the copy (is not there|has other bytes)/);

  // Changed here while the other reads its own.
  both('data/uploads/ff/meanwhile.png', 25);
  await read();
  await hub.files.list();
  hook.after = () => void hub.put('data/uploads/ff/meanwhile.png', 25, randomBytes(100));
  hub.clock.now += 3_600_000;
  assert.equal((await drop())!.files, 0);
  assert.ok(fs.existsSync(at('meanwhile.png')));
});

test('w11647: copies: a use, a switch or a silence that comes up during the batch keeps the file', async (t) => {
  const { hub, cell, read, both, drop, at, hook, ask, asked } = dropping(t);
  both('data/uploads/ff/a.png', 29.5);
  await read();
  await hub.files.list();
  const kept = async (why: RegExp | undefined, run = drop) => {
    const r = await run();
    assert.equal(r!.files, 0);
    if (why) assert.match(r!.stopped ?? '', why);
    assert.ok(fs.existsSync(at('a.png')));
    Object.assign(hook, { before: undefined, after: undefined });
  };
  hook.after = () => void (hub.cfg.retention = { deleteCopies: false });
  await kept(/setting changed/);
  hub.cfg.retention = { deleteCopies: true };
  let leads = true;
  hook.after = () => void (leads = false);
  await kept(/setting changed/, () => hub.files.batchCopies(ask, () => leads));
  await kept(/did not answer: down/, () => hub.files.batchCopies(async () => { throw new Error('down'); }, () => true));
  await kept(/one and the same file/, () => hub.files.batchCopies(async () => ({ ok: true, inode: `9:${fs.statSync(at('a.png'), { bigint: true }).ino}` }), () => true));
  // The other cannot read what it uses, or its clean-up is at work: it does not vouch.
  const timers = path.join(cell.data, 'timers.json');
  hook.before = () => fs.writeFileSync(timers, '{');
  await kept(undefined);
  assert.match(hub.lines.at(-1)!, /1: whether the copy stays is not known: timers.json/);
  fs.rmSync(timers);
  const release = takeMediaLock(cell.data, 'a test', cell.clock.now)!;
  await kept(undefined);
  assert.match(hub.lines.at(-1)!, /1: .*a test.* is deleting files there/);
  release();
  // The hub begins to use it while both are read.
  hub.use.work = [];
  hook.after = () => void (hub.use.work = [hub.request('w9', 'active', 0, { text: 'see uploads/ff/a.png' })]);
  await kept(undefined);
  assert.ok(asked.length >= 3);
});

test('w11647: copies: the hour’s cap is one for both ways, the dates stay, and a file goes from both only when neither used it for 30 days', async (t) => {
  const { hub, cell, talk, read, both, drop } = dropping(t);
  cell.use.sessions = [cell.worker('ff', 26, { status: 'stopped', saidDone: { at: '', on: [] } })];
  for (const n of ['a', 'b', 'c']) both(`data/uploads/ff/${n}.png`, 25);
  hub.cfg.retention = { deleteCopies: true, batchFiles: 2 };
  await read();
  await hub.files.list();
  assert.equal((await drop())!.files, 2);
  assert.equal((await drop())!.files, 0, 'the cap is the hour’s');
  for (const p of [hub, cell]) p.clock.now += 3_600_000;
  await talk();
  assert.equal((await drop())!.files, 1);

  // The other goes on from the date main's copy had, after a restart and without main's file too.
  await read();
  cell.files = cell.make();
  for (const p of [hub, cell]) p.clock.now += 6 * DAY;
  await read();
  await talk();
  cell.cfg.retention = { delete: true };
  assert.deepEqual(names(await cell.files.list()), ['a.png', 'b.png', 'c.png']);
  await cell.files.batch();
  await cell.files.compare();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cell.data, 'large-files/kept-dates.json'), 'utf8')), {});
});

const noted = (data: string) => {
  const f = path.join(data, 'h4-duplicates/removed.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { state: string; bytes?: number; records?: unknown[] }) : [];
};
/** An attachment both halves have, listed as a copy. */
async function shared(h: ReturnType<typeof dropping>, name = 'save.zip', body = randomBytes(300)) {
  const { hub, cell } = h;
  const then = new Date(NOW - 25 * DAY);
  hub.clock.now = then.getTime();
  const a = await hub.upload(name, body);
  hub.clock.now = NOW;
  const blob = hub.attachments.blobPath(a.sha256);
  fs.utimesSync(blob, then, then);
  const dir = path.join(cell.data, 'attachments/import/split');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(blob, path.join(dir, a.sha256));
  fs.writeFileSync(path.join(dir, 'records.json'), JSON.stringify({ records: hub.attachments.all().filter((r) => r.sha256 === a.sha256) }));
  await cell.attachments.takeImports();
  cell.use.kept.push(a.id);
  return { a, blob };
}

test('w11647: copies: nothing goes while an undo of the copying waits, and every record must be in the other portal', async (t) => {
  const h = dropping(t);
  const { hub, cell, read, drop, ask } = h;
  const { a, blob } = await shared(h);
  fs.writeFileSync(path.join(cell.data, 'h4-files-copied.json'), JSON.stringify({ runs: [{ at: new Date(NOW - 20 * DAY).toISOString(), pictures: {}, attachments: [a.id] }] }));
  await read();
  assert.equal((await hub.files.list()).copies!.files.length, 1);
  const q = { place: 'attachments' as const, places: [`attachments/${a.id}`], bytes: 300, sha256: a.sha256, lasts: null };
  assert.equal((await ask(q)).ok, true);
  assert.deepEqual(await cell.files.confirmCopy({ ...q, lasts: undefined }), { ok: false, why: 'not a question this portal can read' });
  // As copy-files sets it: 3650 days is never.
  Object.assign(cell.cfg, { retention: { delete: true }, attachments: { retentionDays: 3650 } });
  assert.equal((await ask(q)).ok, true);
  // Switched off while the removal is put on record: the last look keeps it.
  const files = hub.files as unknown as { noteCopy(state: string, line: object): Promise<void> };
  const real = files.noteCopy.bind(files);
  files.noteCopy = async (state, line) => (await real(state, line), void (state === 'removing' && (hub.cfg.retention = { deleteCopies: false })));
  assert.equal((await drop())!.files, 0);
  assert.ok(hub.attachments.get(a.id) && fs.existsSync(blob));
  Object.assign(files, { noteCopy: real });
  hub.cfg.retention = { deleteCopies: true };
  assert.deepEqual(await ask({ ...q, places: [...q.places, 'attachments/another'] }), { ok: false, why: 'the copy is not there' });
  undoH4Files(hub.root, cell.root);
  assert.equal((await drop())!.files, 0);
  assert.match(hub.lines.at(-1)!, /1: attachments wait there to be dropped/);
  await cell.attachments.takeImports();
  assert.equal(cell.attachments.get(a.id), undefined);
  assert.ok(fs.existsSync(blob), 'the main portal has the only one');
});

for (const [name, hubCfg, cellCfg, goes] of [
  ['main never removes it, the other after 30 days', {}, { retention: { delete: true } }, false],
  ['the other removes it sooner', { retention: { delete: true } }, { retention: { delete: true }, hostGuard: { cleanup: { mediaDays: 14 } } }, false],
  ['both after the same days', { retention: { delete: true } }, { retention: { delete: true } }, true],
  ['the other later', { retention: { delete: true } }, { retention: { delete: true }, hostGuard: { cleanup: { mediaDays: 90 } } }, true],
  ['the other’s own setting keeps every one', {}, { retention: { delete: true }, hostGuard: { cleanup: { mediaDays: 0 } } }, true],
  ['the other may delete chats', {}, {}, false],
] as [string, Cfg, Cfg, boolean][]) {
  test(`w11647: copies: never a file main would have kept longer: ${name}`, async (t) => {
    const { hub, cell, read, both, drop, at } = dropping(t);
    cell.use.sessions = [cell.worker('ff', 5, { status: 'stopped', saidDone: { at: '', on: [] } })];
    both('data/uploads/ff/a.png', 25);
    await read();
    assert.equal((await hub.files.list()).copies!.files.length, 1);
    Object.assign(hub.cfg, hubCfg, { retention: { ...hubCfg.retention, deleteCopies: true } });
    Object.assign(cell.cfg, cellCfg);
    if (name.includes('chats')) (cell.files as unknown as { d: { losesChats(): boolean } }).d.losesChats = () => true;
    assert.equal((await drop())!.files, goes ? 1 : 0, hub.lines.at(-1) ?? '');
    assert.equal(fs.existsSync(at('a.png')), !goes);
    assert.ok(fs.existsSync(path.join(cell.data, 'uploads/ff/a.png')));
    if (!goes) assert.match(hub.lines.at(-1) ?? '', /that portal (removes its copy after (30|14) days without use, this one (never|after 30)|may delete chats)/);
  });
}

test('w11647: copies: the other judges for itself, whatever the last list says', async (t) => {
  const { hub, cell, read, both, drop, at } = dropping(t);
  both('data/uploads/ff/a.png', 25);
  both('data/uploads/ff/b.png', 25);
  await read();
  assert.equal((await hub.files.list()).copies!.files.length, 2);
  // Its use ended long ago, and main has not heard it.
  cell.use.sessions = [cell.worker('ff', 40, { status: 'stopped', saidDone: { at: '', on: [] } })];
  cell.files = cell.make();
  fs.rmSync(path.join(cell.data, 'large-files'), { recursive: true });
  await cell.files.refresh();
  await cell.files.take({ ...(await hub.files.word())!, uses: [] });
  for (const n of ['a.png', 'b.png']) fs.utimesSync(path.join(cell.data, 'uploads/ff', n), new Date(NOW - 40 * DAY), new Date(NOW - 40 * DAY));
  assert.equal((await drop())!.files, 0);
  assert.match(hub.lines.at(-1)!, /2: (the copy goes soon or its use is not known|whether the copy stays is not known)/);
  assert.ok(fs.existsSync(at('a.png')));
});

test('w11647: copies: main waits for its own lock, for uses it cannot read, and looks once more right before the removal', async (t) => {
  const { hub, cell, read, both, drop, at, hook } = dropping(t);
  both('data/uploads/ff/a.png', 25);
  await read();
  await hub.files.list();
  const release = takeMediaLock(hub.data, 'a test', hub.clock.now)!;
  assert.equal(await drop(), undefined);
  assert.match(hub.lines.at(-1)!, /no copies removed this hour, .*a test.* is deleting files/);
  release();
  const timers = path.join(hub.data, 'timers.json');
  fs.writeFileSync(timers, '{');
  assert.match((await drop())!.stopped!, /timers\.json/);
  fs.rmSync(timers);
  hook.after = () => fs.writeFileSync(timers, '{');
  assert.match((await drop())!.stopped!, /timers\.json/);
  fs.rmSync(timers);
  hook.after = undefined;
  assert.deepEqual(noted(hub.data), []);

  // Switched off, or changed, after the last look at the uses: when the removal is put on record.
  const files = hub.files as unknown as { noteCopy(state: string, line: object): Promise<void> };
  const real = files.noteCopy.bind(files);
  const onRecord = (fn: () => void) => void (files.noteCopy = async (state, line) => (await real(state, line), void (state === 'removing' && fn())));
  onRecord(() => void (hub.cfg.retention = { deleteCopies: false }));
  assert.equal((await drop())!.files, 0);
  hub.cfg.retention = { deleteCopies: true };
  onRecord(() => void hub.put('data/uploads/ff/a.png', 25, fs.readFileSync(at('a.png'))));
  assert.equal((await drop())!.files, 0);
  await read();
  await hub.files.list();
  hub.cfg.retention = { delete: true, deleteCopies: true };
  onRecord(() => void (hub.cfg.retention = { deleteCopies: true }));
  assert.equal((await drop())!.files, 0, 'main keeps it for ever now: the answer was for 30 days');
  assert.ok(noted(hub.data).length, 'on record');
  assert.ok(fs.existsSync(at('a.png')));
  assert.deepEqual(noted(hub.data).map((l) => l.state), ['removing', 'stays', 'removing', 'stays', 'removing', 'stays']);
  assert.ok(fs.existsSync(path.join(cell.data, 'uploads/ff/a.png')));
});

test('w11647: copies: the cap counts bytes, and a removal whose line was never written', async (t) => {
  const h = dropping(t);
  const { hub, read, both, drop, at } = h;
  const { a } = await shared(h);
  for (const n of ['a', 'b', 'c']) both(`data/uploads/ff/${n}.png`, 25, randomBytes(700_000));
  hub.cfg.retention = { deleteCopies: true, batchMB: 1 };
  await read();
  await hub.files.list();
  const left = () => ['a', 'b', 'c'].filter((n) => fs.existsSync(at(`${n}.png`))).length;
  const first = await drop();
  assert.deepEqual([left(), first!.files], [2, 2], 'one of 0.7 MB, and the small attachment');
  const begun = noted(hub.data).find((l) => l.records);
  assert.deepEqual(begun!.records!.map((r) => (r as { id: string }).id), [a.id]);
  // The process ended between the removal and the line.
  fs.rmSync(path.join(hub.data, 'large-files/deleted.jsonl'));
  hub.files = hub.make();
  await read();
  assert.equal((await drop())!.files, 0);
  assert.equal(left(), 2);
  for (const p of [hub, h.cell]) p.clock.now += 3_600_000;
  await read();
  assert.equal((await drop())!.files, 1, 'in the next hour');
});

test('w11647: copies: a preview that cannot be removed leaves the removal of its video on record', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const { hub, cell, read, both, drop } = dropping(t);
  cell.use.work = [cell.request('w5', 'active', 0, { text: 'review/w5-y/b.mp4' })];
  const video = path.join(hub.root, 'review/w5-y/b.mp4');
  both('review/w5-y/b.mp4', 25);
  const preview = path.dirname(hub.put('review/w5-y/.preview/b.mp4.mp4', 25, 10));
  await read();
  await hub.files.list();
  fs.chmodSync(preview, 0o555);
  const done = await drop();
  fs.chmodSync(preview, 0o755);
  assert.deepEqual([done!.files, done!.failed, fs.existsSync(video), hub.deleted().length], [1, 0, false, 1]);
  assert.deepEqual(noted(hub.data).map((l) => l.state), ['removing', 'removed']);
});

test('w11647: copies: on a full disk a clean-up goes on without a lock, but not the removal of copies', () => {
  assert.deepEqual(turnOf({ lock: '' }), { lock: '' });
  assert.ok('held' in turnOf({ lock: '' }, { onlyLocked: true }));
  assert.deepEqual(turnOf({ lock: 'x' }, { onlyLocked: true }), { lock: 'x' });
});

test('w11647: copies: a copy the other counts from an earlier day than main stays', async (t) => {
  const { hub, cell, read, both, drop, at } = dropping(t);
  cell.use.sessions = [cell.worker('ff', 28, { status: 'stopped', saidDone: { at: '', on: [] } })];
  both('data/uploads/ff/a.png', 22);
  const there = path.join(cell.data, 'uploads/ff/a.png');
  fs.utimesSync(there, new Date(NOW - 28 * DAY), new Date(NOW - 28 * DAY));
  hub.cfg.retention = { delete: true, deleteCopies: true };
  cell.cfg.retention = { delete: true };
  await read();
  assert.equal((await hub.files.list()).copies!.files.length, 1);
  await drop();
  assert.match(hub.lines.at(-1)!, /1: that portal counts its copy from an earlier day/);
  assert.ok(fs.existsSync(at('a.png')) && fs.existsSync(there));
});

test('w11647: copies: stale said stops dropCopies early and confirmCopy checks unread before reading the file', async (t) => {
  // 1. Cell's said goes stale mid-batch (even within confirmCopy's 10-min cache window):
  //    confirmCopy bails before find()/hashSlowly() and dropCopies stops without asking the rest.
  {
    const { hub, cell, read, both, drop, at, hook, asked } = dropping(t);
    const names = ['a.png', 'b.png', 'c.png', 'd.png'];
    for (const n of names) both(`data/uploads/ff/${n}`, 25);
    await read();
    assert.equal((await hub.files.list()).copies!.files.length, 4);
    hook.after = () => {
      // Advance cell past SAID_DELETE_MS (3h) after the 1st confirmation cached `judging`,
      // and delete the 2nd file on cell to prove confirmCopy rejects before find()/hashSlowly().
      cell.clock.now += 3 * 3_600_000 + 1;
      fs.rmSync(path.join(cell.data, 'uploads/ff/b.png'));
      hook.after = undefined;
    };
    const done = await drop();
    assert.equal(done!.files, 1);
    assert.equal(done!.skipped, 1);
    assert.match(done!.stopped ?? '', /has not said lately what it uses/);
    assert.equal(asked.length, 2, 'stops after the first stale answer instead of asking the remaining files');
    assert.deepEqual(names.map((n) => fs.existsSync(at(n))), [false, true, true, true]);
  }

  // 2. Hub's own said goes stale during the batch: dropCopies stops before removing or asking the rest,
  //    and resumes cleanly after the next swap refreshes said.
  {
    const { hub, cell, read, both, drop, at, hook, asked } = dropping(t);
    const names = ['a.png', 'b.png', 'c.png', 'd.png'];
    for (const n of names) both(`data/uploads/ff/${n}`, 25);
    await read();
    assert.equal((await hub.files.list()).copies!.files.length, 4);
    hook.after = () => {
      hub.clock.now += 3 * 3_600_000 + 1;
      cell.clock.now += 3 * 3_600_000 + 1;
      hook.after = undefined;
    };
    const first = await drop();
    assert.equal(first!.files, 0);
    assert.equal(first!.skipped, 0);
    assert.match(first!.stopped ?? '', /has not said lately what it uses/);
    assert.equal(asked.length, 1, 'stops before hashing or asking file 2');
    assert.deepEqual(names.map((n) => fs.existsSync(at(n))), [true, true, true, true]);

    // After the next hourly swap refreshes `said`, all 4 copies clear cleanly.
    await read();
    const second = await drop();
    assert.equal(second!.files, 4);
    assert.equal(second!.skipped, 0);
    assert.equal(second!.stopped, undefined);
    assert.deepEqual(names.map((n) => fs.existsSync(at(n))), [false, false, false, false]);
  }
});
