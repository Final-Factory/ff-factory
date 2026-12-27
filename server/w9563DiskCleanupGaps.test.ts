import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { idleJitEntries, JIT_IDLE_DAYS } from './cacheTrim.ts';
import { INSTALL_LEFTOVER_DEFAULTS, planInstallLeftovers } from './installLeftovers.ts';
import { planStaleOutput, STALE_OUTPUT_DEFAULTS } from './staleOutput.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const HEX = (c: string) => c.repeat(32);

function put(file: string, mtimeMs: number, bytes = 64, atimeMs = mtimeMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes));
  fs.utimesSync(file, atimeMs / 1000, mtimeMs / 1000);
}

test('w9563: planInstallLeftovers prunes old steam-lobby-gate/builds beyond keepBuilds and old runs beyond newest 1', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w9563-lobby-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const gate = path.join(root, 'steam-lobby-gate');

  // Four per-commit builds: newest two stay (default keepBuilds=2), older two untouched > buildUntouchedHours go.
  const b1 = path.join(gate, 'builds', `${'a'.repeat(40)}-win`);
  const b2 = path.join(gate, 'builds', `${'b'.repeat(40)}-win`);
  const b3 = path.join(gate, 'builds', `${'c'.repeat(40)}-win`);
  const b4 = path.join(gate, 'builds', `${'d'.repeat(40)}-win`);
  put(path.join(b1, 'FinalFactory.exe'), now - 10 * DAY);
  put(path.join(b2, 'FinalFactory.exe'), now - 5 * DAY);
  put(path.join(b3, 'FinalFactory.exe'), now - 2 * DAY);
  put(path.join(b4, 'FinalFactory.exe'), now - 1 * HOUR);
  fs.utimesSync(b1, (now - 10 * DAY) / 1000, (now - 10 * DAY) / 1000);
  fs.utimesSync(b2, (now - 5 * DAY) / 1000, (now - 5 * DAY) / 1000);
  fs.utimesSync(b3, (now - 2 * DAY) / 1000, (now - 2 * DAY) / 1000);
  fs.utimesSync(b4, (now - 1 * HOUR) / 1000, (now - 1 * HOUR) / 1000);

  // Two runs: newest stays, older untouched > nightlyRunDays (14d) goes.
  const rOld = path.join(gate, 'runs', 'run-old');
  const rNew = path.join(gate, 'runs', 'run-new');
  put(path.join(rOld, 'out.log'), now - 20 * DAY);
  put(path.join(rNew, 'out.log'), now - 1 * DAY);
  fs.utimesSync(rOld, (now - 20 * DAY) / 1000, (now - 20 * DAY) / 1000);
  fs.utimesSync(rNew, (now - 1 * DAY) / 1000, (now - 1 * DAY) / 1000);

  // Project and state stay untouched.
  put(path.join(gate, 'project', 'README.md'), now - 30 * DAY);
  put(path.join(gate, 'state', 's.json'), now - 30 * DAY);

  const plan = await planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [],
    guard: { home: root, keep: [], inUse: [] },
    now,
    settings: { ...INSTALL_LEFTOVER_DEFAULTS, keepBuilds: 2, buildUntouchedHours: 24, nightlyRunDays: 14 },
  });
  const taken = new Map(plan.items.map((i) => [path.relative(root, i.path).replace(/\\/g, '/'), i.rule]));
  assert.equal(taken.get(`steam-lobby-gate/builds/${'a'.repeat(40)}-win`), 'steam-lobby-gate-build');
  assert.equal(taken.get(`steam-lobby-gate/builds/${'b'.repeat(40)}-win`), 'steam-lobby-gate-build');
  assert.equal(taken.has(`steam-lobby-gate/builds/${'c'.repeat(40)}-win`), false, 'newest 2 builds stay');
  assert.equal(taken.has(`steam-lobby-gate/builds/${'d'.repeat(40)}-win`), false, 'newest 2 builds stay');
  assert.equal(taken.get('steam-lobby-gate/runs/run-old'), 'steam-lobby-gate-run');
  assert.equal(taken.has('steam-lobby-gate/runs/run-new'), false, 'newest run stays');
  assert.equal(taken.has('steam-lobby-gate/project'), false, 'project stays');
  assert.equal(taken.has('steam-lobby-gate/state'), false, 'state stays');
});

test('w9563: idleJitEntries caps BurstCache/JIT on noatime volumes while keeping recent bundles and manifest', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w9563-jit-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const jit = path.join(dir, 'Library', 'BurstCache', 'JIT');

  // All files have atime === mtime (noatime volume like Windows ReFS Dev Drive).
  // Total library bytes: 300 + 300 + 300 + 300 = 1200 bytes.
  put(path.join(jit, `${HEX('1')}.dll`), now - 40 * DAY, 200);
  put(path.join(jit, `${HEX('1')}.pdb`), now - 40 * DAY, 100);
  put(path.join(jit, `${HEX('2')}.dll`), now - 30 * DAY, 200);
  put(path.join(jit, `${HEX('2')}.pdb`), now - 30 * DAY, 100);
  put(path.join(jit, `${HEX('3')}.dll`), now - 20 * DAY, 200);
  put(path.join(jit, `${HEX('3')}.pdb`), now - 20 * DAY, 100);
  put(path.join(jit, `${HEX('4')}.dll`), now - 2 * DAY, 200);
  put(path.join(jit, `${HEX('4')}.pdb`), now - 2 * DAY, 100);
  put(path.join(jit, 'BurstCacheManifest.cm'), now - 40 * DAY, 64);
  put(path.join(jit, 'Hashes'), now - 40 * DAY, 64);

  // Under the cap: returns nothing (preserves existing noatime behavior).
  assert.deepEqual(await idleJitEntries(dir, JIT_IDLE_DAYS, now, 2000), []);

  // Cap = 650 bytes: keeps #4 (300 B, <14d) and #3 (300 B, newest old up to 650 B), evicts #2 and #1 (both >= 14d).
  const evicted = (await idleJitEntries(dir, JIT_IDLE_DAYS, now, 650)).map((e) => path.basename(e.path)).sort();
  assert.deepEqual(evicted, [
    `${HEX('1')}.dll`,
    `${HEX('1')}.pdb`,
    `${HEX('2')}.dll`,
    `${HEX('2')}.pdb`,
  ]);
});

test('w9563: planStaleOutput prunes old and closed-request subdirectories in sandbox Logs/ while keeping scene-backups-*', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w9563-logs-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const now = Date.now();
  const sb = path.join(root, 'slot2');
  const logs = path.join(sb, 'Logs');

  put(path.join(logs, 'w622-runs', 'run.log'), now - 2 * DAY);
  put(path.join(logs, 'w622runs', 'run.log'), now - 20 * DAY);
  put(path.join(logs, 'w999-open', 'run.log'), now - 30 * DAY);
  put(path.join(logs, 'adhoc-old', 'bench.log'), now - 20 * DAY);
  put(path.join(logs, 'adhoc-new', 'bench.log'), now - 2 * DAY);
  put(path.join(logs, 'scene-backups-2026-11-05T11-46-02-642Z', 'Main.unity'), now - 40 * DAY);
  put(path.join(logs, 'sandbox-editor.log'), now - 1 * HOUR);
  for (const [d, age] of [
    ['w622-runs', 2 * DAY],
    ['w622runs', 20 * DAY],
    ['w999-open', 30 * DAY],
    ['adhoc-old', 20 * DAY],
    ['adhoc-new', 2 * DAY],
    ['scene-backups-2026-11-05T11-46-02-642Z', 40 * DAY],
  ] as const) {
    fs.utimesSync(path.join(logs, d), (now - age) / 1000, (now - age) / 1000);
  }

  const plan = await planStaleOutput({
    places: [{ id: 'slot2', path: sb, kind: 'sandbox', editorRunning: false }],
    nightlyRoots: [],
    ctx: { at: new Date(now).toISOString(), open: ['w999'], closed: ['w622'] },
    guard: { home: root, keep: [], inUse: [] },
    now,
    settings: { ...STALE_OUTPUT_DEFAULTS, untouchedHours: 12, runRetentionDays: 14 },
  });
  const taken = new Map(plan.items.map((i) => [path.relative(sb, i.path).replace(/\\/g, '/'), i.rule]));
  assert.equal(taken.get('Logs/w622-runs'), 'stale-log-dir', 'closed-request log dir goes');
  assert.equal(taken.get('Logs/w622runs'), 'stale-log-dir', 'closed-request log dir without separator also goes');
  assert.equal(taken.get('Logs/adhoc-old'), 'old-log-dir', 'old adhoc log dir goes');
  assert.equal(taken.has('Logs/w999-open'), false, 'open-request log dir stays');
  assert.equal(taken.has('Logs/adhoc-new'), false, 'recent adhoc log dir stays');
  assert.equal(taken.has('Logs/scene-backups-2026-11-05T11-46-02-642Z'), false, 'scene backups stay');
  assert.equal(taken.has('Logs/sandbox-editor.log'), false, 'recent editor log stays');
});
