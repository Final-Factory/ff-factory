// w10397, sixth round: the calls the second 24-hour log read of LothDesktop still named (2026-12-27), off the daemon's loop.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HostFolderList, hostFolders, placeIn } from '../machine/agentHost.ts';
import { ChildFenceFile, childFenceFile, readChildFence } from '../machine/childFence.ts';
import { readSetAsides, readSleepers } from '../machine/ffuSlotPlaces.ts';
import { slotsBase } from '../machine/ffuSlots.ts';
import { own } from './ffuSlotsTestKit.ts';
import { offLoop } from './fsChecks.ts';

const tmp = (t: { after(f: () => void): void }) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w10397-6-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

/** How many times `fn` calls a synchronous fs function that reads. */
function syncReads(t: { mock: { method: typeof import('node:test').mock.method } }, fn: () => void): number {
  const m = (['readdirSync', 'readFileSync', 'statSync', 'existsSync'] as const).map((n) => t.mock.method(fs, n));
  fn();
  const n = m.reduce((sum, f) => sum + f.mock.callCount(), 0);
  for (const f of m) f.mock.restore();
  return n;
}

test("the parent's word is read once here, then beside the answers; a half-written file keeps what is known", async (t) => {
  const app = tmp(t);
  let clock = 0;
  const f = new ChildFenceFile(() => app, () => clock);
  assert.equal(f.get(), undefined);
  const file = childFenceFile(app);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (n: number) => fs.writeFileSync(file, JSON.stringify({ codeAppDir: path.join(app, `code${n}`), secrets: [path.join(app, `p${n}`, 'secrets')] }));
  write(1);
  assert.deepEqual(f.get(), readChildFence(app), 'a file that was not there is looked for at every call');
  write(2);
  clock = 5000;
  assert.equal(syncReads(t, () => assert.equal(f.get()?.codeAppDir, path.join(app, 'code1'))), 0);
  await f.fresh();
  assert.equal(f.get()?.codeAppDir, path.join(app, 'code2'));
  fs.writeFileSync(file, '{"codeAppDir": ');
  clock = 10_000;
  await f.fresh();
  assert.deepEqual(f.get()?.secrets, [path.join(app, 'p2', 'secrets')], 'no secrets folder opens over a half-written file');
  clock = 80_000;
  assert.equal(f.get(), undefined, 'an old answer is read again, as before');
});

test('the agent hosts\' folders: a refresh gives what a look gives, and the next lists read nothing', async (t) => {
  const root = path.join(tmp(t), 'hosts');
  const l = new HostFolderList(() => root);
  assert.deepEqual(await l.refresh(), [], 'no folder yet');
  for (const id of ['aaaa1111', 'bbbb2222', 'cccc3333']) fs.mkdirSync(path.join(root, id), { recursive: true });
  fs.writeFileSync(path.join(root, 'aaaa1111', 'host.json'), JSON.stringify({ pid: process.pid, startedAt: 'x' }));
  fs.writeFileSync(path.join(root, 'bbbb2222', 'host.json'), '{');
  const looked = hostFolders(root);
  assert.equal(looked.length, 3);
  const refreshed = await l.refresh();
  assert.deepEqual(refreshed, looked);
  assert.equal(syncReads(t, () => assert.deepEqual(l.list(), looked)), 0);
  assert.equal(syncReads(t, () => assert.equal(placeIn(refreshed.find((h) => h.sessionId === 'aaaa1111')!), undefined)), 0);
});

test("the portal's word on the slot line is written by the file-check thread: set-asides always, sleepers while it is linked", async (t) => {
  const root = tmp(t);
  fs.mkdirSync(slotsBase(root), { recursive: true });
  const now = Date.now();
  const at = (min: number) => new Date(now + min * 60_000).toISOString();
  const owners = { bbbb2222: { ...own('active'), slotWait: at(-30), slotGranted: at(0) }, cccc3333: { ...own('blocked'), slotWait: at(-20) } };
  assert.deepEqual(await offLoop('keepSlotWord', root, 'ff', owners, now, false), { changed: true, errors: [] });
  assert.deepEqual([Object.keys(readSetAsides(slotsBase(root), now)), Object.keys(readSleepers(slotsBase(root), now))], [['bbbb2222'], []]);
  assert.equal(await offLoop('slotSetAside', root, now), true);
  assert.deepEqual(await offLoop('keepSlotWord', root, 'ff', owners, now, true), { changed: false, errors: [] });
  assert.ok(readSleepers(slotsBase(root), now).cccc3333);
  assert.equal(await offLoop('slotSetAside', root, now + 11 * 60_000), false, 'it ran out');
});
