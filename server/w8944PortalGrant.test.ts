// w8944 (docs/multi-project.md §8.1 H2): the portal's own grant on a login, apart from its Final Factory role: who manages
// the vault, devices, push and Portal settings. Every Final Factory owner of before keeps it by the one-time migration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Auth, HUB_PROJECT, portalRole } from './auth.ts';

const tmp = (t: { after: (fn: () => void) => void }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8944-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
};
const PW = 'correct horse battery staple';
type Raw = { username: string; role?: string; admin?: boolean; portal?: string; projects?: Record<string, string> };
const raw = (dir: string, file: string) => (fs.existsSync(path.join(dir, file)) ? (JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as Raw[]) : []);

test('portalRole: the admin always; else the written grant; else (before the migration) a Final Factory owner', () => {
  assert.equal(portalRole({ admin: true, portal: 'none', projects: {} }), 'owner');
  assert.equal(portalRole({ portal: 'owner', projects: { wingman: 'member' } }), 'owner');
  assert.equal(portalRole({ portal: 'none', projects: { [HUB_PROJECT]: 'owner' } }), 'none', 'the grant, not the project role');
  assert.equal(portalRole({ projects: { [HUB_PROJECT]: 'owner' } }), 'owner');
  assert.equal(portalRole({ projects: { [HUB_PROJECT]: 'member' } }), 'none');
  assert.equal(portalRole({ projects: { wingman: 'owner' } }), 'none');
});

test('the migration gives every Final Factory owner the portal grant, once, and nobody else', async (t) => {
  const dir = tmp(t);
  // users.json as w8913 wrote it: Ben the admin, Lothsahn and Rik owners of Final Factory, Mem a member; Sam of Wingman only.
  fs.writeFileSync(
    path.join(dir, 'users.json'),
    JSON.stringify([
      { username: 'ben', hash: 'x', role: 'owner', admin: true, projects: { [HUB_PROJECT]: 'owner' } },
      { username: 'loth', hash: 'x', role: 'owner', projects: { [HUB_PROJECT]: 'owner' } },
      { username: 'rik', hash: 'x', role: 'owner', projects: { [HUB_PROJECT]: 'owner', wingman: 'member' } },
      { username: 'mem', hash: 'x', role: 'member', projects: { [HUB_PROJECT]: 'member' } },
    ]),
  );
  fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify([{ username: 'sam', hash: 'x', role: 'owner', projects: { wingman: 'owner' } }]));
  const auth = new Auth(dir, { trustProxy: false });
  // Before it is written, the same answer: nobody loses or gains the vault at the upgrade.
  assert.deepEqual(['ben', 'loth', 'rik', 'mem', 'sam'].map((u) => auth.ownsPortal(u)), [true, true, true, false, false]);
  assert.equal(auth.writeExplicitPortal(), true);
  assert.equal(auth.writeExplicitPortal(), false, 'once');
  assert.deepEqual(raw(dir, 'users.json').map((u) => `${u.username}:${u.portal}`), ['ben:owner', 'loth:owner', 'rik:owner', 'mem:none']);
  assert.ok(raw(dir, 'people.json').every((u) => u.portal === undefined && u.admin === undefined), 'people.json never holds a portal grant');
  assert.deepEqual(['ben', 'loth', 'rik', 'mem', 'sam'].map((u) => auth.ownsPortal(u)), [true, true, true, false, false]);
  assert.deepEqual(auth.accounts().map((a) => `${a.userId}:${a.portal}`), ['ben:true', 'loth:true', 'rik:true', 'mem:false', 'sam:false']);

  // Lothsahn's Final Factory role and his portal grant are apart now: a member of Final Factory keeps the vault.
  auth.setGrants('loth', { projects: { [HUB_PROJECT]: 'member' } });
  assert.equal(auth.ownsPortal('loth'), true);
  assert.equal(auth.userInfo('loth')?.role, 'member', 'his Final Factory role is its own');
  assert.equal(auth.isAdmin('loth'), false, 'never Projects & People');
  // The grant taken: a Final Factory owner without it manages no vault.
  auth.setGrants('rik', { portal: false });
  assert.equal(auth.ownsPortal('rik'), false);
  assert.equal(auth.managesHere('rik'), false);
  assert.equal(auth.userInfo('rik')?.role, 'owner', 'still an owner of Final Factory');
  // Given to a login of Wingman only: it moves to users.json (the hub's own) and holds the portal, not Final Factory.
  auth.setGrants('sam', { portal: true });
  assert.ok(raw(dir, 'users.json').some((u) => u.username === 'sam' && u.portal === 'owner'));
  assert.ok(!raw(dir, 'people.json').some((u) => u.username === 'sam'));
  assert.equal(auth.ownsPortal('sam'), true);
  assert.equal(auth.account('sam')?.projects[HUB_PROJECT], undefined);
  // Taken again, Sam goes back to people.json without it.
  auth.setGrants('sam', { portal: false });
  assert.ok(raw(dir, 'people.json').some((u) => u.username === 'sam' && u.portal === undefined));
  assert.equal(auth.ownsPortal('sam'), false);
  assert.throws(() => auth.setGrants('mem', { portal: 'yes' as unknown as boolean }), /portal is true or false/);
});

test("a new login holds the portal grant only when given, or as the portal's first login", async (t) => {
  const dir = tmp(t);
  const auth = new Auth(dir, { trustProxy: false });
  await auth.setUser('first', PW);
  await auth.setUser('owner2', PW, { role: 'owner' });
  await auth.setUser('given', PW, {}, { projects: { wingman: 'owner' }, portal: true });
  assert.deepEqual(['first', 'owner2', 'given'].map((u) => auth.ownsPortal(u)), [true, false, true]);
  assert.equal(auth.writeExplicitPortal(), false, 'new logins are written with it');
});

test('a cell knows no portal grant: its owners are its project\'s', async (t) => {
  const dir = tmp(t);
  const hub = new Auth(dir, { trustProxy: false });
  await hub.setUser('ben', PW, {}, { admin: true });
  await hub.setUser('sam', PW, {}, { projects: { wingman: 'owner' } });
  await hub.setUser('loth', PW, {}, { projects: { [HUB_PROJECT]: 'owner', wingman: 'member' }, portal: true });
  const cell = new Auth(dir, { trustProxy: false, project: 'wingman' });
  assert.equal(cell.ownsPortal('loth'), false);
  assert.equal(cell.managesHere('loth'), false, 'a member of Wingman there');
  assert.equal(cell.managesHere('sam'), true);
  assert.equal(hub.managesHere('sam'), false);
  assert.equal(hub.managesHere('loth'), true);
});
