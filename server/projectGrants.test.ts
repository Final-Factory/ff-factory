// w8913 (docs/multi-project.md §3.2, §4.1, §12): per-project grants on logins, and the hub's gate that keeps a login
// without the Final Factory grant out of every Final Factory route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { Auth, HUB_PROJECT, projectRole } from './auth.ts';
import { Projects } from './projects.ts';
import { tmpDir } from './testTmp.ts';

const tmp = () => tmpDir('w8913-');
const PW = 'correct horse battery staple';

test('projectRole: a record holds the projects its map names, the admin every one, and a record without a map none', () => {
  assert.equal(projectRole({ role: 'owner' }, HUB_PROJECT), undefined, 'fails closed (review F5): users() fills in the map of a record from before projects');
  assert.equal(projectRole({ role: 'owner', projects: { [HUB_PROJECT]: 'member' } }, HUB_PROJECT), 'member', 'the map, not the top-level role');
  assert.equal(projectRole({ role: 'member', projects: { wingman: 'member' } }, HUB_PROJECT), undefined);
  assert.equal(projectRole({ role: 'member', projects: { wingman: 'owner' } }, 'wingman'), 'owner');
  assert.equal(projectRole({ role: 'member', admin: true, projects: {} }, 'anything'), 'owner', 'the admin holds every project');
});

test("userInfos holds only this project's people; accounts holds every login", async () => {
  const dir = tmp();
  const auth = new Auth(dir, { trustProxy: false });
  await auth.setUser('ben', PW, { role: 'owner' });
  await auth.setUser('loth', PW, { role: 'owner' });
  await auth.setUser('scott', PW, { role: 'member' });
  auth.setGrants('ben', { admin: true });
  auth.setGrants('scott', { projects: { wingman: 'member' } });
  assert.deepEqual(auth.userInfos().map((u) => `${u.userId}:${u.role}`).sort(), ['ben:owner', 'loth:owner']);
  assert.equal(auth.userInfo('scott'), undefined);
  assert.deepEqual(auth.account('scott')?.projects, { wingman: 'member' });
  assert.deepEqual(auth.account('loth')?.projects, { [HUB_PROJECT]: 'owner' }, 'unchanged: Final Factory only, as before');
  assert.equal(auth.isAdmin('ben'), true);
  assert.equal(auth.isAdmin('loth'), false);
  // A cell's portal sees its own people (S2).
  const cell = new Auth(dir, { trustProxy: false, project: 'wingman' });
  assert.deepEqual(cell.userInfos().map((u) => `${u.userId}:${u.role}`).sort(), ['ben:owner', 'scott:member']);
});

test('logins of other projects only live in people.json, which code from before projects never reads (review F5)', async () => {
  const dir = tmp();
  // users.json as code from before projects wrote it: no projects, one record without a role.
  fs.writeFileSync(
    path.join(dir, 'users.json'),
    JSON.stringify([
      { username: 'ben', hash: 'x', role: 'owner' },
      { username: 'loth', hash: 'x' },
      { username: 'mem', hash: 'x', role: 'member' },
    ]),
  );
  const auth = new Auth(dir, { trustProxy: false });
  assert.deepEqual(auth.userInfos().map((u) => `${u.userId}:${u.role}`), ['ben:owner', 'loth:owner', 'mem:member'], 'every login keeps what it had');
  assert.equal(auth.writeExplicitGrants(), true);
  assert.equal(auth.writeExplicitGrants(), false, 'once');
  const raw = () => JSON.parse(fs.readFileSync(path.join(dir, 'users.json'), 'utf8')) as { username: string; role?: string; projects?: Record<string, string>; admin?: boolean }[];
  assert.deepEqual(raw().map((u) => `${u.username}:${u.role}:${JSON.stringify(u.projects)}`), ['ben:owner:{"final-factory":"owner"}', 'loth:owner:{"final-factory":"owner"}', 'mem:member:{"final-factory":"member"}']);
  // Ben the admin; Scott made by the admin for Wingman only, in one write; Lothsahn's Final Factory role changed by the CLI.
  auth.setGrants('ben', { admin: true });
  await auth.setUser('scott', PW, { displayName: 'Scott' }, { projects: { wingman: 'member' } });
  auth.setProfile('mem', { role: 'owner' });
  assert.equal(auth.userInfo('mem')?.role, 'owner', 'the CLI --role changes the Final Factory role');
  const users = raw();
  assert.deepEqual(users.map((u) => u.username), ['ben', 'loth', 'mem'], 'scott is not in users.json');
  assert.equal(users.find((u) => u.username === 'mem')?.role, 'owner', 'the top-level role follows (what a rollback reads)');
  const people = JSON.parse(fs.readFileSync(path.join(dir, 'people.json'), 'utf8')) as { username: string; role?: string }[];
  assert.deepEqual(people.map((u) => `${u.username}:${u.role}`), ['scott:member']);
  // A rollback past S1 reads users.json alone: Scott cannot sign in there, and the rest read as they did.
  // Scott given Final Factory moves to users.json; taken away again, he moves back.
  auth.setGrants('scott', { projects: { wingman: 'member', [HUB_PROJECT]: 'member' } });
  assert.ok(raw().some((u) => u.username === 'scott'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'people.json'), 'utf8')).length, 0);
  auth.setGrants('scott', { projects: { wingman: 'member' } });
  assert.ok(!raw().some((u) => u.username === 'scott'));
  // A hand edit in people.json gives neither Final Factory nor admin.
  fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify([{ username: 'scott', hash: 'x', admin: true, projects: { [HUB_PROJECT]: 'owner', wingman: 'member' } }]));
  assert.equal(auth.userInfo('scott'), undefined);
  assert.equal(auth.isAdmin('scott'), false);
  assert.deepEqual(auth.account('scott')?.projects, { wingman: 'member' });
  // A new login from the user CLI (no grants given) holds Final Factory, as before projects.
  await auth.setUser('newcomer', PW);
  assert.equal(auth.userInfo('newcomer')?.role, 'member');
  // Browsers: an owner of Final Factory decides only its own people's; the admin every login's.
  assert.equal(auth.decidesDevicesOf('loth', 'mem'), true);
  assert.equal(auth.decidesDevicesOf('loth', 'scott'), false);
  assert.equal(auth.decidesDevicesOf('ben', 'scott'), true);
  assert.equal(auth.decidesDevicesOf('newcomer', 'mem'), false, 'a member decides none');
  assert.deepEqual(auth.admins(), ['ben']);
});

test('setGrants refuses to leave no admin, or Final Factory without an owner', async () => {
  const dir = tmp();
  const auth = new Auth(dir, { trustProxy: false });
  await auth.setUser('ben', PW, { role: 'owner' });
  await auth.setUser('loth', PW, { role: 'member' });
  assert.throws(() => auth.setGrants('ben', { projects: { wingman: 'owner' } }), /without an owner/);
  auth.setGrants('ben', { admin: true });
  assert.throws(() => auth.setGrants('ben', { admin: false }), /last admin/);
  assert.throws(() => auth.setGrants('loth', { projects: { 'Bad Id': 'owner' } }), /project id/);
  assert.throws(() => auth.setGrants('loth', { projects: { wingman: 'admin' as 'owner' } }), /owner or member/);
  // The admin holds Final Factory, so the rest may give it up.
  auth.setGrants('loth', { projects: {} });
  assert.equal(auth.userInfo('loth'), undefined);
});

test('the registry lists the hub first and a login only the projects it holds', async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify({ projects: [{ id: 'wingman', name: 'Wingman' }, { id: 'final-factory', name: 'shadow' }, { id: 'old', name: 'Old', archived: true }] }));
  const p = new Projects(dir, () => 'Final Factory');
  assert.deepEqual(p.list().map((x) => x.id), ['final-factory', 'wingman', 'old'], 'the reserved id is never read from the file');
  const auth = new Auth(dir, { trustProxy: false });
  await auth.setUser('ben', PW, { role: 'owner' });
  await auth.setUser('scott', PW, { role: 'member' });
  auth.setGrants('ben', { admin: true });
  auth.setGrants('scott', { projects: { wingman: 'member', old: 'member' } });
  assert.deepEqual(p.tabsFor(auth, 'scott'), [{ id: 'wingman', name: 'Wingman', role: 'member', path: '/p/wingman/' }]);
  assert.deepEqual(p.tabsFor(auth, 'ben').map((t) => t.id), ['final-factory', 'wingman']);
});

/** Every `route('GET', '<path>'` of server/index.ts with no capture group: the content routes a page can fetch. */
function plainGetRoutes(): string[] {
  const src = fs.readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  return [...src.matchAll(/route\('GET', '(\/api\/[^'()\\[\]]+)'/g)].map((m) => m[1]);
}

test('the hub gate: a login without the Final Factory grant reaches only its own login and projects', { timeout: 120_000 }, async (t) => {
  const base = tmp();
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
  fs.writeFileSync(path.join(data, 'projects.json'), JSON.stringify({ projects: [{ id: 'wingman', name: 'Wingman' }] }));
  const auth = new Auth(data, { trustProxy: false });
  await auth.setUser('ben', PW, { role: 'owner' });
  await auth.setUser('loth', PW, { role: 'owner' });
  await auth.setUser('scott', PW, { role: 'member' });
  auth.setGrants('ben', { admin: true });
  auth.setGrants('scott', { projects: { wingman: 'member' } });
  auth.setGrants('loth', { portal: true }); // w8944: what the migration gave every Final Factory owner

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
  const port = Number(/on http:\/\/127\.0\.0\.1:(\d+) /.exec(log)![1]);
  const at = `http://127.0.0.1:${port}`;

  const login = async (username: string) => {
    const r = await fetch(`${at}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: PW }) });
    assert.equal(r.status, 200, `${username} logs in`);
    return /ffsb_session=[a-f0-9]{64}/.exec(r.headers.get('set-cookie') ?? '')![0];
  };
  const [ben, loth, scott] = [await login('ben'), await login('loth'), await login('scott')];
  const get = (cookie: string, p: string) => fetch(`${at}${p}`, { headers: { cookie } });
  const send = (cookie: string, method: string, p: string, body: unknown) => fetch(`${at}${p}`, { method, headers: { cookie, 'content-type': 'application/json', origin: at }, body: JSON.stringify(body) });

  // Scott: Wingman only. His login and his tabs, and nothing of Final Factory.
  const me = (await (await get(scott, '/api/me')).json()) as { username: string; role?: string; admin: boolean; projects: { id: string }[] };
  assert.equal(me.username, 'scott');
  assert.equal(me.role, undefined, 'no role in Final Factory');
  assert.deepEqual(me.projects.map((p) => p.id), ['wingman']);
  const routes = plainGetRoutes();
  assert.ok(routes.length > 15, `found ${routes.length} plain GET routes`);
  const leaks: string[] = [];
  for (const r of routes) {
    // w8936: GET /api/master/route answers from the caller's own projects, as its POST does (every login routes its own).
    // w8993: voice is the hub's on every project's tab (server/hubVoice.ts); checked on its own below.
    if (/^\/api\/(me|projects|health|master\/route|voice)$/.test(r) || r.startsWith('/api/admin/')) continue;
    const s = (await get(scott, r)).status;
    if (s !== 403) leaks.push(`${r} -> ${s}`);
  }
  assert.deepEqual(leaks, [], 'every Final Factory route refuses a login without the grant');
  // w8993: Wingman's tab dictates through the hub's Whisper, so its voice status is the hub's, grant or not.
  const voice = await get(scott, '/api/voice');
  assert.equal(voice.status, 200, "the hub's voice status, from Wingman's tab");
  assert.equal(((await voice.json()) as { state: string }).state, ((await (await get(loth, '/api/voice')).json()) as { state: string }).state, "Wingman's voice is the hub's");
  for (const r of ['/api/work/w1', '/api/sessions/x/transcript', '/api/attachments/a1']) assert.equal((await get(scott, r)).status, 403, r);
  assert.equal((await get(scott, '/api/admin/people')).status, 403, 'not the admin');
  const ws = await new Promise<number | undefined>((resolve) => {
    const w = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: scott, origin: at } });
    w.on('unexpected-response', (_q, res) => (resolve(res.statusCode), w.terminate()));
    w.on('open', () => (resolve(200), w.close()));
    w.on('error', () => resolve(-1));
  });
  assert.equal(ws, 401, 'no page socket of Final Factory');

  // Lothsahn: Final Factory as before; not the admin. Scott is not one of Final Factory's people (review F4).
  assert.equal((await get(loth, '/api/state')).status, 200, 'Final Factory as before');
  const vaultPeople = ((await (await get(loth, '/api/vault')).json()) as { people?: { userId: string }[] }).people ?? [];
  assert.deepEqual(vaultPeople.map((p) => p.userId).sort(), ['ben', 'loth'], 'the people Final Factory names (identity.list())');
  assert.equal((await get(loth, '/api/admin/people')).status, 403);
  const lothMe = (await (await get(loth, '/api/me')).json()) as { role: string; projects: { id: string }[] };
  assert.equal(lothMe.role, 'owner');
  assert.deepEqual(lothMe.projects.map((p) => p.id), ['final-factory']);

  // Ben, the admin: the people, a new login with its link, grants changed, and a grant to no project refused.
  const people = (await (await get(ben, '/api/admin/people')).json()) as { people: { userId: string }[]; projects: { id: string }[] };
  assert.deepEqual(people.people.map((p) => p.userId).sort(), ['ben', 'loth', 'scott']);
  assert.deepEqual(people.projects.map((p) => p.id), ['final-factory', 'wingman']);
  const made = await send(ben, 'POST', '/api/admin/people', { username: 'cass-test', displayName: 'Cass Test', projects: { wingman: 'member' } });
  assert.equal(made.status, 200, await made.clone().text());
  const madeBody = (await made.json()) as { person: { projects: Record<string, string> }; link: string };
  assert.deepEqual(madeBody.person.projects, { wingman: 'member' });
  assert.match(madeBody.link, /\/set-password#t=[\w-]{20,}$/);
  assert.equal((await send(ben, 'PUT', '/api/admin/people/loth', { projects: { nowhere: 'owner' } })).status, 400, 'a grant names a project that exists');
  assert.equal((await send(ben, 'PUT', '/api/admin/people/ben', { admin: false })).status, 400, 'the admin keeps their own admin');
  assert.equal((await send(loth, 'PUT', '/api/admin/people/scott', { projects: { [HUB_PROJECT]: 'owner' } })).status, 403, 'only the admin grants');
  // Taking Final Factory from Lothsahn shuts the door at once, and giving it back opens it.
  assert.equal((await send(ben, 'PUT', '/api/admin/people/loth', { projects: { wingman: 'member' } })).status, 200);
  assert.equal((await get(loth, '/api/state')).status, 403);
  assert.equal((await send(ben, 'PUT', '/api/admin/people/loth', { projects: { [HUB_PROJECT]: 'owner' } })).status, 200);
  assert.notEqual((await get(loth, '/api/state')).status, 403);

  fs.writeFileSync(path.join(data, 'restart.request'), '');
  assert.equal(await exited, 0);
});
