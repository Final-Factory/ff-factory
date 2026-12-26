// w10397, fourth round: the calls that still held LothDesktop's daemon on 2026-12-25 (up to 62.9 s) run on a thread.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileQuietOrphans, type QuietPaused } from '../machine/benchQuiet.ts';
import { ensureStartFile, fsStartIo, startFileOf, startFileText } from '../machine/runnerStart.ts';
import { lastTouched } from '../machine/slotCaches.ts';
import { startCheck } from './startChecks.ts';

const tmp = (t: { after(f: () => void): void }) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w10397-4-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const write = (f: string, text: string) => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, text));

test('slotFoldersLook: plain folders, files, links, a missing and a linked cache/slots', async (t) => {
  const root = tmp(t);
  assert.deepEqual(await startCheck('sweep', 'slotFoldersLook', root), { look: 'none', entries: [] });
  const slots = path.join(root, 'cache', 'slots');
  const out = path.join(root, 'elsewhere');
  fs.mkdirSync(path.join(slots, 'agent1'), { recursive: true });
  fs.mkdirSync(out);
  write(path.join(slots, 'afile'), 'x');
  fs.symlinkSync(out, path.join(slots, 'agent2'), 'junction');
  const seen = await startCheck('sweep', 'slotFoldersLook', root);
  assert.equal(seen.look, 'plain');
  assert.deepEqual(Object.fromEntries(seen.entries.map((e) => [e.name, e.plain])), { afile: false, agent1: true, agent2: false });
  assert.equal(await startCheck('sweep', 'lastTouched', path.join(slots, 'agent2')), Infinity, 'a link counts as touched now');
  assert.equal(await startCheck('sweep', 'lastTouched', path.join(slots, 'agent1')), lastTouched(path.join(slots, 'agent1')));

  const other = tmp(t);
  fs.mkdirSync(path.join(other, 'cache'));
  fs.symlinkSync(slots, path.join(other, 'cache', 'slots'), 'junction');
  assert.deepEqual(await startCheck('sweep', 'slotFoldersLook', other), { look: 'link', entries: [] });
});

test('seedEntriesLook: a merge rule with patterns crosses to the thread; a linked seed is left alone', async (t) => {
  const root = tmp(t);
  write(path.join(root, 'tool', 'keep-1', 'data'), '12345');
  write(path.join(root, 'tool', 'other', 'data'), '1');
  const rule = { dirs: [{ top: /^keep-/, depth: 0 }] };
  const got = await startCheck('sweep', 'seedEntriesLook', root, 'tool', rule);
  assert.deepEqual(got?.map(({ rel, dir, bytes }) => ({ rel, dir, bytes })), [{ rel: 'keep-1', dir: true, bytes: 5 }]);
  fs.symlinkSync(path.join(root, 'tool'), path.join(root, 'linked'), 'junction');
  assert.equal(await startCheck('sweep', 'seedEntriesLook', root, 'linked', rule), undefined);
  assert.equal(await startCheck('sweep', 'seedEntriesLook', root, 'missing', rule), undefined);
});

test('the runner reads answer what the direct ones did', async (t) => {
  const root = tmp(t);
  const dir = path.join(root, 'ffu-runners', 'r1');
  write(path.join(dir, '.runner'), '\ufeff{"agentName":"ffu-test-1","gitHubUrl":"https://github.com/Final-Factory/ffu"}');
  fs.mkdirSync(path.join(root, 'ffu-runners', 'empty'));
  assert.deepEqual(await startCheck('notes', 'runnerFolders', root), [dir]);
  assert.equal(await startCheck('notes', 'runnerAgentName', dir), 'ffu-test-1');
  assert.equal(await startCheck('notes', 'exists', path.join(dir, '.runner')), true);
  assert.equal(await startCheck('notes', 'exists', path.join(dir, 'no')), false);
  assert.equal(await startCheck('notes', 'readActiveHook', dir), undefined);
});

test('ensureStartFile waits for a read that answers later: a right file is not written again', async (t) => {
  const host = tmp(t);
  const platform = process.platform === 'win32' ? 'win32' : 'linux';
  let writes = 0;
  const io = {
    ...fsStartIo,
    readIn: (...a: [string, string, string]) => startCheck('notes', 'readStartIn', ...a),
    writeIn: (...a: Parameters<NonNullable<typeof fsStartIo.writeIn>>) => (writes++, fsStartIo.writeIn!(...a)),
  };
  assert.equal(await ensureStartFile(host, platform, io), 'written');
  assert.equal(fs.readFileSync(startFileOf(host, platform), 'utf8'), startFileText(platform));
  assert.equal(await ensureStartFile(host, platform, io), 'same');
  assert.equal(writes, 1);
});

test('the quiet orphans on disk are read on the thread, as list() reads them', async (t) => {
  const root = tmp(t);
  const o = fileQuietOrphans(root);
  assert.deepEqual(await o.listSoon!(), []);
  const q = { pid: 4242, cmd: 'cargo build', session: 's' } as unknown as QuietPaused;
  assert.ok(o.put(q));
  assert.deepEqual(await o.listSoon!(), o.list());
  assert.equal(o.list().length, 1);
});
