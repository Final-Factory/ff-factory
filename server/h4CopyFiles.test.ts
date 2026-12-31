// w11564: Final Factory's chat pictures and attachments, from the main portal to its own.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { AttachmentStore, IMPORT_LIST, type AttachmentRecord } from './attachments.ts';
import { applyH4CopyFiles, checkH4CopyFiles, freeH4Originals, planH4Originals, sessionSides } from './h4CopyFiles.ts';
import { H4_REPORT, applyH4Split } from './h4FinalFactoryCell.ts';
import { COPIED_FILE, FREED_SUFFIX, copyH4Files, undoH4Files } from './h4Files.ts';
import { DUPLICATES_DIR, REMOVED_LOG, freeOriginals, reviewNames, type FreePlan } from './h4FreeOriginals.ts';
import { KeySearch } from './h4Names.ts';
import { KEEP_RECORD, KEEP_REQUEST, keepCellFiles, releaseCellFiles, takeKeepRequest } from './h4KeepSettings.ts';
import { setAppConfig } from './appConfig.ts';
import { joinH4Cell } from './h4Join.ts';
import { MEDIA_LOCK, takeMediaLock, takeToClean } from './mediaLock.ts';
import { TOMBSTONE } from './mediaRetention.ts';
import { SCRUB_MARKER } from './scrubSecrets.ts';
import { W8945_REPORT } from './w8945PortalLedger.ts';
import { fileWrites } from './writeLane.ts';

let base: string;
let hub: string;
let cell: string;
const NOW = new Date('2026-12-26T12:00:00Z');
const ASIDE = `${path.sep}aside${path.sep}`;

const put = (root: string, rel: string, v: unknown) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof v === 'string' || Buffer.isBuffer(v) ? v : JSON.stringify(v));
};
const at = (root: string, rel: string) => path.join(root, 'data', rel);
const read = (root: string, rel: string) => fs.readFileSync(at(root, rel), 'utf8');
const has = (root: string, rel: string) => fs.existsSync(at(root, rel));
function tree(dir: string, skip = '\0'): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const f = path.join(e.parentPath, e.name);
    if (e.isFile() && !f.startsWith(skip)) out[path.relative(dir, f)] = fs.readFileSync(f, 'latin1');
  }
  return out;
}
const shaOf = (text: string) => createHash('sha256').update(text).digest('hex');
const id = (n: string) => `att_${n.padEnd(12, '0')}`;
const blob = (text: string) => `attachments/blobs/${shaOf(text).slice(0, 2)}/${shaOf(text)}`;
/** Records with their files; `file: false` leaves the file out, a text puts another content there. */
function attach(root: string, sub: string, list: { n: string; session?: string; source?: string; name?: string; file?: false | string }[]) {
  const records: AttachmentRecord[] = list.map((a) => {
    const text = `bytes of ${a.n}`;
    if (a.file !== false) put(root, `data/${sub}${blob(text)}`, a.file ?? text);
    return { id: id(a.n), name: a.name ?? `${a.n}.txt`, size: text.length, sha256: shaOf(text), kind: 'text', mediaType: 'text/plain', session: a.session, source: a.source, createdAt: '2026-12-01T00:00:00Z', lastUsedAt: '2026-12-01T00:00:00Z' } as AttachmentRecord;
  });
  put(root, `data/${sub}attachments/index.json`, { records });
}
const shows = (...ids: string[]) => `${JSON.stringify({ kind: 'user', text: 'look', images: ids.map((i) => ({ id: i, mediaType: 'image/png' })) })}\n`;

const WORK = {
  seq: 100,
  items: [
    { id: 'w90', title: 'portal', status: 'active', ledger: 'portal', sessionIds: ['s-hub', 's-both'], notes: [], log: [] },
    { id: 'w91', title: `game, with ${id('person')} and ${id('player')} and ${id('hubs')}`, status: 'active', sessionIds: ['s-ff', 's-both'], notes: [], log: [] },
  ],
};
const STATE = { orchestratorId: 's-disp', sandboxes: [], sessions: [{ id: 's-disp', kind: 'orchestrator', orchestratorRole: 'dispatcher' }, ...['s-hub', 's-ff', 's-both'].map((x) => ({ id: x, kind: 'worker' }))], standingAgents: [], delegations: [], machines: [], settings: {} };

/** What both starting points have in the main portal. */
function hubFiles() {
  put(hub, 'data/uploads/s-ff/p1.png', 'picture one');
  put(hub, 'data/uploads/s-ff/p2.png', 'nobody names me');
  put(hub, `data/uploads/s-ff/${TOMBSTONE}`, { 'gone.png': { at: '2026-12-25T22:46:19Z', days: 14, bytes: 5 } });
  put(hub, 'data/uploads/s-both/b1.png', 'both');
  put(hub, 'data/uploads/s-hub/h1.png', "the portal's own");
  put(hub, 'data/uploads/s-nobody/n1.png', 'whose?');
  attach(hub, '', [
    { n: 'work', session: 's-ff' },
    { n: 'old', source: 'worker "Fix (belts)" (s-ff on beast/pr-1)' },
    { n: 'person', source: undefined },
    { n: 'other' }, // a person's, which Final Factory never names
    { n: 'hubs', session: 's-hub' },
    { n: 'hidden', session: 's-hub' },
    { n: 'player', session: 's-ff', name: `player-${'a'.repeat(40)}-win.tar.gz` },
    { n: 'nofile', session: 's-ff', file: false },
  ]);
}

/** Both portals as they run live: report media in their own folder, and the cell deletes nothing for its age. */
function live() {
  for (const root of [hub, cell]) {
    const file = path.join(root, 'config/config.json');
    const was = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    put(root, 'config/config.json', { ...was, review: { root: path.join(root, 'review') }, ...(root === cell ? { hostGuard: { cleanup: { mediaDays: 0 } }, attachments: { retentionDays: 3650 }, dataGuard: { deleteChats: false } } : {}) });
  }
}

let tests = 0;
beforeEach(() => {
  // Numbers only: a random name may hold a picture's ("p2"), and what names a path then names the picture.
  base = path.join(os.tmpdir(), `ff-w11564-${process.pid}-${(tests += 1)}`);
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(base);
  hub = path.join(base, 'hub');
  cell = path.join(hub, 'projects', 'final-factory');
});
afterEach(() => {
  fileWrites.settleSync();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('w11564: files a finished split left behind', () => {
  beforeEach(() => {
    const backup = at(hub, 'backups/h4-20261225T223650Z');
    put(hub, `data/${H4_REPORT}`, `- Antigravity (\`agy-ben\`) owner: \`hub\`\n- Backup: \`${backup}\`\n`);
    put(backup, 'data/work.json', WORK);
    put(backup, 'data/state.json', STATE);
    hubFiles();
    put(cell, 'data/work.json', { seq: 100, items: [WORK.items[1]] });
    put(cell, 'data/state.json', { sessions: [{ id: 's-ff' }, { id: 's-both' }, { id: 's-new' }] });
    put(cell, 'data/transcripts/s-ff.jsonl.gz', zlib.gzipSync(shows('p1', 'gone', 'lost')));
    put(cell, 'data/transcripts/s-ff.jsonl.gz.tail', shows('own'));
    put(cell, 'data/transcripts/s-both.jsonl', `${shows('b1')}${JSON.stringify({ text: `![x](/api/uploads/s-hub/h1) ${id('work')} ${id('nofile')}` })}\n`);
    put(cell, 'data/uploads/s-ff/own.png', 'since the split');
    put(cell, 'data/reports/r1/report.json', { id: 'r1' });
    put(cell, 'data/reports/r1/rev-1.md', `see ${id('old')}`);
  });

  it('counts by where each file is, and writes nothing', async () => {
    const was = tree(base);
    const { counts, missing } = await checkH4CopyFiles(hub, cell);
    assert.deepEqual(tree(base), was);
    const { bytes: b1, ...pictures } = counts.pictures;
    const { bytes: b2, ...attachments } = counts.attachments;
    assert.deepEqual(pictures, { referenced: 6, inCell: 1, toCopy: 2, portalOwned: 1, missing: 2, missingRemoved: 1, files: 4, filesRecovered: 0, filesInCell: 0, nameTaken: 0, unknownOwner: 1 });
    assert.deepEqual(attachments, { referenced: 6, inCell: 0, waiting: 0, toCopy: 3, portalOwned: 1, gamePlayers: 1, missing: 1, files: 3, filesRecovered: 0 });
    assert.equal(counts.bytes, b1 + b2);
    assert.deepEqual(counts.cleanUpDays, { mainPortal: { attachments: 0, pictures: 0 }, cell: { attachments: 0, pictures: 0 } });
    assert.deepEqual(missing, { pictures: ['s-ff/gone', 's-ff/lost'], attachments: [id('nofile')], recent: [], portalOwned: [id('hubs'), 's-hub/h1'].sort() });
  });

  it('copies only Final Factory’s, which the running portal takes in and its clean-up keeps; a second run does nothing', async () => {
    const running = new AttachmentStore(path.join(cell, 'data'), undefined, () => NOW.getTime());
    const hubWas = tree(hub, cell);
    const done = await applyH4CopyFiles(hub, cell, { now: NOW });
    assert.deepEqual([done.copied, done.damaged], [{ pictures: 4, attachments: 3 }, 0]);
    assert.deepEqual(tree(hub, cell), hubWas, 'the main portal is only read');
    for (const f of ['s-ff/p1.png', 's-ff/p2.png', `s-ff/${TOMBSTONE}`, 's-both/b1.png']) assert.equal(read(cell, `uploads/${f}`), read(hub, `uploads/${f}`));
    assert.deepEqual(fs.readdirSync(at(cell, 'uploads')).sort(), ['s-both', 's-ff']);
    assert.ok(Date.now() - fs.statSync(at(cell, 'uploads/s-ff/p1.png')).mtimeMs < 60_000, 'the days of the clean-up start at the copy');
    assert.equal((await checkH4CopyFiles(hub, cell)).counts.attachments.waiting, 3);
    assert.deepEqual((await applyH4CopyFiles(hub, cell)).copied, { pictures: 0, attachments: 0 });

    // A clean-up before the portal took them in leaves them alone.
    await running.pruneSoon();
    assert.deepEqual(await running.takeImports(), { added: 3, forgotten: 0 });
    assert.deepEqual(fs.readdirSync(at(cell, 'attachments/import')), []);
    assert.equal((await running.pruneSoon()).blobs, 0);
    for (const n of ['work', 'old', 'person']) assert.equal(fs.readFileSync(running.pathOf(running.get(id(n))!), 'utf8'), `bytes of ${n}`);
    for (const n of ['other', 'hubs', 'hidden', 'player']) assert.equal(running.get(id(n)), undefined, n);
    assert.equal(new AttachmentStore(path.join(cell, 'data')).get(id('work'))?.lastUsedAt, NOW.toISOString(), 'on disk too');

    const again = await applyH4CopyFiles(hub, cell);
    assert.deepEqual([again.copied, again.attachments.inCell, again.pictures.toCopy], [{ pictures: 0, attachments: 0 }, 3, 0]);
    assert.deepEqual(fs.readdirSync(at(cell, '')).filter((f) => f.startsWith('.h4')), []);
  });

  it('never writes over what the cell has, and leaves out a damaged file', async () => {
    put(cell, 'data/uploads/s-ff/p1.png', 'the cell has another');
    put(hub, `data/${blob('bytes of work')}`, 'bytes of wOrk');
    const done = await applyH4CopyFiles(hub, cell);
    assert.deepEqual([done.pictures.nameTaken, done.damaged, done.copied], [1, 1, { pictures: 3, attachments: 2 }]);
    assert.equal(read(cell, 'uploads/s-ff/p1.png'), 'the cell has another');
    const store = new AttachmentStore(path.join(cell, 'data'));
    await store.takeImports();
    assert.equal(store.get(id('work')), undefined);
    assert.ok(store.get(id('old')), 'a starting portal takes them in too');
  });

  it('takes what only a backup still has from the recovered files', async () => {
    put(hub, 'data/h4-recovered/uploads/s-ff/gone.png', 'back');
    put(hub, 'data/h4-recovered/uploads/s-ff/p1.png', 'the portal has its own');
    put(hub, 'data/h4-recovered/uploads/s-hub/h2.png', "the portal's");
    attach(hub, 'h4-recovered/', [{ n: 'nofile', session: 's-ff' }, { n: 'pruned', session: 's-ff' }]);
    const done = await applyH4CopyFiles(hub, cell);
    assert.deepEqual([done.pictures.filesRecovered, done.attachments.filesRecovered, done.pictures.missing, done.attachments.missing], [1, 2, 1, 0]);
    assert.equal(read(cell, 'uploads/s-ff/gone.png'), 'back');
    assert.equal(read(cell, 'uploads/s-ff/p1.png'), 'picture one');
    const store = new AttachmentStore(path.join(cell, 'data'));
    await store.takeImports();
    assert.ok(store.get(id('nofile')) && store.get(id('pruned')));
  });

  it('undo takes back the copies and nothing else', async () => {
    const store = new AttachmentStore(path.join(cell, 'data'));
    const was = tree(at(cell, 'uploads'));
    await applyH4CopyFiles(hub, cell);
    await store.takeImports();
    put(cell, 'data/uploads/s-ff/p2.png', 'changed by the cell since');
    assert.deepEqual(undoH4Files(hub, cell), { pictures: 3, attachments: 3, changedSince: 1, onlyCopy: 0 });
    await store.takeImports();
    await store.pruneSoon();
    assert.equal(store.usage().files, 0);
    assert.ok(!has(cell, blob('bytes of work')));
    assert.deepEqual(tree(at(cell, 'uploads')), { ...was, [path.join('s-ff', 'p2.png')]: 'changed by the cell since' });
    assert.deepEqual(undoH4Files(hub, cell), { pictures: 0, attachments: 0, changedSince: 0, onlyCopy: 0 });
    assert.deepEqual((await applyH4CopyFiles(hub, cell)).copied, { pictures: 3, attachments: 3 }, 'and it can be done again');
  });

  it('killed at any step, the next run finishes it: all there, nothing written over, and undo still takes it all back', async () => {
    put(cell, 'data/uploads/s-ff/p2.png', 'the cell has another');
    const own = tree(at(cell, 'uploads'));
    const hubWas = tree(hub, cell);
    let steps = 0;
    const saved = path.join(base, 'saved');
    fs.cpSync(cell, saved, { recursive: true });
    assert.deepEqual((await applyH4CopyFiles(hub, cell, { now: NOW, onStep: (n) => (steps = n) })).copied, { pictures: 3, attachments: 3 });
    const whole = tree(at(cell, 'uploads'));
    assert.equal(steps, 12);
    const again = async (n: number) => {
      const into = path.join(base, `cell-${n}`);
      fs.cpSync(saved, into, { recursive: true });
      const script = `import { applyH4CopyFiles } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'h4CopyFiles.ts')).href)};
        await applyH4CopyFiles(${JSON.stringify(hub)}, ${JSON.stringify(into)}, { onStep: (n) => { if (n === ${n}) process.kill(process.pid, 'SIGKILL'); } });`;
      const p = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'pipe'] });
      let said = '';
      p.stderr.on('data', (d) => (said += d));
      const [code, signal] = (await once(p, 'close')) as [number | null, string | null];
      // Windows has no signals: a killed process ends with 1, and says nothing.
      assert.deepEqual([code, signal, said], process.platform === 'win32' ? [1, null, ''] : [null, 'SIGKILL', ''], `step ${n}`);
      for (const [f, was] of Object.entries(own)) assert.equal(tree(at(into, 'uploads'))[f], was, `${f} after a kill at step ${n}`);

      await applyH4CopyFiles(hub, into);
      assert.deepEqual(tree(at(into, 'uploads')), whole, `killed at step ${n}`);
      assert.deepEqual(fs.readdirSync(at(into, '')).filter((f) => f.startsWith('.h4')), [], `step ${n} left its scratch folder`);
      const store = new AttachmentStore(path.join(into, 'data'));
      await store.takeImports();
      for (const a of ['work', 'old', 'person']) assert.equal(fs.readFileSync(store.pathOf(store.get(id(a))!), 'utf8'), `bytes of ${a}`, `${a}, killed at step ${n}`);
      assert.equal(store.usage().files, 3);
      const left = (await checkH4CopyFiles(hub, into)).counts;
      assert.deepEqual([left.pictures.toCopy, left.attachments.toCopy, left.attachments.waiting], [0, 0, 0]);

      undoH4Files(hub, into);
      await store.takeImports();
      await store.pruneSoon();
      assert.deepEqual([tree(at(into, 'uploads')), store.usage().files], [own, 0], `undo after a kill at step ${n}`);
    };
    for (let from = 1; from <= steps; from += 4) await Promise.all([0, 1, 2, 3].map((i) => from + i).filter((n) => n <= steps).map(again));
    assert.deepEqual(tree(hub, cell), hubWas, 'the main portal is only read');
  });

  it('reads long histories as a stream: finds names wherever a piece ends, and holds little memory', async () => {
    const MB = 1024 * 1024;
    const filler = `${JSON.stringify({ seq: 1, t: '2026-01-01T00:00:00Z', text: 'x'.repeat(4000) })}\n`.repeat(256);
    const names: string[] = [];
    // A name every ~1 MB and one byte further each time, in lines and in one long line.
    const parts: Buffer[] = [];
    for (let i = 0; i < 40; i++) {
      const n = `edge${i}`;
      names.push(n);
      parts.push(Buffer.from(`${filler}${JSON.stringify({ text: `${'y'.repeat(i)} ${id(n)} ` })}\n`));
    }
    const text = Buffer.concat(parts);
    for (let i = 0; i < 6; i++) put(cell, `data/transcripts/s-long${i}.jsonl.gz`, zlib.gzipSync(text, { level: 1 }));
    // One line of 5 MB, and a report cut where a name stands on the 1 MB border.
    put(cell, 'data/transcripts/s-line.jsonl', `${JSON.stringify({ text: `${'z'.repeat(5 * MB)} ${id('inline')}` })}\n${shows('after')}`);
    for (let i = 0; i < 17; i++) put(cell, `data/reports/r1/b${i}.md`, `${' '.repeat(MB - i)}${id(`border${i}`)} ${'w'.repeat(20)}`);
    const all = [...names, 'inline', ...Array.from({ length: 17 }, (_, i) => `border${i}`)];
    const script = `import { checkH4CopyFiles } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'h4CopyFiles.ts')).href)};
      const before = process.memoryUsage().rss;
      const r = await checkH4CopyFiles(${JSON.stringify(hub)}, ${JSON.stringify(cell)});
      console.log(JSON.stringify({ missing: r.missing.attachments, grew: process.resourceUsage().maxRSS * 1024 - before }));`;
    const p = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr);
    const got = JSON.parse(p.stdout) as { missing: unknown; grew: number };
    for (const n of all) assert.ok(JSON.stringify(got.missing).includes(id(n)), n);
    // 6 histories of 40 MB: reading whole took 250 MB and more.
    assert.ok(got.grew < 200 * MB, `grew by ${Math.round(got.grew / MB)} MB`);
  });

  /** Lists, then deletes what the list says beside a running main portal. */
  async function freeBeside(portal: AttachmentStore, o: Partial<Parameters<typeof freeH4Originals>[2]> = {}) {
    const plan = o.plan ?? (await planH4Originals(hub, cell)).plan;
    const timer = setInterval(() => void portal.takeImports(), 20);
    try {
      return await freeH4Originals(hub, cell, { by: 'lothsahn', pollMs: 5, ...o, plan });
    } finally {
      clearInterval(timer);
    }
  }
  const t = (...texts: string[]) => ({ files: texts.length, bytes: texts.join('').length });
  const planOf = (id: string) => JSON.parse(read(hub, `${DUPLICATES_DIR}/plan-${id}.json`)) as FreePlan;
  const logged = () => (has(hub, `${DUPLICATES_DIR}/${REMOVED_LOG}`) ? read(hub, `${DUPLICATES_DIR}/${REMOVED_LOG}`).trim().split('\n').map((l) => JSON.parse(l) as { file: string; bytes: number; sha256: string; by: string; plan: string; ids?: string[]; state: string }) : []);
  const withoutPlans = (dir: string) => Object.fromEntries(Object.entries(tree(dir)).filter(([f]) => !f.includes(DUPLICATES_DIR)));
  /** Final Factory's portal with every file copied and taken in. */
  async function copied() {
    const store = new AttachmentStore(path.join(cell, 'data'));
    await applyH4CopyFiles(hub, cell);
    await store.takeImports();
    return store;
  }
  const review = (rel: string, text: string, copy: string | false = text) => {
    put(hub, `review/${rel}`, text);
    if (copy !== false) put(cell, `review/${rel}`, copy);
  };

  it('lists the files both have and why others stay, deletes nothing; then deletes just those, and logs each', async () => {
    live();
    const store = await copied();
    put(hub, 'data/transcripts/s-hub.jsonl', shows('h1'));
    const was = withoutPlans(base);
    const list = await planH4Originals(hub, cell);
    assert.deepEqual(withoutPlans(base), was, 'the list deletes nothing');
    assert.deepEqual(list.kinds.pictures, { total: t('picture one', 'nobody names me', 'both', "the portal's own", 'whose?'), free: t('picture one', 'nobody names me'), bytesLinkedElsewhere: 0, kept: { notInCell: t("the portal's own", 'whose?'), sharedSession: t('both') } });
    assert.deepEqual(list.kinds.attachments.free, t('bytes of work', 'bytes of old', 'bytes of person'));
    assert.deepEqual(list.kinds.attachments.kept, { notInCell: t('bytes of other', 'bytes of hubs', 'bytes of hidden', 'bytes of player') });
    assert.equal(list.rollback.needsFreeBytes, list.bytes);
    assert.ok(list.examples.free.some((e) => e.mainPortalLink === '/api/uploads/s-ff/p1' && e.finalFactoryLink === '/p/final-factory/api/uploads/s-ff/p1'));

    const portal = new AttachmentStore(path.join(hub, 'data'));
    const done = await freeBeside(portal, { plan: list.plan });
    assert.deepEqual([done.removed.pictures, done.removed.attachments, done.bytes, done.left, done.stopped], [list.kinds.pictures.free, list.kinds.attachments.free, list.bytes, t(), undefined]);
    assert.deepEqual(logged().filter((l) => l.state === 'removing').map((l) => [l.sha256, l.bytes, l.by, l.plan]).sort(), planOf(list.plan).files.map((f) => [f.sha256, f.bytes, 'lothsahn', list.plan]).sort());
    await portal.pruneSoon();
    for (const f of ['s-ff/p1.png', 's-ff/p2.png']) assert.ok(!has(hub, `uploads/${f}`) && has(cell, `uploads/${f}`), f);
    for (const f of ['s-both/b1.png', 's-hub/h1.png', 's-nobody/n1.png', `s-ff/${TOMBSTONE}`]) assert.ok(has(hub, `uploads/${f}`), f);
    for (const n of ['work', 'old', 'person']) assert.ok(!portal.get(id(n)) && !has(hub, blob(`bytes of ${n}`)) && store.get(id(n)) && has(cell, blob(`bytes of ${n}`)), n);
    for (const n of ['other', 'hubs', 'hidden']) assert.ok(portal.get(id(n)) && has(hub, blob(`bytes of ${n}`)), n);
    assert.ok(!has(hub, MEDIA_LOCK) && !has(cell, MEDIA_LOCK));

    const again = await freeBeside(portal, { plan: list.plan });
    assert.deepEqual([again.bytes, again.batches, again.alreadyGone], [0, 0, 5]);
    // The cell's copy is the only one now.
    assert.deepEqual(undoH4Files(hub, cell), { pictures: 2, attachments: 0, changedSince: 0, onlyCopy: 5 });
    await store.takeImports();
    await store.pruneSoon();
    for (const n of ['work', 'old', 'person']) assert.equal(fs.readFileSync(store.pathOf(store.get(id(n))!), 'utf8'), `bytes of ${n}`);
  });

  it('keeps an original whose copy is gone, differs by a byte or is a link, and one the main portal names or shares', async () => {
    live();
    const index = JSON.parse(read(hub, 'attachments/index.json')) as { records: AttachmentRecord[] };
    // A record of the portal's own with the same content.
    index.records.push({ ...index.records.find((r) => r.id === id('old'))!, id: id('twin'), source: undefined, session: 's-hub' });
    put(hub, 'data/attachments/index.json', index);
    for (const [f, text] of [['p3', 'copied, then lost'], ['p4', 'the portal shows me'], ['p5', 'linked back'], ['p6', 'a moved chat shows me']]) put(hub, `data/uploads/s-ff/${f}.png`, text);
    await copied();
    put(cell, 'data/uploads/s-ff/p1.png', 'picture onE');
    fs.rmSync(at(cell, 'uploads/s-ff/p3.png'));
    fs.rmSync(at(cell, 'uploads/s-ff/p5.png'));
    fs.symlinkSync(at(hub, 'uploads/s-ff/p5.png'), at(cell, 'uploads/s-ff/p5.png'));
    put(cell, `data/${blob('bytes of work')}`, 'bytes of wOrk');
    put(hub, 'data/transcripts/s-hub.jsonl', `${JSON.stringify({ text: `/api/uploads/s-ff/p4.png and ${id('person')}` })}\n`);
    put(hub, 'data/transcripts/s-ff.jsonl', shows('p6'));
    fs.linkSync(at(hub, 'uploads/s-ff/p2.png'), path.join(base, 'snapshot'));

    const { kinds, examples } = await planH4Originals(hub, cell);
    assert.deepEqual([kinds.pictures.free, kinds.pictures.bytesLinkedElsewhere], [t('nobody names me'), 'nobody names me'.length]);
    assert.deepEqual(kinds.pictures.kept, { sharedSession: t('both'), differs: t('picture one'), notInCell: t('copied, then lost', "the portal's own", 'whose?'), portalNames: t('the portal shows me'), copyNotReadable: t('linked back'), movedChatNames: t('a moved chat shows me') });
    assert.deepEqual(examples.keptForMovedChats.map((e) => e.mainPortalLink), ['/api/uploads/s-ff/p6']);
    assert.deepEqual([kinds.attachments.free, kinds.attachments.kept.differs, kinds.attachments.kept.portalNames], [t(), t('bytes of work'), t('bytes of person')], 'the twin keeps the file');
  });

  it('lists report media of Final Factory\'s requests, never what the main portal has or names', async () => {
    live();
    put(cell, 'data/work.json', { seq: 100, items: [{ ...WORK.items[1], reviewTopics: ['belts'] }] });
    put(hub, 'data/work.json', { seq: 100, items: [{ ...WORK.items[0], reviewTopics: ['shared-look'] }] });
    review('w91-look/a.png', 'free');
    review('w91-look/.preview/b.webm.mp4', 'preview');
    review('belts/c.png', 'by its topic');
    review('w91-look/cells.png', 'named by its path in the cell');
    review('w91-look/named one.png', 'named');
    review('w91-look/link.png', 'linked');
    review('w91-more/d.png', 'folder named');
    review('w91-look/changed.png', 'one', 'two');
    review('w91-look/only.png', 'only here', false);
    review('w90-look/e.png', 'the portal\'s');
    review('shared-look/f.png', 'the portal\'s too');
    review('mystery/g.png', 'whose');
    review(`w91-look/${TOMBSTONE}`, '{}');
    put(hub, 'data/transcripts/s-hub.jsonl', `${JSON.stringify({ text: '![x](/srv/fff/review/w91-look/named one.png) and /srv/fff/projects/final-factory/review/w91-look/cells.png, see review/w91-more/' })}\n`);
    put(hub, 'data/reports/r2/rev-1.md', `![y](/api/image?path=${encodeURIComponent('/srv/fff/review/w91-look/link.png')})`);
    const { kinds, plan } = await planH4Originals(hub, cell);
    assert.deepEqual(planOf(plan).files.filter((f) => f.kind === 'review').map((f) => f.rel).sort(), ['belts/c.png', 'w91-look/.preview/b.webm.mp4', 'w91-look/a.png']);
    assert.deepEqual(kinds.review.kept, { portalNames: t('named by its path in the cell', 'named', 'linked', 'folder named'), differs: t('one'), notInCell: t('only here'), sharedSession: t("the portal's", "the portal's too"), unknownOwner: t('whose') });
    const done = await freeBeside(new AttachmentStore(path.join(hub, 'data')), { plan });
    assert.deepEqual(done.removed.review, kinds.review.free);
    assert.ok(!fs.existsSync(path.join(hub, 'review/w91-look/a.png')) && fs.existsSync(path.join(cell, 'review/w91-look/a.png')) && fs.existsSync(path.join(hub, 'review/w91-look/link.png')));
  });

  it('reads a review path out of a text as widely as it can', () => {
    const names = reviewNames(new Set(['w1-a/shot.png.', 'w2-b', 'w3-c/long', 'w4-d/clip.webm:12', 'w']));
    for (const f of ['w1-a/shot.png', 'w2-b/x/y.png', 'w3-c/long name.png', 'w4-d/clip.webm', 'w4-d/.preview/clip.webm.mp4']) assert.ok(names(f), f);
    for (const f of ['w1-a/other.png', 'w2-bb/x.png', 'w5/x.png']) assert.ok(!names(f), f);
  });

  it('works in batches, leaves what the main portal names since, and stops at the first file that is not as planned', async () => {
    live();
    for (const n of [1, 2, 3, 4, 5]) review(`w91-look/${n}.png`, `shot ${n}`);
    const portal = new AttachmentStore(path.join(hub, 'data'));
    const { plan } = await planH4Originals(hub, cell);
    const left = () => [1, 2, 3, 4, 5].filter((n) => fs.existsSync(path.join(hub, `review/w91-look/${n}.png`)));
    const one = await freeBeside(portal, { plan, batch: { bytes: 1000, files: 2 } });
    assert.deepEqual([one.batches, one.removed.review, one.left, left()], [1, t('shot 1', 'shot 2'), t('shot 3', 'shot 4', 'shot 5'), [3, 4, 5]]);
    put(hub, 'data/transcripts/s-hub.jsonl', `${JSON.stringify({ text: 'review/w91-look/3.png' })}\n`);
    put(cell, 'review/w91-look/4.png', 'shot X');
    const two = await freeBeside(portal, { plan, batches: 9, batch: { bytes: 6, files: 9 } });
    assert.deepEqual([two.namedSince, two.bytes, two.stopped?.file, left()], [1, 0, path.join(hub, 'review/w91-look/4.png'), [3, 4, 5]]);
    // Both changed alike: not what was planned either.
    put(hub, 'review/w91-look/4.png', 'shot X');
    assert.match((await freeBeside(portal, { plan })).stopped!.why, /since the plan/);
    fs.rmSync(path.join(cell, 'review/w91-look/4.png'));
    assert.match((await freeBeside(portal, { plan })).stopped!.why, /no such file/);
    assert.deepEqual(left(), [3, 4, 5]);
    assert.deepEqual(logged().map((l) => l.state), ['removing', 'removing', 'removed', 'removed']);
  });

  it('lists identical chats and never deletes one', async () => {
    live();
    for (const root of [hub, cell]) {
      put(root, 'home/.claude/projects/-w/c1.jsonl', 'the same chat');
      put(root, 'data/transcripts/s-same.jsonl', 'same\n');
    }
    put(hub, 'home/.claude/projects/-w/c2.jsonl', 'chat a');
    put(cell, 'home/.claude/projects/-w/c2.jsonl', 'chat b');
    const list = await planH4Originals(hub, cell);
    assert.deepEqual([list.chats.files, list.chats.deleted], [2, 0]);
    assert.deepEqual(planOf(list.plan).chats.map((c) => [c.rel, c.sha256]), [['home/.claude/projects/-w/c1.jsonl', shaOf('the same chat')], ['data/transcripts/s-same.jsonl', shaOf('same\n')]]);
    await freeBeside(new AttachmentStore(path.join(hub, 'data')), { plan: list.plan });
    assert.ok(fs.existsSync(path.join(hub, 'home/.claude/projects/-w/c1.jsonl')) && has(hub, 'transcripts/s-same.jsonl'));
  });

  it('deletes nothing beside another clean-up, a history it cannot read, a damaged plan or a main portal that does not answer', async () => {
    live();
    await copied();
    const { plan } = await planH4Originals(hub, cell);
    const was = withoutPlans(hub);
    const free = (o = {}) => freeH4Originals(hub, cell, { plan, by: 'ben', waitMs: 30, pollMs: 5, ...o });
    for (const root of [hub, cell]) {
      const release = takeMediaLock(path.join(root, 'data'), 'media clean-up')!;
      await assert.rejects(free(), /media clean-up .* is deleting files/);
      release();
    }
    put(hub, 'data/transcripts/s-hub.jsonl.gz', 'not a gz');
    assert.equal((await planH4Originals(hub, cell)).unreadableHistories, 1);
    await assert.rejects(free(), /do not unpack/);
    fs.rmSync(at(hub, 'transcripts/s-hub.jsonl.gz'));
    await assert.rejects(free({ plan: '../../x' }), /no plan's id/);
    const bad = planOf(plan);
    const out = '20260101T000000Z-bbbbbb';
    put(hub, `data/${DUPLICATES_DIR}/plan-${out}.json`, { ...bad, id: out, files: [{ ...bad.files[0], rel: '../state.json' }] });
    await assert.rejects(free({ plan: out }), /damaged/);
    assert.deepEqual(withoutPlans(hub), was);
    await assert.rejects(free(), /is it running/);
    assert.deepEqual(fs.readdirSync(at(hub, 'attachments/import')), []);
    assert.ok(new AttachmentStore(path.join(hub, 'data')).get(id('work')) && has(hub, blob('bytes of work')) && !has(hub, MEDIA_LOCK));
    // While the list waits, neither an undo nor a rollback runs.
    put(hub, `data/attachments/import/x${FREED_SUFFIX}/list.json`, { forget: [] });
    assert.throws(() => undoH4Files(hub, cell), /in a few minutes/);
    assert.throws(() => joinH4Cell(hub, cell, { onCopy: true }), /has not yet dropped/);
  });

  it('finds a name in whatever form the main portal keeps it, in its chats, data and its agents\' own histories', async () => {
    live();
    const uuid = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-${String(n).repeat(12)}`;
    for (let n = 1; n <= 9; n++) put(hub, `data/uploads/s-ff/${uuid(n)}.png`, `picture ${n}`);
    for (const n of ['path', 'upper', 'twice', 'json', 'bare']) review(`w91-look/${n}-shot.png`, n);
    review('w91-other/free-shot.png', 'free');
    await copied();
    const MB = 1024 * 1024;
    put(hub, 'data/transcripts/s-hub.jsonl', [`/srv/fff/data/uploads/s-ff/${uuid(1)}.png`, uuid(2).toUpperCase(), JSON.stringify(JSON.stringify({ t: `a\n${id('work')}` }))].join('\n'));
    put(hub, 'data/transcripts/s-hub.jsonl.gz', zlib.gzipSync(`${' '.repeat(MB - 10)}${uuid(3)}`));
    put(hub, 'data/some-new-store/x.bin', Buffer.concat([Buffer.from([0, 255]), Buffer.from(uuid(4))]));
    put(hub, 'home/.claude/projects/-w/c.jsonl', uuid(5));
    put(base, 'elsewhere/n.txt', uuid(6));
    fs.symlinkSync(path.join(base, 'elsewhere'), at(hub, 'linked'));
    put(hub, 'data/notes.json', { a: `D:\\review\\w91-look\\path-shot.png`, b: 'REVIEW/W91-LOOK/UPPER-SHOT.PNG', c: encodeURIComponent(encodeURIComponent('/review/w91-look/twice-shot.png')), e: 'see bare-shot.png' });
    put(hub, 'data/raw.json', '"review\\/w91-look\\/json-shot.png"');
    const { kinds, plan } = await planH4Originals(hub, cell);
    const rels = planOf(plan).files.map((f) => f.rel);
    for (const n of [1, 2, 3, 4, 5, 6]) assert.ok(!rels.includes(`s-ff/${uuid(n)}.png`), `picture ${n}`);
    for (const n of [7, 8, 9]) assert.ok(rels.includes(`s-ff/${uuid(n)}.png`), `picture ${n}`);
    assert.deepEqual(rels.filter((r) => r.startsWith('w91')), ['w91-other/free-shot.png']);
    assert.deepEqual([kinds.pictures.kept.agentNames, kinds.attachments.kept.portalNames], [t('picture 5'), t('bytes of work')]);
  });

  it('finds every key at once, over the border of two pieces and inside another', () => {
    const s = new KeySearch(['abc', 'bc', 'c.png', 'ABCD']);
    const got = new Set<string>();
    let state = 0;
    for (const piece of ['xxaB', 'cD', ' zc.', 'PNG']) state = s.feed(Buffer.from(piece), state, (k) => got.add(k));
    assert.deepEqual([...got].sort(), ['abc', 'abcd', 'bc', 'c.png']);
    assert.equal(new KeySearch([]).feed(Buffer.from('abc'), 0, () => assert.fail()), 0);
  });

  it('a file replaced between the reading and its deletion stays, and so does one whose copy changes', async () => {
    live();
    for (const n of [1, 2]) review(`w91-look/${n}.png`, `shot ${n}`);
    const [first, second] = [1, 2].map((n) => path.join(hub, `review/w91-look/${n}.png`));
    const { plan } = await planH4Originals(hub, cell);
    const portal = new AttachmentStore(path.join(hub, 'data'));
    const during = async (when: (from: string) => void) => {
      const rename = fs.renameSync;
      (fs as any).renameSync = (a: string, b: string) => {
        if (String(b).includes(ASIDE)) when(a);
        return rename(a, b);
      };
      try {
        return await freeBeside(portal, { plan });
      } finally {
        (fs as any).renameSync = rename;
      }
    };
    // At the very last moment: what is moved aside is not what was read.
    const one = await during(() => {
      fs.writeFileSync(`${first}.new`, 'SHOT 1');
      fs.linkSync(`${first}.new`, `${first}.x`);
      fs.rmSync(first);
      fs.linkSync(`${first}.new`, first);
    });
    assert.match(one.stopped!.why, /changed since it was read/);
    assert.equal(fs.readFileSync(first, 'utf8'), 'SHOT 1');
    assert.ok(fs.existsSync(second));
    put(hub, 'review/w91-look/1.png', 'shot 1');
    const two = await during((a) => a === first && put(cell, 'review/w91-look/2.png', 'shot 2!'));
    assert.deepEqual([two.stopped?.file, two.removed.review.files], [second, 1]);
    assert.equal(fs.readFileSync(second, 'utf8'), 'shot 2');
    assert.deepEqual(logged().filter((l) => l.state === 'removed').map((l) => l.file), [first], 'the log claims no more than went');
  });

  it('killed between moving a file aside and deleting it, the next run puts it back first', async () => {
    live();
    review('w91-look/1.png', 'shot 1');
    const { plan } = await planH4Originals(hub, cell);
    const file = path.join(hub, 'review/w91-look/1.png');
    const rm = fs.rmSync;
    (fs as any).rmSync = (f: string, o: object) => {
      if (String(f).includes(ASIDE)) throw new Error('killed');
      return rm(f, o);
    };
    const portal = new AttachmentStore(path.join(hub, 'data'));
    await assert.rejects(freeBeside(portal, { plan }), /killed/).finally(() => ((fs as any).rmSync = rm));
    assert.ok(!fs.existsSync(file));
    // The main portal shows it by now.
    put(hub, 'data/transcripts/s-hub.jsonl', 'review/w91-look/1.png');
    assert.equal((await freeBeside(portal, { plan })).namedSince, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), 'shot 1');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['1.png']);
  });

  it('what any cut off run left aside goes back first, by a list or a deletion; another file in its place stops both', async () => {
    live();
    for (const n of [1, 2]) review(`w91-look/${n}.png`, `shot ${n}`);
    const { plan } = await planH4Originals(hub, cell);
    const portal = new AttachmentStore(path.join(hub, 'data'));
    const file = path.join(hub, 'review/w91-look/1.png');
    const aside = at(hub, `${DUPLICATES_DIR}/aside/review/w91-look/1.png`);
    const cutOff = () => {
      fs.mkdirSync(path.dirname(aside), { recursive: true });
      fs.renameSync(file, aside);
    };
    cutOff();
    const again = await planH4Originals(hub, cell);
    assert.deepEqual([again.kinds.review.free, fs.existsSync(aside)], [t('shot 1', 'shot 2'), false]);
    // Cut off after it was put back: both names are the same file.
    cutOff();
    fs.linkSync(aside, file);
    await planH4Originals(hub, cell);
    assert.ok(fs.existsSync(file) && !fs.existsSync(aside));
    // Written again since, with other bytes: neither goes.
    cutOff();
    fs.writeFileSync(file, 'another');
    await assert.rejects(planH4Originals(hub, cell), /another file took its place/);
    await assert.rejects(freeBeside(portal, { plan }), /another file took its place/);
    assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.readFileSync(aside, 'utf8')], ['another', 'shot 1']);
    // The same bytes: one is enough.
    fs.writeFileSync(file, 'shot 1');
    const done = await freeBeside(portal, { plan });
    assert.deepEqual([done.removed.review, done.stopped, fs.existsSync(aside)], [t('shot 1', 'shot 2'), undefined, false]);
  });

  it('keeps what a report page, an agent folder or an attachment\'s own path names, and all of a topic whose page stays', async () => {
    live();
    put(hub, 'data/work.json', { seq: 100, items: [{ ...WORK.items[0], reviewTopics: ['shared-look'] }] });
    put(cell, 'data/work.json', { seq: 100, items: [{ ...WORK.items[1], reviewTopics: ['tour', 'going'] }] });
    for (const n of ['by-page', 'by-agent', 'free']) review(`w91-look/${n}-shot.png`, n);
    put(hub, 'review/shared-look/index.html', '<img src="../w91-look/by-page-shot.png">');
    put(hub, 'agents/a/notes.md', 'by-agent-shot.png');
    review('tour/index.html', '<img src=x>', '<img src=y>');
    review('tour/x-shot.png', 'of the page');
    review('going/index.html', '<img src=z>');
    review('going/z-shot.png', 'goes with its page');
    await copied();
    put(hub, 'data/transcripts/s-hub.jsonl', `/srv/fff/data/${blob('bytes of work')}`);
    const { kinds, plan } = await planH4Originals(hub, cell);
    assert.deepEqual(planOf(plan).files.filter((f) => f.kind === 'review').map((f) => f.rel).sort(), ['going/index.html', 'going/z-shot.png', 'w91-look/free-shot.png']);
    assert.deepEqual([kinds.review.kept.agentNames, kinds.attachments.kept.portalNames], [t('by-agent'), t('bytes of work')]);
  });

  it('an undo runs though a deletion was cut off before its list was in place', async () => {
    live();
    await copied();
    put(hub, `data/attachments/import/.x${FREED_SUFFIX}/${IMPORT_LIST}`, { forget: [id('work')] });
    undoH4Files(hub, cell);
    put(hub, `data/attachments/import/x${FREED_SUFFIX}/${IMPORT_LIST}`, { forget: [id('work')] });
    assert.throws(() => undoH4Files(hub, cell), /just dropping its originals/);
  });

  it('on a full disk a clean-up goes on without the lock, unless another holds it', () => {
    const dir = at(hub, '');
    const release = takeMediaLock(dir, 'free-originals')!;
    const write = fs.writeFileSync;
    (fs as any).writeFileSync = () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); };
    try {
      assert.match((takeToClean(dir, 'media') as { held: string }).held, /^free-originals/);
      release();
      assert.deepEqual(takeToClean(dir, 'media'), { lock: '' });
      // One whose process is dead holds nothing.
      write(at(hub, MEDIA_LOCK), JSON.stringify({ who: 'free-originals', pid: spawnSync(process.execPath, ['-e', '0']).pid, at: new Date().toISOString() }));
      assert.deepEqual(takeToClean(dir, 'media'), { lock: '' });
    } finally {
      (fs as any).writeFileSync = write;
    }
  });

  it('while it works no undo and no rollback runs, and it stops when one is under way', async () => {
    live();
    await copied();
    const { plan } = await planH4Originals(hub, cell);
    const portal = new AttachmentStore(path.join(hub, 'data'));
    const said: string[] = [];
    const asOwner = <T>(fn: () => T): T => {
      const v = fn();
      if (!said.length && has(hub, MEDIA_LOCK)) for (const f of [() => undoH4Files(hub, cell), () => joinH4Cell(hub, cell)]) try { f(); said.push('ran'); } catch (e) { said.push((e as Error).message); }
      return v;
    };
    const done = await freeOriginals(hub, cell, { plan, by: 'ben', pollMs: 5, asOwner, ownerOf: sessionSides(hub, cell), batch: { bytes: 5, files: 1 } });
    assert.equal(said.length, 2);
    for (const s of said) assert.match(s, /free-originals .* is deleting files/);
    assert.equal(done.batches, 1);
    const was = withoutPlans(hub);
    for (const f of ['migrate-h4.mutating', 'migrate-h4.request']) {
      put(hub, `data/${f}`, '{}');
      await assert.rejects(freeBeside(portal, { plan }), /under way/);
      fs.rmSync(at(hub, f));
    }
    put(cell, `data/attachments/import/x/${IMPORT_LIST}`, { forget: [id('work')] });
    await assert.rejects(freeBeside(portal, { plan }), /has yet to drop/);
    await assert.rejects(planH4Originals(hub, cell), /has yet to drop/);
    fs.rmSync(at(cell, 'attachments/import/x'), { recursive: true });
    assert.deepEqual(withoutPlans(hub), was);
  });

  it('refuses a plan that is old or of another computer, a cell that expires its files, and report media elsewhere; leaves what is no longer Final Factory\'s alone', async () => {
    live();
    await copied();
    review('w91-look/1.png', 'shot 1');
    review('w90-own/x.png', "the portal's");
    const { plan } = await planH4Originals(hub, cell);
    const portal = new AttachmentStore(path.join(hub, 'data'));
    const good = planOf(plan);
    const edited = (o: object) => put(hub, `data/${DUPLICATES_DIR}/plan-${plan}.json`, { ...good, ...o });
    const was = withoutPlans(hub);
    edited({ host: 'elsewhere' });
    await assert.rejects(freeBeside(portal, { plan }), /another computer/);
    edited({ at: new Date(Date.now() - 8 * 86_400_000).toISOString() });
    await assert.rejects(freeBeside(portal, { plan }), /older than 7 days/);
    edited({ at: new Date(Date.now() + 3_600_000).toISOString() });
    await assert.rejects(freeBeside(portal, { plan }), /dated in the future/);
    edited({});
    for (const dataGuard of [{ deleteChats: true }]) {
      const cfg = JSON.parse(fs.readFileSync(path.join(cell, 'config/config.json'), 'utf8'));
      put(cell, 'config/config.json', { ...cfg, dataGuard });
      await assert.rejects(freeBeside(portal, { plan }), /data guard may delete old chats/);
      put(cell, 'config/config.json', cfg);
    }
    for (const days of [{ cleanup: { mediaDays: 14 } }, {}]) {
      const cfg = JSON.parse(fs.readFileSync(path.join(cell, 'config/config.json'), 'utf8'));
      put(cell, 'config/config.json', { ...cfg, hostGuard: days });
      await assert.rejects(freeBeside(portal, { plan }), /would be the only one/);
      put(cell, 'config/config.json', cfg);
    }
    const cfg = JSON.parse(fs.readFileSync(path.join(hub, 'config/config.json'), 'utf8'));
    put(hub, 'config/config.json', { ...cfg, review: { root: path.join(base, 'media') } });
    await assert.rejects(planH4Originals(hub, cell), /a rollback would not bring it back/);
    await assert.rejects(freeBeside(portal, { plan }), /a rollback would not bring it back/);
    put(hub, 'config/config.json', cfg);
    assert.deepEqual(withoutPlans(hub), was);

    // A plan someone added the portal's own to.
    put(cell, 'data/uploads/s-both/b1.png', 'both');
    edited({ files: [...good.files, { kind: 'pictures', rel: 's-both/b1.png', bytes: 4, sha256: shaOf('both') }, { kind: 'review', rel: 'w90-own/x.png', bytes: 12, sha256: shaOf("the portal's") }] });
    const done = await freeBeside(portal, { plan });
    assert.deepEqual([done.ownerSince, done.stopped, done.removed.review], [2, undefined, t('shot 1')]);
    assert.ok(has(hub, 'uploads/s-both/b1.png') && fs.existsSync(path.join(hub, 'review/w90-own/x.png')));
  });

  it('a main portal that cannot save its index drops nothing, then or later', async () => {
    const store = new AttachmentStore(path.join(hub, 'data'));
    const list = `data/attachments/import/x${FREED_SUFFIX}/${IMPORT_LIST}`;
    put(hub, list, { forget: [id('work')] });
    const write = (store as any).writeIndex;
    (store as any).writeIndex = async () => { throw new Error('disk full'); };
    await store.takeImports();
    assert.ok(store.get(id('work')));
    (store as any).writeIndex = write;
    fs.rmSync(path.join(hub, path.dirname(list)), { recursive: true });
    await store.pruneSoon();
    assert.ok(new AttachmentStore(path.join(hub, 'data')).get(id('work')) && has(hub, blob('bytes of work')));
    put(hub, list, { forget: [id('work')] });
    assert.equal((await store.takeImports()).forgotten, 1);
  });

  it('the cell keeps its clean-up off after an undo while it has the only copy', async () => {
    live();
    put(hub, `data/${DUPLICATES_DIR}/${REMOVED_LOG}`, '{}\n');
    const r = spawnSync(process.execPath, [path.join(import.meta.dirname, 'h4CopyFiles.ts'), hub, cell, '--undo'], { encoding: 'utf8' });
    assert.match(JSON.stringify(JSON.parse(r.stdout).settings), /only copy/, r.stderr);
  });

  it('one holds the deletion lock at a time; a dead or old holder does not keep it', () => {
    const dir = at(hub, '');
    const release = takeMediaLock(dir, 'one')!;
    assert.equal(takeMediaLock(dir, 'two'), undefined);
    release();
    put(hub, `data/${MEDIA_LOCK}`, { who: 'dead', pid: spawnSync(process.execPath, ['-e', '0']).pid, at: new Date().toISOString() });
    const next = takeMediaLock(dir, 'two')!;
    release(); // the first one's again: not its lock any more
    assert.ok(has(hub, MEDIA_LOCK));
    next();
    put(hub, `data/${MEDIA_LOCK}`, { who: 'old', pid: process.pid, at: new Date(Date.now() - 7 * 3_600_000).toISOString() });
    takeMediaLock(dir, 'three')!();
    assert.ok(!has(hub, MEDIA_LOCK));
  });

  it('refuses, writing nothing, without a marked split; the command prints counts, and names only when asked', () => {
    live();
    const run = (...a: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, 'h4CopyFiles.ts'), hub, cell, ...a], { encoding: 'utf8' });
    const plain = run();
    assert.equal(JSON.parse(plain.stdout).pictures.missing, 2, plain.stderr);
    assert.ok(!plain.stdout.includes('s-ff'));
    assert.ok(JSON.parse(run('--missing').stdout).missing.pictures.includes('s-ff/lost'));
    const originals = JSON.parse(run('--originals').stdout);
    assert.deepEqual([originals.action, originals.freed, originals.bytes], ['free-originals', false, 0]);
    assert.equal(run('--apply', '--undo').status, 2);
    assert.equal(run('--free-originals').status, 2);
    assert.equal(run('--free-originals', originals.plan, 'ben', '0').status, 2);
    assert.equal(run('--free-originals', '20260101T000000Z-aaaaaa', 'ben').status, 1);
    assert.deepEqual(JSON.parse(run('--free-originals', originals.plan, 'ben').stdout).left, { files: 0, bytes: 0 });
    assert.ok(!has(cell, COPIED_FILE));
    fs.rmSync(at(hub, H4_REPORT));
    const was = tree(base);
    for (const flag of [['--apply'], ['--undo'], ['--originals'], ['--free-originals', originals.plan, 'ben']]) assert.equal(run(...flag).status, 1);
    assert.deepEqual(tree(base), was);
  });

  it('tells recent files that are nowhere from old ones', async () => {
    const event = (t: string, text: string, ...images: string[]) => `${JSON.stringify({ kind: 'user', text, images: images.map((i) => ({ id: i, mediaType: 'image/png' })), seq: 1, t })}\n`; // as store.ts writes it
    const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    put(cell, 'data/transcripts/s-ff.jsonl', event(day(40), `old ${id('ancient')}`, 'p1', 'oldpic') + event(day(5), `new ${id('new')} /api/uploads/s-ff/newurl`, 'p1', 'newpic') + `${JSON.stringify({ seq: 9, t: day(3), text: id('first') })}\n`);
    const { items } = JSON.parse(read(cell, 'work.json')) as { items: object[] };
    put(cell, 'data/work.json', { items: [...items, { id: 'w92', title: 'belts', status: 'active', brief: id('open') }, { id: 'w93', status: 'done', brief: id('closed') }] });
    const state = JSON.parse(read(cell, 'state.json')) as { sessions: object[] };
    put(cell, 'data/state.json', { ...state, sessions: [...state.sessions, { id: 's-wait', status: 'idle', waitingOn: { at: '2026-11-20T00:00:00Z', who: 'x', about: '/api/uploads/s-ff/card' } }] });
    const mock = path.join('review', 'w5475-mocks', `map-${id('open')}-1080.png`);
    put(cell, mock, 'a copy');
    put(cell, 'review/w5475-mocks/other-att_zzzzzzzzzzzz.png', 'not missing');
    const { counts, missing, copiesInReview } = await checkH4CopyFiles(hub, cell);
    assert.deepEqual(copiesInReview, { [id('open')]: path.join(cell, mock) });
    assert.deepEqual(missing.recent, [`${id('first')}: chat s-ff`, `${id('new')}: chat s-ff`, `${id('open')}: request w92 (active: belts), in its brief`, 's-ff/card: waiting card of s-wait (idle, since 2026-11-20T00:00:00Z)', 's-ff/newpic: chat s-ff', 's-ff/newurl: chat s-ff']);
    assert.equal(counts.recent.picturesMissing, 3);
    assert.equal(counts.recent.attachmentsMissing, 3);
    for (const x of [id('ancient'), id('closed')]) assert.ok(missing.attachments.includes(x), x);
    assert.ok(missing.pictures.includes('s-ff/oldpic'));
  });

  /** The cell's running portal, as far as its settings go. */
  function portal(config: object) {
    put(cell, 'config/config.json', config);
    const file = path.join(cell, 'config', 'config.json');
    const cfg = { attachments: {}, hostGuard: { cleanup: { mediaDays: 14 } } } as any;
    const timer = setInterval(() => void takeKeepRequest(path.join(cell, 'data'), (key, v) => void setAppConfig(file, cfg, key, v)), 20);
    return { cfg, saved: () => JSON.parse(fs.readFileSync(file, 'utf8')), stop: () => clearInterval(timer) };
  }

  it('the command stops the running portal’s clean-up first, and its undo puts the settings back', async () => {
    const p = portal({ port: 7412, attachments: { maxMB: 50 } });
    const run = (flag: string) =>
      new Promise<any>((resolve, reject) => {
        const c = spawn(process.execPath, [path.join(import.meta.dirname, 'h4CopyFiles.ts'), hub, cell, flag]);
        let [out, err] = ['', ''];
        c.stdout.on('data', (d) => (out += d));
        c.stderr.on('data', (d) => (err += d));
        c.on('close', (code) => (code ? reject(new Error(err)) : resolve(JSON.parse(out))));
      });
    try {
      const done = await run('--apply');
      assert.deepEqual([done.settings.before, done.copied], [{ 'hostGuard.cleanup.mediaDays': null, 'attachments.retentionDays': null }, { pictures: 4, attachments: 3 }]);
      assert.deepEqual([p.cfg.hostGuard.cleanup.mediaDays, p.cfg.attachments.retentionDays], [0, 3650], 'in the running portal');
      assert.deepEqual(p.saved().attachments, { maxMB: 50, retentionDays: 3650 });
      await run('--apply'); // again: what was recorded first stays
      assert.equal((await run('--undo')).pictures, 4);
      assert.deepEqual([p.cfg.hostGuard.cleanup.mediaDays, p.cfg.attachments.retentionDays], [undefined, undefined]);
      assert.deepEqual([p.saved().attachments, p.saved().hostGuard?.cleanup?.mediaDays], [{ maxMB: 50 }, undefined]);
      assert.ok(!has(cell, KEEP_RECORD));
    } finally {
      p.stop();
    }
  });

  it('a portal that does not answer is not waited for forever; a setting changed since stays', async () => {
    put(cell, 'config/config.json', { attachments: { retentionDays: 60 } });
    await assert.rejects(keepCellFiles(cell, { waitMs: 50, pollMs: 10 }), /did not change its clean-up settings/);
    assert.ok(!has(cell, KEEP_REQUEST));
    const p = portal({ attachments: { retentionDays: 60 } });
    try {
      await keepCellFiles(cell, { pollMs: 10 });
      setAppConfig(path.join(cell, 'config', 'config.json'), p.cfg, 'hostGuard.cleanup.mediaDays', 7);
      assert.deepEqual(await releaseCellFiles(cell, { pollMs: 10 }), { putBack: { 'attachments.retentionDays': 60 } });
      assert.equal(p.saved().hostGuard.cleanup.mediaDays, 7);
      put(cell, `data/${KEEP_REQUEST}`, { port: 1, 'attachments.retentionDays': 'x' });
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual([p.saved().port, p.saved().attachments.retentionDays, has(cell, KEEP_REQUEST)], [undefined, 60, false]);
    } finally {
      p.stop();
    }
  });

  it('stops, leaving no half copy, when the disk is short', async () => {
    const real = fs.statfsSync;
    (fs as any).statfsSync = () => ({ bavail: 1, bsize: 4096 });
    try {
      await assert.rejects(copyH4Files(hub, cell, { ownerOf: () => 'ff' }), /must stay free/);
    } finally {
      (fs as any).statfsSync = real;
    }
    assert.ok(!has(cell, COPIED_FILE) && !has(cell, 'attachments'));
  });

  it('w11874: takeKeepRequest uses async fs.promises without sync fs calls and guards against overlapping calls', async () => {
    const dataDir = path.join(cell, 'data');
    const syncMethods = ['existsSync', 'readFileSync', 'rmSync'] as const;
    const originals = new Map<string, unknown>();
    let syncHits: string[] = [];
    for (const m of syncMethods) {
      originals.set(m, (fs as any)[m]);
      (fs as any)[m] = (...args: unknown[]) => {
        syncHits.push(m);
        return (originals.get(m) as (...a: unknown[]) => unknown)(...args);
      };
    }
    try {
      // Missing file returns false without throwing.
      assert.equal(await takeKeepRequest(dataDir, () => {}), false);
      assert.deepEqual(syncHits, [], 'missing-file poll must not call sync fs methods');
    } finally {
      for (const m of syncMethods) (fs as any)[m] = originals.get(m);
    }

    put(cell, `data/${KEEP_REQUEST}`, { 'hostGuard.cleanup.mediaDays': 0, 'attachments.retentionDays': 3650 });
    const applied: [string, number | null][] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    syncHits = [];
    for (const m of syncMethods) {
      (fs as any)[m] = (...args: unknown[]) => {
        syncHits.push(m);
        return (originals.get(m) as (...a: unknown[]) => unknown)(...args);
      };
    }
    try {
      const first = takeKeepRequest(dataDir, async (k, v) => {
        applied.push([k, v]);
        await gate;
      });
      // Second overlapping call on the same dataDir is skipped by the re-entrancy guard.
      const second = takeKeepRequest(dataDir, (k, v) => {
        applied.push([`overlap:${k}`, v]);
      });
      assert.equal(await second, false);
      release();
      assert.equal(await first, true);
      assert.deepEqual(syncHits, [], `takeKeepRequest must not call sync fs methods on the event loop: ${syncHits.join(', ')}`);
    } finally {
      for (const m of syncMethods) (fs as any)[m] = originals.get(m);
    }
    assert.deepEqual(applied, [
      ['hostGuard.cleanup.mediaDays', 0],
      ['attachments.retentionDays', 3650],
    ]);
    assert.ok(!has(cell, KEEP_REQUEST));
  });

  it('w11874: takeImports runs off the event loop without sync fs calls and serializes overlapping passes', async () => {
    const running = new AttachmentStore(path.join(cell, 'data'));
    await running.takeImports(); // drain constructor pass

    const allSync = ['readdirSync', 'readFileSync', 'lstatSync', 'mkdirSync', 'renameSync', 'existsSync', 'realpathSync'] as const;
    const originals = new Map<string, unknown>();
    const syncHits: string[] = [];
    for (const m of allSync) originals.set(m, (fs as any)[m]);
    const watch = (methods: readonly (typeof allSync)[number][]) => {
      syncHits.length = 0;
      for (const m of methods) {
        (fs as any)[m] = (...args: unknown[]) => {
          syncHits.push(m);
          return (originals.get(m) as (...a: unknown[]) => unknown)(...args);
        };
      }
    };
    const restore = () => {
      for (const m of allSync) (fs as any)[m] = originals.get(m);
    };

    try {
      // Empty import/ poll (the periodic 60 s case) makes zero sync fs calls.
      watch(allSync);
      assert.deepEqual(await running.takeImports(), { added: 0, forgotten: 0 });
      assert.deepEqual(syncHits, [], `empty takeImports must not call sync fs methods: ${syncHits.join(', ')}`);
      restore();

      // Active import with overlapping passes: zero sync fs calls in takeImports itself (writeIndex uses fileWrites.offLoop in production).
      await applyH4CopyFiles(hub, cell);
      watch(['readdirSync', 'readFileSync', 'lstatSync', 'mkdirSync', 'realpathSync']);
      const [a, b] = await Promise.all([running.takeImports(), running.takeImports()]);
      assert.equal(a.added + b.added, 3);
      assert.equal(a.forgotten + b.forgotten, 0);
      assert.deepEqual(syncHits, [], `takeImports must not call sync fs methods on the event loop: ${syncHits.join(', ')}`);
    } finally {
      restore();
    }
  });
});

describe('w11564: a new split and its rollback', () => {
  beforeEach(() => {
    put(hub, `data/${W8945_REPORT}`, '# done\n');
    put(hub, `data/${SCRUB_MARKER}`, '{"done":true}');
    put(hub, 'config/config.json', { port: 7410, publicUrl: 'https://hub.example', dataDir: path.join(hub, 'data'), repo: { url: '', basePath: path.join(hub, 'base') } });
    put(hub, 'data/work.json', WORK);
    put(hub, 'data/state.json', STATE);
    put(hub, 'data/vault.json', { v: 1, entries: [] });
    put(hub, 'data/api-keys.json', []);
    put(hub, 'data/timers.json', { timers: [] });
    put(hub, 'data/wakes.json', {});
    put(hub, 'data/transcripts/s-ff.jsonl', shows('p1', 'gone'));
    hubFiles();
  });

  it('the split copies them and says so; the rollback has each once, with both portals’ own', async () => {
    const res = await applyH4Split(hub, cell, { port: 7412, agyOwner: 'hub', onCopy: true, computers: 'none' });
    assert.deepEqual([res.problems, res.files?.copied], [[], { pictures: 5, attachments: 3 }]);
    assert.match(read(hub, H4_REPORT), /Chat pictures copied to the cell: 5; named there and found nowhere: 1/);
    const past = new Date(Date.now() - 60_000);
    for (const rel of Object.keys(tree(hub, cell))) if (!rel.endsWith(H4_REPORT)) fs.utimesSync(path.join(hub, rel), past, past);

    const store = new AttachmentStore(path.join(cell, 'data'));
    await store.takeImports();
    const u = store.begin({ name: 'new.txt', size: 3, session: 's-ff' });
    const { Readable } = await import('node:stream');
    const fresh = (await store.append(u.uploadId, 0, Readable.from([Buffer.from('new')]) as any, 3)).attachment!;
    put(cell, 'data/uploads/s-ff/p9.png', 'since the split');
    put(cell, `data/uploads/s-ff/${TOMBSTONE}`, { 'later.png': { at: '2026-12-26T00:00:00Z', days: 14, bytes: 1 } });
    fileWrites.settleSync();

    joinH4Cell(hub, cell, { onCopy: true });
    const joined = new AttachmentStore(path.join(hub, 'data'));
    for (const n of ['work', 'old', 'person', 'other', 'hubs', 'hidden', 'player']) assert.equal(fs.readFileSync(joined.pathOf(joined.get(id(n))!), 'utf8'), `bytes of ${n}`);
    assert.equal(fs.readFileSync(joined.pathOf(joined.get(fresh.id)!), 'utf8'), 'new');
    assert.equal(joined.usage().files, 9);
    assert.deepEqual(['s-ff/p1.png', 's-hub/h1.png', 's-ff/p9.png'].map((f) => read(hub, `uploads/${f}`)), ['picture one', "the portal's own", 'since the split']);
    assert.deepEqual(Object.keys(JSON.parse(read(hub, `uploads/s-ff/${TOMBSTONE}`))).sort(), ['gone.png', 'later.png']);
  });

  it('a rollback after the originals were freed has every file again', async () => {
    await applyH4Split(hub, cell, { port: 7412, agyOwner: 'hub', onCopy: true, computers: 'none' });
    for (const side of [hub, cell]) put(side, 'review/w91-look/r.png', 'a review picture');
    live();
    const before = tree(at(hub, 'uploads'));
    const past = new Date(Date.now() - 60_000);
    for (const rel of Object.keys(tree(hub, cell))) if (!rel.endsWith(H4_REPORT)) fs.utimesSync(path.join(hub, rel), past, past);
    const store = new AttachmentStore(path.join(cell, 'data'));
    await store.takeImports();
    const portal = new AttachmentStore(path.join(hub, 'data'));
    const timer = setInterval(() => void portal.takeImports(), 20);
    const { plan } = await planH4Originals(hub, cell);
    const done = await freeH4Originals(hub, cell, { plan, by: 'ben', pollMs: 5 }).finally(() => clearInterval(timer));
    assert.ok(done.removed.pictures.files >= 2 && done.removed.attachments.files === 3 && !done.stopped, JSON.stringify(done));
    await portal.pruneSoon();
    fileWrites.settleSync();
    assert.ok(!has(hub, 'uploads/s-ff/p1.png') && !has(hub, blob('bytes of work')));
    assert.ok(!fs.existsSync(path.join(hub, 'review/w91-look/r.png')));

    joinH4Cell(hub, cell, { onCopy: true });
    assert.deepEqual(tree(at(hub, 'uploads')), before);
    assert.equal(fs.readFileSync(path.join(hub, 'review/w91-look/r.png'), 'utf8'), 'a review picture');
    const joined = new AttachmentStore(path.join(hub, 'data'));
    await joined.takeImports();
    for (const n of ['work', 'old', 'person', 'other', 'hubs', 'hidden']) assert.equal(fs.readFileSync(joined.pathOf(joined.get(id(n))!), 'utf8'), `bytes of ${n}`);
  });

  // w11651: the deletion runs only from a command someone types with a plan's id. A caller added anywhere else (a unit, a
  // timer, the update, the portal's start) fails here.
  it('nothing in the portal, its units or its update starts the deletion', () => {
    const repo = path.join(import.meta.dirname, '..');
    const files = ['server', 'deploy', 'scripts'].flatMap((d) => (fs.existsSync(path.join(repo, d)) ? fs.readdirSync(path.join(repo, d), { recursive: true, withFileTypes: true }) : []))
      .filter((e) => e.isFile() && !e.parentPath.includes('node_modules') && !/\.test\.|\.md$/.test(e.name));
    const callers = files.map((e) => path.join(e.parentPath, e.name))
      .filter((f) => /free-originals|cmd_free\b|free(H4)?Originals\b|h4CopyFiles/.test(fs.readFileSync(f, 'utf8').replace(/^\s*(#|\/\/).*$/gm, '')))
      .map((f) => path.relative(repo, f).split(path.sep).join('/')).sort();
    assert.deepEqual(callers, ['deploy/vm/guest/fff-migrate-h4', 'deploy/vm/guest/fff-ops-priv', 'server/h4Chats.ts', 'server/h4CopyFiles.ts', 'server/h4FreeOriginals.ts', 'server/h4Join.ts', 'server/opsWorker.ts'].sort());
    assert.ok(files.some((e) => e.name.endsWith('.timer.in')) && files.some((e) => e.name === 'index.ts'));
  });

  it('a real rollback waits for no deletion and starts only with room for what it brings back', async () => {
    await applyH4Split(hub, cell, { port: 7412, agyOwner: 'hub', onCopy: true, computers: 'none' });
    live();
    put(cell, 'data/uploads/s-ff/p9.png', 'since the split');
    const was = tree(hub);
    const release = takeMediaLock(at(cell, ''), 'free-originals')!;
    assert.throws(() => joinH4Cell(hub, cell), /free-originals .* is deleting files/);
    release();
    const real = fs.statfsSync;
    (fs as any).statfsSync = () => ({ bavail: 1, bsize: 4096 });
    try {
      assert.throws(() => joinH4Cell(hub, cell), /make room first/);
    } finally {
      (fs as any).statfsSync = real;
    }
    assert.deepEqual(tree(hub), was);
  });

  it('a real rollback asks for room only for what it copies, and counts what a dead one had staged as room', async () => {
    await applyH4Split(hub, cell, { port: 7412, agyOwner: 'hub', onCopy: true, computers: 'none' });
    live();
    put(cell, 'data/uploads/s-ff/p9.png', 'since the split');
    const staged = path.join(hub, '.h4-join-dead');
    put(hub, '.h4-join-dead/data/x', 'staged');
    const real = fs.statfsSync;
    (fs as any).statfsSync = () => ({ bavail: fs.existsSync(staged) ? 1 : 1e9, bsize: 4096 });
    try {
      joinH4Cell(hub, cell);
      assert.ok(has(hub, 'uploads/s-ff/p9.png') && !fs.existsSync(staged));
    } finally {
      (fs as any).statfsSync = real;
    }
  });

  it('a real rollback with nothing to copy runs on a full disk', async () => {
    await applyH4Split(hub, cell, { port: 7412, agyOwner: 'hub', onCopy: true, computers: 'none' });
    live();
    const real = fs.statfsSync;
    (fs as any).statfsSync = () => ({ bavail: 1, bsize: 4096 });
    try {
      joinH4Cell(hub, cell);
    } finally {
      (fs as any).statfsSync = real;
    }
    assert.ok(!has(hub, H4_REPORT));
  });

  it('a rollback before the cell took them in, or after an undo, loses none', async () => {
    await applyH4Split(hub, cell, { port: 7412, agyOwner: 'hub', onCopy: true, computers: 'none' });
    undoH4Files(hub, cell);
    joinH4Cell(hub, cell, { onCopy: true });
    const joined = new AttachmentStore(path.join(hub, 'data'));
    await joined.takeImports();
    for (const n of ['work', 'old', 'person', 'other']) assert.equal(fs.readFileSync(joined.pathOf(joined.get(id(n))!), 'utf8'), `bytes of ${n}`);
  });
});
