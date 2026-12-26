// w11545: a full-profile assignment is refused, for every caller and before anything is recorded, until the computer's daemon
// says it tells its own workers and the project's apart on the root they share.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { Auth } from './auth.ts';
import { assignRefusal, fullAssignmentsLine } from './projectAssign.ts';
import { Store } from './store.ts';
import { tmpDir } from './testTmp.ts';
import type { Machine } from '../shared/types.ts';

const PW = 'correct horse battery staple';

test('w11545: assignRefusal lets a full profile through only on a daemon that shares its root safely, and Final Factory only with it', () => {
  const at = { machine: 'm3' };
  assert.match(assignRefusal({ ...at, project: 'final-factory', profile: 'full', sharedSafe: false })!, /^m3 cannot be shared safely yet/);
  assert.match(assignRefusal({ ...at, project: 'wingman', profile: 'full', sharedSafe: false })!, /cannot be shared safely yet/, 'every project');
  assert.equal(assignRefusal({ ...at, project: 'final-factory', profile: 'full', sharedSafe: true }), undefined);
  assert.match(assignRefusal({ ...at, project: 'final-factory', profile: 'light', sharedSafe: true })!, /needs the "full" profile/);
  assert.equal(assignRefusal({ ...at, project: 'wingman', profile: 'light', sharedSafe: false }), undefined, 'a light child has a root of its own');
});

test('w11545: the start line names each full-profile assignment, attached or queued, and no light one', () => {
  assert.match(fullAssignmentsLine([{ id: 'wingman', machines: { beast: {} } }, { id: 'final-factory' }]), /on record: none$/);
  assert.match(fullAssignmentsLine([{ id: 'final-factory', machines: { m3: { profile: 'full' }, beast: { profile: 'full', pendingAssign: true } } }]), /: m3 to "final-factory", beast to "final-factory" \(queued\)$/);
});

test('w11545: the hub refuses the admin a full assignment of an away computer, and a light one for Final Factory; nothing is recorded and no credential is asked for', { timeout: 120_000 }, async (t) => {
  const base = tmpDir('w11545-');
  const data = path.join(base, 'data');
  const repo = path.join(base, 'repo');
  const home = path.join(base, 'home');
  for (const d of [data, repo, home]) fs.mkdirSync(d);
  const asked: string[] = [];
  const cell = http.createServer((q, r) => {
    asked.push(`${q.method} ${q.url}`);
    r.writeHead(503).end();
  });
  await new Promise<void>((r) => cell.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => (cell.close(r), cell.closeAllConnections())));
  fs.writeFileSync(
    path.join(base, 'config.json'),
    JSON.stringify({
      port: 0,
      host: '127.0.0.1',
      trustProxy: false,
      dataDir: data,
      sandboxRoot: path.join(base, 'sandboxes'),
      repo: { url: repo, basePath: repo },
      unity: { editorPath: path.join(base, 'no-unity', 'Unity.exe'), watchdog: { stallMinutes: 0, runningPollSeconds: 0, autoDismiss: false } },
      voice: { enabled: false, autoInstall: false, tts: false },
      hostGuard: { pollSeconds: 0 },
      orchestrator: { notifyOnWorkerEvents: false },
      hub: { finalFactoryCell: true },
    }),
  );
  const file = path.join(data, 'projects.json');
  fs.writeFileSync(file, JSON.stringify({ projects: [{ id: 'final-factory', name: 'Final Factory', cell: { port: (cell.address() as AddressInfo).port } }] }));
  const store = new Store(data);
  store.putMachine({ id: 'm3', host: 'm3', purpose: 'test', status: 'ready', online: false, repoPath: '/r', home: '/h', portalUrl: 'http://x', sessionIds: [], createdAt: '' } as unknown as Machine);
  store.flush();
  const auth = new Auth(data, { trustProxy: false });
  await auth.setUser('ben', PW, { role: 'owner' });
  auth.setGrants('ben', { admin: true });

  const env: NodeJS.ProcessEnv = { ...process.env, FFSB_DRY_RUN: '1', FFSB_CONFIG: path.join(base, 'config.json'), HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'DISCORD_TOKEN']) delete env[k];
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'index.ts')], { cwd: path.join(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const end = Date.now() + 60_000;
  while (!/on http:\/\/127\.0\.0\.1:\d+ /.test(log)) {
    if (child.exitCode !== null) assert.fail(`the server exited (${child.exitCode}):\n${log}`);
    if (Date.now() > end) assert.fail(`no start within 60 s:\n${log}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.match(log, /full-profile assignments on record: none/);
  const at = `http://127.0.0.1:${/on http:\/\/127\.0\.0\.1:(\d+) /.exec(log)![1]}`;
  const r = await fetch(`${at}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'ben', password: PW }) });
  const cookie = /ffsb_session=[a-f0-9]{64}/.exec(r.headers.get('set-cookie') ?? '')![0];
  const put = async (body: unknown) => {
    const a = await fetch(`${at}/api/admin/projects/final-factory/machines/m3`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json', origin: at }, body: JSON.stringify(body) });
    return { status: a.status, text: await a.text() };
  };
  const before = fs.readFileSync(file, 'utf8');
  const full = await put({ profile: 'full', cap: 3, reserve: 1 });
  assert.equal(full.status, 409, full.text);
  assert.match(full.text, /m3 cannot be shared safely yet.*Nothing was assigned or queued/);
  const light = await put({ cap: 3, reserve: 1 });
  assert.equal(light.status, 409, light.text);
  assert.match(light.text, /needs the \\"full\\" profile/);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'nothing recorded, nothing queued');
  assert.deepEqual(asked.filter((a) => /machine-credential/.test(a)), [], 'the cell was asked for no credential');
});
