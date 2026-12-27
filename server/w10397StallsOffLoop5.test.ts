// w10397, fifth round: the light folders and the shared-root facts are read and written off the daemon's loop.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { LightFolders } from '../machine/lightFolders.ts';
import { SHARED_ROOT, SharedRootPeers, readSharedRootFacts, sharedRootFactsSettled, writeSharedRootFacts, writeSharedRootFactsSoon, type SharedRootFacts } from '../machine/sharedRoot.ts';

const tmp = (t: { after(f: () => void): void }) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w10397-5-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const facts = (made: string[], at = Date.now()): SharedRootFacts => ({ at: new Date(at).toISOString(), project: 'p', pid: process.pid, connected: true, live: [], sessions: [], folders: [], resumable: [], wakes: [], made });

/** How many times `fn` calls a synchronous fs function that reads. */
function syncReads(t: { mock: { method: typeof import('node:test').mock.method } }, fn: () => void): number {
  const m = (['readdirSync', 'readFileSync', 'statSync', 'existsSync'] as const).map((n) => t.mock.method(fs, n));
  fn();
  const n = m.reduce((sum, f) => sum + f.mock.callCount(), 0);
  for (const f of m) f.mock.restore();
  return n;
}

test('light folders: a refresh gives the same list as a look, and the next lists read nothing', async (t) => {
  const root = tmp(t);
  const lf = new LightFolders({ root: () => root });
  await lf.refresh();
  assert.deepEqual(lf.list(), [], 'none made yet');
  lf.create('agent2');
  assert.deepEqual(lf.list().map((l) => l.id), ['agent2'], 'one made here is listed at once');
  fs.mkdirSync(path.join(root, 'agent-work', 'agent1'));
  fs.mkdirSync(path.join(root, 'agent-work', 'other'));
  const looked = lf.list();
  await lf.refresh();
  assert.equal(syncReads(t, () => assert.deepEqual(lf.list(), looked)), 0);
  lf.list()[0]!.unity.state = 'running';
  assert.equal(lf.list()[0]!.unity.state, 'stopped', "a caller's change is its own");
});

test('light folders: a refresh that began before a folder was made or deleted is dropped; an unreadable root lists the last', async (t) => {
  const root = tmp(t);
  const lf = new LightFolders({ root: () => root, git: async () => ({ code: 0, stdout: '', stderr: '' }) });
  lf.create('agent1');
  const before = lf.refresh();
  lf.create('agent2');
  await before;
  assert.deepEqual(lf.list().map((l) => l.id), ['agent1', 'agent2']);
  await lf.refresh();
  await lf.remove('agent1', { force: true });
  assert.deepEqual(lf.list().map((l) => l.id), ['agent2']);
  fs.renameSync(root, `${root}-away`);
  try {
    await lf.refresh();
    assert.deepEqual(lf.list().map((l) => l.id), ['agent2']);
  } finally {
    fs.renameSync(`${root}-away`, root);
  }
});

test('peers: a refresh answers the views without a read, a kept word still ages, a reread reads', async (t) => {
  const file = path.join(tmp(t), 'facts.json');
  let now = Date.now();
  const peers = new SharedRootPeers(() => [{ file }], () => now);
  writeSharedRootFacts(file, facts(['agent1'], now));
  const start = performance.now();
  await peers.refresh();
  assert.ok(peers.readAfter(start - 1) && !peers.readAfter(performance.now()));
  writeSharedRootFacts(file, facts(['agent2'], now));
  assert.equal(syncReads(t, () => assert.deepEqual([...peers.view()!.made], ['agent1'])), 0);
  peers.reread();
  assert.deepEqual([...peers.view()!.made], ['agent2']);
  // A read that hangs: what was read before answers on, until its word is too old to go by.
  await peers.refresh();
  const hung = t.mock.method(fs.promises, 'readFile', () => new Promise(() => undefined));
  void peers.refresh();
  now += SHARED_ROOT.LOOK_KEPT_MS + 1000;
  assert.equal(syncReads(t, () => assert.deepEqual([...peers.view()!.made], ['agent2'])), 0);
  now += SHARED_ROOT.MAX_AGE_MS;
  assert.ok(peers.view()!.silent, 'too old to go by');
  hung.mock.restore();
});

test('peers: a refresh that began before a reread is dropped', async (t) => {
  const file = path.join(tmp(t), 'facts.json');
  const peers = new SharedRootPeers(() => [{ file }]);
  writeSharedRootFacts(file, facts(['agent1']));
  const old = peers.refresh();
  peers.reread();
  await old;
  assert.equal(peers.readAfter(-1), false);
});

test('facts written off the loop never end up over newer ones', async (t) => {
  const file = path.join(tmp(t), 'sub', 'facts.json');
  for (let i = 0; i < 20; i++) {
    const soon = writeSharedRootFactsSoon(file, facts(['old']));
    if (i % 2) await new Promise((r) => setImmediate(r));
    if (i % 3) writeSharedRootFacts(file, facts([`new${i}`]));
    else void writeSharedRootFactsSoon(file, facts([`new${i}`]));
    await sharedRootFactsSettled(file);
    await soon;
    assert.deepEqual(readSharedRootFacts(file)?.made, [`new${i}`]);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['facts.json'], 'no temporary file is left');
});
