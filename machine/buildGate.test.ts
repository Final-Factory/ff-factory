import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildGateClaimsDir, buildGateDir, ensureBuildGateFiles } from './buildGate.ts';
import { SLOT_WRITE_ID, slotWriteSet } from './slotFence.ts';

const tmpRoot = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bg-')));

test("buildGateClaimsDir: a sandbox's own claims folder; no folder for a name that is no sandbox id", () => {
  const root = path.resolve('/r');
  assert.equal(buildGateClaimsDir(root, 'slot1'), path.join(root, 'ffu-sandboxes', 'build-gate', 'claims', 'slot1'));
  assert.equal(buildGateClaimsDir(root, 'agent3'), path.join(root, 'ffu-sandboxes', 'build-gate', 'claims', 'agent3'));
  for (const bad of ['', '..', 'a/b', 'Slot1', '-x', 'x'.repeat(41)]) {
    assert.equal(buildGateClaimsDir(root, bad), undefined, bad);
    assert.equal(SLOT_WRITE_ID.test(bad), false, `slotFence.ts SLOT_WRITE_ID agrees on ${JSON.stringify(bad)}`);
  }
});

test("slotWriteSet: the slot's own build-gate claims folder, not the gate's folder or another slot's", () => {
  const root = path.resolve('/r');
  const set = slotWriteSet({ root, sandbox: 'slot2' });
  assert.ok(set.includes(path.join(buildGateDir(root), 'claims', 'slot2')));
  assert.ok(!set.includes(buildGateDir(root)));
  assert.ok(!set.some((d) => d === path.join(buildGateDir(root), 'claims') || d.endsWith(path.join('claims', 'slot1'))));
});

test('ensureBuildGateFiles: makes the folders, the locks and each claims folder once; leaves what is there', () => {
  const root = tmpRoot();
  const gate = buildGateDir(root);
  const first = ensureBuildGateFiles(root, ['slot1', 'agent2', 'Bad/Id']);
  assert.deepEqual(fs.readdirSync(gate).sort(), ['admit.lock', 'claims', 'slot-1.lock', 'slot-2.lock']);
  assert.deepEqual(fs.readdirSync(path.join(gate, 'claims')).sort(), ['agent2', 'slot1']);
  assert.equal(first.made.length, 3 + 3 + 2);
  assert.deepEqual(first.skipped, ['"Bad/Id": no sandbox id']);
  fs.writeFileSync(path.join(gate, 'slot-1.lock'), 'kept');
  const again = ensureBuildGateFiles(root, ['slot1'], 3);
  assert.deepEqual(again.made, [path.join(gate, 'slot-3.lock')]);
  assert.deepEqual(again.skipped, []);
  assert.equal(fs.readFileSync(path.join(gate, 'slot-1.lock'), 'utf8'), 'kept');
});

test('ensureBuildGateFiles: writes nothing through a link', { skip: process.platform === 'win32' && 'links need admin on Windows' }, () => {
  // A linked build-gate, a linked claims folder, a link at a lock's name and at a slot's claims folder.
  for (const plant of ['gate', 'claims', 'lock', 'slot'] as const) {
    const root = tmpRoot();
    const away = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-away-'));
    const gate = buildGateDir(root);
    fs.mkdirSync(path.dirname(gate), { recursive: true });
    if (plant === 'gate') fs.symlinkSync(away, gate);
    else {
      fs.mkdirSync(gate);
      if (plant === 'claims') fs.symlinkSync(away, path.join(gate, 'claims'));
      else {
        fs.mkdirSync(path.join(gate, 'claims'));
        if (plant === 'lock') fs.symlinkSync(path.join(away, 'target'), path.join(gate, 'admit.lock'));
        else fs.symlinkSync(away, path.join(gate, 'claims', 'slot1'));
      }
    }
    const r = ensureBuildGateFiles(root, ['slot1']);
    assert.deepEqual(fs.readdirSync(away), [], `${plant}: nothing made behind the link`);
    assert.equal(r.skipped.length, 1, `${plant}: ${JSON.stringify(r)}`);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(away, { recursive: true, force: true });
  }
});
