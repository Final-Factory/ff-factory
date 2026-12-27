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

  await byCli(['users.json'], () => cli.setUser('dan', 'a password of dan'));
  const hash = (JSON.parse(fs.readFileSync(path.join(data, 'users.json'), 'utf8')) as { hash: string }[])[0].hash;
  assert.equal(portal.importLogin({ username: 'eve', hash, role: 'member' } as Parameters<Auth['importLogin']>[0], 'gizmo').done, 'added');
  assert.deepEqual(names(), ['ann', 'ben', 'cat', 'dan', 'eve'], 'an import keeps it too');

  await byCli(['users.json'], () => cli.setUser('fay', 'a password of fay'));
  assert.ok(portal.accountsNow().some((a) => a.userId === 'fay'));
  await byCli(['users.json'], () => cli.setUser('gus', 'a password of gus'));
  await assert.rejects(portal.setUser('gus', 'made by the People page', {}, { projects: {} }), /exists already/);
  assert.equal((await portal.login(req, 'gus', 'a password of gus')).ok, true, 'its password stays');

  // written while the portal hashes a password
  const more = path.join(other, 'more');
  fs.mkdirSync(more);
  fs.copyFileSync(path.join(data, 'users.json'), path.join(more, 'users.json'));
  await new Auth(more, { trustProxy: false }).setUser('hal', 'a password of hal');
  const changing = portal.setUser('ben', 'a new one for ben');
  fs.copyFileSync(path.join(more, 'users.json'), path.join(data, 'users.json'));
  await changing;
  assert.ok(names().includes('hal'));

  assert.deepEqual(portal.apiKeyInfos(), []);
  await byCli(['users.json', 'api-keys.json'], () => cli.createApiKey('one'));
  portal.createApiKey('two');
  assert.deepEqual(portal.apiKeyInfos().map((k) => k.name).sort(), ['one', 'two']);

  let link = '';
  await byCli(['users.json', 'password-links.json'], () => (link = cli.mintPasswordLink('ann').token));
  const at = (ip: string) => ({ socket: { remoteAddress: ip }, headers: {} }) as unknown as http.IncomingMessage;
  assert.equal((await portal.usePasswordLink(at('203.0.113.8'), link, 'picked by ann herself')).ok, true, 'a new link works at once');
  const bad = await Promise.all(Array.from({ length: 40 }, () => portal.usePasswordLink(at('203.0.113.9'), 'x', 'picked by nobody')));
  assert.equal(bad.filter((r) => !r.ok && r.status === 401).length, 5, 'each counts before it waits for the files, so the address limit stops the rest');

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
