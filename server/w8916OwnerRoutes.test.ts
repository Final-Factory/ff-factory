// w8916: a member of a project changes only their own orchestrator and the workers of the requests they are on
// (docs/privacy.md). The routes that add, redeploy and remove a computer, control its daemon, and remove or stop a standing
// agent are an owner's; and the host of a machine reached over ssh is a host, never an ssh option.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Auth } from './auth.ts';
import { sshTargetProblem } from './machineSsh.ts';
import { standingControlRefusal } from './standing.ts';
import { tmpDir } from './testTmp.ts';

const PW = 'correct horse battery staple';

test('sshTargetProblem: a host or user@host, never an option', () => {
  for (const ok of ['m5', 'beast', 'ben@m5', 'Lothsahn@loth2800', 'fff@100.86.157.116', 'm3.tailedfcad.ts.net', 'ben@fd7a:115c:a1e0::1', 'my_alias']) assert.equal(sshTargetProblem(ok), undefined, ok);
  for (const bad of ['-oProxyCommand=x', '-F/tmp/x', 'ben@-oX', '--', 'a b', 'a;b', 'a$(b)', 'a`b`', 'a|b', "a'b", 'a"b', 'a\nb', 'a@b@c', 'ben@', '', undefined, 7, 'x'.repeat(400)])
    assert.match(sshTargetProblem(bad) ?? '', /^host: /, String(bad));
});

test('a member is refused the owner-only computer and standing-agent routes; an owner is not', { timeout: 120_000 }, async (t) => {
  const base = tmpDir('w8916-');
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
  await auth.setUser('owner1', PW, { role: 'owner' });
  await auth.setUser('member1', PW, { role: 'member' });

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
  const [owner, member] = [await login('owner1'), await login('member1')];
  const send = async (cookie: string, method: string, p: string, body?: unknown) => {
    const r = await fetch(`${at}${p}`, { method, headers: { cookie, 'content-type': 'application/json', origin: at }, body: JSON.stringify(body ?? {}) });
    return { status: r.status, text: await r.text() };
  };
  assert.equal(((await (await fetch(`${at}/api/me`, { headers: { cookie: member } })).json()) as { role?: string }).role, 'member');

  // Each owner-only route, on a computer that does not exist: the member is refused before anything is looked up or run.
  const ownerOnly: [string, string, unknown?][] = [
    ['POST', '/api/machines', { id: 'x1', host: 'x1', portalUrl: 'https://portal.example' }],
    ['POST', '/api/machines/nope/redeploy', {}],
    ['POST', '/api/machines/nope/daemon', { action: 'stop', force: true }],
    ['POST', '/api/machines/nope/daemon', { action: 'read-fence-off' }],
    ['DELETE', '/api/machines/nope'],
  ];
  for (const [method, p, body] of ownerOnly) {
    const m = await send(member, method, p, body);
    assert.equal(m.status, 403, `member ${method} ${p}: ${m.text}`);
    assert.match(m.text, /only an owner/, `member ${method} ${p}`);
    const o = await send(owner, method, p, body);
    assert.notEqual(o.status, 403, `owner ${method} ${p}: ${o.text}`);
  }
  // The owner's own request with an ssh option for a host is refused for its host.
  const opt = await send(owner, 'POST', '/api/machines', { id: 'x2', host: '-oProxyCommand=x', portalUrl: 'https://portal.example' });
  assert.notEqual(opt.status, 200, opt.text);
  assert.match(opt.text, /host: /, opt.text);
});

test("a standing agent is removed, stopped, paused and resumed by its owner or an owner only", () => {
  const theirs = { owner: { userId: 'Loth', displayName: 'Lothsahn' } };
  assert.equal(standingControlRefusal(theirs, 'loth', 'member'), undefined, 'its owner, in any case of the name');
  assert.equal(standingControlRefusal(theirs, 'ben', 'owner'), undefined, 'an owner');
  assert.match(standingControlRefusal(theirs, 'mem', 'member') ?? '', /only Lothsahn or an owner/);
  assert.match(standingControlRefusal({}, 'mem', 'member') ?? '', /only an owner or an owner/, 'one with no owner is an owner\'s');
  assert.match(standingControlRefusal(theirs, 'mem', undefined) ?? '', /only Lothsahn/);
  assert.equal(standingControlRefusal(undefined, 'mem', 'member'), undefined, 'no such agent: the route answers that itself');
  // The routes ask it: remove, and stop, pause and resume (run stays anyone's: it runs for the person who asked).
  const src = fs.readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  const remove = /route\('DELETE', '\/api\/standing\/[^']+', async \(req, \[id\]\) => \{\s+standingOwnerOnly\(req, id\);/.test(src);
  const control = /\(run\|stop\|pause\|resume\)', async \(req, \[id, action\]\) => \{\s+if \(action !== 'run'\) standingOwnerOnly\(req, id\);/.test(src);
  assert.ok(remove, 'DELETE /api/standing/<id> checks the owner');
  assert.ok(control, 'stop, pause and resume check the owner');
});
