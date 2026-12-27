import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { Auth, COOKIE } from './auth.ts';
import { tmpDir } from './testTmp.ts';

/** The web login and API keys: the page drives agents with a shell, so this is the front door. */

function dataDir(t: { after: (fn: () => void) => void }) {
  const dir = tmpDir('ffsb-auth-', t);
  return dir;
}

const req = (o: { ip?: string; cookie?: string; headers?: Record<string, string> } = {}) =>
  ({ socket: { remoteAddress: o.ip ?? '203.0.113.7' }, headers: { ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers } }) as unknown as http.IncomingMessage;

/** "ffsb_session=<id>" from a Set-Cookie value. */
const cookieOf = (setCookie: string) => setCookie.split(';')[0];

test('login: right password gets a hardened cookie; wrong ones and unknown users do not', async (t) => {
  const a = new Auth(dataDir(t), { trustProxy: false });
  await a.setUser('ben', 'correct horse battery');
  assert.equal(a.hasUsers(), true);

  const bad = await a.login(req(), 'ben', 'wrong password!!');
  assert.deepEqual(bad, { ok: false, status: 401, error: 'Wrong username or password.' });
  // An unknown name gets the same answer (and, via the dummy hash, the same timing).
  assert.deepEqual(await a.login(req(), 'nobody', 'whatever it is'), { ok: false, status: 401, error: 'Wrong username or password.' });

  const ok = await a.login(req(), 'ben', 'correct horse battery');
  assert.ok(ok.ok);
  assert.match(ok.cookie, new RegExp(`^${COOKIE}=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000$`));
  assert.equal(a.user(req({ cookie: cookieOf(ok.cookie) })), 'ben');
  assert.equal(a.user(req({ cookie: `${COOKIE}=${'0'.repeat(64)}` })), undefined);
  assert.equal(a.user(req()), undefined);
});

test('login: an unknown user right after startup is refused, not an error', async (t) => {
  // The dummy hash is computed in the background; a login may arrive before it is ready.
  const a = new Auth(dataDir(t), { trustProxy: false });
  assert.deepEqual(await a.login(req(), 'nobody', 'whatever it is'), { ok: false, status: 401, error: 'Wrong username or password.' });
});

test('login: Secure cookie behind an HTTPS proxy', async (t) => {
  const a = new Auth(dataDir(t), { trustProxy: true });
  await a.setUser('ben', 'correct horse battery');
  const ok = await a.login(req({ ip: '127.0.0.1', headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '198.51.100.1' } }), 'ben', 'correct horse battery');
  assert.ok(ok.ok && ok.cookie.endsWith('; Secure'));
});

test('rate limit: five failures per client lock it out for a while; others are unaffected', async (t) => {
  const a = new Auth(dataDir(t), { trustProxy: false });
  await a.setUser('ben', 'correct horse battery');
  for (let i = 0; i < 5; i++) assert.equal((await a.login(req({ ip: '203.0.113.9' }), 'ben', `guess number ${i}`)).ok, false);
  // Now even the right password is refused from there, without hashing anything.
  const locked = await a.login(req({ ip: '203.0.113.9' }), 'ben', 'correct horse battery');
  assert.deepEqual(locked, { ok: false, status: 429, error: 'Too many failed attempts. Try again later.' });
  // Another address still gets in, and a success clears that address's record.
  const other = req({ ip: '203.0.113.10' });
  assert.equal((await a.login(other, 'ben', 'nope nope nope')).ok, false);
  assert.equal((await a.login(other, 'ben', 'correct horse battery')).ok, true);
});

test('client address: X-Forwarded-For is believed only from a local proxy, and only with trustProxy', () => {
  const trusting = new Auth(tmpDir('ffsb-auth-'), { trustProxy: true });
  // The last entry is the one the proxy added; the client wrote the ones before it (w5535).
  const fwd = { 'x-forwarded-for': '10.0.0.1, 198.51.100.1' };
  assert.equal(trusting.clientIp(req({ ip: '127.0.0.1', headers: fwd })), '198.51.100.1');
  assert.equal(trusting.clientIp(req({ ip: '::1', headers: fwd })), '198.51.100.1');
  // A remote peer cannot pick its own address for the rate limiter.
  assert.equal(trusting.clientIp(req({ ip: '203.0.113.7', headers: fwd })), '203.0.113.7');
  const strict = new Auth(tmpDir('ffsb-auth-'), { trustProxy: false });
  assert.equal(strict.clientIp(req({ ip: '127.0.0.1', headers: fwd })), '127.0.0.1');
  assert.equal(strict.isHttps(req()), false);
});

test('sessions: persisted as hashes, survive a restart, end on logout and on a password change', async (t) => {
  const dir = dataDir(t);
  const a = new Auth(dir, { trustProxy: false });
  await a.setUser('ben', 'correct horse battery');
  await a.setUser('kyle', 'another long password');
  const ben = await a.login(req(), 'ben', 'correct horse battery');
  const kyle = await a.login(req(), 'kyle', 'another long password');
  assert.ok(ben.ok && kyle.ok);
  const benCookie = cookieOf(ben.cookie);
  const kyleCookie = cookieOf(kyle.cookie);

  // The file holds SHA-256 digests, never the cookie value itself.
  const onDisk = fs.readFileSync(path.join(dir, 'auth-sessions.json'), 'utf8');
  assert.ok(!onDisk.includes(benCookie.split('=')[1]));
  assert.equal(Object.keys(JSON.parse(onDisk)).length, 2);

  // A new server process reads them back.
  const b = new Auth(dir, { trustProxy: false });
  assert.equal(b.user(req({ cookie: benCookie })), 'ben');

  // Logout ends that session only, and clears the cookie.
  assert.match(b.logout(req({ cookie: benCookie })).join(), /Max-Age=0/);
  assert.equal(b.user(req({ cookie: benCookie })), undefined);
  assert.equal(b.user(req({ cookie: kyleCookie })), 'kyle');

  // Changing a password signs that user out everywhere.
  await b.setUser('kyle', 'a brand new password');
  assert.equal(b.user(req({ cookie: kyleCookie })), undefined);
});

test('sessions: an expired one is refused and forgotten', async (t) => {
  const dir = dataDir(t);
  const a = new Auth(dir, { trustProxy: false });
  await a.setUser('ben', 'correct horse battery');
  const ok = await a.login(req(), 'ben', 'correct horse battery');
  assert.ok(ok.ok);
  const file = path.join(dir, 'auth-sessions.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const k of Object.keys(raw)) raw[k].expires = Date.now() - 1;
  fs.writeFileSync(file, JSON.stringify(raw));
  // Loaded expired: dropped at startup.
  assert.equal(new Auth(dir, { trustProxy: false }).user(req({ cookie: cookieOf(ok.cookie) })), undefined);
});

test('users: names and passwords are validated', async (t) => {
  const a = new Auth(dataDir(t), { trustProxy: false });
  await assert.rejects(a.setUser('x', 'correct horse battery'), /username/);
  await assert.rejects(a.setUser('ben ryding', 'correct horse battery'), /username/);
  await assert.rejects(a.setUser('ben', 'short'), /at least 12/);
  assert.equal(a.hasUsers(), false);
});

test('API keys: shown once, stored hashed, revocable; bad keys are throttled per address', (t) => {
  const dir = dataDir(t);
  const a = new Auth(dir, { trustProxy: false });
  const key = a.createApiKey('laptop');
  assert.match(key, /^ffsb_[A-Za-z0-9_-]{43}$/);
  assert.ok(!fs.readFileSync(path.join(dir, 'api-keys.json'), 'utf8').includes(key));
  assert.throws(() => a.createApiKey('bad name!'), /key name/);

  const bearer = (k: string, ip?: string) => a.bearer(req({ ip, headers: { authorization: `Bearer ${k}` } }));
  assert.deepEqual(bearer(key), { ok: true, name: 'laptop' });
  // Re-minting a name replaces the old key.
  const key2 = a.createApiKey('laptop');
  assert.deepEqual(bearer(key), { ok: false, status: 401 });
  assert.deepEqual(bearer(key2), { ok: true, name: 'laptop' });
  assert.deepEqual(a.bearer(req()), { ok: false, status: 401 });

  for (let i = 0; i < 9; i++) assert.equal(bearer(`ffsb_${'x'.repeat(43)}`, '198.51.100.3').ok, false);
  // The tenth failure from that address... and then bad keys get 429, but a good key still gets in and clears it.
  assert.deepEqual(bearer(`ffsb_${'y'.repeat(43)}`, '198.51.100.3'), { ok: false, status: 401 });
  assert.deepEqual(bearer(`ffsb_${'y'.repeat(43)}`, '198.51.100.3'), { ok: false, status: 429 });
  assert.deepEqual(bearer(key2, '198.51.100.3'), { ok: true, name: 'laptop' });
  assert.deepEqual(bearer(`ffsb_${'y'.repeat(43)}`, '198.51.100.3'), { ok: false, status: 401 });
  assert.deepEqual(bearer(key2, '198.51.100.4'), { ok: true, name: 'laptop' });

  assert.equal(a.revokeApiKey('laptop'), true);
  assert.equal(a.revokeApiKey('laptop'), false);
  assert.deepEqual(bearer(key2), { ok: false, status: 401 });
});

test('a key or a session whose login no longer exists is refused, never read as the owner’s (w5533)', async (t) => {
  const dir = dataDir(t);
  const a = new Auth(dir, { trustProxy: false });
  await a.setUser('ben', 'correct horse battery', { role: 'owner' });
  await a.setUser('loth', 'another long password', { role: 'member' });
  const benKey = a.createApiKey('ben-mac', 'ben');
  const lothKey = a.createApiKey('loth-pc', 'loth');
  const oldKey = a.createApiKey('old-key');
  const bearer = (k: string) => a.bearer(req({ headers: { authorization: `Bearer ${k}` } }));
  const login = await a.login(req(), 'loth', 'another long password');
  assert.ok(login.ok);
  const cookie = cookieOf(login.cookie);
  assert.equal(a.user(req({ cookie })), 'loth');
  assert.deepEqual(bearer(lothKey), { ok: true, name: 'loth-pc', user: 'loth' });

  // users.json edited or restored without loth: the key and the session are still on disk, and both are refused.
  const usersFile = path.join(dir, 'users.json');
  const users = JSON.parse(fs.readFileSync(usersFile, 'utf8')) as { username: string }[];
  fs.writeFileSync(usersFile, JSON.stringify(users.filter((u) => u.username !== 'loth')));
  assert.deepEqual(a.goneLogins(), { keys: 1, sessions: 1, unboundKeys: 1 });
  assert.deepEqual(bearer(lothKey), { ok: false, status: 401 });
  assert.equal(a.user(req({ cookie })), undefined);
  // The session is gone for good, even if the login comes back.
  assert.ok(!Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'auth-sessions.json'), 'utf8')) as { username: string }[]).some((x) => x.username === 'loth'));

  // A real key still works, and an unbound key is still an unbound key (no user: /mcp names the owner for it).
  assert.deepEqual(bearer(benKey), { ok: true, name: 'ben-mac', user: 'ben' });
  assert.deepEqual(bearer(oldKey), { ok: true, name: 'old-key' });
});

test('API keys: a key minted with a scope says so, so /mcp can refuse it; an unknown scope is refused', (t) => {
  const a = new Auth(dataDir(t), { trustProxy: false });
  const lab = a.createApiKey('nightly-lab', undefined, 'nightly');
  const mcp = a.createApiKey('laptop');
  const bearer = (k: string) => a.bearer(req({ headers: { authorization: `Bearer ${k}` } }));
  assert.deepEqual(bearer(lab), { ok: true, name: 'nightly-lab', scope: 'nightly' });
  assert.deepEqual(bearer(mcp), { ok: true, name: 'laptop' });
  assert.deepEqual(bearer(a.createApiKey('ffbox', undefined, 'ffbox')), { ok: true, name: 'ffbox', scope: 'ffbox' }, "FFBox's key for Max's escalations");
  assert.throws(() => a.createApiKey('x-lab', undefined, 'admin' as never), /key scope/);
});

test('w11601: each use of a key that names no person is logged once per request, by name and never by value, and still works', async (t) => {
  const a = new Auth(dataDir(t), { trustProxy: false });
  await a.setUser('ben', 'correct horse battery');
  const old = a.createApiKey('old-key');
  const bound = a.createApiKey('ben-mac', 'ben');
  const nightly = a.createApiKey('nightly-lab', undefined, 'nightly');
  const lines: string[] = [];
  t.mock.method(console, 'warn', (line: string) => void lines.push(line));
  const call = (k: string) =>
    Object.assign(req({ ip: '100.64.0.9', headers: { authorization: `Bearer ${k}`, 'user-agent': 'claude-code/2\nforged' } }), { method: 'POST', url: `/mcp?key=${k}` });

  const first = call(old);
  assert.deepEqual(a.bearer(first), { ok: true, name: 'old-key' });
  assert.deepEqual(a.bearer(first), { ok: true, name: 'old-key' });
  assert.deepEqual(lines, ['API key "old-key" has no person (w11601): used from 100.64.0.9, POST "/mcp", client "claude-code/2\\u000aforged"']);
  assert.deepEqual(a.bearer(call(old)), { ok: true, name: 'old-key' });
  assert.equal(lines.length, 2, 'the next request is another use');
  assert.ok(!lines.some((l) => l.includes(old)));

  assert.equal(a.bearer(call(bound)).ok, true);
  assert.equal(a.bearer(call(nightly)).ok, true);
  assert.equal(a.bearer(call(`ffsb_${'x'.repeat(43)}`)).ok, false);
  assert.deepEqual(lines.slice(2), ['bad API key from 100.64.0.9'], 'keys with a person or a scope, and bad keys, are no such use');
});

test('w3714: a one-time set-password link sets the password once, within its hours, and logs that browser in', async (t) => {
  const dir = dataDir(t);
  const a = new Auth(dir, { trustProxy: false });
  await a.setUser('ben', 'a password nobody told him');
  const before = await a.login(req({ ip: '198.51.100.1' }), 'ben', 'a password nobody told him');
  assert.ok(before.ok);
  assert.throws(() => a.mintPasswordLink('nobody'), /no login "nobody"/);

  const { token } = a.mintPasswordLink('ben');
  assert.match(token, /^[\w-]{43}$/);
  // Only the token's hash is kept.
  assert.equal(fs.readFileSync(path.join(dir, 'password-links.json'), 'utf8').includes(token), false);

  // Too short: refused, and the link still works.
  assert.deepEqual(await a.usePasswordLink(req(), token, 'short'), { ok: false, status: 400, error: 'The password must be at least 12 characters.' });
  const used = await a.usePasswordLink(req(), token, 'my own long password');
  assert.ok(used.ok);
  assert.equal(used.username, 'ben');
  assert.equal(a.user(req({ cookie: cookieOf(used.cookie) })), 'ben');
  // The old password and its sessions are gone; the new one logs in.
  assert.equal(a.user(req({ cookie: cookieOf(before.cookie) })), undefined);
  assert.equal((await a.login(req({ ip: '198.51.100.2' }), 'ben', 'a password nobody told him')).ok, false);
  assert.ok((await a.login(req({ ip: '198.51.100.3' }), 'ben', 'my own long password')).ok);
  // Once only.
  assert.deepEqual(await a.usePasswordLink(req(), token, 'another long password'), { ok: false, status: 401, error: 'This link is used, expired or mistyped. Ask for a new one.' });

  // A newer link replaces an older one; an expired one is refused.
  const first = a.mintPasswordLink('ben').token;
  const second = a.mintPasswordLink('ben').token;
  assert.equal((await a.usePasswordLink(req({ ip: '198.51.100.4' }), first, 'another long password')).ok, false);
  const expired = a.mintPasswordLink('ben', -1).token;
  assert.equal((await a.usePasswordLink(req({ ip: '198.51.100.5' }), expired, 'another long password')).ok, false);
  assert.equal((await a.usePasswordLink(req({ ip: '198.51.100.5' }), second, 'another long password')).ok, false, 'the expired link replaced it');

  // Wrong guesses count as failed logins: the sixth from one address is throttled.
  const fresh = a.mintPasswordLink('ben').token;
  for (let i = 0; i < 5; i++) await a.usePasswordLink(req({ ip: '198.51.100.9' }), `guess-${i}`, 'another long password');
  const throttled = await a.usePasswordLink(req({ ip: '198.51.100.9' }), fresh, 'another long password');
  assert.equal(throttled.ok ? 200 : throttled.status, 429);
  assert.ok((await a.usePasswordLink(req({ ip: '198.51.100.10' }), fresh, 'another long password')).ok);
});

// ---- w5521: per-username and per-address throttling, no global lockout, a fixed login time ----

function fakeClock(start = Date.now()) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const statusOf = (r: { ok: boolean; status?: number }) => (r.ok ? 200 : r.status);

test('w5521: many addresses failing against one username throttle only that username; other users still log in', async (t) => {
  const c = fakeClock();
  const a = new Auth(dataDir(t), { trustProxy: false, now: c.now });
  await a.setUser('ben', 'correct horse battery');
  await a.setUser('lothsahn', 'another good password');
  // One failure from each of ten addresses: no address is near its own limit, but the name is at its free failures.
  for (let i = 1; i <= 10; i++) assert.equal(statusOf(await a.login(req({ ip: `198.51.100.${i}` }), 'ben', `guess ${i} wrong`)), 401);
  // Now ben is throttled from anywhere, even with the right password, even from a fresh address...
  assert.deepEqual(await a.login(req({ ip: '192.0.2.200' }), 'ben', 'correct horse battery'), { ok: false, status: 429, error: 'Too many failed attempts. Try again later.' });
  // ...while another login, from those same addresses, gets in.
  assert.equal((await a.login(req({ ip: '198.51.100.1' }), 'lothsahn', 'another good password')).ok, true);
  // The backoff is bounded and short: once it passes, ben's owner gets in and the record clears.
  c.advance(1_000);
  assert.equal((await a.login(req({ ip: '192.0.2.200' }), 'ben', 'correct horse battery')).ok, true);
});

test('w5521: one address, or one IPv6 /64, trying different usernames throttles only that address or /64', async (t) => {
  const a = new Auth(dataDir(t), { trustProxy: false });
  await a.setUser('ben', 'correct horse battery');
  for (let i = 0; i < 5; i++) assert.equal(statusOf(await a.login(req({ ip: `2001:db8:1:2::${i + 1}` }), `name${i}`, 'not a password')), 401);
  // Anywhere in that /64 is refused, for any name, the right password included.
  assert.equal(statusOf(await a.login(req({ ip: '2001:db8:1:2:ffff:ffff:ffff:ffff' }), 'ben', 'correct horse battery')), 429);
  // The next /64 is not.
  assert.equal((await a.login(req({ ip: '2001:db8:1:3::1' }), 'ben', 'correct horse battery')).ok, true);
  for (let i = 0; i < 5; i++) await a.login(req({ ip: '203.0.113.50' }), `other${i}`, 'not a password');
  assert.equal(statusOf(await a.login(req({ ip: '203.0.113.50' }), 'ben', 'correct horse battery')), 429);
  assert.equal((await a.login(req({ ip: '203.0.113.51' }), 'ben', 'correct horse battery')).ok, true, 'IPv4 is per address: the next one is fine');
});

test('w5521: no global lockout: failures spread over many addresses and names lock out nobody else', async (t) => {
  const a = new Auth(dataDir(t), { trustProxy: false });
  await a.setUser('ben', 'correct horse battery');
  // 25 failures inside a minute (the old global limit was 20 a minute), each from its own address against its own name.
  for (let i = 1; i <= 25; i++) assert.equal(statusOf(await a.login(req({ ip: `198.51.100.${i}` }), `stranger${i}`, 'not a password')), 401);
  assert.equal((await a.login(req({ ip: '192.0.2.1' }), 'ben', 'correct horse battery')).ok, true);
});

test('w5521: failures expire, and the sweep on its timer removes them', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const c = fakeClock();
  const a = new Auth(dataDir(t), { trustProxy: false, now: c.now });
  await a.setUser('ben', 'correct horse battery');
  for (let i = 0; i < 5; i++) await a.login(req({ ip: '203.0.113.60' }), 'ben', 'not a password');
  assert.equal(statusOf(await a.login(req({ ip: '203.0.113.60' }), 'ben', 'correct horse battery')), 429);
  assert.deepEqual(a.failureCounts(), { addresses: 1, pairs: 1, users: 1, keys: 0 });
  c.advance(15 * 60_000);
  // Expired is expired before any sweep: the address gets in (which clears its records itself)...
  assert.equal((await a.login(req({ ip: '203.0.113.60' }), 'ben', 'correct horse battery')).ok, true);
  // ...and records nobody clears go when the sweep timer fires.
  await a.login(req({ ip: '203.0.113.61' }), 'nobody', 'not a password');
  assert.deepEqual(a.failureCounts(), { addresses: 1, pairs: 1, users: 1, keys: 0 });
  c.advance(15 * 60_000);
  t.mock.timers.tick(60_000);
  assert.deepEqual(a.failureCounts(), { addresses: 0, pairs: 0, users: 0, keys: 0 });
});

test('w5521: the attempted username is logged quoted and escaped, so it cannot forge a log line', async (t) => {
  const a = new Auth(dataDir(t), { trustProxy: false });
  const lines: string[] = [];
  t.mock.method(console, 'warn', (m: string) => lines.push(m));
  await a.login(req({ ip: '203.0.113.70' }), 'x" ok\nlogin ok for "ben', 'not a password');
  assert.equal(lines.length, 1);
  assert.equal(lines[0], 'login failed for "x\\" ok\\u000alogin ok for \\"ben" from "203.0.113.70"');
});

/**
 * A timing test (the ff-factory equivalent of the game's [Category("Performance")]): skipped unless FF_TIMING_TESTS=1, so
 * it never runs in CI. It prints each path's times. Run: FF_TIMING_TESTS=1 node --import ./scripts/testEnv.ts --test
 * --test-name-pattern "fixed time" server/auth.test.ts
 */
test('w5521: every login takes the fixed time: unknown user, wrong password and success within a few ms', { skip: process.env.FF_TIMING_TESTS === '1' ? false : 'timing test: set FF_TIMING_TESTS=1' }, async (t) => {
  const a = new Auth(dataDir(t), { trustProxy: false });
  await a.setUser('ben', 'correct horse battery');
  // Warm up: the floor follows this machine's own logins.
  for (let i = 0; i < 6; i++) {
    await a.login(req({ ip: `192.0.2.${i + 1}` }), 'ben', 'correct horse battery');
    await a.login(req({ ip: `192.0.2.${i + 1}` }), 'ben', 'wrong password!!');
  }
  const paths: Record<string, (i: number) => Promise<unknown>> = {
    unknown: (i) => a.login(req({ ip: `198.51.100.${i}` }), `nobody${i}`, 'whatever it is'),
    wrong: (i) => a.login(req({ ip: `198.51.101.${i}` }), 'ben', 'wrong password!!'),
    success: (i) => a.login(req({ ip: `198.51.102.${i}` }), 'ben', 'correct horse battery'),
  };
  const ms: Record<string, number[]> = { unknown: [], wrong: [], success: [] };
  for (let i = 1; i <= 15; i++) {
    for (const [k, f] of Object.entries(paths)) {
      const s = performance.now();
      await f(i);
      ms[k].push(performance.now() - s);
    }
  }
  const median = (v: number[]) => [...v].sort((x, y) => x - y)[Math.floor(v.length / 2)];
  const med = Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, median(v)]));
  console.log(`w5521 timing (ms): floor ${a.loginTimer.floorMs().toFixed(1)}; ${Object.entries(ms).map(([k, v]) => `${k} median ${med[k].toFixed(1)} min ${Math.min(...v).toFixed(1)} max ${Math.max(...v).toFixed(1)}`).join('; ')}`);
  const spread = Math.max(...Object.values(med)) - Math.min(...Object.values(med));
  assert.ok(spread < 5, `medians differ by ${spread.toFixed(1)} ms`);
});
