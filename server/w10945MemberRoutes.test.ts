// w10945 (w8916 follow-up, docs/privacy.md "What a member does on the portal"):
// Ben's policy decisions (2026-12-25): any member with a grant in a project may approve/reject/bump standing-agent
// delegations, start an agent directly on a computer they pick with a permission mode, and act on sandboxes, branches,
// editors, activity pause, bench stop, and machine labels across everyone's work in that project.
// Any login without a grant in that project (including a member or owner of another project) is refused 403, while
// PR #2544's owner-only computer and standing-agent routes remain owner-only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Auth, HUB_PROJECT } from './auth.ts';
import { tmpDir } from './testTmp.ts';

const PW = 'correct horse battery staple';

test('w10945: project-scoped operational routes allow project owners and members, refuse outsiders 403, and keep owner-only routes owner-only', { timeout: 120_000 }, async (t) => {
  const base = tmpDir('w10945-');
  const data = path.join(base, 'data');
  fs.mkdirSync(data);
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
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
    }),
  );
  const auth = new Auth(data, { trustProxy: false });
  await auth.setUser('owner1', PW, { displayName: 'Owner' }, { projects: { [HUB_PROJECT]: 'owner' } });
  await auth.setUser('member1', PW, { displayName: 'Member' }, { projects: { [HUB_PROJECT]: 'member' } });
  await auth.setUser('outsider1', PW, { displayName: 'Outsider Member' }, { projects: { other: 'member' } });
  await auth.setUser('outsiderOwner', PW, { displayName: 'Outsider Owner' }, { projects: { other: 'owner' } });

  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  const env: NodeJS.ProcessEnv = { ...process.env, FFSB_DRY_RUN: '1', FFSB_CONFIG: path.join(base, 'config.json'), HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'DISCORD_TOKEN']) delete env[k];
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'index.ts')], { cwd: path.join(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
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
  const at = `http://127.0.0.1:${Number(/on http:\/\/127\.0\.0\.1:(\d+) /.exec(log)![1])}`;
  const login = async (username: string) => {
    const r = await fetch(`${at}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: PW }) });
    assert.equal(r.status, 200, `${username} logs in`);
    return /ffsb_session=[a-f0-9]{64}/.exec(r.headers.get('set-cookie') ?? '')![0];
  };
  const owner = await login('owner1');
  const member = await login('member1');
  const outsider = await login('outsider1');
  const outsiderOwner = await login('outsiderOwner');
  const send = async (cookie: string, method: string, p: string, body?: unknown) => {
    const r = await fetch(`${at}${p}`, { method, headers: { cookie, 'content-type': 'application/json', origin: at }, body: JSON.stringify(body ?? {}) });
    return { status: r.status, text: await r.text() };
  };

  // Every route decided in w10945: allowed for project owners and project members (passes auth and reaches the route
  // handler, so never 403), refused 403 ("no access to this project") for logins without a grant to this project.
  const memberRoutes: [string, string, unknown][] = [
    ['POST', '/api/delegations/nope/approve', {}],
    ['POST', '/api/delegations/nope/reject', { note: 'no thanks' }],
    ['POST', '/api/delegations/nope/bump', {}],
    ['POST', '/api/machines/nope/activity-pause', { enabled: true }],
    ['POST', '/api/machines/nope/bench/t00000001/stop', {}],
    ['POST', '/api/machines/nope/label', { purpose: 'testing' }],
    ['POST', '/api/machines/nope/switch-branch', { branch: 'main' }],
    ['POST', '/api/machines/nope/sandboxes/sb1/switch-branch', { branch: 'main' }],
    ['POST', '/api/machines/nope/sandboxes/sb1/unity', { action: 'stop' }],
    ['POST', '/api/sandboxes', { name: 'sb1', machine: 'nope' }],
    ['POST', '/api/sessions', { machineId: 'nope', sandboxId: 'sb1', prompt: 'hi', permissionMode: 'bypassPermissions' }],
  ];

  for (const [method, p, body] of memberRoutes) {
    for (const [who, cookie] of [
      ['outsider member', outsider],
      ['outsider owner', outsiderOwner],
    ] as const) {
      const r = await send(cookie, method, p, body);
      assert.equal(r.status, 403, `${who} ${method} ${p}: ${r.text}`);
      assert.match(r.text, /no access to this project/, `${who} ${method} ${p}`);
    }
    const m = await send(member, method, p, body);
    assert.notEqual(m.status, 403, `project member ${method} ${p}: ${m.text}`);
    const o = await send(owner, method, p, body);
    assert.notEqual(o.status, 403, `project owner ${method} ${p}: ${o.text}`);
  }

  // POST /api/sessions validates permissionMode for project members and owners, while still refusing outsiders 403.
  const badModeMember = await send(member, 'POST', '/api/sessions', { machineId: 'nope', sandboxId: 'sb1', prompt: 'hi', permissionMode: 'bogus' });
  assert.equal(badModeMember.status, 400, badModeMember.text);
  assert.match(badModeMember.text, /bad permissionMode/);
  const badModeOutsider = await send(outsider, 'POST', '/api/sessions', { machineId: 'nope', sandboxId: 'sb1', prompt: 'hi', permissionMode: 'bogus' });
  assert.equal(badModeOutsider.status, 403, badModeOutsider.text);

  // PR #2544 owner-only routes stay owner-only: project member gets 403 ("only an owner"), outsider gets 403 ("no access").
  const ownerOnly: [string, string, unknown?][] = [
    ['POST', '/api/machines', { id: 'x1', host: 'x1', portalUrl: 'https://portal.example' }],
    ['POST', '/api/machines/nope/redeploy', {}],
    ['POST', '/api/machines/nope/daemon', { action: 'stop', force: true }],
    ['DELETE', '/api/machines/nope'],
  ];
  for (const [method, p, body] of ownerOnly) {
    const out = await send(outsider, method, p, body);
    assert.equal(out.status, 403, `outsider ${method} ${p}: ${out.text}`);
    assert.match(out.text, /no access to this project/, `outsider ${method} ${p}`);
    const m = await send(member, method, p, body);
    assert.equal(m.status, 403, `member ${method} ${p}: ${m.text}`);
    assert.match(m.text, /only an owner/, `member ${method} ${p}`);
    const o = await send(owner, method, p, body);
    assert.notEqual(o.status, 403, `owner ${method} ${p}: ${o.text}`);
  }
});

test('w10945: every listed project-scoped route guards with requireProjectMember', () => {
  const src = fs.readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const expected: [string, RegExp][] = [
    ['POST /api/sessions', /route\('POST', '\/api\/sessions', async \(req\) => \{\s+requireProjectMember\(req\);/],
    ['POST /api/sandboxes', /route\('POST', '\/api\/sandboxes', async \(req\) => \{\s+requireProjectMember\(req\);/],
    ['POST /api/delegations/...', /route\('POST', '\/api\/delegations\/[^']+', async \(req, \[id, action\]\) => \{\s+requireProjectMember\(req\);/],
    ['POST /api/machines/.../switch-branch', /route\('POST', '\/api\/machines\/\(\[\\\\w-\]\+\)\/switch-branch', async \(req, \[id\]\) => \{\s+requireProjectMember\(req\);/],
    ['POST /api/machines/.../sandboxes/.../unity', /route\('POST', '\/api\/machines\/\(\[\\\\w-\]\+\)\/sandboxes\/\(\[\\\\w-\]\+\)\/unity', async \(req, \[id, sb\]\) => \{\s+requireProjectMember\(req\);/],
    ['POST /api/machines/.../sandboxes/.../switch-branch', /route\('POST', '\/api\/machines\/\(\[\\\\w-\]\+\)\/sandboxes\/\(\[\\\\w-\]\+\)\/switch-branch', async \(req, \[id, sb\]\) => \{\s+requireProjectMember\(req\);/],
    ['POST /api/machines/.../activity-pause', /route\('POST', '\/api\/machines\/\(\[\\\\w-\]\+\)\/activity-pause', async \(req, \[id\]\) => \{\s+requireProjectMember\(req\);/],
    ['POST /api/machines/.../bench/.../stop', /route\('POST', '\/api\/machines\/\(\[\\\\w-\]\+\)\/bench\/\(t\\\\d\{8\}\)\/stop', async \(req, \[id, ticket\]\) => \{\s+requireProjectMember\(req\);/],
    ['POST /api/machines/.../label', /route\('POST', '\/api\/machines\/\(\[\\\\w-\]\+\)\/label', async \(req, \[id\]\) => \{\s+requireProjectMember\(req\);/],
  ];
  for (const [name, re] of expected) assert.ok(re.test(src), `${name} calls requireProjectMember(req)`);
});
