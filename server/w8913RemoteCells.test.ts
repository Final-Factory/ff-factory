// w8913 S5a (docs/multi-project.md §4.6, §9.1): an instance put under the hub in place, as a remote cell. The registry's
// remote record, the hub's secret on the instance's machine, the instance's logins kept before the hub's people replace
// them, and the hub bringing them in without trusting the cell with any login it has already.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Auth, hashPassword, importedHashProblem } from './auth.ts';
import { cellInternal } from './cellIdentity.ts';
import { CELL_LOGINS_MAX, checkCellLogins, importCellLogins, loginImportLine } from './cellLogins.ts';
import { Projects, checkProject } from './projects.ts';
import { cellSecretFile, saveCellSecret } from '../machine/cellSecrets.ts';
import { cellExpect, main as toCell, relocateTarget, switchProblem, toCellConfig } from '../scripts/instance/to-cell.ts';
import { parseRestartRequest } from './restart.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'w8913-s5a-'));
const PW = 'correct horse battery staple';
const fakeReq = (method: string, url: string, headers: Record<string, string> = {}) => ({ method, url, headers, socket: { remoteAddress: '127.0.0.1' } }) as unknown as http.IncomingMessage;
const write = (file: string, v: unknown) => fs.writeFileSync(file, JSON.stringify(v, null, 2));
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('the admin adds a portal on another computer: a remote cell on a machine, its logins still to come', () => {
  const p = new Projects(tmp(), () => 'Final Factory');
  const rec = p.add({ id: 'wingman', name: 'Wingman', by: 'ben', url: 'http://100.86.157.116:8894/', machine: 'beast', now: new Date('2026-12-09T00:00:00Z') });
  assert.deepEqual(rec.cell, { url: 'http://100.86.157.116:8894', machine: 'beast' });
  assert.equal(rec.importLogins, true);
  assert.deepEqual(p.cellOf('wingman'), { id: 'wingman', protocol: 'http:', host: '100.86.157.116', port: 8894, remote: true });
  assert.deepEqual(
    p.remoteOn('beast').map((x) => x.id),
    ['wingman'],
  );
  assert.deepEqual(p.remoteOn('m5'), []);
  assert.throws(() => p.add({ id: 'lens-scout', name: 'Lens Scout', by: 'ben', url: 'http://100.86.157.116:8894', machine: 'beast' }), /the cell of "wingman" already/);
  assert.throws(() => p.add({ id: 'lens-scout', name: 'Lens Scout', by: 'ben', url: 'http://100.86.157.116:8895' }), /both its address and the machine/);
  assert.throws(() => p.add({ id: 'lens-scout', name: 'Lens Scout', by: 'ben', url: 'http://100.86.157.116:8895/x', machine: 'beast' }), /nothing more/);
  // A local cell is as before: a port, no machine, nothing to import.
  const local = p.add({ id: 'legal', name: 'Legal', by: 'ben' });
  assert.equal(local.importLogins, undefined);
  assert.equal(typeof local.cell?.port, 'number');
  assert.equal(p.update('wingman', { importLogins: false }).importLogins, undefined);
  p.update('wingman', { archived: true });
  assert.deepEqual(p.remoteOn('beast'), [], 'an archived cell gets no secret');
  assert.match(checkProject({ id: 'x1', name: 'X', cell: { port: 7411, machine: 'beast' } })!, /machine of a remote cell/);
  assert.match(checkProject({ id: 'x1', name: 'X', cell: { url: 'http://1.2.3.4:5', machine: 'no spaces' } })!, /machine id/);
  assert.match(checkProject({ id: 'x1', name: 'X', importLogins: 'yes' })!, /importLogins/);
});

test("the machine keeps the hub's secret of its remote cell, written only when it changed", () => {
  const root = tmp();
  const a = 'a'.repeat(64);
  const r = saveCellSecret(root, 'wingman', a);
  assert.equal(r.file, cellSecretFile(root, 'wingman'));
  assert.equal(r.file, path.join(root, 'secrets', 'cells', 'wingman', 'hub-secret'));
  assert.equal(r.changed, true);
  assert.equal(fs.readFileSync(r.file, 'utf8'), `${a}\n`);
  assert.equal(saveCellSecret(root, 'wingman', a).changed, false);
  assert.equal(saveCellSecret(root, 'wingman', 'b'.repeat(64)).changed, true);
  assert.throws(() => saveCellSecret(root, '../x', a), /not a project/);
  assert.throws(() => saveCellSecret(root, 'final-factory', a), /not a project/);
  assert.throws(() => saveCellSecret(root, 'wingman', 'short'), /64 hex/);
  assert.throws(() => saveCellSecret('relative', 'wingman', a), /no worker root/);
  assert.deepEqual(fs.readdirSync(path.dirname(r.file)), ['hub-secret'], 'no temporary file left');
});

test("an instance keeps its logins before the hub's people replace them, and gives them to the hub", async () => {
  const dir = tmp();
  const scott = await hashPassword(PW);
  const ben = await hashPassword(PW);
  // An instance's users.json from S1 on: its own project is final-factory (each instance is its own portal).
  write(path.join(dir, 'users.json'), [
    { username: 'ben', hash: ben, displayName: 'Ben', role: 'owner', admin: true, projects: {} },
    { username: 'scott', hash: scott, displayName: 'Scott', role: 'member', projects: { 'final-factory': 'member' } },
    { username: 'old', hash: scott, role: 'owner' },
    { username: 'gone', hash: '!', role: 'member', projects: { 'final-factory': 'member' } },
  ]);
  write(path.join(dir, 'people.json'), [{ username: 'other', hash: scott, projects: { legal: 'member' } }]);
  const cell = new Auth(dir, { trustProxy: false, project: 'wingman', signedUser: () => undefined });
  // The hub may ask before it sent any people: the logins are kept then.
  const given = cell.preCellLogins();
  assert.deepEqual(
    given.map((l) => [l.username, l.role, l.displayName]),
    [
      ['ben', 'owner', 'Ben'],
      ['scott', 'member', 'Scott'],
      ['old', 'owner', 'old'],
    ],
    'no password or no grant there: left out',
  );
  assert.equal(given[1].hash, scott);
  const pre = path.join(dir, 'users.pre-cell.json');
  assert.equal(read(pre).users.length, 4);
  assert.equal(read(pre).people.length, 1);

  cell.writeHubPeople([{ userId: 'ben', displayName: 'Ben', role: 'owner' }]);
  assert.equal(read(path.join(dir, 'users.json'))[0].hash, '!', "the hub's people, no password");
  assert.equal(read(pre).users[1].hash, scott, 'the copy is kept, never written again');
  cell.writeHubPeople([{ userId: 'ben', displayName: 'Ben', role: 'owner' }, { userId: 'scott', displayName: 'Scott', role: 'member' }]);
  assert.equal(cell.preCellLogins().length, 3);

  // A cell that had no password at all keeps nothing.
  const bare = tmp();
  write(path.join(bare, 'users.json'), [{ username: 'ben', hash: '!', role: 'owner', projects: { legal: 'owner' } }]);
  const empty = new Auth(bare, { trustProxy: false, project: 'legal', signedUser: () => undefined });
  empty.writeHubPeople([]);
  assert.equal(fs.existsSync(path.join(bare, 'users.pre-cell.json')), false);
  assert.deepEqual(empty.preCellLogins(), []);

  // The route answers the hub's signed call (verified before cellInternal) with the list.
  let sent: { status: number; body: unknown } | undefined;
  const req = Object.assign(fakeReq('POST', '/internal/logins'), {});
  await cellInternal(
    {
      project: 'wingman',
      writePeople: () => ({ removed: [], changed: false }),
      closeUser: () => {},
      applySettings: () => {},
      readJson: async () => ({}),
      send: (_res, status, body) => {
        sent = { status, body };
      },
      log: () => {},
      logins: () => cell.preCellLogins(),
    },
    req,
    {} as http.ServerResponse,
    '/internal/logins',
  );
  assert.equal(sent?.status, 200);
  assert.equal((sent?.body as { logins: unknown[] }).logins.length, 3);
});

test('the hub brings the logins in: new ones with that project only, a name it has kept as it is, a bad hash refused', async () => {
  const dir = tmp();
  const hub = new Auth(dir, { trustProxy: false });
  await hub.setUser('ben', PW, { displayName: 'Ben' }, { admin: true });
  await hub.setUser('Lothsahn', PW, { displayName: 'Lothsahn', role: 'owner' });
  const scottHash = await hashPassword(PW);
  const list = checkCellLogins({
    logins: [
      { username: 'scott', hash: scottHash, displayName: 'Scott', role: 'member' },
      { username: 'ben', hash: scottHash, displayName: 'Not Ben', role: 'owner' },
      { username: 'lothsahn', hash: scottHash, displayName: 'Loth', role: 'owner' },
      { username: 'hub', hash: scottHash, displayName: 'Hub', role: 'owner' },
      { username: 'mallory', hash: 'scrypt$1048576$8$1$AAAA$BBBB', displayName: 'M', role: 'member' },
      { username: 'bad name!', hash: scottHash, displayName: 'B', role: 'member' },
    ],
  });
  assert.ok(Array.isArray(list));
  const r = importCellLogins(list, 'wingman', (l, p) => hub.importLogin(l, p));
  assert.deepEqual(r.added, ['scott']);
  assert.deepEqual(
    r.kept.map((k) => k.username),
    ['ben', 'lothsahn'],
  );
  assert.deepEqual(
    r.refused.map((k) => k.username),
    ['hub', 'mallory', 'bad name!'],
  );
  const line = loginImportLine('wingman', r);
  assert.match(line, /1 added \(scott\)/);
  assert.equal(line.includes('$'), false, 'never a hash');

  assert.deepEqual(hub.account('scott'), { userId: 'scott', displayName: 'Scott', admin: false, projects: { wingman: 'member' }, portal: false });
  assert.equal(hub.roleIn('scott', 'final-factory'), undefined, 'no Final Factory');
  assert.equal(hub.roleIn('lothsahn', 'wingman'), undefined, "a name the hub has is never granted by a cell (lothsahn's case too)");
  assert.equal(hub.account('ben')?.displayName, 'Ben');
  assert.equal(read(path.join(dir, 'users.json')).some((u: { username: string }) => u.username === 'scott'), false, 'no Final Factory grant: people.json');
  assert.equal(read(path.join(dir, 'people.json'))[0].hash, scottHash);
  // Scott signs in at the hub with the password he had: no "wrong password".
  const wrong = await hub.login(fakeReq('POST', '/api/login'), 'scott', 'not the password at all');
  const right = await hub.login(fakeReq('POST', '/api/login'), 'scott', PW);
  assert.equal(wrong.ok, false);
  assert.notDeepEqual(right, wrong);
  // Again: nothing new.
  assert.deepEqual(importCellLogins(list, 'wingman', (l, p) => hub.importLogin(l, p)).added, []);
});

test("a cell's answer is checked whole, and a hash must be this portal's own kind", async () => {
  assert.equal(checkCellLogins(null), 'the answer is an object');
  assert.equal(checkCellLogins({ logins: 'x' }), 'logins is a list');
  assert.match(checkCellLogins({ logins: Array.from({ length: CELL_LOGINS_MAX + 1 }, () => ({})) }) as string, /more than/);
  assert.match(checkCellLogins({ logins: [{ username: 'a', hash: 'h', role: 'admin' }] }) as string, /owner or member/);
  const good = await hashPassword(PW);
  assert.equal(importedHashProblem(good), undefined);
  assert.match(importedHashProblem('!')!, /kind/);
  assert.match(importedHashProblem(good.replace('$32768$', '$1048576$'))!, /parameters/);
  assert.match(importedHashProblem(good.replace(/\$[^$]+$/, '$AAAA'))!, /lengths/);
  assert.match(importedHashProblem(`${good}$x`)!, /kind/);
});

test('to-cell.ts: the config a remote cell runs with, and what instances.json expects of it', () => {
  const s = { project: 'wingman', hubPeer: '100.64.0.9', secretFile: path.resolve('/ffw/secrets/cells/wingman/hub-secret') };
  assert.equal(switchProblem(s), undefined);
  assert.match(switchProblem({ ...s, hubPeer: '127.0.0.1' })!, /hub's tailnet IP/);
  assert.match(switchProblem({ ...s, hubPeer: 'fff.example' })!, /hub's tailnet IP/);
  assert.match(switchProblem({ ...s, project: 'final-factory' })!, /--project/);
  assert.match(switchProblem({ ...s, secretFile: 'rel/x' })!, /absolute/);
  const before = { port: 8894, host: '100.86.157.116', trustProxy: true, publicUrl: 'https://beast.example:10000', repo: { basePath: 'x' } };
  const after = toCellConfig(before, s);
  assert.deepEqual(after, { ...before, host: '0.0.0.0', trustProxy: false, cellMode: { project: 'wingman', hubPeer: '100.64.0.9', secretFile: s.secretFile } });
  assert.equal(toCellConfig({ host: '0.0.0.0' }, s).host, '0.0.0.0');
  assert.deepEqual(cellExpect({ deviceApproval: 'members', trustProxy: true }, 'wingman'), { deviceApproval: 'members', trustProxy: false, 'cellMode.project': 'wingman' });
  assert.deepEqual(cellExpect({ deviceApproval: 'members', trustProxy: false, 'cellMode.project': 'wingman' }, undefined), { deviceApproval: 'members' });
});

test("w8913: to-cell --hub-url files the restart request that sends the instance's daemons to <hub>/p/<project>; --undo --portal-url sends them back", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tocell-'));
  try {
    const data = path.join(dir, 'data');
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: 8891, host: '127.0.0.1', dataDir: data }));
    const secret = path.join(dir, 'hub-secret');
    fs.writeFileSync(secret, 'x');
    const list = path.join(dir, 'instances.json');
    fs.writeFileSync(list, JSON.stringify({ version: 1, leader: { url: 'https://fff.example' }, instances: [{ name: 'light-tree', dir, portalTask: 'FFFactoryPortal-light-tree', machines: ['beast'] }] }));
    const req = path.join(data, 'restart.request');
    const base = ['--list', list, '--instance', 'light-tree', '--project', 'light-tree', '--hub-peer', '100.64.0.9', '--secret-file', secret];
    const lines: string[] = [];
    // A hub URL with a path is refused before anything is written.
    assert.equal(toCell([...base, '--hub-url', 'https://fff.example/x'], (l) => void lines.push(l)), 2);
    assert.match(lines.join('\n'), /--hub-url: .*not a portal base URL/);
    assert.ok(!fs.existsSync(`${path.join(dir, 'config.json')}.pre-cell`) && !fs.existsSync(req), 'nothing written');
    lines.length = 0;
    assert.equal(toCell([...base, '--hub-url', 'https://fff.example/'], (l) => void lines.push(l)), 0);
    const filed = parseRestartRequest(fs.readFileSync(req, 'utf8'));
    assert.ok(filed !== 'now');
    assert.equal(filed.relocate, 'https://fff.example/p/light-tree');
    assert.deepEqual([filed.drain, filed.hold, filed.update], ['auto', false, false]);
    assert.match(lines.join('\n'), /relocate\.result\.json is written and the portal has exited, start its portal task FFFactoryPortal-light-tree/);
    assert.doesNotMatch(lines.join('\n'), /--hub-url <the hub's base URL> does it/);
    fs.rmSync(req);
    lines.length = 0;
    assert.equal(toCell(['--list', list, '--instance', 'light-tree', '--undo', '--portal-url', 'http://127.0.0.1:8891'], (l) => void lines.push(l)), 0);
    const back = parseRestartRequest(fs.readFileSync(req, 'utf8'));
    assert.ok(back !== 'now' && back.relocate === 'http://127.0.0.1:8891');
    // Without the URLs nothing is filed, and the steps say what the flag would do.
    fs.rmSync(req);
    lines.length = 0;
    assert.equal(toCell(base, (l) => void lines.push(l)), 0);
    assert.ok(!fs.existsSync(req));
    assert.match(lines.join('\n'), /--hub-url <the hub's base URL> does it for each connected one/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(relocateTarget('https://fff.example//', '/p/wingman'), { url: 'https://fff.example/p/wingman' });
  assert.ok('error' in relocateTarget('fff.example', '/p/wingman'));
});
