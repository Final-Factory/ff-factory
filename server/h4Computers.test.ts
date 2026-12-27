import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computersNow, planComputers, projectComputers } from './h4Computers.ts';
import { checkProject } from './projects.ts';

const HAD = ['beast', 'lothlaptop'];

test('w11545: the split is told of every computer the project had, or refuses', () => {
  assert.throws(() => planComputers(HAD, undefined), /each computer Final Factory has \(beast, lothlaptop\)/);
  assert.throws(() => planComputers(HAD, ''), /beast=AGENTS\/KEPT/);
  assert.throws(() => planComputers(HAD, 'beast=12/6'), /does not name lothlaptop/);
  assert.throws(() => planComputers(HAD, 'beast=12/6,beast=out,lothlaptop=out'), /named twice/);
  assert.throws(() => planComputers(HAD, 'beast=12/6,lothlaptop=out,m9=1/1'), /no computer "m9"/);
  for (const bad of ['beast=0/0', 'beast=2/3']) assert.throws(() => planComputers(HAD, `${bad},lothlaptop=out`), /at least 1 agent/);
  for (const bad of ['beast', 'beast=', 'beast=x/1', '../x=1/1']) assert.throws(() => planComputers(HAD, bad), /is not ID=AGENTS/);
  assert.deepEqual(planComputers(HAD, 'none'), { machines: {}, out: HAD });
  assert.deepEqual(planComputers([], undefined), { machines: {}, out: [] });
  const plan = planComputers(HAD, 'beast=12/6,lothlaptop=out');
  assert.deepEqual(plan, { machines: { beast: { cap: 12, reserve: 6, profile: 'full', pendingAssign: true } }, out: ['lothlaptop'] });
  assert.equal(checkProject({ id: 'final-factory', name: 'Final Factory', machines: plan.machines }, { allowFinalFactory: true }), undefined, 'a record the portal reads');
});

test('w11545: which computers have reached the project portal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-h4-computers-'));
  try {
    const [hub, cell] = ['hub', 'cell'].map((d) => path.join(dir, d));
    const put = (root: string, file: string, v: unknown) => {
      fs.mkdirSync(path.join(root, 'data'), { recursive: true });
      fs.writeFileSync(path.join(root, 'data', file), JSON.stringify(v));
    };
    assert.deepEqual(computersNow(hub, cell), { given: 0, connected: [], waiting: [] });
    put(hub, 'state.json', { machines: [{ id: 'm5' }, { id: 'beast' }] });
    assert.deepEqual(projectComputers(hub), ['beast', 'm5']);
    put(hub, 'projects.json', { projects: [{ id: 'final-factory', machines: { beast: {}, m5: {}, m3: { pendingAssign: true }, biscuit: { lapsed: true }, old: { leaving: true } } }] });
    put(cell, 'state.json', { machines: [{ id: 'beast', online: true }, { id: 'm5', online: false }, { id: 'm3', online: true }] });
    const now = computersNow(hub, cell);
    assert.equal(now.given, 5);
    assert.deepEqual(now.connected, ['beast']);
    assert.deepEqual(now.waiting.map((w) => [w.id, w.why.split(/[:,]/)[0]]), [['m5', 'assigned'], ['m3', 'queued'], ['biscuit', 'its link to the project ended'], ['old', 'being disconnected']]);
    fs.writeFileSync(path.join(hub, 'data', 'projects.json'), '{');
    assert.throws(() => computersNow(hub, cell), /projects\.json cannot be read/, 'never read as none');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
