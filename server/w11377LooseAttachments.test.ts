// w11377: a loose file outside any repository in a finished worker's light agent folder counts as saved when its exact
// bytes are already a non-player attachment (record + stored blob of that size) in the portal's AttachmentStore.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LightFolders, LightDeleteRefused } from '../machine/lightFolders.ts';
import { hashLoose, LOOSE_FILES_MAX } from '../machine/looseCopy.ts';
import { AttachmentStore } from './attachments.ts';
import { dropLightWithAttachments, looseAttachmentsMode } from './looseAttachments.ts';
import { OWNER_ONLY_KEYS, SETTABLE_KEYS, normalizeSetting, setAppConfig } from './appConfig.ts';
import type { Config } from './config.ts';
import type { SavedLooseFile } from './machineProtocol.ts';
import { PlaceAgain, LIGHT_GRACE_MS } from './placeAgain.ts';
import type { Machine, MachineSandbox } from '../shared/types.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'w11377-'));
const noGit = async () => ({ code: 0, stdout: '', stderr: '' });
const noPlaces = async () => [];

async function makeFixture(t: test.TestContext) {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sbRoot = path.join(dir, 'sb');
  const attRoot = path.join(dir, 'att');
  let now = Date.parse('2026-12-25T08:00:00Z');
  const store = new AttachmentStore(attRoot, () => undefined, () => now);
  const lf = new LightFolders({ root: () => sbRoot, git: noGit, places: noPlaces });
  return {
    dir,
    sbRoot,
    store,
    lf,
    setNow: (ms: number) => (now = ms),
    addFile: async (name: string, bytes: Buffer | string, extra?: { publishedPlayer?: true }) => {
      const sub = path.join(dir, `src-${Math.random().toString(36).slice(2)}`);
      fs.mkdirSync(sub, { recursive: true });
      const src = path.join(sub, name);
      fs.writeFileSync(src, bytes);
      const rec = await store.addFile(src, { source: 'test' });
      if (extra?.publishedPlayer) {
        (rec as unknown as { publishedPlayer?: true }).publishedPlayer = true;
      }
      return rec;
    },
  };
}

test('w11377: app config looseAttachments is off/warn/on, owner-only, live; unset/null defaults to warn', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{}');
  const cfg = {} as Config;
  assert.ok(SETTABLE_KEYS.includes('looseAttachments'));
  assert.ok(OWNER_ONLY_KEYS.has('looseAttachments'));
  assert.equal(looseAttachmentsMode(undefined), 'warn');
  assert.equal(looseAttachmentsMode(null), 'warn');
  assert.equal(looseAttachmentsMode('off'), 'off');
  assert.equal(looseAttachmentsMode('on'), 'on');
  assert.throws(() => normalizeSetting('looseAttachments', 'yes'), /"warn"/);
  setAppConfig(file, cfg, 'looseAttachments', 'on');
  assert.equal(cfg.looseAttachments, 'on');
  setAppConfig(file, cfg, 'looseAttachments', 'off');
  assert.equal(cfg.looseAttachments, 'off');
  setAppConfig(file, cfg, 'looseAttachments', null);
  assert.equal(cfg.looseAttachments, undefined);
});

test('w11377: match goes in "on" mode, names file and attachment id, and touches the attachment record', async (t) => {
  const fx = await makeFixture(t);
  const payload = Buffer.from('PK\x03\x04w11192-work-archive-bytes');
  const rec = await fx.addFile('w11192-work.zip', payload);
  const beforeTouch = rec.lastUsedAt;
  fx.setNow(Date.parse('2026-12-25T10:00:00Z'));

  fx.lf.create('agent30');
  fs.writeFileSync(path.join(fx.lf.pathOf('agent30')!, 'w11192-work.zip'), payload);

  const answer = await dropLightWithAttachments({
    machineId: 'beast',
    folder: 'agent30',
    mode: () => 'on',
    attachments: fx.store,
    del: (savedLoose) => fx.lf.remove('agent30', { over: true, savedLoose }),
  });

  assert.equal(fx.lf.has('agent30'), false, 'matched folder was deleted');
  assert.match(answer, /w11192-work\.zip/);
  assert.ok(answer.includes(rec.id), `answer should name ${rec.id}: ${answer}`);
  assert.notEqual(fx.store.get(rec.id)!.lastUsedAt, beforeTouch, 'touch() refreshed lastUsedAt');
  assert.equal(fx.store.get(rec.id)!.lastUsedAt, '2026-12-25T10:00:00.000Z');
});

test('w11377: warn mode logs folder, file and attachment id without deleting or touching; off mode stays silent and keeps folder', async (t) => {
  const fx = await makeFixture(t);
  const payload = Buffer.from('PK\x03\x04archive-for-warn');
  const rec = await fx.addFile('w11192-work.zip', payload);
  const beforeTouch = rec.lastUsedAt;
  fx.setNow(Date.parse('2026-12-25T11:00:00Z'));

  fx.lf.create('agent30');
  fs.writeFileSync(path.join(fx.lf.pathOf('agent30')!, 'w11192-work.zip'), payload);

  const logs: string[] = [];
  await assert.rejects(
    dropLightWithAttachments({
      machineId: 'beast',
      folder: 'agent30',
      mode: () => 'warn',
      attachments: fx.store,
      del: (savedLoose) => fx.lf.remove('agent30', { over: true, savedLoose }),
      log: (l) => logs.push(l),
    }),
    /delete refused/,
  );
  assert.equal(fx.lf.has('agent30'), true, 'warn mode keeps the folder');
  assert.equal(fx.store.get(rec.id)!.lastUsedAt, beforeTouch, 'warn mode does not touch');
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /beast\/agent30/);
  assert.match(logs[0]!, /w11192-work\.zip/);
  assert.ok(logs[0]!.includes(rec.id));
  assert.match(logs[0]!, /would delete/);

  // Off mode: way back — silent, keeps folder, does not touch.
  const offLogs: string[] = [];
  await assert.rejects(
    dropLightWithAttachments({
      machineId: 'beast',
      folder: 'agent30',
      mode: () => 'off',
      attachments: fx.store,
      del: (savedLoose) => fx.lf.remove('agent30', { over: true, savedLoose }),
      log: (l) => offLogs.push(l),
    }),
    /delete refused/,
  );
  assert.equal(fx.lf.has('agent30'), true, 'off mode keeps the folder');
  assert.equal(offLogs.length, 0, 'off mode logs nothing');
});

test('w11377: same name with other bytes stays', async (t) => {
  const fx = await makeFixture(t);
  const rec = await fx.addFile('w11192-work.zip', Buffer.from('original-bytes-1234'));
  fx.lf.create('agent30');
  fs.writeFileSync(path.join(fx.lf.pathOf('agent30')!, 'w11192-work.zip'), Buffer.from('different-bytes-999'));

  await assert.rejects(
    dropLightWithAttachments({
      machineId: 'beast',
      folder: 'agent30',
      mode: () => 'on',
      attachments: fx.store,
      del: (savedLoose) => fx.lf.remove('agent30', { over: true, savedLoose }),
    }),
    /delete refused.*w11192-work\.zip/,
  );
  assert.equal(fx.lf.has('agent30'), true, 'same name with other bytes keeps folder');
  assert.ok(fx.store.get(rec.id));
});

test('w11377: file changed between the two hashes stays (both between calls and right before rename)', async (t) => {
  const fx = await makeFixture(t);
  const payload = Buffer.from('1234567890abcdef');
  const altered = Buffer.from('fedcba0987654321'); // exact same length!
  const rec = await fx.addFile('work.bin', payload);

  // Case A: changed between first refusal hash and second remove call.
  fx.lf.create('agent1');
  const p1 = path.join(fx.lf.pathOf('agent1')!, 'work.bin');
  fs.writeFileSync(p1, payload);
  let calls = 0;
  await assert.rejects(
    dropLightWithAttachments({
      machineId: 'pc',
      folder: 'agent1',
      mode: () => 'on',
      attachments: fx.store,
      del: async (savedLoose) => {
        calls++;
        if (calls === 2) fs.writeFileSync(p1, altered);
        return fx.lf.remove('agent1', { over: true, savedLoose });
      },
    }),
    /delete refused/,
  );
  assert.equal(calls, 2);
  assert.equal(fx.lf.has('agent1'), true, 'file changed between calls stays');

  // Case B: changed inside the second remove call after refuseUnsaved, keeping exact same size AND mtime!
  let mutated = false;
  const lfMutate = new LightFolders({
    root: () => fx.sbRoot,
    git: noGit,
    places: async () => {
      if (!mutated) {
        mutated = true;
        const p2 = path.join(fx.lf.pathOf('agent2')!, 'work.bin');
        const st = fs.statSync(p2);
        fs.writeFileSync(p2, altered);
        fs.utimesSync(p2, st.atime, st.mtime);
      }
      return [];
    },
  });
  lfMutate.create('agent2');
  const p2 = path.join(lfMutate.pathOf('agent2')!, 'work.bin');
  fs.writeFileSync(p2, payload);
  const saved: SavedLooseFile[] = [{ path: 'work.bin', size: payload.length, sha256: rec.sha256, id: rec.id }];
  await assert.rejects(lfMutate.remove('agent2', { over: true, savedLoose: saved }), /loose file\(s\) changed while it was checked/);
  assert.equal(lfMutate.has('agent2'), true, 'file changed with same size & mtime right before rename stays');
});

test('w11377: record without stored blob (or wrong blob size) stays', async (t) => {
  const fx = await makeFixture(t);
  const payload = Buffer.from('missing-blob-bytes');
  const rec = await fx.addFile('work.zip', payload);
  // Remove the stored blob on disk while leaving the index record intact.
  fs.rmSync(fx.store.blobPath(rec.sha256), { force: true });
  assert.equal(fx.store.savedBySha(rec.sha256, rec.size), undefined);

  fx.lf.create('agent3');
  fs.writeFileSync(path.join(fx.lf.pathOf('agent3')!, 'work.zip'), payload);

  await assert.rejects(
    dropLightWithAttachments({
      machineId: 'pc',
      folder: 'agent3',
      mode: () => 'on',
      attachments: fx.store,
      del: (savedLoose) => fx.lf.remove('agent3', { over: true, savedLoose }),
    }),
    /delete refused/,
  );
  assert.equal(fx.lf.has('agent3'), true, 'record without blob stays');
  // Also test wrong blob size on disk (truncated/corrupted blob).
  const payload2 = Buffer.from('full-blob-bytes-12345');
  const rec2 = await fx.addFile('work2.zip', payload2);
  fs.writeFileSync(fx.store.blobPath(rec2.sha256), Buffer.from('short'));
  assert.equal(fx.store.savedBySha(rec2.sha256, rec2.size), undefined, 'wrong blob size does not count');
});

test('w11377: packed game player attachment does not count (by flag or player filename)', async (t) => {
  const fx = await makeFixture(t);
  const payload = Buffer.from('packed-player-bytes');
  const rec = await fx.addFile('player-abcdef1-win.zip', payload, { publishedPlayer: true });
  assert.equal(fx.store.savedBySha(rec.sha256, rec.size), undefined);

  const payloadByName = Buffer.from('packed-player-by-name');
  const recByName = await fx.addFile('player-0123456789abcdef0123456789abcdef01234567-win.tar.gz', payloadByName);
  assert.equal(fx.store.savedBySha(recByName.sha256, recByName.size), undefined, 'playerAttachmentOf filename does not count even without publishedPlayer flag');

  fx.lf.create('agent4');
  fs.writeFileSync(path.join(fx.lf.pathOf('agent4')!, 'player.zip'), payload);

  await assert.rejects(
    dropLightWithAttachments({
      machineId: 'pc',
      folder: 'agent4',
      mode: () => 'on',
      attachments: fx.store,
      del: (savedLoose) => fx.lf.remove('agent4', { over: true, savedLoose }),
    }),
    /delete refused/,
  );
  assert.equal(fx.lf.has('agent4'), true, 'packed player does not count as saved');
});

test('w11377: nested loose file goes on match; LOOSE_FILES_MAX bound hashes nothing; matched loose + dirty repo stays without touching', async (t) => {
  const fx = await makeFixture(t);
  const payload = Buffer.from('nested-archive-bytes');
  const rec = await fx.addFile('nested.zip', payload);

  // Nested subdirectory loose file matches and goes.
  fx.lf.create('agent8');
  const sub = path.join(fx.lf.pathOf('agent8')!, 'sub', 'dir');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'nested.zip'), payload);
  const ans = await dropLightWithAttachments({
    machineId: 'pc',
    folder: 'agent8',
    mode: () => 'on',
    attachments: fx.store,
    del: (savedLoose) => fx.lf.remove('agent8', { over: true, savedLoose }),
  });
  assert.equal(fx.lf.has('agent8'), false);
  assert.match(ans, /sub\/dir\/nested\.zip/);

  // Over LOOSE_FILES_MAX: hashLoose returns [].
  const tooMany = Array.from({ length: LOOSE_FILES_MAX + 1 }, (_, i) => `f${i}.txt`);
  assert.deepEqual(hashLoose(fx.dir, tooMany), []);

  // Matched loose file + repo with uncommitted work: stays, only repo work refused, touch() not called.
  const beforeTouch = fx.store.get(rec.id)!.lastUsedAt;
  fx.setNow(Date.parse('2026-12-25T14:00:00Z'));
  const lfRepo = new LightFolders({
    root: () => fx.sbRoot,
    places: noPlaces,
    git: async (_cwd, args) => {
      if (args[0] === 'status' && !args.includes('--ignored')) return { code: 0, stdout: ' M dirty.ts\0', stderr: '' };
      if (args[0] === 'remote' && args[1] === 'get-url') return { code: 0, stdout: 'https://github.com/Final-Factory/ff-factory.git\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  lfRepo.create('agent9');
  const dir9 = lfRepo.pathOf('agent9')!;
  fs.mkdirSync(path.join(dir9, 'repo', '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir9, 'nested.zip'), payload);
  let repoErr = '';
  await assert.rejects(
    dropLightWithAttachments({
      machineId: 'pc',
      folder: 'agent9',
      mode: () => 'on',
      attachments: fx.store,
      del: (savedLoose) => lfRepo.remove('agent9', { over: true, savedLoose }),
    }),
    (e: Error) => {
      repoErr = e.message;
      return true;
    },
  );
  assert.equal(lfRepo.has('agent9'), true, 'dirty repo keeps folder even when loose file matched');
  assert.match(repoErr, /uncommitted or untracked/);
  assert.doesNotMatch(repoErr, /nested\.zip/);
  assert.equal(fx.store.get(rec.id)!.lastUsedAt, beforeTouch, 'touch() not called when repo work keeps folder');
});

test('w11377: one matched plus one unmatched stays, names only the unmatched file, and does not touch', async (t) => {
  const fx = await makeFixture(t);
  const matchedBytes = Buffer.from('already-in-store');
  const rec = await fx.addFile('saved.zip', matchedBytes);
  const beforeTouch = rec.lastUsedAt;
  fx.setNow(Date.parse('2026-12-25T12:00:00Z'));

  fx.lf.create('agent5');
  const dir5 = fx.lf.pathOf('agent5')!;
  fs.writeFileSync(path.join(dir5, 'saved.zip'), matchedBytes);
  fs.writeFileSync(path.join(dir5, 'keep-me.txt'), 'unsaved note');

  let errMsg = '';
  await assert.rejects(
    dropLightWithAttachments({
      machineId: 'pc',
      folder: 'agent5',
      mode: () => 'on',
      attachments: fx.store,
      del: (savedLoose) => fx.lf.remove('agent5', { over: true, savedLoose }),
    }),
    (e: Error) => {
      errMsg = e.message;
      return true;
    },
  );
  assert.equal(fx.lf.has('agent5'), true, 'folder with one unmatched file stays');
  assert.match(errMsg, /keep-me\.txt/, 'unmatched file is named as unsaved');
  assert.doesNotMatch(errMsg, /saved\.zip/, 'matched file is NOT named as unsaved');
  assert.equal(fx.store.get(rec.id)!.lastUsedAt, beforeTouch, 'touch() not called when folder stays');
});

test('w11377: symlink is never hashed or skipped, so matched file + symlink stays', async (t) => {
  const fx = await makeFixture(t);
  const matchedBytes = Buffer.from('plain-file-bytes');
  await fx.addFile('saved.zip', matchedBytes);

  fx.lf.create('agent6');
  const dir6 = fx.lf.pathOf('agent6')!;
  fs.writeFileSync(path.join(dir6, 'saved.zip'), matchedBytes);
  fs.symlinkSync(path.join(dir6, 'saved.zip'), path.join(dir6, 'link.zip'));

  const hashes = hashLoose(dir6, ['saved.zip', 'link.zip']);
  assert.deepEqual(
    hashes.map((h) => h.path),
    ['saved.zip'],
    'symlink is excluded from hashLoose',
  );

  await assert.rejects(
    dropLightWithAttachments({
      machineId: 'pc',
      folder: 'agent6',
      mode: () => 'on',
      attachments: fx.store,
      del: (savedLoose) => fx.lf.remove('agent6', { over: true, savedLoose }),
    }),
    /link\.zip/,
  );
  assert.equal(fx.lf.has('agent6'), true, 'folder with symlink stays');
});

test('w11377: older daemon (omits looseFiles or ignores savedLoose) keeps the folder', async (t) => {
  const fx = await makeFixture(t);
  const payload = Buffer.from('older-daemon-bytes');
  await fx.addFile('work.zip', payload);

  fx.lf.create('agent7');
  fs.writeFileSync(path.join(fx.lf.pathOf('agent7')!, 'work.zip'), payload);

  // Older daemon refusal carries no looseFiles field.
  let calls = 0;
  await assert.rejects(
    dropLightWithAttachments({
      machineId: 'old-pc',
      folder: 'agent7',
      mode: () => 'on',
      attachments: fx.store,
      del: async () => {
        calls++;
        throw new Error('delete refused: light folder agent7 holds what a new clone would lack (file(s) outside any repository: work.zip); nothing was deleted');
      },
    }),
    /delete refused/,
  );
  assert.equal(calls, 1, 'no second call when older daemon omits looseFiles');
  assert.equal(fx.lf.has('agent7'), true);

  // Even if savedLoose were sent to an older daemon that ignores it, it refuses and keeps the folder.
  let secondCalls = 0;
  await assert.rejects(
    dropLightWithAttachments({
      machineId: 'old-pc',
      folder: 'agent7',
      mode: () => 'on',
      attachments: fx.store,
      del: async () => {
        secondCalls++;
        // Simulates a daemon that ignores savedLoose on the 2nd call.
        if (secondCalls === 1) {
          const hashes = hashLoose(fx.lf.pathOf('agent7')!, ['work.zip']);
          throw new LightDeleteRefused('delete refused', { looseFiles: hashes, onlyLoose: true });
        }
        return fx.lf.remove('agent7', { over: true }); // savedLoose ignored!
      },
    }),
    /delete refused/,
  );
  assert.equal(secondCalls, 2);
  assert.equal(fx.lf.has('agent7'), true, 'older daemon ignoring savedLoose keeps the folder');
});

test('w11377: PlaceAgain clears dropRefused when looseAttachments mode changes live (warn -> on)', async () => {
  let mode: 'warn' | 'on' = 'warn';
  const now = Date.parse('2026-12-25T12:00:00Z');
  const sb: MachineSandbox = {
    id: 'agent30',
    kind: 'light',
    branch: '',
    base: '',
    path: '/tmp/agent30',
    createdAt: new Date(now - LIGHT_GRACE_MS - 60_000).toISOString(),
    status: 'ready',
    purpose: '',
    sessionIds: [],
    // w11545: only a folder this portal asked for itself is judged with no worker in it.
    madeHere: true,
    unity: { state: 'stopped' },
  };
  const m: Machine = { id: 'beast', name: 'beast', sandboxes: [sb] } as Machine;
  let attempts = 0;
  const pa = new PlaceAgain({
    now: () => now,
    sessions: () => [],
    machine: () => m,
    machines: () => [m],
    isLive: () => false,
    online: () => true,
    workOver: () => true,
    light: () => true,
    looseAttachments: () => mode,
    dropLight: async () => {
      attempts++;
      if (mode === 'warn') throw new Error('delete refused: light folder agent30');
      return 'Deleted light folder agent30 (/tmp/agent30). Loose file(s) already in attachment store: w11192-work.zip (att_bb3mdz6vsus5).';
    },
    save: () => {},
  } as unknown as ConstructorParameters<typeof PlaceAgain>[0]);

  pa.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(attempts, 1);

  // Same mode: still cached in dropRefused, not retried immediately.
  pa.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(attempts, 1);

  // Mode flips live warn -> on: dropRefused cleared, retried on next sweep!
  mode = 'on';
  pa.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(attempts, 2);
});
