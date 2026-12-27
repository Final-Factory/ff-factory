// w8913 S2c (docs/multi-project.md §3.1, §4.7): the admin adds and archives projects, and the hub asks root for each cell
// through a request file that deploy/vm/guest/fffctl `cell apply` answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CELL_PORTS, CELL_ROOT, Projects } from './projects.ts';
import { CellRequests, cellStartView } from './cellRequests.ts';
import { tmpDir } from './testTmp.ts';

const tmp = () => tmpDir('w8913-s2c-');

test('add: a new project gets a local cell on the lowest free port; a used, reserved or bad id is refused', () => {
  const dir = tmp();
  // A record list() leaves out (bad port) still holds its port, and survives the write.
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify({ projects: [{ id: 'old', name: 'Old', cell: { port: CELL_PORTS.first } }, { id: 'odd', name: 'Odd', cell: { port: 1 } }] }));
  const projects = new Projects(dir, () => 'Final Factory');
  const p = projects.add({ id: 'legal', name: '  Legal\u0007 ', by: 'ben', now: new Date('2026-12-08T00:00:00Z') });
  assert.deepEqual(p, { id: 'legal', name: 'Legal', cell: { dir: `${CELL_ROOT}/legal`, port: CELL_PORTS.first + 1 }, createdBy: 'ben', createdAt: '2026-12-08T00:00:00.000Z' });
  assert.deepEqual(projects.cellOf('legal'), { id: 'legal', protocol: 'http:', host: '127.0.0.1', port: CELL_PORTS.first + 1, remote: false, hubRelease: true });
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'projects.json'), 'utf8'));
  assert.deepEqual(raw.projects.map((r: { id: string }) => r.id), ['old', 'odd', 'legal'], 'a record the reader leaves out is kept');
  assert.throws(() => projects.add({ id: 'legal', name: 'Again', by: 'ben' }), /exists already/);
  assert.throws(() => projects.add({ id: 'odd', name: 'Odd', by: 'ben' }), /exists already/);
  assert.throws(() => projects.add({ id: 'final-factory', name: 'FF', by: 'ben' }), /exists already/);
  assert.throws(() => projects.add({ id: 'Bad Id', name: 'Bad', by: 'ben' }), /slug/);
  assert.throws(() => projects.add({ id: 'blank', name: '   ', by: 'ben' }), /name/);
  // The VM's own rules (deploy/vm/guest/fff-cell id_problem): fff-<id> fits useradd, and is none of the VM's names.
  assert.throws(() => projects.add({ id: 'a'.repeat(23), name: 'Long', by: 'ben' }), /at most 22/);
  assert.ok(projects.add({ id: 'a'.repeat(22), name: 'Long enough', by: 'ben' }));
  for (const id of ['ops', 'portal', 'update', 'scott-agent']) assert.throws(() => projects.add({ id, name: 'X', by: 'ben' }), /keeps for itself/, id);
});

test('update: archive takes the tab and the cell away and keeps the record; bringing it back restores both', () => {
  const dir = tmp();
  const projects = new Projects(dir, () => 'Final Factory');
  projects.add({ id: 'legal', name: 'Legal', by: 'ben' });
  const a = projects.update('legal', { archived: true });
  assert.equal(a.archived, true);
  assert.equal(projects.cellOf('legal'), undefined);
  assert.equal(projects.has('legal'), true, 'grants to an archived project are kept');
  const b = projects.update('legal', { archived: false, name: 'Legal work' });
  assert.equal(b.archived, undefined);
  assert.equal(b.name, 'Legal work');
  assert.ok(projects.cellOf('legal'));
  assert.throws(() => projects.update('final-factory', { archived: true }), /hub's own/);
  assert.throws(() => projects.update('nope', { archived: true }), /no project/);
});

test("w8913 S3: setMachine assigns a machine with its cap and reserve and unassigns it; assignedTo lists a machine's projects, an archived one left out; never Final Factory's", () => {
  const dir = tmp();
  const projects = new Projects(dir, () => 'Final Factory');
  projects.add({ id: 'legal', name: 'Legal', by: 'ben' });
  projects.add({ id: 'wingman', name: 'Wingman', by: 'ben' });
  assert.deepEqual(projects.assignedTo('beast'), [], 'no assignment: nothing');
  assert.deepEqual(projects.setMachine('legal', 'beast', { cap: 3, reserve: 1 }).machines, { beast: { cap: 3, reserve: 1 } });
  projects.setMachine('wingman', 'beast', { cap: 2, reserve: 0 });
  projects.setMachine('wingman', 'm5', { cap: 1, reserve: 1 });
  assert.deepEqual(projects.assignedTo('beast'), [{ project: 'legal', cap: 3, reserve: 1 }, { project: 'wingman', cap: 2, reserve: 0 }]);
  assert.deepEqual(projects.assignedTo('m5'), [{ project: 'wingman', cap: 1, reserve: 1 }]);
  assert.deepEqual(projects.notOn('m5'), ['legal'], 'w11567: named as gone; a built-in project never is');
  projects.update('legal', { archived: true });
  assert.deepEqual(projects.assignedTo('beast'), [{ project: 'wingman', cap: 2, reserve: 0 }], 'an archived project has no running cell');
  assert.deepEqual(projects.notOn('beast'), ['legal']);
  assert.equal(projects.setMachine('wingman', 'beast', null).machines?.beast, undefined);
  assert.equal(projects.setMachine('wingman', 'm5', null).machines, undefined, 'the last one out takes the field with it');
  assert.deepEqual(projects.assignedTo('m5'), []);
  assert.throws(() => projects.setMachine('final-factory', 'beast', { cap: 2, reserve: 1 }), /every enrolled machine/);
  assert.throws(() => projects.setMachine('nope', 'beast', { cap: 2, reserve: 1 }), /no project/);
});

test('add: the port range ends', () => {
  const dir = tmp();
  const all = [];
  for (let port = CELL_PORTS.first; port <= CELL_PORTS.last; port++) all.push({ id: `p${port}`, name: 'P', cell: { port } });
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify({ projects: all }));
  assert.throws(() => new Projects(dir, () => 'FF').add({ id: 'one-more', name: 'One more', by: 'ben' }), /no free cell port/);
});

test("an owner's Start button: a start request root takes, never over one it has not finished (w11544)", () => {
  const dir = tmp();
  const cells = new CellRequests(dir);
  assert.equal(cells.start('legal', 'lothsahn', new Date('2026-12-26T07:00:00.123Z')), true);
  const file = path.join(dir, 'cell-requests', 'legal.json');
  // No name, port or address, and whole seconds: fff-cell's jq reads no fraction.
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1, action: 'start', id: 'legal', by: 'lothsahn', at: '2026-12-26T07:00:00Z' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(cells.start('legal', 'ben'), false, 'one is waiting');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).by, 'lothsahn');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'cell-requests')), ['legal.json'], 'nothing left beside it');
  assert.throws(() => cells.start('../etc', 'ben'), /no cell/);
  cells.request({ action: 'archive', id: 'shop', name: 'Shop', port: 7413, publicUrl: 'https://hub.example/p/shop', by: 'ben' });
  assert.equal(cells.start('shop', 'ben'), false, 'an archive under way is not replaced by a start');
  assert.deepEqual(cells.states().shop, { pending: 'archive' });
});

test('the Start button shows only for a stopped project on this server, with why the last start failed (w11544)', () => {
  assert.deepEqual(cellStartView(true, false, undefined), { canStart: true });
  assert.deepEqual(cellStartView(true, undefined, undefined), { canStart: true }, 'not asked yet: root refuses one that runs');
  assert.equal(cellStartView(false, false, undefined).canStart, false, 'on another computer, archived or unknown');
  assert.equal(cellStartView(true, true, undefined).canStart, false, 'it runs');
  const starting = cellStartView(true, false, { pending: 'start' });
  assert.deepEqual([starting.canStart, starting.starting], [false, true]);
  const stopping = cellStartView(true, false, { pending: 'archive' });
  assert.deepEqual([stopping.canStart, stopping.starting], [false, false]);
  const last = { v: 1 as const, action: 'start' as const, id: 'shop', at: '2026-12-26T07:00:00Z' };
  assert.deepEqual(cellStartView(true, false, { last: { ...last, ok: false, error: 'it did not answer' } }, Date.parse(last.at) + 60_000), { canStart: true, failed: 'it did not answer' });
  assert.deepEqual(cellStartView(true, false, { last: { ...last, ok: false, error: 'it did not answer' } }, Date.parse(last.at) + 3_600_000), { canStart: true }, 'an earlier outage');
  assert.deepEqual(cellStartView(true, false, { last: { ...last, action: 'archive', ok: false, error: 'busy' } }, Date.parse(last.at)), { canStart: true }, 'not a start');
  assert.deepEqual(cellStartView(true, false, { last: { ...last, ok: true } }), { canStart: true });
});

test("cell requests: a request file per cell, 0600, replaced by a newer one; root's answers read once and removed", () => {
  const dir = tmp();
  const cells = new CellRequests(dir);
  cells.request({ action: 'create', id: 'legal', name: 'Legal', port: 7412, publicUrl: 'https://hub.example/p/legal', by: 'ben', at: new Date('2026-12-08T00:00:00Z') });
  const file = path.join(dir, 'cell-requests', 'legal.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1, action: 'create', id: 'legal', name: 'Legal', port: 7412, publicUrl: 'https://hub.example/p/legal', by: 'ben', at: '2026-12-08T00:00:00.000Z' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(cells.states(), { legal: { pending: 'create' } });
  cells.request({ action: 'archive', id: 'legal', name: 'Legal', port: 7412, publicUrl: 'https://hub.example/p/legal', by: 'ben' });
  assert.deepEqual(cells.states(), { legal: { pending: 'archive' } }, 'the newer request replaces the older');
  assert.throws(() => cells.request({ action: 'create', id: '../etc', name: 'x', port: 7413, publicUrl: 'x', by: 'ben' }), /no cell/);
  assert.throws(() => cells.request({ action: 'create', id: 'BAD', name: 'x', port: 7413, publicUrl: 'x', by: 'ben' }), /no cell/);

  // Root takes the request and answers.
  fs.rmSync(file);
  const res = path.join(dir, 'cell-results');
  fs.mkdirSync(res);
  fs.writeFileSync(path.join(res, 'legal.json'), JSON.stringify({ v: 1, action: 'archive', id: 'legal', ok: false, error: 'x'.repeat(500), at: '2026-12-08T00:01:00Z' }));
  fs.writeFileSync(path.join(res, 'other.json'), JSON.stringify({ v: 1, action: 'create', id: 'not-other', ok: true }));
  fs.writeFileSync(path.join(res, 'notes.txt'), 'ignored');
  const got = cells.collect();
  assert.equal(got.length, 1, 'a result naming another cell than its file is left out');
  assert.equal(got[0].ok, false);
  assert.equal(got[0].error?.length, 300, 'the reason is capped');
  assert.deepEqual(fs.readdirSync(res).sort(), ['notes.txt'], 'both results are removed once read; other files are not touched');
  assert.deepEqual(cells.collect(), []);
  assert.equal(cells.states().legal.last?.ok, false, "root's last answer is kept for the admin's page");
});

test('w11545: a share being ended is out of what a computer is told to run, still holds its one full-profile place, and has no mark once given again', () => {
  const projects = new Projects(tmp(), () => 'Final Factory');
  projects.add({ id: 'wingman', name: 'Wingman', by: 'ben' });
  projects.setMachine('wingman', 'pc', { cap: 2, reserve: 1, profile: 'full' });
  projects.markLeaving('wingman', 'pc');
  assert.equal(projects.isLeaving('wingman', 'pc'), true);
  assert.deepEqual(projects.leavingOn('pc'), ['wingman'], 'asked again at each hello');
  assert.deepEqual(projects.assignedTo('pc'), []);
  assert.equal(projects.fullProfileProject('pc'), 'wingman');
  projects.setMachine('wingman', 'pc', { cap: 2, reserve: 1, profile: 'full' });
  assert.equal(projects.isLeaving('wingman', 'pc'), false);
  assert.equal(projects.assignedTo('pc').length, 1);
  assert.throws(() => projects.markLeaving('wingman', 'mac'), /not assigned/);
});
