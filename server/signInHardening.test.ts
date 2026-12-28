import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type http from 'node:http';
import { Auth, COOKIE } from './auth.ts';
import { DEVICE_COOKIE } from './devices.ts';
import { CheckQueue, PAIR_MAX_FAILURES } from './loginThrottle.ts';
import { CellIdentity, signHeaders } from './cellIdentity.ts';
import { tmpDir } from './testTmp.ts';

/** w10947: the sign-in throttle per login and address, the queue, the __Host- cookies, the kept links, the health check. */

const PW = 'correct horse battery';
const HTTPS = { 'x-forwarded-proto': 'https' };
const req = (o: { ip?: string; cookie?: string; headers?: Record<string, string> } = {}) =>
  ({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': o.ip ?? '203.0.113.7', ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers } }) as unknown as http.IncomingMessage;
const pair = (setCookie: string | undefined) => (setCookie ?? '').split(';')[0];
const statusOf = (r: { ok: boolean; status?: number }) => (r.ok ? 200 : r.status);
type T = { after: (fn: () => void) => void };
const auth = (t: T, o: Partial<ConstructorParameters<typeof Auth>[1]> = {}, dir = tmpDir('ffsb-signin-', t)) => ({ a: new Auth(dir, { trustProxy: true, ...o }), dir });

test('throttle: a sign-in under another name does not reset the guesses at someone else’s', async (t) => {
  const { a } = auth(t);
  await a.setUser('ann', PW);
  await a.setUser('bob', 'bobs own password');
  for (let i = 0; i < PAIR_MAX_FAILURES; i++) {
    assert.equal(statusOf(await a.login(req(), 'ann', 'not a password')), 401);
    assert.equal(statusOf(await a.login(req(), 'bob', 'bobs own password')), 200, 'the address itself is clear again');
  }
  assert.equal(statusOf(await a.login(req(), 'ann', PW)), 429);
  assert.equal(statusOf(await a.login(req({ ip: '192.0.2.9' }), 'ann', PW)), 200, 'from her own address she gets in');
});

test('throttle: strangers failing on a name do not hold back a browser that signed in before; it meets its own backoff', async (t) => {
  let now = 1_000_000;
  const { a, dir } = auth(t, { now: () => now });
  await a.setUser('ann', PW);
  const first = await a.login(req({ ip: '192.0.2.1' }), 'ann', PW);
  assert.ok(first.ok && first.deviceCookie);
  const hers = pair(first.deviceCookie);
  assert.ok(!fs.readFileSync(path.join(dir, 'signed-in-browsers.json'), 'utf8').includes(hers.split('=')[1]), 'only its digest is kept');
  for (let i = 1; i <= 14; i++) await a.login(req({ ip: `198.51.100.${i}` }), 'ann', 'not a password');
  assert.equal(statusOf(await a.login(req({ ip: '192.0.2.2' }), 'ann', PW)), 429, 'a browser nobody knows waits');
  assert.equal(statusOf(await a.login(req({ ip: '192.0.2.2', cookie: hers }), 'ann', PW)), 200, 'hers does not, from a new address too');

  // The cookie is no way round the backstop: guesses with it are counted against it, wherever they come from.
  let refused = 0;
  for (let i = 1; i <= 14; i++) if (statusOf(await a.login(req({ ip: `203.0.113.${i}`, cookie: hers }), 'ann', 'not a password')) === 429) refused++;
  assert.ok(refused > 0);
  now += 16 * 60_000;
  assert.equal(statusOf(await a.login(req({ ip: '192.0.2.2', cookie: hers }), 'ann', PW)), 200, 'nobody stays locked out');

  // A new password forgets the browsers of the old one.
  await a.setUser('ann', 'a brand new password');
  for (let i = 1; i <= 14; i++) await a.login(req({ ip: `198.51.100.${i + 50}` }), 'ann', 'not a password');
  assert.equal(statusOf(await a.login(req({ ip: '192.0.2.3', cookie: hers }), 'ann', 'a brand new password')), 429);
});

test('queue: many sign-ins at once all get their answer', async (t) => {
  const { a } = auth(t);
  await a.setUser('ann', PW);
  const many = (n: number, password: string, ip: (i: number) => string) => Promise.all(Array.from({ length: n }, (_, i) => a.login(req({ ip: ip(i) }), 'ann', password)));
  assert.deepEqual((await many(14, PW, (i) => `192.0.2.${i + 1}`)).map(statusOf), Array(14).fill(200), 'they do not count against each other');
  const office = (await many(12, PW, () => '192.0.2.99')).map(statusOf);
  assert.deepEqual(office, [...Array(10).fill(200), 429, 429], 'one address has two checked and eight waiting');

  // A burst of guesses is still stopped at the limit: each counts before its own check, and the rest are asked again.
  const burst = (await many(10, 'not a password', () => '203.0.113.50')).map(statusOf);
  assert.equal(burst.filter((s) => s === 401).length, PAIR_MAX_FAILURES);
});

test('queue: two at a time, bounded, known browsers first, and a check that throws gives its place back', async () => {
  const q = new CheckQueue(2, 2);
  const order: string[] = [];
  const release: (() => void)[] = [];
  let running = 0;
  let most = 0;
  const job = (name: string) => async () => {
    most = Math.max(most, ++running);
    order.push(name);
    await new Promise<void>((r) => release.push(r));
    running--;
    if (name === 'b') throw new Error('b broke');
  };
  const turn = () => new Promise((r) => setImmediate(r));
  const jobs = [q.run(job('a')), q.run(job('b')), q.run(job('c')), q.run(job('d'))].map((p) => p.catch((e: Error) => e.message));
  assert.equal(q.full(), true);
  assert.equal(q.full(true), false, 'a flood of strangers does not fill the known browsers’ line');
  await assert.rejects(q.run(job('refused')), /full/);
  jobs.push(q.run(job('known'), true).catch((e: Error) => e.message));
  while (release.length) {
    release.shift()!();
    await turn();
  }
  assert.deepEqual(await Promise.all(jobs), [undefined, 'b broke', undefined, undefined, undefined]);
  assert.deepEqual(order, ['a', 'b', 'known', 'c', 'd']);
  assert.equal(most, 2);
  assert.equal(q.full(), false);
});

test('cookies: over HTTPS both carry __Host-, and a cookie planted under the plain name counts for nothing', async (t) => {
  const { a } = auth(t);
  await a.setUser('ann', PW);
  const r = await a.login(req({ headers: HTTPS }), 'ann', PW);
  assert.ok(r.ok);
  for (const [line, name] of [[r.cookie, COOKIE], [r.deviceCookie!, DEVICE_COOKIE]] as const) {
    assert.match(line, new RegExp(`^__Host-${name}=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=/; Max-Age=\\d+; Secure$`));
    assert.doesNotMatch(line, /Domain/i);
  }
  const value = pair(r.cookie).split('=')[1];
  assert.equal(a.user(req({ headers: HTTPS, cookie: pair(r.cookie) })), 'ann');
  assert.equal(a.user(req({ headers: HTTPS, cookie: `${COOKIE}=${value}` })), undefined, 'the plain name is not read');
  assert.equal(a.user(req({ headers: HTTPS, cookie: `${COOKIE}=${'0'.repeat(64)}; ${pair(r.cookie)}` })), 'ann', 'nor does it shadow the real one');

  const planted = await a.login(req({ headers: HTTPS, cookie: `${DEVICE_COOKIE}=${'a'.repeat(64)}` }), 'ann', PW);
  assert.ok(planted.ok && planted.deviceCookie && !planted.deviceCookie.includes('a'.repeat(64)), 'a planted device id is replaced');

  const out = a.logout(req({ headers: HTTPS, cookie: pair(r.cookie) }));
  assert.deepEqual(out.map(pair), [`__Host-${COOKIE}=`, `${COOKIE}=`]);
  assert.equal(a.user(req({ headers: HTTPS, cookie: pair(r.cookie) })), undefined);
});

test('cookies: over plain HTTP the plain names stay, so a portal on this computer signs in', async (t) => {
  const { a } = auth(t);
  await a.setUser('ann', PW);
  const r = await a.login(req(), 'ann', PW);
  assert.ok(r.ok && r.cookie.startsWith(`${COOKIE}=`) && r.deviceCookie!.startsWith(`${DEVICE_COOKIE}=`));
  assert.doesNotMatch(r.cookie, /Secure/);
  assert.equal(a.user(req({ cookie: pair(r.cookie) })), 'ann');
});

test('cookies: a browser approved before the rename signs in without a new approval', async (t) => {
  const { a } = auth(t, { deviceApproval: () => 'members' });
  await a.setUser('ann', PW, { role: 'owner' });
  await a.setUser('bob', 'bobs own password', { role: 'member' });
  // Over plain HTTP the cookie has the name every browser holds from before.
  const held = await a.login(req(), 'bob', 'bobs own password');
  assert.equal(statusOf(held), 202);
  const old = pair(held.deviceCookie);
  a.decideDevice(a.deviceList()[0].id, 'approve', 'ann');
  const after = await a.login(req({ headers: HTTPS, cookie: old }), 'bob', 'bobs own password');
  assert.ok(after.ok);
  assert.equal(pair(after.deviceCookie), `__Host-${old}`);
  assert.equal(statusOf(await a.login(req({ headers: HTTPS, cookie: pair(after.deviceCookie) }), 'bob', 'bobs own password')), 200);
});

test('links: an orchestrator is told where the link waits, never the link; the admin’s page reads it until it is used', async (t) => {
  const { a, dir } = auth(t);
  await a.setUser('ann', PW);
  const base = 'https://portal.example/';
  const acting = req();
  a.actAs(acting, 'ann');
  const told = a.passwordLinkAnswer(acting, 'ann', base);
  const kept = a.keptPasswordLink('ann');
  assert.match(kept!.link, /^https:\/\/portal\.example\/set-password#t=[\w-]{43}$/);
  const token = kept!.link.split('#t=')[1];
  assert.ok(!JSON.stringify(told).includes(token) && !('link' in told));
  assert.match(JSON.stringify(told), /Show the waiting link/);
  assert.deepEqual(a.keptPasswordLinks(), { ann: kept!.expires });
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'password-link-ann.txt')).mode & 0o777, 0o600);

  assert.ok((await a.usePasswordLink(req(), token, 'a brand new password')).ok);
  assert.equal(a.keptPasswordLink('ann'), undefined);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('password-link-')), []);

  // The admin's own click gets its link, and ends one that waited.
  a.keepPasswordLink('ann', base);
  const own = a.passwordLinkAnswer(req(), 'ann', base);
  assert.ok('link' in own && own.link.includes('#t='));
  assert.equal(a.keptPasswordLink('ann'), undefined);
  a.keepPasswordLink('ann', base, -1);
  assert.equal(a.keptPasswordLink('ann'), undefined, 'one that ran out is not shown');
});

const INDEX = path.join(import.meta.dirname, 'index.ts');

async function startPortal(t: { after: (fn: () => Promise<void> | void) => void }, base: string, extra: Record<string, unknown> = {}) {
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');
  for (const d of [home, repo]) fs.mkdirSync(d, { recursive: true });
  const config = path.join(base, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    port: 0, host: '127.0.0.1', trustProxy: true, dataDir: path.join(base, 'data'), sandboxRoot: path.join(base, 'sandboxes'), repo: { url: repo, basePath: repo },
    unity: { editorPath: path.join(base, 'no-unity', 'Unity.exe'), watchdog: { stallMinutes: 0, runningPollSeconds: 0, autoDismiss: false } },
    voice: { enabled: false, autoInstall: false, tts: false }, hostGuard: { pollSeconds: 0 }, orchestrator: { notifyOnWorkerEvents: false }, publicUrl: 'https://portal.example', ...extra,
  }));
  const env: NodeJS.ProcessEnv = { ...process.env, FFSB_DRY_RUN: '1', FFSB_CONFIG: config, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), FFSB_SECRETS_DIR: path.join(base, 'secrets') };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'DISCORD_TOKEN']) delete env[k];
  const child = spawn(process.execPath, [INDEX], { cwd: path.dirname(import.meta.dirname), env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((r) => child.once('exit', r));
  t.after(async () => {
    child.kill();
    await exited;
  });
  let log = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (log += d));
  const end = Date.now() + 90_000;
  let port: string | undefined;
  while (!(port = /on http:\/\/127\.0\.0\.1:(\d+) /.exec(log)?.[1])) {
    if (child.exitCode !== null || Date.now() > end) assert.fail(`the portal did not start:\n${log.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return { url: `http://127.0.0.1:${port}`, env };
}

const OUTSIDE = { 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https' };
const TAILNET = { 'x-forwarded-for': '100.101.102.103', 'x-forwarded-proto': 'https' };
const FUNNEL = { ...TAILNET, 'tailscale-funnel-request': '?1' };

test('a real portal: recovery at its console, the sign-in, the waiting link, and who the health check names the commit to', { timeout: 180_000 }, async (t) => {
  const base = tmpDir('ffsb-signin-portal-');
  fs.mkdirSync(path.join(base, 'data'));
  const seed = new Auth(path.join(base, 'data'), { trustProxy: false });
  await seed.setUser('ann', PW, { role: 'owner' }, { admin: true });
  await seed.setUser('bob', 'bobs own password', { role: 'owner' });
  const { url, env } = await startPortal(t, base);
  const post = (p: string, body: unknown, headers: Record<string, string>) => fetch(url + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const login = (password: string, headers: Record<string, string> = TAILNET) => post('/api/login', { username: 'ann', password }, headers);
  const health = async (headers: Record<string, string> = {}) => (await (await fetch(`${url}/api/health`, { headers })).json()) as Record<string, unknown>;

  // Locked out, with the password forgotten: the console's reset link still lets them in. The lock is the 15 minutes of the
  // name at this address, not the name's backoff, whose first second a busy computer outlasts (w11539). Bob's sign-in
  // clears the address itself, which would refuse the link too.
  for (let i = 1; i < PAIR_MAX_FAILURES; i++) assert.equal((await login('not a password', OUTSIDE)).status, 401);
  await post('/api/login', { username: 'bob', password: 'bobs own password' }, OUTSIDE);
  assert.equal((await login('not a password', OUTSIDE)).status, 401);
  assert.equal((await login(PW, OUTSIDE)).status, 429);
  for (let i = 1; i <= 12; i++) await login('not a password', { ...OUTSIDE, 'x-forwarded-for': `198.51.100.${i}` });
  const cli = spawnSync(process.execPath, [path.join(import.meta.dirname, 'user.ts'), 'ann', '--link'], { env, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.doesNotMatch(cli.stdout + cli.stderr, /#t=/, 'the link is not printed');
  const link = fs.readFileSync(path.join(base, 'data', 'password-link-ann.txt'), 'utf8').trim();
  const used = await post('/api/set-password', { token: link.split('#t=')[1], password: 'a brand new password' }, OUTSIDE);
  assert.equal(used.status, 200);
  const cookies = used.headers.getSetCookie();
  assert.ok(cookies.length === 2 && cookies.every((c) => c.startsWith('__Host-')), cookies.map(pair).map((c) => c.split('=')[0]).join());
  const jar = cookies.map(pair).join('; ');
  assert.equal((await fetch(`${url}/api/me`, { headers: { ...OUTSIDE, cookie: jar } })).status, 200);
  assert.equal((await login('a brand new password', { ...OUTSIDE, 'x-forwarded-for': '203.0.113.8', cookie: jar })).status, 200, 'and that browser is not held by the name’s backoff');

  const direct = await health();
  assert.match(String(direct.sha), /^[0-9a-f]{7,}/);
  for (const h of [TAILNET, { ...OUTSIDE, cookie: jar }, { ...FUNNEL, cookie: jar }]) assert.equal((await health(h)).sha, direct.sha);
  for (const h of [OUTSIDE, FUNNEL, { ...OUTSIDE, cookie: `__Host-${COOKIE}=${'0'.repeat(64)}` }]) {
    const open = await health(h);
    assert.equal(open.ok, true);
    assert.ok(open.version && !('sha' in open) && !('commit' in open), JSON.stringify(open));
    assert.ok(!JSON.stringify(open).includes(String(direct.sha)));
  }

  const linkOf = (headers: Record<string, string>) => fetch(`${url}/api/admin/people/ann/link`, { headers });
  assert.equal((await linkOf(TAILNET)).status, 401);
  assert.equal((await linkOf({ ...TAILNET, cookie: jar })).status, 404);
  new Auth(path.join(base, 'data'), { trustProxy: false }).keepPasswordLink('ann', 'https://portal.example');
  const waits = await linkOf({ ...TAILNET, cookie: jar });
  assert.match(((await waits.json()) as { link: string }).link, /#t=/);
  const people = (await (await fetch(`${url}/api/admin/people`, { headers: { ...TAILNET, cookie: jar } })).json()) as { links: Record<string, number> };
  assert.ok(people.links.ann > Date.now());
  assert.doesNotMatch(JSON.stringify(people), /#t=/);
});

test('a cell names its commit to the hub’s signed health request only', (t) => {
  const file = path.join(tmpDir('ffsb-signin-cell-', t), 'key');
  const key = 'ab'.repeat(32);
  fs.writeFileSync(file, `${key}\n`);
  const cell = new CellIdentity({ project: 'gizmo', hubPeer: 'loopback', secretFile: file }, () => true);
  const at = (headers: Record<string, string>, url = '/api/health') => cell.fromHub({ method: 'GET', url, headers, socket: { remoteAddress: '127.0.0.1' } } as unknown as http.IncomingMessage);
  assert.equal(at({}), false);
  assert.equal(at(signHeaders(key, 'gizmo', 'hub', 'tailnet', 'GET', '/api/health')), true);
  assert.equal(at(signHeaders(key, 'gizmo', 'ann', 'tailnet', 'GET', '/api/health')), true);
  assert.equal(at(signHeaders('cd'.repeat(32), 'gizmo', 'hub', 'tailnet', 'GET', '/api/health')), false);
  assert.equal(at(signHeaders(key, 'gizmo', 'hub', 'tailnet', 'GET', '/internal/people')), false, 'signed for another path');
});
