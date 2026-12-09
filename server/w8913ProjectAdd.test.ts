// w8913 S5a: `fffctl project add-remote` (server/projectCli.ts, server/projectAdd.ts): the running hub adds a portal on an
// enrolled machine as a project's remote cell, sends that machine its secret and checks it reaches the cell; again with
// the same values it adds nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Projects } from './projects.ts';
import { addRemoteProject, PROJECT_ADD_DIR, ProjectAddRefused, serveProjectAdds, type ProjectAddDeps } from './projectAdd.ts';

function deps(dir: string, over: Partial<ProjectAddDeps> = {}) {
  const projects = new Projects(dir, () => 'Final Factory');
  const sent: string[] = [];
  const logs: string[] = [];
  let imports = 0;
  const d: ProjectAddDeps = {
    list: () => projects.list(),
    add: (p) => projects.add(p),
    isAdmin: (l) => l === 'ben',
    hasMachine: (m) => m === 'beast',
    sendSecret: (m, id) => void sent.push(`${m}:${id}`) as undefined,
    health: async () => ({ status: 200, body: '{"ok":true}' }),
    importSoon: () => void imports++,
    log: (l) => void logs.push(l),
    ...over,
  };
  return { d, projects, sent, logs, imports: () => imports };
}

const REQ = { id: 'audiology-demo', name: 'Audiology demo', url: 'http://100.86.157.116:8890', machine: 'beast', by: 'ben' };

test('add-remote: adds the cell, sends its secret, checks the reach; again it adds nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8913-padd-'));
  const t = deps(dir);
  const r = await addRemoteProject(t.d, REQ);
  assert.equal(r.reached, true);
  assert.match(r.lines[0], /^added audiology-demo \("Audiology demo"\): the portal at http:\/\/100\.86\.157\.116:8890 on beast/);
  assert.match(r.lines.join('\n'), /secret was sent to beast/);
  assert.match(r.lines.join('\n'), /answered 200/);
  const p = t.projects.list().find((x) => x.id === 'audiology-demo')!;
  assert.deepEqual(p.cell, { url: 'http://100.86.157.116:8890', machine: 'beast' });
  assert.equal(p.importLogins, true);
  assert.equal(p.createdBy, 'ben');
  assert.deepEqual(t.sent, ['beast:audiology-demo']);
  // The same values again: nothing added, the secret and the reach again.
  const again = await addRemoteProject(t.d, { ...REQ, url: 'http://100.86.157.116:8890/' });
  assert.match(again.lines[0], /was added before/);
  assert.equal(t.projects.list().filter((x) => x.id === 'audiology-demo').length, 1);
  assert.deepEqual(t.sent, ['beast:audiology-demo', 'beast:audiology-demo']);
  assert.equal(t.imports(), 2);
});

test('add-remote: refusals touch nothing; a cell the hub cannot reach is said', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8913-padd-'));
  const t = deps(dir);
  const refused = async (r: typeof REQ, re: RegExp) => {
    await assert.rejects(addRemoteProject(t.d, r), (e: Error) => e instanceof ProjectAddRefused && re.test(e.message));
  };
  await refused({ ...REQ, by: 'lothsahn' }, /not the portal's admin/);
  await refused({ ...REQ, machine: 'm9' }, /no machine "m9" is enrolled/);
  await refused({ ...REQ, url: 'http://100.86.157.116:8890/api' }, /--url is/);
  await refused({ ...REQ, name: '' }, /--name is missing/);
  await refused({ ...REQ, id: 'Bad Id' }, /./);
  await refused({ ...REQ, id: 'final-factory' }, /exists already/);
  assert.equal(t.projects.list().length, 1, 'only the hub\'s own project');
  assert.deepEqual(t.sent, []);
  await addRemoteProject(t.d, REQ);
  await refused({ ...REQ, url: 'http://100.86.157.116:8891' }, /exists already as the portal at http:\/\/100\.86\.157\.116:8890 on beast/);
  await refused({ ...REQ, id: 'other' }, /cell of "audiology-demo" already/);
  const far = deps(fs.mkdtempSync(path.join(os.tmpdir(), 'w8913-padd-')), { health: async () => ({ status: 0, body: 'connect ETIMEDOUT' }), sendSecret: () => 'beast is not connected' });
  const r = await addRemoteProject(far.d, REQ);
  assert.equal(r.reached, false);
  assert.match(r.lines.join('\n'), /secret is NOT on beast yet: beast is not connected/);
  assert.match(r.lines.join('\n'), /does NOT reach it: GET http:\/\/100\.86\.157\.116:8890\/api\/health failed: connect ETIMEDOUT/);
});

test('fffctl project add-remote: the CLI hands the running hub the request and prints its answer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8913-padd-cli-'));
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  const config = path.join(dir, 'config.json');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(config, JSON.stringify({ dataDir: data, port: 1, host: '127.0.0.1', sandboxRoot: path.join(dir, 'sandboxes'), repo: { url: repo, basePath: repo }, unity: { editorPath: path.join(dir, 'no-unity', 'Unity.exe') } }));
  const t = deps(data);
  // The hub's 1 s poll, here every 100 ms.
  const poll = setInterval(() => void serveProjectAdds(data, (r) => addRemoteProject(t.d, r)), 100);
  const run = (args: string[]) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const c = spawn(process.execPath, ['server/projectCli.ts', ...args], { env: { ...process.env, FFSB_CONFIG: config, FFF_PROJECT_ADD_WAIT_SEC: '10' } });
      let out = '';
      let err = '';
      c.stdout.on('data', (b) => (out += b));
      c.stderr.on('data', (b) => (err += b));
      c.on('close', (code) => resolve({ code, out, err }));
    });
  try {
    const ok = await run(['add-remote', 'light-tree', '--name', 'Light Tree', '--url', 'http://100.86.157.116:8891', '--machine', 'beast', '--by', 'ben']);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /added light-tree \("Light Tree"\)/);
    assert.match(ok.out, /reaches it/);
    const no = await run(['add-remote', 'light-tree2', '--name', 'X', '--url', 'http://100.86.157.116:8891', '--machine', 'beast', '--by', 'ben']);
    assert.equal(no.code, 2);
    assert.match(no.err, /cell of "light-tree" already/);
    const list = await run(['list']);
    assert.equal(list.code, 0, list.err);
    assert.match(list.out, /light-tree\s+Light Tree\s+http:\/\/100\.86\.157\.116:8891 on beast \[logins not in yet\]/);
    assert.deepEqual(fs.readdirSync(path.join(data, PROJECT_ADD_DIR)), [], 'no request or answer left behind');
  } finally {
    clearInterval(poll);
  }
});
