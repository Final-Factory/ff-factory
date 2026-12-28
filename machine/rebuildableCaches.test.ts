import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Daemon } from './daemon.ts';
import type { ProcLite } from '../server/installLeftovers.ts';
import { tmpDir } from '../server/testTmp.ts';
import { unitTarget } from '../server/ffuSlotsTestKit.ts';

/** w11762: the daemon's own low pass with staleOutput in dry-run. */

const ME: ProcLite = { pid: process.pid, ppid: 1, cmd: 'daemon' };
const OLD = '4444444444444444'; // unitTarget's stale unit
const stale = (root: string, id: string) => fs.readdirSync(path.join(root, 'ffu-sandboxes', id, 'target', 'debug', 'deps')).join(' ').includes(OLD);

async function lowPass(t: TestContext, set: Record<string, unknown> = {}) {
  const root = fs.realpathSync.native(tmpDir('w11762d-', t));
  fs.mkdirSync(path.join(root, 'ffu-sandboxes'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1' }, { id: 'slot2', holder: 'ffffffff', takenAt: '2026-12-01T00:00:00Z' }], waiters: [] }));
  for (const id of ['slot1', 'slot2']) unitTarget(root, id);
  const old = new Date(Date.now() - 30 * 86_400_000);
  const work = [path.join(root, 'ffu-sandboxes', 'slot1', 'ffu', 'target', 'debug', 'a.o'), path.join(root, 'tmp', 'ffa-dead0001', 'a.txt')];
  for (const f of work) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'x');
    for (const p of [f, path.dirname(f), path.dirname(path.dirname(f))]) fs.utimesSync(p, old, old);
  }
  const app = path.join(root, 'daemon');
  fs.mkdirSync(app);
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-program' } as never);
  t.after(() => d.shutdown());
  const i = d as unknown as { freshProcs: unknown; procPlaces: unknown; cleanupSettings: Record<string, unknown>; cleaner: { run(t: string): Promise<unknown> } };
  i.freshProcs = async () => [ME];
  i.procPlaces = async () => [];
  // Any disk is below this soft limit: the pass is a low one.
  i.cleanupSettings = { ...i.cleanupSettings, softFreeGB: 1e9, staleOutput: { mode: 'dry-run' }, ...set };
  const summary = await i.cleaner.run('low-space');
  return { root, work, summary };
}

test('a released slot loses its stale units; a held slot, a stray target and a worker\'s temp folder stay', async (t) => {
  const r = await lowPass(t);
  assert.ok(!stale(r.root, 'slot1'), JSON.stringify(r.summary));
  assert.ok(stale(r.root, 'slot2'));
  for (const f of r.work) assert.ok(fs.existsSync(f), f);
});

for (const mode of ['off', 'warn']) {
  test(`rebuildableCaches ${mode}: nothing goes`, async (t) => {
    const r = await lowPass(t, { rebuildableCaches: mode });
    assert.ok(stale(r.root, 'slot1') && stale(r.root, 'slot2'), JSON.stringify(r.summary));
    for (const f of r.work) assert.ok(fs.existsSync(f), f);
  });
}
