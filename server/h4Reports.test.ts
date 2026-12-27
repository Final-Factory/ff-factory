// w11551: after a split that sent every report to the cell, the hub's own come back, and only those.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { H4_REPORT } from './h4FinalFactoryCell.ts';
import { H4JoinRefusal, sameReport } from './h4Join.ts';
import { RESTORED_FILE, planH4Reports, restoreH4Reports } from './h4Reports.ts';
import { ReportStore } from './reports.ts';

let base: string;
let hub: string;
let cell: string;
const SPLIT = 'h4-20261225T223650Z';
const BEFORE = new Date('2026-12-20T00:00:00Z');
const AFTER = new Date('2026-12-26T00:00:00Z');

const put = (f: string, v: unknown) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v));
};
const store = (root: string, at = AFTER) => new ReportStore(path.join(root, 'data'), () => [], () => at);
const file = (s: ReportStore, id: string, title: string, revise?: string) => s.file({ id: revise, title: `About ${id}`, kind: 'investigation', body: `Text of ${id}.` }, { id, title, requesters: [] }, undefined);
const report = (root: string, id: string, name = '') => path.join(root, 'data', 'reports', id, name);
const ids = (root: string) => store(root).list().map((r) => r.id).sort();
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) if (e.isFile()) out[path.relative(dir, path.join(e.parentPath, e.name))] = fs.readFileSync(path.join(e.parentPath, e.name), 'latin1');
  return out;
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11551-'));
  hub = path.join(base, 'hub');
  cell = path.join(hub, 'projects', 'final-factory');
  const backup = path.join(hub, 'data', 'backups', SPLIT);
  put(path.join(hub, 'data', H4_REPORT), `- Antigravity (\`agy-ben\`) owner: \`hub\`\n- Backup: \`${backup}\`\n`);
  put(path.join(backup, 'data', 'work.json'), { seq: 100, items: [{ id: 'w90', ledger: 'portal', title: 'portal' }, { id: 'w91', title: 'game' }] });
  const s = store(cell, BEFORE);
  file(s, 'w90', 'portal'); // r1: the hub's by its request
  file(s, 'w91', 'FF Factory in a game request'); // r2: the cell's by its request
  file(s, 'w1', 'FF Factory: closed long ago'); // r3: the hub's by its title
  file(s, 'w2', 'Belts'); // r4: the cell's
  put(report(cell, 'r1', 'media/clip.webm'), 'clip');
  put(path.join(hub, 'data', 'reports', 'seq.json'), { seq: 4 });
  file(store(hub), 'w101', 'hub, since the split'); // the hub's r5
  file(store(cell, new Date('2026-12-26T01:00:00Z')), 'w101', 'FF Factory in the cell, since the split'); // the cell's r5
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe('w11551: the main portal’s reports back from the cell', () => {
  it('counts without writing, then restores only the hub’s own from before the split, whole', () => {
    const [was, cellWas] = [tree(hub), tree(cell)];
    const n = planH4Reports(hub, cell);
    assert.deepEqual({ ...n, bytes: 0 }, { hubNow: 1, cellNow: 5, cellSinceSplit: 1, cellOwn: 2, toRestore: 2, toRestoreByTitle: 1, alreadyBack: 0, numberTaken: 0, unreadable: 0, bytes: 0, restored: 0 });
    assert.ok(n.bytes > 0);
    assert.deepEqual(tree(hub), was, 'the count writes nothing');

    const r5 = tree(report(hub, 'r5'));
    assert.equal(restoreH4Reports(hub, cell, AFTER).restored, 2);
    assert.deepEqual(ids(hub), ['r1', 'r3', 'r5']);
    for (const id of ['r1', 'r3']) assert.deepEqual(tree(report(hub, id)), tree(report(cell, id)));
    assert.deepEqual(tree(report(hub, 'r5')), r5, 'a report filed since is not touched');
    assert.deepEqual(tree(cell), cellWas, 'the cell is only read');
    assert.deepEqual(fs.readdirSync(path.join(hub, 'data', 'reports')).filter((d) => d.startsWith('.')), []);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(hub, 'data', RESTORED_FILE), 'utf8')), { runs: [{ at: AFTER.toISOString(), ids: ['r1', 'r3'] }] });
    assert.equal(file(store(hub), 'w102', 'next').report.id, 'r6', 'no number is given twice');

    const again = restoreH4Reports(hub, cell);
    assert.deepEqual([again.toRestore, again.alreadyBack, again.restored], [0, 2, 0]);
  });

  it('a number the hub gave to something else stays the hub’s', () => {
    put(report(hub, 'r1', 'report.json'), { id: 'r1', workId: 'w999', createdAt: AFTER.toISOString(), history: [] });
    const was = tree(report(hub, 'r1'));
    const n = restoreH4Reports(hub, cell);
    assert.deepEqual([n.numberTaken, n.restored], [1, 1]);
    assert.deepEqual(tree(report(hub, 'r1')), was);
  });

  it('leaves out a report with a link in it or without its text', () => {
    fs.symlinkSync('/etc/hosts', report(cell, 'r1', 'media/x'));
    fs.rmSync(report(cell, 'r3', 'rev-1.md'));
    const n = restoreH4Reports(hub, cell);
    assert.deepEqual([n.unreadable, n.restored], [2, 0]);
  });

  it('refuses, writing nothing, when the hub’s counter could give a number again or no split is marked', () => {
    put(path.join(hub, 'data', 'reports', 'seq.json'), { seq: 2 });
    const was = tree(hub);
    assert.throws(() => restoreH4Reports(hub, cell), H4JoinRefusal);
    assert.deepEqual(tree(hub), was);
    fs.rmSync(path.join(hub, 'data', H4_REPORT));
    assert.throws(() => planH4Reports(hub, cell), H4JoinRefusal);
  });

  it('the command prints counts and no titles', () => {
    const r = spawnSync(process.execPath, ['server/h4Reports.ts', hub, cell], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).toRestore, 2);
    assert.doesNotMatch(r.stdout + r.stderr, /closed long ago|About/);
  });

  it('the join knows a restored report from two under one number, and one the cell revised since', () => {
    restoreH4Reports(hub, cell);
    assert.equal(sameReport(report(hub, 'r1'), report(cell, 'r1')), true);
    assert.equal(sameReport(report(hub, 'r5'), report(cell, 'r5')), false, 'filed on both sides since');
    file(store(hub), 'w90', 'portal', 'r1');
    assert.equal(sameReport(report(hub, 'r1'), report(cell, 'r1')), true, 'the hub’s has only more');
    file(store(cell), 'w1', 'FF Factory: closed long ago', 'r3');
    assert.equal(sameReport(report(hub, 'r3'), report(cell, 'r3')), false);
  });
});
