import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeRenamed, type CleanupRun } from './cleanup.ts';
import { newestTopWrite } from './installLeftovers.ts';

const OLD = new Date('2026-12-01T00:00:00Z');

function target(): { root: string; target: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8623-times-'));
  const target = path.join(root, 'slot2', 'target');
  for (const d of ['debug/deps', 'debug/.fingerprint/a-1', 'debug/.fingerprint/b-2', 'release/deps']) fs.mkdirSync(path.join(target, d), { recursive: true });
  for (const f of ['debug/deps/a-1.rlib', 'debug/deps/b-2.rlib', 'debug/.fingerprint/a-1/x', 'release/deps/c-3.o']) fs.writeFileSync(path.join(target, f), 'x'.repeat(1000));
  const all = (dir: string): string[] => [dir, ...fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(path.join(dir, e.name)) : [path.join(dir, e.name)]))];
  for (const p of all(target).reverse()) fs.utimesSync(p, OLD, OLD);
  return { root, target };
}

test('a sweep of entries inside a cargo target leaves the target’s write times as the last build left them', async () => {
  const { root, target: t } = target();
  try {
    assert.equal(await newestTopWrite(t), OLD.getTime());
    const out: CleanupRun = { removed: [], failed: [], bytes: 0 };
    const members = [path.join(t, 'debug/deps/a-1.rlib'), path.join(t, 'debug/.fingerprint/a-1'), path.join(t, 'release/deps/c-3.o')];
    assert.equal(await removeRenamed({ path: t, rule: 'ffu-slot-target', why: 'stale build output', base: path.dirname(t), members }, out), true);
    for (const m of members) assert.equal(fs.existsSync(m), false, m);
    assert.equal(fs.existsSync(path.join(t, 'debug/deps/b-2.rlib')), true);
    assert.equal(out.removed.length, 1);
    assert.equal(await newestTopWrite(t), OLD.getTime(), 'the sweep’s own deletes must not read as a build’s write');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a write by a build after the sweep still reads as a write', async () => {
  const { root, target: t } = target();
  try {
    const out: CleanupRun = { removed: [], failed: [], bytes: 0 };
    await removeRenamed({ path: t, rule: 'ffu-slot-target', why: 'stale build output', base: path.dirname(t), members: [path.join(t, 'debug/deps/a-1.rlib')] }, out);
    fs.writeFileSync(path.join(t, 'debug/deps/new-9.rlib'), 'x');
    assert.ok((await newestTopWrite(t)) > OLD.getTime() + 60_000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
