import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { Auth } from './auth.ts';
import { ClaudeLending, LENDING_FILE } from './claudeLending.ts';
import { Devices } from './devices.ts';
import { fileStamps } from './fileStamps.ts';
import { tmpDir } from './testTmp.ts';

const req = { socket: { remoteAddress: '203.0.113.7' }, headers: {} } as unknown as http.IncomingMessage;

test('w11167: what fffctl wrote a moment ago counts at a sign-in, and no edit of the portal writes over it', async (t) => {
  const data = tmpDir('ff-fresh-', t);
  const other = tmpDir('ff-fresh-cli-', t);
  const portal = new Auth(data, { trustProxy: false });
  await portal.setUser('ben', 'correct horse battery');
  // fffctl: a copy of its files, so this process is not told of its writes, as with a process of its own
  const byCli = async (files: string[], change: () => unknown) => {
    for (const f of files) if (fs.existsSync(path.join(data, f))) fs.copyFileSync(path.join(data, f), path.join(other, f));
    await change();
    for (const f of files) fs.copyFileSync(path.join(other, f), path.join(data, f));
  };
  const cli = new Auth(other, { trustProxy: false });
  t.after(() => fileStamps.stopForTests());
  fileStamps.watch(3_600_000); // no look of its own comes in time
  const names = () => portal.users().map((u) => u.username).sort();
  assert.deepEqual(names(), ['ben']);

  await byCli(['users.json'], () => cli.setUser('ann', 'a password of ann'));
  assert.deepEqual(names(), ['ben'], 'the last look');
  assert.equal((await portal.login(req, 'ann', 'a password of ann')).ok, true, 'a new login signs in at once');
  await byCli(['users.json'], () => cli.setUser('ann', 'another password'));
  assert.equal((await portal.login(req, 'ann', 'a password of ann')).ok, false, 'the old password ends at once');

  await byCli(['users.json'], () => cli.setUser('cat', 'a password of cat'));
  portal.setProfile('ben', { displayName: 'Ben' });
  assert.deepEqual(names(), ['ann', 'ben', 'cat'], 'an edit keeps the login fffctl made');

  assert.deepEqual(portal.apiKeyInfos(), []);
  await byCli(['users.json', 'api-keys.json'], () => cli.createApiKey('one'));
  portal.createApiKey('two');
  assert.deepEqual(portal.apiKeyInfos().map((k) => k.name).sort(), ['one', 'two']);

  const seen = new Devices(data);
  const d = seen.upsert('ann', 'aa', req, '203.0.113.7', 'pending');
  await byCli(['devices.json'], () => new Devices(other).decide(d.id, 'approve', 'fffctl'));
  assert.equal(seen.upsert('ann', 'aa', req, '203.0.113.7', 'pending').status, 'approved', 'an approval is not written back to pending');

  const lending = new ClaudeLending(data);
  lending.set('ben', 'gizmo', false);
  await byCli([LENDING_FILE], () => new ClaudeLending(other).set('ann', 'gizmo', false));
  lending.set('ben', 'gizmo', true);
  assert.equal(lending.choice('ann', 'gizmo'), false);
});
