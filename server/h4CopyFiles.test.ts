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
import { AttachmentStore, type AttachmentRecord } from './attachments.ts';
import { applyH4CopyFiles, checkH4CopyFiles, freeH4Originals } from './h4CopyFiles.ts';
import { H4_REPORT, applyH4Split } from './h4FinalFactoryCell.ts';
import { COPIED_FILE, FREED_SUFFIX, copyH4Files, undoH4Files } from './h4Files.ts';
import { KEEP_RECORD, KEEP_REQUEST, keepCellFiles, releaseCellFiles, takeKeepRequest } from './h4KeepSettings.ts';
import { setAppConfig } from './appConfig.ts';
import { joinH4Cell } from './h4Join.ts';
import { TOMBSTONE } from './mediaRetention.ts';
import { SCRUB_MARKER } from './scrubSecrets.ts';
import { W8945_REPORT } from './w8945PortalLedger.ts';
import { fileWrites } from './writeLane.ts';

let base: string;
let hub: string;
let cell: string;
const NOW = new Date('2026-12-26T12:00:00Z');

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

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11564-'));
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
    assert.deepEqual(counts.cleanUpDays, { mainPortal: { attachments: 30, pictures: 14 }, cell: { attachments: 30, pictures: 14 } });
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

  /** Frees the originals beside a running main portal. */
  async function freeBeside(portal: AttachmentStore) {
    const timer = setInterval(() => void portal.takeImports(), 20);
    try {
      return await freeH4Originals(hub, cell, { apply: true, pollMs: 5 });
    } finally {
      clearInterval(timer);
    }
  }
  const NONE = { notInCell: 0, differs: 0, sharedSession: 0, portalNames: 0, gamePlayer: 0 };

  it('frees the originals the cell has too: only counts unless told to, and never what the portal has or names', async () => {
    const store = new AttachmentStore(path.join(cell, 'data'));
    await applyH4CopyFiles(hub, cell);
    await store.takeImports();
    put(hub, 'data/transcripts/s-hub.jsonl', shows('h1'));
    const was = tree(base);
    const list = await freeH4Originals(hub, cell);
    assert.deepEqual(tree(base), was, 'the list writes nothing');
    assert.deepEqual([list.freed, list.pictures.files, list.pictures.kept, list.attachments.records, list.attachments.files, list.attachments.kept], [false, 2, { ...NONE, sharedSession: 1 }, 3, 3, NONE]);
    assert.equal(list.bytes, 'picture onenobody names me'.length + 'bytes of workbytes of oldbytes of person'.length);

    const portal = new AttachmentStore(path.join(hub, 'data'));
    const done = await freeBeside(portal);
    assert.deepEqual({ ...done, freed: false }, list, 'it does what the list said');
    await portal.pruneSoon();
    for (const f of ['s-ff/p1.png', 's-ff/p2.png']) assert.ok(!has(hub, `uploads/${f}`) && has(cell, `uploads/${f}`), f);
    for (const f of ['s-both/b1.png', 's-hub/h1.png', 's-nobody/n1.png', `s-ff/${TOMBSTONE}`]) assert.ok(has(hub, `uploads/${f}`), f);
    for (const n of ['work', 'old', 'person']) assert.ok(!portal.get(id(n)) && !has(hub, blob(`bytes of ${n}`)) && store.get(id(n)) && has(cell, blob(`bytes of ${n}`)), n);
    for (const n of ['other', 'hubs', 'hidden']) assert.ok(portal.get(id(n)) && has(hub, blob(`bytes of ${n}`)), n);

    const again = await freeBeside(portal);
    assert.deepEqual([again.bytes, again.pictures.gone, again.attachments.gone], [0, 2, 3]);
    // The cell's copy is the only one now.
    const cellWas = tree(at(cell, 'uploads'));
    assert.deepEqual(undoH4Files(hub, cell), { pictures: 2, attachments: 0, changedSince: 0, onlyCopy: 5 });
    await store.takeImports();
    await store.pruneSoon();
    assert.deepEqual(Object.keys(cellWas).filter((f) => !has(cell, `uploads/${f}`)).sort(), [path.join('s-both', 'b1.png'), path.join('s-ff', TOMBSTONE)].sort());
    for (const n of ['work', 'old', 'person']) assert.equal(fs.readFileSync(store.pathOf(store.get(id(n))!), 'utf8'), `bytes of ${n}`);
  });

  it('keeps an original whose copy is gone, differs by a byte or was undone, and one the main portal names or shares', async () => {
    const store = new AttachmentStore(path.join(cell, 'data'));
    const index = JSON.parse(read(hub, 'attachments/index.json')) as { records: AttachmentRecord[] };
    // A record of the portal's own with the same content.
    index.records.push({ ...index.records.find((r) => r.id === id('old'))!, id: id('twin'), source: undefined, session: 's-hub' });
    put(hub, 'data/attachments/index.json', index);
    put(hub, 'data/uploads/s-ff/p3.png', 'copied, then lost');
    put(hub, 'data/uploads/s-ff/p4.png', 'the portal shows me');
    await applyH4CopyFiles(hub, cell);
    assert.equal((await freeH4Originals(hub, cell)).attachments.kept.notInCell, 3, 'copies the cell has not taken in yet do not count');
    await store.takeImports();
    put(cell, 'data/uploads/s-ff/p1.png', 'picture onE');
    fs.rmSync(at(cell, 'uploads/s-ff/p3.png'));
    put(cell, `data/${blob('bytes of work')}`, 'bytes of wOrk');
    put(hub, 'data/transcripts/s-hub.jsonl', `${JSON.stringify({ text: `/api/uploads/s-ff/p4.png and ${id('person')}` })}\n`);
    const linked = path.join(base, 'snapshot');
    fs.linkSync(at(hub, 'uploads/s-ff/p2.png'), linked);

    const portal = new AttachmentStore(path.join(hub, 'data'));
    const done = await freeBeside(portal);
    assert.deepEqual([done.pictures.files, done.pictures.bytesLinkedElsewhere, done.pictures.kept], [1, 'nobody names me'.length, { ...NONE, differs: 1, notInCell: 1, sharedSession: 1, portalNames: 1 }]);
    assert.deepEqual([done.attachments.records, done.attachments.files, done.attachments.kept], [1, 0, { ...NONE, differs: 1, portalNames: 1 }], 'the twin keeps the file');
    await portal.pruneSoon();
    for (const f of ['p1', 'p3', 'p4']) assert.ok(has(hub, `uploads/s-ff/${f}.png`), f);
    for (const n of ['work', 'person', 'twin']) assert.ok(fs.existsSync(portal.pathOf(portal.get(id(n))!)), n);

    put(hub, 'data/uploads/s-ff/p2.png', 'nobody names me');
    undoH4Files(hub, cell);
    const undone = await freeH4Originals(hub, cell);
    assert.deepEqual([undone.bytes, undone.pictures.kept, undone.attachments.kept], [0, NONE, NONE], 'an undone copy frees nothing');
  });

  it('frees nothing beside a history it cannot read, and leaves no list behind when the main portal does not answer', async () => {
    const store = new AttachmentStore(path.join(cell, 'data'));
    await applyH4CopyFiles(hub, cell);
    await store.takeImports();
    put(hub, 'data/transcripts/s-hub.jsonl.gz', 'not a gz');
    const was = tree(hub);
    assert.equal((await freeH4Originals(hub, cell)).unreadableHistories, 1);
    await assert.rejects(freeH4Originals(hub, cell, { apply: true }), /do not unpack/);
    assert.deepEqual(tree(hub), was);
    fs.rmSync(at(hub, 'transcripts/s-hub.jsonl.gz'));
    await assert.rejects(freeH4Originals(hub, cell, { apply: true, waitMs: 30, pollMs: 5 }), /is it running/);
    assert.deepEqual(fs.readdirSync(at(hub, 'attachments/import')), []);
    assert.ok(new AttachmentStore(path.join(hub, 'data')).get(id('work')));
    // While the list waits, neither an undo nor a rollback runs.
    put(hub, `data/attachments/import/x${FREED_SUFFIX}/list.json`, { forget: [] });
    assert.throws(() => undoH4Files(hub, cell), /in a few minutes/);
    assert.throws(() => joinH4Cell(hub, cell, { onCopy: true }), /has not yet dropped/);
  });

  it('refuses, writing nothing, without a marked split; the command prints counts, and names only when asked', () => {
    const run = (...a: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, 'h4CopyFiles.ts'), hub, cell, ...a], { encoding: 'utf8' });
    const plain = run();
    assert.equal(JSON.parse(plain.stdout).pictures.missing, 2, plain.stderr);
    assert.ok(!plain.stdout.includes('s-ff'));
    assert.ok(JSON.parse(run('--missing').stdout).missing.pictures.includes('s-ff/lost'));
    const originals = JSON.parse(run('--originals').stdout);
    assert.deepEqual([originals.action, originals.freed, originals.bytes], ['free-originals', false, 0]);
    assert.equal(run('--apply', '--undo').status, 2);
    assert.ok(!has(cell, COPIED_FILE));
    fs.rmSync(at(hub, H4_REPORT));
    const was = tree(base);
    for (const flag of ['--apply', '--undo', '--originals', '--free-originals']) assert.equal(run(flag).status, 1);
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
    const timer = setInterval(() => takeKeepRequest(path.join(cell, 'data'), (key, v) => void setAppConfig(file, cfg, key, v)), 20);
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
      assert.deepEqual([p.cfg.hostGuard.cleanup.mediaDays, p.cfg.attachments.retentionDays], [14, undefined]);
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
    const before = tree(at(hub, 'uploads'));
    const past = new Date(Date.now() - 60_000);
    for (const rel of Object.keys(tree(hub, cell))) if (!rel.endsWith(H4_REPORT)) fs.utimesSync(path.join(hub, rel), past, past);
    const store = new AttachmentStore(path.join(cell, 'data'));
    await store.takeImports();
    const portal = new AttachmentStore(path.join(hub, 'data'));
    const timer = setInterval(() => void portal.takeImports(), 20);
    const done = await freeH4Originals(hub, cell, { apply: true, pollMs: 5 }).finally(() => clearInterval(timer));
    assert.ok(done.pictures.files >= 2 && done.attachments.records === 3, JSON.stringify(done));
    await portal.pruneSoon();
    fileWrites.settleSync();
    assert.ok(!has(hub, 'uploads/s-ff/p1.png') && !has(hub, blob('bytes of work')));

    joinH4Cell(hub, cell, { onCopy: true });
    assert.deepEqual(tree(at(hub, 'uploads')), before);
    const joined = new AttachmentStore(path.join(hub, 'data'));
    await joined.takeImports();
    for (const n of ['work', 'old', 'person', 'other', 'hubs', 'hidden']) assert.equal(fs.readFileSync(joined.pathOf(joined.get(id(n))!), 'utf8'), `bytes of ${n}`);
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
