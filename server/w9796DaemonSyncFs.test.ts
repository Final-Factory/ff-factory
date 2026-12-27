// w9796: the daemon's last synchronous file steps that held its event loop on BEAST's F: (a ReFS Dev Drive; daemon.log stall
// profiles, 2026-12-18): the self-reboot heartbeat (writeAlive, 26.4 s), the updater's job files (selfUpdate readJson and
// writeJson, 16.6 s). Their async twins answer as the sync ones did, leave no temp file, and never make a removed folder again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DAEMON_ALIVE, SELF_REBOOT_STATE, aliveWritten, readSelfReboot, readSelfRebootAsync, writeAliveAsync } from '../machine/selfReboot.ts';
import { installOf, installOfAsync, keepRootJson, keepRootJsonAsync, markReportedAsync, pendingReportAsync, readJson, readJsonAsync, rootBackupOf, updateFiles, writeJsonAsync } from '../machine/selfUpdate.ts';
import { tmpDir } from './testTmp.ts';

const AT = '2026-12-18T10:55:52.000Z';

test('w9796: the heartbeat is written off the caller\'s turn, whole, one write at a time, and leaves no temp file', async (t) => {
  const dir = tmpDir('w9796alive-', t);
  const file = path.join(dir, DAEMON_ALIVE);
  const first = writeAliveAsync(dir, true, new Date(AT));
  assert.equal(fs.existsSync(file), false, 'not written on the caller\'s turn');
  // a beat asked for while one is written is skipped: the next one, 30 s on, is newer
  assert.equal(await writeAliveAsync(dir, false, new Date(AT)), false);
  assert.equal(await first, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { pid: process.pid, at: AT, linked: true });
  const down = { at: AT, why: 'no link: ECONNREFUSED' };
  assert.equal(await writeAliveAsync(dir, false, new Date(AT), down), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).portalUnreachable, down);
  assert.deepEqual(fs.readdirSync(dir), [DAEMON_ALIVE]);
});

test('w9796: a heartbeat that cannot be written (no logs folder) answers false, throws nothing and makes no folder', async (t) => {
  const dir = path.join(tmpDir('w9796alivegone-', t), 'logs');
  assert.equal(await writeAliveAsync(dir, true, new Date(AT)), false);
  await aliveWritten();
  assert.equal(fs.existsSync(dir), false);
});

test('w9796: readSelfRebootAsync answers as readSelfReboot, the byte order mark and a bad file included', async (t) => {
  const dir = tmpDir('w9796reboot-', t);
  for (const p of ['darwin', 'linux', 'freebsd'] as const) assert.deepEqual(await readSelfRebootAsync(dir, p), readSelfReboot(dir, p));
  assert.equal(await readSelfRebootAsync(dir, 'win32'), undefined, 'no file yet');
  fs.writeFileSync(path.join(dir, SELF_REBOOT_STATE), '﻿' + JSON.stringify({ mode: 'warn', why: 'auto logon', eligible: true, checkedAt: AT }));
  assert.deepEqual(await readSelfRebootAsync(dir, 'win32'), readSelfReboot(dir, 'win32'));
  assert.equal((await readSelfRebootAsync(dir, 'win32'))?.why, 'auto logon');
  fs.writeFileSync(path.join(dir, SELF_REBOOT_STATE), '{ half');
  assert.equal(await readSelfRebootAsync(dir, 'win32'), undefined);
});

test('w9796: writeJsonAsync and readJsonAsync answer as the sync pair, leave no temp file, and never make a removed parent again', async (t) => {
  const root = tmpDir('w9796json-', t);
  const f = updateFiles(path.join(root, 'daemon'));
  fs.mkdirSync(path.join(root, 'daemon'));
  // the update folder (the file's own) is made; its parents never are
  await writeJsonAsync(f.job, { id: 'a', phase: 'done' });
  assert.deepEqual(readJson(f.job), { id: 'a', phase: 'done' });
  assert.deepEqual(await readJsonAsync(f.job), { id: 'a', phase: 'done' });
  fs.writeFileSync(f.result, '﻿{"id":"a"}');
  assert.deepEqual(await readJsonAsync(f.result), readJson(f.result), 'a byte order mark is skipped, as the sync one does');
  assert.equal(await readJsonAsync(path.join(root, 'none.json')), undefined);
  await Promise.all([writeJsonAsync(f.job, { id: 'b' }), writeJsonAsync(f.job, { id: 'c' })]);
  assert.ok(['b', 'c'].includes(readJson<{ id: string }>(f.job)!.id), 'two writes at once each leave a whole file');
  assert.deepEqual(fs.readdirSync(f.dir).sort(), ['job.json', 'result.json'], 'no temp file');
  // a clean-up removed the daemon's folder while a write was on its way: it fails, and the folder stays gone
  fs.rmSync(path.join(root, 'daemon'), { recursive: true });
  await assert.rejects(writeJsonAsync(f.job, { id: 'd' }));
  assert.equal(fs.existsSync(path.join(root, 'daemon')), false);
});

test('w9796: the report is found and marked sent off the event loop, as pendingReport and markReported did', async (t) => {
  const appDir = tmpDir('w9796report-', t);
  const f = updateFiles(appDir);
  assert.equal(await pendingReportAsync(appDir), undefined, 'no job');
  await writeJsonAsync(f.job, { id: 'j1', phase: 'done' });
  assert.equal(await pendingReportAsync(appDir), undefined, 'no result');
  await writeJsonAsync(f.result, { id: 'j0', ok: true });
  assert.equal(await pendingReportAsync(appDir), undefined, "another job's result");
  await writeJsonAsync(f.result, { id: 'j1', ok: true });
  assert.equal((await pendingReportAsync(appDir))?.id, 'j1');
  await markReportedAsync(appDir, 'other');
  assert.equal(readJson<{ reported?: boolean }>(f.job)?.reported, undefined, "another id's mark changes nothing");
  await markReportedAsync(appDir, 'j1');
  assert.equal(readJson<{ reported?: boolean }>(f.job)?.reported, true);
  assert.equal(await pendingReportAsync(appDir), undefined, 'sent once');
});

test('w9796: keepRootJsonAsync does what keepRootJson does (w1918): the spare copy, root.json put back only on its Dev Drive, never throwing', async (t) => {
  const tmp = tmpDir('w9796rootjson-', t);
  const root = path.join(tmp, 'V', 'ffw');
  const appDir = path.join(tmp, 'D', 'daemon');
  fs.mkdirSync(root, { recursive: true });
  const onDrive = { machineId: 'mx', service: 'FFFactoryDaemon', devDrive: { rootOnDrive: true, host: path.join(tmp, 'D') } };
  fs.writeFileSync(path.join(root, 'root.json'), '﻿' + JSON.stringify(onDrive));
  assert.equal(await keepRootJsonAsync(root, appDir), undefined);
  assert.equal(fs.readFileSync(rootBackupOf(appDir), 'utf8'), JSON.stringify(onDrive), 'copied without the byte order mark');
  assert.deepEqual(await installOfAsync(root), installOf(root));
  assert.deepEqual(await installOfAsync(root), { service: 'FFFactoryDaemon', platform: undefined });
  fs.writeFileSync(path.join(root, 'root.json'), '{ half');
  assert.match((await keepRootJsonAsync(root, appDir)) ?? '', /root\.json was unreadable: put back from .*root-backup\.json/);
  assert.equal(readJson<{ service: string }>(path.join(root, 'root.json'))?.service, 'FFFactoryDaemon');
  fs.rmSync(root, { recursive: true });
  assert.match((await keepRootJsonAsync(root, appDir)) ?? '', /was missing: put back/);
  assert.ok(fs.existsSync(path.join(root, 'root.json')));
  const blocked = path.join(tmp, 'file-not-drive');
  fs.writeFileSync(blocked, '');
  assert.equal(await keepRootJsonAsync(path.join(blocked, 'ffw'), appDir), undefined, 'a drive not attached: nothing, no throw');
  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, 'root.json'), JSON.stringify({ machineId: 'mx', service: 'svc' }));
  const plainApp = path.join(plain, 'daemon');
  await keepRootJsonAsync(plain, plainApp);
  fs.rmSync(path.join(plain, 'root.json'));
  assert.equal(await keepRootJsonAsync(plain, plainApp), undefined);
  assert.equal(fs.existsSync(path.join(plain, 'root.json')), false, 'not on its Dev Drive: never put back');
  assert.equal(keepRootJson(plain, plainApp), undefined, 'the sync one agrees');
  assert.deepEqual(fs.readdirSync(path.dirname(rootBackupOf(appDir))), ['root-backup.json'], 'no temp file');
});
