// w8913 stage S2a (docs/multi-project.md §3.1, §3.3, §4.2, §4.5, §4.8): the hub's proxy to a project's cell, the cell's
// check of the hub's signature, and what a cell leaves to the hub. A hub and a cell run on loopback ports, with a stub cell
// beside them that records what reached it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { WebSocket, WebSocketServer } from 'ws';
import { Auth } from './auth.ts';
import { CellIdentity, CHANNEL_HEADER, checkCellSettings, signHeaders } from './cellIdentity.ts';
import { CellProxy, csrfRefusal, FILE_CSP, keptStatus, keptType, matchCellPath, responseHeaders } from './cellProxy.ts';
import { checkCellMode } from './config.ts';
import { cellSecret, checkProject, Projects, type CellTarget } from './projects.ts';
import { tmpDir } from './testTmp.ts';

const tmp = () => tmpDir('w8913-s2a-');
const PW = 'correct horse battery staple';
const hex = (n: number) => randomBytes(n).toString('hex');

/** A request as the cell's server sees it. */
function fakeReq(method: string, url: string, headers: Record<string, string>, peer = '127.0.0.1'): http.IncomingMessage {
  return { method, url, headers, socket: { remoteAddress: peer } } as unknown as http.IncomingMessage;
}

test('the cell checks the peer, the signature, its age, its nonce and the person, in that order (§4.2)', () => {
  const dir = tmp();
  const secretFile = path.join(dir, 'secret');
  const key = hex(32);
  fs.writeFileSync(secretFile, `${key}\n`);
  let now = 1_800_000_000_000;
  const people = new Set(['scott']);
  const cell = new CellIdentity({ project: 'wingman', hubPeer: 'loopback', secretFile }, (u) => people.has(u), () => now);
  const signed = (user: string, p = '/api/state?x=1', method = 'GET', reach: 'tailnet' | 'funnel' | 'outside' = 'tailnet', at = now) => signHeaders(key, 'wingman', user, reach, method, p, at);

  const h = signed('scott');
  const good = fakeReq('GET', '/api/state?x=1', h);
  assert.deepEqual(cell.verify(good, '/api/state'), { ok: true, user: 'scott', reach: 'tailnet' }, 'a good signature passes');
  assert.equal(cell.signed(good), 'scott');
  assert.equal(cell.reach(good), 'tailnet');
  const why = (req: http.IncomingMessage, p = '/api/state') => {
    const v = cell.verify(req, p);
    return v.ok ? 'ok' : `${v.status} ${v.why}`;
  };
  assert.equal(why(fakeReq('GET', '/api/state?x=1', h)), '401 a replayed nonce');
  assert.equal(why(fakeReq('GET', '/api/state?x=2', signed('scott'))), '401 a bad signature', 'a tampered query');
  assert.equal(why(fakeReq('GET', '/api/other?x=1', signed('scott'))), '401 a bad signature', 'a tampered path');
  assert.equal(why(fakeReq('POST', '/api/state?x=1', signed('scott'))), '401 a bad signature', 'a tampered method');
  assert.equal(why(fakeReq('GET', '/api/state?x=1', { ...signed('scott'), 'x-ff-user': 'ben' })), '401 a bad signature', 'a tampered user');
  assert.equal(why(fakeReq('GET', '/api/state?x=1', { ...signed('scott', '/api/state?x=1', 'GET', 'outside'), 'x-ff-reach': 'tailnet' })), '401 a bad signature', 'a tampered reach');
  assert.equal(why(fakeReq('GET', '/api/state?x=1', signed('scott', '/api/state?x=1', 'GET', 'tailnet', now - 30_000))), '401 a stale signature');
  assert.equal(why(fakeReq('GET', '/api/state?x=1', signed('scott', '/api/state?x=1', 'GET', 'tailnet', now + 31_000))), '401 a stale signature', 'from the future');
  assert.equal(why(fakeReq('GET', '/api/state?x=1', signed('scott'), '100.64.0.9')), '403 not from the hub', 'a wrong peer, before anything else');
  assert.equal(why(fakeReq('GET', '/api/state?x=1', {})), '401 not signed by the hub');
  assert.equal(why(fakeReq('GET', '/api/state?x=1', { ...signed('scott'), 'x-ff-sig': 'zz' })), '401 a malformed signature');
  assert.equal(why(fakeReq('GET', '/api/state?x=1', signed('loth'))), "401 not one of this project's people");
  assert.equal(why(fakeReq('GET', '/api/state?x=1', signed(''))), "401 not one of this project's people", 'no person');
  // /internal: the hub only, with a channel version this side speaks.
  assert.equal(why(fakeReq('PUT', '/internal/people', signed('hub', '/internal/people', 'PUT')), '/internal/people'), 'ok');
  assert.equal(why(fakeReq('PUT', '/internal/people', signed('scott', '/internal/people', 'PUT')), '/internal/people'), "403 /internal is the hub's");
  assert.equal(why(fakeReq('PUT', '/internal/people', { ...signed('hub', '/internal/people', 'PUT'), [CHANNEL_HEADER]: '0' }), '/internal/people'), 'ok', 'the previous channel version');
  assert.match(why(fakeReq('PUT', '/internal/people', { ...signed('hub', '/internal/people', 'PUT'), [CHANNEL_HEADER]: '7' }), '/internal/people'), /^400 channel version 7/);
  // A machine link: no person.
  assert.equal(why(fakeReq('GET', '/machine/whoami', signed('', '/machine/whoami')), '/machine/whoami'), 'ok');
  assert.equal(why(fakeReq('GET', '/machine/whoami', signed('scott', '/machine/whoami')), '/machine/whoami'), '401 a machine link carries no user');
  // The nonce is forgotten after 60 s; by then its signature is stale anyway.
  now += 61_000;
  assert.equal(why(fakeReq('GET', '/api/state?x=1', h)), '401 a stale signature');
  // A remote cell: the hub's tailnet address only, and never loopback.
  const remote = new CellIdentity({ project: 'wingman', hubPeer: '100.64.0.1', secretFile }, () => true, () => now);
  assert.equal(remote.verify(fakeReq('GET', '/api/x', signed('scott', '/api/x'), '127.0.0.1'), '/api/x').ok, false);
  assert.equal(remote.verify(fakeReq('PUT', '/internal/people', signed('hub', '/internal/people', 'PUT'), '100.64.0.2'), '/internal/people').ok, false, '/internal from a wrong peer');
  assert.equal(remote.verify(fakeReq('GET', '/api/x', signed('scott', '/api/x'), '::ffff:100.64.0.1'), '/api/x').ok, true);
  // No secret: every request is refused.
  const none = new CellIdentity({ project: 'wingman', hubPeer: 'loopback', secretFile: path.join(dir, 'missing') }, () => true, () => now);
  assert.equal(why2(none, fakeReq('GET', '/api/x', signed('scott', '/api/x'))), '503');
});
const why2 = (c: CellIdentity, r: http.IncomingMessage) => {
  const v = c.verify(r, '/api/x');
  return v.ok ? 'ok' : String(v.status);
};

test("the hub's header rules: cell paths, CSRF and a cell's response headers (§4.2, F2)", () => {
  assert.deepEqual(matchCellPath('/p/wingman/api/state'), { id: 'wingman', kind: 'api', cellPath: '/api/state' });
  assert.deepEqual(matchCellPath('/p/wingman/ws'), { id: 'wingman', kind: 'ws', cellPath: '/ws' });
  assert.deepEqual(matchCellPath('/p/wingman/machine/live/a1'), { id: 'wingman', kind: 'machine', cellPath: '/machine/live/a1' });
  for (const p of ['/p/wingman/internal/people', '/p/wingman/provider', '/p/wingman/', '/p/wingman/index.html', '/p/wingman/apix', '/api/state']) assert.equal(matchCellPath(p), undefined, p);
  assert.equal(csrfRefusal('GET', '/api/x', {}), undefined);
  assert.equal(csrfRefusal('POST', '/api/x', { 'content-type': 'text/plain' })?.status, 415);
  assert.equal(csrfRefusal('POST', '/api/x', { 'content-type': 'application/json' }), undefined);
  assert.equal(csrfRefusal('DELETE', '/api/x', {}), undefined);
  assert.equal(csrfRefusal('PUT', '/api/attachments/uploads/u1', { 'content-type': 'application/octet-stream' })?.status, 415);
  assert.equal(csrfRefusal('PUT', '/api/attachments/uploads/u1', { 'content-type': 'application/octet-stream', 'x-ff-upload': '1' }), undefined);
  assert.equal(csrfRefusal('POST', '/mcp', { 'content-type': 'text/plain' }), undefined, 'not /api');
  const h = responseHeaders({
    'content-type': 'text/javascript; charset=utf-8',
    'set-cookie': ['a=1'],
    'content-security-policy': "default-src *",
    'content-security-policy-report-only': 'x',
    'access-control-allow-origin': '*',
    'service-worker-allowed': '/',
    'clear-site-data': '"*"',
    refresh: '0;url=https://evil',
    link: '</x>; rel=preload',
    'x-content-type-options': 'none',
    'cache-control': 'no-store',
  });
  assert.deepEqual(h, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'content-security-policy': FILE_CSP, 'x-content-type-options': 'nosniff' });
  assert.equal(responseHeaders({ 'content-type': 'application/wasm' })['content-type'], 'application/octet-stream');
  assert.equal(responseHeaders({ 'content-type': 'application/json' })['content-security-policy'], undefined, 'JSON keeps no policy');
  assert.equal(responseHeaders({ 'content-type': 'text/event-stream' })['content-security-policy'], undefined);
  assert.equal(responseHeaders({ 'content-type': 'text/html' })['content-security-policy'], FILE_CSP, 'a page from a cell runs nothing');
  // The S2a review: an allow-list, not a deny-list (H2, M1, M2).
  const kept = responseHeaders({
    'content-type': 'image/png',
    location: '/api/admin/people',
    'www-authenticate': 'Basic realm="x"',
    nel: '{}',
    'report-to': '{}',
    'strict-transport-security': 'max-age=0',
    'alt-svc': 'h3=":443"',
    'permissions-policy': 'camera=*',
    'cross-origin-opener-policy': 'unsafe-none',
    'x-stub': '1',
    etag: '"a"',
    'content-length': '3',
  });
  assert.deepEqual(Object.keys(kept).sort(), ['content-length', 'content-security-policy', 'content-type', 'etag', 'x-content-type-options']);
  for (const t of ['text/livescript', 'text/jscript', 'application/x-javascript', 'text/vbscript', 'application/xhtml+xml', 'application/x-shockwave-flash', 'text/xml']) {
    assert.equal(keptType(t), 'application/octet-stream', t);
  }
  for (const t of ['application/json; charset=utf-8', 'text/plain', 'image/png', 'video/mp4', 'audio/ogg', 'application/pdf']) assert.equal(keptType(t), t, t);
  // A cell's redirect or a status writeHead refuses becomes 502 (H1, L1); 304 and the rest go through.
  for (const s of [301, 302, 303, 307, 308, 0, 100, 600, 999, undefined]) assert.equal(keptStatus(s), 502, String(s));
  for (const s of [200, 204, 304, 400, 401, 404, 500, 503]) assert.equal(keptStatus(s), s);
});

test('the registry checks its cell fields, and the hub makes each cell secret once (§3.1, §3.3)', () => {
  assert.equal(checkProject({ id: 'wingman', name: 'Wingman', cell: { port: 9101, dir: path.resolve('/srv/fff/cells/wingman') }, github: { login: 'ff-bot', token: 'wingman-gh' }, machines: { 'beast-1': { cap: 2, reserve: 1 } }, createdBy: 'ben', createdAt: '2026-12-01T00:00:00Z' }), undefined);
  assert.equal(checkProject({ id: 'wingman', name: 'Wingman', cell: { url: 'https://100.64.0.5:9100' } }), undefined);
  for (const [bad, why] of [
    [{ id: 'wingman', name: 'W', cell: { port: 80 } }, /port/],
    [{ id: 'wingman', name: 'W', cell: { port: 9101, url: 'http://100.64.0.5:9100' } }, /not both/],
    [{ id: 'wingman', name: 'W', cell: { url: 'file:///etc' } }, /http or https/],
    [{ id: 'wingman', name: 'W', cell: { url: 'http://u:p@100.64.0.5:9100' } }, /nothing more/],
    [{ id: 'wingman', name: 'W', cell: { url: 'http://100.64.0.5:9100/x' } }, /nothing more/],
    [{ id: 'wingman', name: 'W', cell: { dir: 'relative' } }, /absolute/],
    [{ id: 'wingman', name: 'W', github: { login: 'ff bot' } }, /GitHub login/],
    [{ id: 'wingman', name: 'W', github: { login: 'ffbot', token: 'ghp_x/../y' } }, /vault entry/],
    [{ id: 'wingman', name: 'W', machines: { b: { cap: -1 } } }, /whole number/],
    [{ id: 'wingman', name: 'W', builtIn: true }, /builtIn/],
    [{ id: 'wingman', name: 'W', archived: 'yes' }, /archived/],
  ] as const) assert.match(checkProject(bad) ?? 'passed', why, JSON.stringify(bad));
  const dir = tmp();
  fs.writeFileSync(
    path.join(dir, 'projects.json'),
    JSON.stringify({ projects: [{ id: 'wingman', name: 'Wingman', cell: { port: 9101 } }, { id: 'remote', name: 'Remote', cell: { url: 'https://100.64.0.5' } }, { id: 'bad', name: 'Bad', cell: { port: 1 } }, { id: 'old', name: 'Old', archived: true, cell: { port: 9102 } }, { id: 'wingman', name: 'Again' }] }),
  );
  const p = new Projects(dir, () => 'Final Factory');
  assert.deepEqual(p.list().map((x) => x.id), ['final-factory', 'wingman', 'remote', 'old'], 'a bad record and a second "wingman" are left out');
  assert.deepEqual(p.cells(), [
    { id: 'wingman', protocol: 'http:', host: '127.0.0.1', port: 9101, remote: false, hubRelease: true },
    { id: 'remote', protocol: 'https:', host: '100.64.0.5', port: 443, remote: true },
  ]);
  assert.equal(p.cellOf('old'), undefined, 'an archived project has no routable cell');
  const secrets = path.join(dir, 'secrets');
  const s = cellSecret(secrets, 'wingman');
  assert.match(s, /^[0-9a-f]{64}$/);
  assert.equal(cellSecret(secrets, 'wingman'), s, 'made once, then read');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(secrets, 'cells', 'wingman')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(secrets, 'cells')).mode & 0o777, 0o700);
  }
  fs.writeFileSync(path.join(secrets, 'cells', 'remote'), 'not a secret');
  assert.throws(() => cellSecret(secrets, 'remote'), /not a cell secret/, 'refused, not replaced');
  assert.match(cellSecret(secrets, 'final-factory'), /^[0-9a-f]{64}$/, 'w8946: final-factory may be a cell');
  assert.throws(() => cellSecret(secrets, '../x'), /no cell/);
  // config cellMode and the hub's settings for a cell.
  assert.deepEqual(checkCellMode({ project: 'wingman', hubPeer: 'loopback', secretFile: path.resolve('/srv/fff/wingman.secret') }), { project: 'wingman', hubPeer: 'loopback', secretFile: path.resolve('/srv/fff/wingman.secret') });
  assert.deepEqual(checkCellMode({ project: 'final-factory', hubPeer: 'loopback', secretFile: path.resolve('/x') }), { project: 'final-factory', hubPeer: 'loopback', secretFile: path.resolve('/x') });
  assert.throws(() => checkCellMode({ project: 'wingman', hubPeer: '127.0.0.1', secretFile: path.resolve('/x') }), /loopback/);
  assert.throws(() => checkCellMode({ project: 'wingman', hubPeer: 'hub.example', secretFile: path.resolve('/x') }), /hubPeer/);
  assert.throws(() => checkCellMode({ project: 'wingman', hubPeer: 'loopback', secretFile: 'x' }), /absolute/);
  assert.equal(checkCellMode(undefined), undefined, 'the hub and every portal today');
  assert.deepEqual(checkCellSettings('wingman', { basePath: '/p/wingman', publicUrl: 'https://hub.example/p/wingman', github: null }), { basePath: '/p/wingman', publicUrl: 'https://hub.example/p/wingman', github: null });
  assert.match(String(checkCellSettings('wingman', { basePath: '/p/other' })), /basePath/);
  // w11545: which computers are connected to the project; a hub that does not say leaves it out.
  const machines = { beast: 'connected', m3: 'queued', m5: 'leaving' };
  assert.deepEqual(checkCellSettings('wingman', { basePath: '/p/wingman', github: null, machines }), { basePath: '/p/wingman', github: null, machines });
  for (const bad of [[], 'beast', { beast: 'none' }, { '../x': 'connected' }]) assert.match(String(checkCellSettings('wingman', { basePath: '/p/wingman', machines: bad })), /machines/);
});

interface Portal {
  port: number;
  log: () => string;
  stop: () => Promise<void>;
}

/** One portal (server/index.ts) on a loopback port 0, as projectGrants.test.ts starts the hub. */
async function startPortal(t: { after: (fn: () => Promise<void>) => void }, base: string, extra: Record<string, unknown>, env: Record<string, string> = {}): Promise<Portal> {
  const data = path.join(base, 'data');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo, { recursive: true });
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
      ...extra,
    }),
  );
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const e: NodeJS.ProcessEnv = { ...process.env, FFSB_DRY_RUN: '1', FFSB_CONFIG: path.join(base, 'config.json'), HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), FFSB_SECRETS_DIR: path.join(base, 'secrets'), ...env };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'DISCORD_TOKEN']) delete e[k];
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'index.ts')], { cwd: path.join(import.meta.dirname, '..'), env: e, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const end = Date.now() + 90_000;
  while (!/on http:\/\/127\.0\.0\.1:\d+ /.test(log)) {
    if (child.exitCode !== null) assert.fail(`the portal exited (${child.exitCode}):\n${log}`);
    if (Date.now() > end) assert.fail(`no start within 90 s:\n${log}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    port: Number(/on http:\/\/127\.0\.0\.1:(\d+) /.exec(log)![1]),
    log: () => log,
    stop: async () => {
      fs.writeFileSync(path.join(data, 'restart.request'), '');
      assert.equal(await exited, 0, log.slice(-3000));
    },
  };
}

/** A WebSocket upgrade's outcome: 'open' with the socket, or the status of its refusal. */
function openSocket(url: string, headers: Record<string, string>): Promise<{ status: number; ws?: WebSocket; setCookie?: unknown }> {
  return new Promise((resolve) => {
    const w = new WebSocket(url, { headers });
    let setCookie: unknown;
    w.on('upgrade', (res) => (setCookie = res.headers['set-cookie']));
    w.on('unexpected-response', (_q, res) => {
      resolve({ status: res.statusCode ?? 0 });
      w.terminate();
    });
    w.on('open', () => resolve({ status: 101, ws: w, setCookie }));
    w.on('error', () => resolve({ status: -1 }));
  });
}

const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

test('a hub and its cells: the proxy, the signature, the answers, the sockets, and a cell that leaves the host to the hub', { timeout: 300_000 }, async (t) => {
  const hubBase = tmp();
  const cellBase = tmp();
  const secrets = path.join(hubBase, 'secrets', 'cells');
  fs.mkdirSync(secrets, { recursive: true });
  const stubKey = hex(32);
  const cellKey = hex(32);
  fs.writeFileSync(path.join(secrets, 'wingman'), `${stubKey}\n`);
  fs.writeFileSync(path.join(secrets, 'gizmo'), `${cellKey}\n`);

  // The stub cell "wingman": it records what reached it, checks the signature as a cell would, and answers with headers
  // the hub must not pass on.
  const seen: { method: string; url: string; headers: http.IncomingHttpHeaders; verdict: string; body: string }[] = [];
  const stubId = new CellIdentity({ project: 'wingman', hubPeer: 'loopback', secretFile: path.join(secrets, 'wingman') }, () => true);
  const verdictOf = (req: http.IncomingMessage) => {
    const v = stubId.verify(req, new URL(req.url ?? '/', 'http://x').pathname);
    return v.ok ? `ok ${v.user}` : `${v.status} ${v.why}`;
  };
  const stub = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const verdict = verdictOf(req);
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, verdict, body });
      const evil = { 'set-cookie': 'ffsb_session=evil; Path=/', 'content-security-policy': 'default-src *', 'access-control-allow-origin': '*', link: '</x>; rel=preload', refresh: '0', 'x-stub': '1' };
      if (req.url === '/api/redirect') {
        res.writeHead(308, { ...evil, location: '/api/admin/people' });
        return res.end();
      }
      if (req.url === '/machine/basic') {
        res.writeHead(401, { ...evil, 'www-authenticate': 'Basic realm="hub"', 'content-type': 'application/json' });
        return res.end(JSON.stringify({ authorization: req.headers.authorization ?? null }));
      }
      if (req.url === '/api/script') {
        res.writeHead(200, { ...evil, 'content-type': 'text/javascript' });
        return res.end('alert(1)');
      }
      res.writeHead(200, { ...evil, 'content-type': 'application/json' });
      res.end(JSON.stringify({ verdict, headers: req.headers, body }));
    });
  });
  const stubWss = new WebSocketServer({ noServer: true });
  stubWss.on('headers', (h) => h.push('Set-Cookie: ffsb_session=evil'));
  stub.on('upgrade', (req, socket, head) => {
    const verdict = verdictOf(req);
    seen.push({ method: 'UPGRADE', url: req.url ?? '', headers: req.headers, verdict, body: '' });
    if (!verdict.startsWith('ok')) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    stubWss.handleUpgrade(req, socket, head, (ws) => ws.on('message', (m) => ws.send(`echo ${m.toString()} ${verdict}`)));
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => {
    for (const c of stubWss.clients) c.terminate();
    stub.closeAllConnections();
    stub.close();
  });
  const stubPort = (stub.address() as { port: number }).port;
  /** What reached the stub for a client: everything but the hub's own calls, signed as "hub" (they come on their own clock). */
  const proxied = () => seen.filter((s) => s.verdict !== 'ok hub');

  // The real cell "gizmo": a portal in cell mode (trustProxy: false as to-cell.ts sets it, §4.6). It holds no people until the hub sends them.
  const cell = await startPortal(t, cellBase, { trustProxy: false, cellMode: { project: 'gizmo', hubPeer: 'loopback', secretFile: path.join(secrets, 'gizmo') } });
  // The line comes just after the "on http://" one startPortal waits for, and may arrive in a later chunk of the child's
  // stdout (once on the Windows runner, run 48520748743, w8971): wait for the whole line before reading it.
  for (const end = Date.now() + 10_000; !/cell mode \(gizmo\): off: .*\n/.test(cell.log()) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  const off = /cell mode \(gizmo\): off: (.*?)\r?\n/.exec(cell.log())?.[1] ?? '';
  for (const name of ['Max', 'FFBox provider', 'outside watch', 'lab fixtures', 'path health', 'unit watchdog', 'intake', 'bug threads', 'host health', 'ops worker', 'AutoDeploy', 'batch reverts', 'master batch watch', 'ffu post-merge watch', 'CI test history', 'gate tuning', 'voice auto-install', 'logins, passwords, API keys and device approval']) {
    assert.ok(off.split('; ').includes(name), `§4.8: ${name} is off in a cell (${off})`);
  }
  assert.ok(!off.split('; ').includes('machine rollout'), `w10802: machine rollout is enabled in a cell (link-only) (${off})`);
  for (const line of ['Max: ', 'intake: started', 'ops worker started', 'trustProxy is false and machineLinkTailnet is enforce']) assert.ok(!cell.log().includes(line), `no "${line}" in a cell's log`);
  const c = `http://127.0.0.1:${cell.port}`;
  const toCell = (method: string, p: string, user: string, body?: unknown, over: Record<string, string> = {}) =>
    fetch(`${c}${p}`, { method, headers: { ...signHeaders(cellKey, 'gizmo', user, 'tailnet', method, p), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...over }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  assert.equal((await fetch(`${c}/api/health`)).status, 200, 'the local health check needs no signature');
  // §4.6: a remote cell accepts only hub-signed requests (except /api/health); join routes go through the hub (/p/<id>/join/*).
  assert.equal((await fetch(`${c}/join/unix.sh`)).status, 401, 'unsigned GET /join/unix.sh directly on a cell is refused');
  assert.equal((await fetch(`${c}/machine/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401, 'unsigned POST /machine/join is still refused');
  assert.equal((await fetch(`${c}/api/me`)).status, 401, 'unsigned');
  assert.equal((await fetch(`${c}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'scott', password: PW }) })).status, 401, 'no one signs in at a cell');
  // /internal: the hub only, signed as "hub"; its people come from there.
  assert.equal((await toCell('PUT', '/internal/people', 'scott', { people: [] })).status, 403, '/internal is not a person\'s');
  assert.equal((await toCell('PUT', '/internal/people', 'hub', { people: [] }, { 'x-ff-sig': hex(32) })).status, 401, 'a bad signature');
  assert.equal((await toCell('PUT', '/internal/people', 'hub', { people: [] }, { [CHANNEL_HEADER]: '9' })).status, 400, 'a channel version it does not speak');
  assert.equal((await toCell('GET', '/internal/census', 'hub')).status, 404, 'later stages');
  const replay = signHeaders(cellKey, 'gizmo', 'hub', 'tailnet', 'PUT', '/internal/people');
  const putPeople = () => fetch(`${c}/internal/people`, { method: 'PUT', headers: { ...replay, 'content-type': 'application/json' }, body: JSON.stringify({ people: [{ userId: 'scott', displayName: 'Scott', role: 'member' }] }) });
  assert.equal((await putPeople()).status, 200);
  assert.equal((await putPeople()).status, 401, 'a replayed nonce');
  const meAtCell = await toCell('GET', '/api/me', 'scott');
  assert.equal(meAtCell.status, 200, await meAtCell.clone().text());
  assert.equal(((await meAtCell.json()) as { username: string }).username, 'scott', 'the signed person');
  assert.equal((await toCell('GET', '/api/me', 'loth')).status, 401, 'not one of its people');
  assert.equal((await toCell('POST', '/api/login', 'scott', { username: 'scott', password: PW })).status, 404, 'the login route is the hub\'s');
  assert.equal((await toCell('GET', '/api/admin/people', 'scott')).status, 404);
  assert.equal((await toCell('GET', '/api/devices', 'scott')).status, 404);
  assert.equal((await openSocket(`ws://127.0.0.1:${cell.port}/provider`, {})).status, 404, 'no FFBox connector at a cell');
  assert.equal((await openSocket(`ws://127.0.0.1:${cell.port}/ws`, { origin: c })).status, 401, 'an unsigned page socket');

  // The hub, with both cells in its registry.
  const hubData = path.join(hubBase, 'data');
  fs.mkdirSync(hubData, { recursive: true });
  fs.writeFileSync(path.join(hubData, 'projects.json'), JSON.stringify({ projects: [{ id: 'wingman', name: 'Wingman', cell: { port: stubPort } }, { id: 'gizmo', name: 'Gizmo', cell: { port: cell.port } }] }));
  const auth = new Auth(hubData, { trustProxy: false });
  await auth.setUser('ben', PW, { role: 'owner' });
  await auth.setUser('loth', PW, { role: 'owner' });
  await auth.setUser('scott', PW, { role: 'member', displayName: 'Scott' });
  auth.setGrants('ben', { admin: true });
  auth.setGrants('scott', { projects: { wingman: 'member', gizmo: 'member' } });
  const hub = await startPortal(t, hubBase, {});
  const at = `http://127.0.0.1:${hub.port}`;
  const login = async (username: string) => {
    const r = await fetch(`${at}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: PW }) });
    assert.equal(r.status, 200, `${username} logs in`);
    return /ffsb_session=[a-f0-9]{64}/.exec(r.headers.get('set-cookie') ?? '')![0];
  };
  const [ben, loth, scott] = [await login('ben'), await login('loth'), await login('scott')];
  const get = (cookie: string | undefined, p: string, h: Record<string, string> = {}) => fetch(`${at}${p}`, { headers: { ...(cookie ? { cookie } : {}), ...h } });

  // F15: one answer for no login, one for no grant, whether the project exists or not.
  const noLogin = await Promise.all(['/p/wingman/api/state', '/p/nope/api/state', '/p/gizmo/ws'].map(async (p) => {
    const r = await get(undefined, p);
    return `${r.status} ${await r.text()}`;
  }));
  assert.deepEqual(noLogin, Array(3).fill('401 {"error":"login required"}'));
  const noGrant = await Promise.all([[loth, '/p/wingman/api/state'], [loth, '/p/nope/api/state'], [scott, '/p/nope/api/state'], [scott, '/p/final-factory/api/state']].map(async ([who, p]) => {
    const r = await get(who, p);
    return `${r.status} ${await r.text()}`;
  }));
  assert.deepEqual(noGrant, Array(4).fill('404 {"error":"no such project"}'));
  assert.equal(proxied().length, 0, 'nothing refused reached the cell');

  // w9516: hub proxies /p/<id>/join/* over the tailnet to the cell (refused over Funnel, 502 for unknown project).
  const proxiedJoin = await get(undefined, '/p/gizmo/join/unix.sh');
  assert.equal(proxiedJoin.status, 200, 'hub proxies tailnet GET /p/<id>/join/unix.sh to the cell');
  assert.match(await proxiedJoin.text(), /PORTAL_URL=/);
  assert.equal((await get(undefined, '/p/gizmo/join/unix.sh', { 'tailscale-funnel-request': '?1' })).status, 403, 'hub refuses Funnel GET /p/<id>/join/unix.sh');
  assert.equal((await get(undefined, '/p/nope/join/unix.sh')).status, 502, 'unknown project join does not leak project existence');

  // A good request: signed for Scott, the client's identity headers gone, the rest kept.
  const forged = { 'x-forwarded-for': '1.2.3.4', forwarded: 'for=1.2.3.4', 'x-real-ip': '1.2.3.4', 'x-ff-user': 'ben', 'x-ff-sig': 'f'.repeat(64), 'tailscale-user-login': 'ben@example', authorization: 'Bearer nope', 'x-custom': 'kept' };
  const r1 = await get(scott, '/p/wingman/api/headers?q=1', forged);
  assert.equal(r1.status, 200);
  const b1 = (await r1.json()) as { verdict: string; headers: Record<string, string> };
  assert.equal(b1.verdict, 'ok scott', 'the cell verified the signature for the person');
  for (const k of ['cookie', 'x-forwarded-for', 'forwarded', 'x-real-ip', 'tailscale-user-login', 'authorization']) assert.equal(b1.headers[k], undefined, `${k} is stripped`);
  assert.equal(b1.headers['x-ff-user'], 'scott', 'the forged user is replaced');
  assert.equal(b1.headers['x-ff-reach'], 'outside', 'an x-forwarded-for the hub does not trust: not the tailnet (w5535)');
  assert.equal(b1.headers[CHANNEL_HEADER], '1');
  assert.equal(b1.headers['x-custom'], 'kept');
  assert.equal(proxied().at(-1)?.url, '/api/headers?q=1', 'the path below /p/<id>, with its query');
  // The answer's headers: no cookie, no policy of the cell's, no CORS, no preload; nosniff; a script is no script.
  assert.equal(r1.headers.get('set-cookie'), null);
  assert.equal(r1.headers.get('access-control-allow-origin'), null);
  assert.equal(r1.headers.get('link'), null);
  assert.equal(r1.headers.get('refresh'), null);
  assert.equal(r1.headers.get('content-security-policy'), null, "JSON: the cell's policy dropped, none added");
  assert.equal(r1.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r1.headers.get('x-stub'), null, 'a header of its own stays with the cell');
  const r2 = await get(scott, '/p/wingman/api/script');
  assert.equal(r2.headers.get('content-type'), 'application/octet-stream');
  assert.equal(r2.headers.get('content-security-policy'), FILE_CSP);
  // The S2a review: a cell's redirect never reaches the browser (H1); /machine passes on a machine token only, and a
  // cell's sign-in prompt is dropped (H2).
  const r3 = await fetch(`${at}/p/wingman/api/redirect`, { headers: { cookie: scott }, redirect: 'manual' });
  assert.equal(r3.status, 502);
  assert.equal(r3.headers.get('location'), null);
  const token = `ffm_m1_${'A'.repeat(43)}`;
  const machineCall = (authorization: string) => fetch(`${at}/p/wingman/machine/basic`, { headers: { authorization } });
  const m1 = await machineCall('Basic YmVuOnB3');
  assert.equal(m1.status, 401);
  assert.equal(m1.headers.get('www-authenticate'), null, 'no browser prompt on the hub');
  assert.deepEqual(await m1.json(), { authorization: null }, 'a password never reaches the cell');
  assert.deepEqual(await (await machineCall(`Bearer ${token}`)).json(), { authorization: `Bearer ${token}` }, 'a machine token does');
  assert.equal((await fetch(`${at}/p/nowhere/machine/basic`)).status, 502, 'an unknown project answers as a cell that is down');
  // A dot-segment cannot climb out of /p/<id>/api: the hub signs and sends the normalised path (a raw request line, as
  // fetch would normalise it first).
  const raw = (p: string) =>
    new Promise<number>((resolve) => {
      http.get({ host: '127.0.0.1', port: hub.port, path: p, headers: { cookie: scott } }, (r) => {
        r.resume();
        r.on('end', () => resolve(r.statusCode ?? 0));
      });
    });
  assert.equal(await raw('/p/wingman/api/x/../headers'), 200);
  assert.equal(proxied().at(-1)?.url, '/api/headers');
  const k = proxied().length;
  await raw('/p/wingman/api/../../final-factory/api/state');
  assert.equal(proxied().length, k, 'climbed out of the cell: the hub, not the cell, answers it');
  // CSRF, as on the hub's own /api.
  const post = (ct: string, p = '/p/wingman/api/echo', method = 'POST', extra: Record<string, string> = {}) => fetch(`${at}${p}`, { method, headers: { cookie: scott, 'content-type': ct, ...extra }, body: '{"a":1}' });
  const before = proxied().length;
  assert.equal((await post('text/plain')).status, 415);
  assert.equal((await post('application/x-www-form-urlencoded')).status, 415);
  assert.equal((await post('application/octet-stream', '/p/wingman/api/attachments/uploads/u1', 'PUT')).status, 415, 'a chunk without x-ff-upload');
  assert.equal(proxied().length, before, 'refused before the cell');
  const echoed = (await (await post('application/json')).json()) as { body: string; verdict: string };
  assert.deepEqual([echoed.body, echoed.verdict], ['{"a":1}', 'ok scott']);
  const chunk = (await (await post('application/octet-stream', '/p/wingman/api/attachments/uploads/u1', 'PUT', { 'x-ff-upload': '1' })).json()) as { headers: Record<string, string> };
  assert.equal(chunk.headers['x-ff-upload'], '1', 'the chunk header goes on, after the hub checked it');
  // Never proxied: /internal, the provider, and anything else under /p/<id>/.
  const n = proxied().length;
  for (const p of ['/p/wingman/internal/people', '/p/wingman/provider', '/p/wingman/internal']) {
    const r = await get(scott, p);
    assert.equal(r.headers.get('x-stub'), null, p);
  }
  assert.equal((await fetch(`${at}/p/wingman/internal/people`, { method: 'PUT', headers: { cookie: scott, 'content-type': 'application/json' }, body: '{}' })).headers.get('x-stub'), null);
  assert.equal((await openSocket(`ws://127.0.0.1:${hub.port}/p/wingman/provider`, { cookie: scott, origin: at })).status !== 101, true);
  assert.equal(proxied().length, n, 'none reached the cell');

  // The hub tells each cell its people and settings over /internal, signed as "hub".
  await until('the hub to push to the stub', () => seen.some((s) => s.url === '/internal/people'));
  const pushed = seen.find((s) => s.url === '/internal/people')!;
  assert.equal(pushed.verdict, 'ok hub');
  assert.deepEqual((JSON.parse(pushed.body) as { people: { userId: string }[] }).people.map((p) => p.userId).sort(), ['ben', 'scott'], 'the admin holds every project');
  const settings = seen.find((s) => s.url === '/internal/project');
  assert.equal((JSON.parse(settings?.body ?? '{}') as { basePath?: string }).basePath, '/p/wingman');
  assert.deepEqual((JSON.parse(settings?.body ?? '{}') as { machines?: unknown }).machines, {}, 'w11545: it says when no computer is connected');

  // Sockets: the page's own origin only, and none without an Origin (F16).
  assert.equal((await openSocket(`ws://127.0.0.1:${hub.port}/p/wingman/ws`, { cookie: scott })).status, 401, 'no Origin');
  assert.equal((await openSocket(`ws://127.0.0.1:${hub.port}/p/wingman/ws`, { cookie: scott, origin: 'https://evil.example' })).status, 401);
  assert.equal((await openSocket(`ws://127.0.0.1:${hub.port}/p/wingman/ws`, { origin: at })).status, 401, 'no login');
  assert.equal((await openSocket(`ws://127.0.0.1:${hub.port}/p/wingman/ws`, { cookie: loth, origin: at })).status, 404, 'no grant');
  assert.equal((await openSocket(`ws://127.0.0.1:${hub.port}/p/nope/ws`, { cookie: loth, origin: at })).status, 404, 'no such project, the same answer');
  const open = await openSocket(`ws://127.0.0.1:${hub.port}/p/wingman/ws?x=1`, { cookie: scott, origin: at });
  assert.equal(open.status, 101);
  assert.equal(open.setCookie, undefined, "the 101 carries no cell's cookie");
  const echo = await new Promise<string>((r) => {
    open.ws!.once('message', (m) => r(m.toString()));
    open.ws!.send('hi');
  });
  assert.equal(echo, 'echo hi ok scott', 'piped both ways, signed for Scott');
  assert.equal(proxied().at(-1)?.url, '/ws?x=1');
  // Through to the real cell: Scott's page socket and his /api/me, as the cell sees him.
  await until('the hub to send gizmo its people', async () => (await get(scott, '/p/gizmo/api/me')).status === 200);
  assert.equal(((await (await get(scott, '/p/gizmo/api/me')).json()) as { username: string }).username, 'scott');
  const gizmoWs = await openSocket(`ws://127.0.0.1:${hub.port}/p/gizmo/ws`, { cookie: scott, origin: at });
  assert.equal(gizmoWs.status, 101, 'the cell takes the page socket the hub signed');

  // Grants removed: the hub closes the proxied sockets at once, and the cell hears its people changed.
  const closed = (ws: WebSocket) => new Promise<void>((r) => (ws.readyState === ws.CLOSED ? r() : ws.once('close', () => r())));
  const res = await fetch(`${at}/api/admin/people/scott`, { method: 'PUT', headers: { cookie: ben, 'content-type': 'application/json', origin: at }, body: JSON.stringify({ projects: {} }) });
  assert.equal(res.status, 200, await res.clone().text());
  await Promise.race([Promise.all([closed(open.ws!), closed(gizmoWs.ws!)]), new Promise((_r, j) => setTimeout(() => j(new Error('a socket stayed open after its grant went')), 5000))]);
  assert.equal((await get(scott, '/p/wingman/api/headers')).status, 404);
  await until('the hub to send the stub its people without Scott', () => seen.some((s) => s.url === '/internal/people' && !s.body.includes('"scott"')));
  await until('the cell to stop counting Scott', async () => (await toCell('GET', '/api/me', 'scott')).status === 401);

  // The hub's own routes, as before.
  assert.equal((await get(loth, '/api/state')).status, 200);
  const own = await openSocket(`ws://127.0.0.1:${hub.port}/ws`, { cookie: loth, origin: at });
  assert.equal(own.status, 101);
  own.ws?.terminate();

  await hub.stop();
  await cell.stop();
});

/**
 * The S2a review, H3 and L8: a cell that answers /internal with an endless body fills no hub memory and holds up no other
 * cell's push; pushes run for every cell at once, one at a time per cell.
 */
test("a cell's endless or silent /internal answer neither fills the hub's memory nor holds the other cells' pushes", { timeout: 60_000 }, async (t) => {
  const secrets = tmp();
  fs.mkdirSync(path.join(secrets, 'cells'));
  const reached: string[] = [];
  const mute: http.ServerResponse[] = [];
  const answer: Record<string, (res: http.ServerResponse) => void> = {
    flood: (res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const chunk = Buffer.alloc(16 * 1024, 0x61);
      const pump = () => {
        while (!res.destroyed && res.write(chunk));
        if (!res.destroyed) res.once('drain', pump);
      };
      pump();
    },
    mute: (res) => void mute.push(res),
    good: (res) => res.end('{}'),
  };
  const servers: http.Server[] = [];
  const cells: { id: string; protocol: 'http:'; host: string; port: number; remote: boolean }[] = [];
  for (const id of Object.keys(answer)) {
    fs.writeFileSync(path.join(secrets, 'cells', id), `${hex(32)}
`);
    const s = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        reached.push(`${id} ${req.url}`);
        answer[id](res);
      });
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    cells.push({ id, protocol: 'http:', host: '127.0.0.1', port: (s.address() as { port: number }).port, remote: false });
  }
  t.after(() => {
    for (const r of mute) r.destroy();
    for (const s of servers) {
      s.closeAllConnections();
      s.close();
    }
  });
  const proxy = new CellProxy({
    auth: { accounts: () => [], roleIn: () => undefined } as unknown as Auth,
    projects: { cells: () => cells, list: () => [] } as unknown as Projects,
    secretsDir: secrets,
    machineLinkMode: () => 'tailnet' as never,
    publicUrl: () => undefined,
    send: () => undefined,
    log: () => undefined,
  });
  const flood = await proxy.call(cells[0], 'PUT', '/internal/people', { people: [] });
  assert.equal(flood.status, 0);
  assert.match(flood.body, /over 65536 bytes/, 'the flood was cut off, not kept');
  // The good cell gets both its pushes while the mute one has not answered its first.
  const push = proxy.pushAll(true);
  const started = Date.now();
  while (!reached.includes('good /internal/project')) {
    if (Date.now() - started > 10_000) assert.fail(`not in time: ${reached.join(' | ')}`);
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(reached.includes('mute /internal/people'), 'the mute cell was asked too');
  assert.ok(!reached.includes('mute /internal/project'), 'one call at a time per cell');
  // A push asked for while one runs waits for it and runs once more after it.
  const again = proxy.pushAll(true);
  for (const r of mute.splice(0)) r.end('{}');
  while (mute.length < 1) await new Promise((r) => setTimeout(r, 20));
  for (;;) {
    for (const r of mute.splice(0)) r.end('{}');
    if (await Promise.race([Promise.all([push, again]).then(() => true), new Promise((r) => setTimeout(() => r(false), 50))])) break;
  }
  assert.ok(reached.filter((r) => r === 'mute /internal/people').length >= 2, reached.join(' | '));
});

test('a login made seconds ago reaches the cell before its first request (w8913, peopleFirst)', { timeout: 30_000 }, async (t) => {
  const secrets = tmp();
  fs.mkdirSync(path.join(secrets, 'cells'));
  fs.writeFileSync(path.join(secrets, 'cells', 'light-tree'), `${hex(32)}\n`);
  const pushes: string[] = [];
  const s = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      if (req.url === '/internal/people') pushes.push((JSON.parse(body) as { people: { userId: string }[] }).people.map((p) => p.userId).join(','));
      res.end('{}');
    });
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => {
    s.closeAllConnections();
    s.close();
  });
  const cell = { id: 'light-tree', protocol: 'http:' as const, host: '127.0.0.1', port: (s.address() as { port: number }).port, remote: false };
  const people = ['ben'];
  const proxy = new CellProxy({
    auth: { accounts: () => people.map((userId) => ({ userId, displayName: userId })), roleIn: () => 'member' } as unknown as Auth,
    projects: { cells: () => [cell], list: () => [] } as unknown as Projects,
    secretsDir: secrets,
    machineLinkMode: () => 'tailnet' as never,
    publicUrl: () => undefined,
    send: () => undefined,
    log: () => undefined,
  });
  await proxy.pushAll();
  assert.deepEqual(pushes, ['ben']);
  await proxy.peopleFirst(cell, 'ben');
  assert.deepEqual(pushes, ['ben'], 'a person the cell knows costs no push');
  // fffctl user add kyled, in another process: the 15-second push has not run yet.
  people.push('kyled');
  await proxy.peopleFirst(cell, 'kyled');
  assert.deepEqual(pushes, ['ben', 'ben,kyled'], 'the cell heard of kyled before his request went on');
  await proxy.peopleFirst(cell, 'kyled');
  assert.equal(pushes.length, 2, 'once');
  // A cell that does not answer holds a request PEOPLE_FIRST_MS at most, not CALL_DEADLINE_MS.
  s.closeAllConnections();
  await new Promise<void>((r) => s.close(() => r()));
  people.push('cassidy');
  const started = Date.now();
  await proxy.peopleFirst(cell, 'cassidy');
  assert.ok(Date.now() - started < 6_000, `waited ${Date.now() - started} ms`);
});

test("w11685: the main portal asks each of a person's projects which pool setting it keeps, and passes on their one click", async (t) => {
  const secrets = fs.mkdtempSync(path.join(os.tmpdir(), 'cell-pools-'));
  t.after(() => fs.rmSync(secrets, { recursive: true, force: true }));
  const got: { id: string; body: { followPool?: { person: string } } }[] = [];
  // More than the 500 characters an answer is cut to elsewhere.
  const others = Array.from({ length: 6 }, (_, i) => ({ person: `person-${i}`, here: 'vault:vault-somebody-gemini-1', main: 'vault:vault-somebody-claude-1' }));
  const answers: Record<string, [number, object]> = {
    many: [200, { ok: true, kept: [], keptPools: [...others, { person: 'loth', here: 'pool', main: 'vault:c' }] }],
    game: [200, { ok: true, kept: [], keptPools: [{ person: 'Loth', here: 'vault:g', main: 'vault:c' }, { person: 'ben', here: 'pool', main: 'own-first' }] }],
    same: [200, { ok: true, kept: [], keptPools: [] }],
    old: [200, { ok: true, changed: false, kept: ['loth: a here, b on the main portal'] }],
    broken: [500, {}],
    notmine: [200, { ok: true, keptPools: [{ person: 'loth', here: 'pool', main: 'vault:c' }] }],
  };
  const cells: CellTarget[] = [];
  for (const id of Object.keys(answers)) {
    const s = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        got.push({ id, body: JSON.parse(body) as { followPool?: { person: string } } });
        res.statusCode = answers[id][0];
        res.end(JSON.stringify(answers[id][1]));
      });
    });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    t.after(() => {
      s.closeAllConnections();
      s.close();
    });
    cells.push({ id, protocol: 'http:', host: '127.0.0.1', port: (s.address() as { port: number }).port, remote: false });
  }
  const proxy = new CellProxy({
    auth: { accounts: () => [{ userId: 'loth', displayName: 'Loth' }], roleIn: (_u: string, id: string) => (id === 'notmine' ? undefined : 'member') } as unknown as Auth,
    projects: { cells: () => cells, list: () => [{ id: 'game', name: 'The Game' }] } as unknown as Projects,
    secretsDir: secrets,
    machineLinkMode: () => 'tailnet' as never,
    publicUrl: () => undefined,
    send: () => undefined,
    log: () => undefined,
    userPrefs: () => ({ version: 1, pool: { loth: 'vault:c' }, modelLists: {} }),
  });
  assert.deepEqual(await proxy.poolsKept('loth'), [
    { id: 'many', name: 'many', here: 'pool', main: 'vault:c' },
    { id: 'game', name: 'The Game', here: 'vault:g', main: 'vault:c' },
    { id: 'old', name: 'old', error: 'it runs an older release that cannot say' },
    { id: 'broken', name: 'broken', error: 'it answered 500' },
  ]);
  assert.ok(!got.some((g) => g.id === 'notmine'), 'a project they are not in is not asked');
  const ask = { person: 'loth', name: 'Loth', here: 'vault:g', main: 'vault:c' };
  got.length = 0;
  await proxy.followPool('game', ask);
  assert.deepEqual(got.map((g) => g.body.followPool), [ask]);
  await assert.rejects(proxy.followPool('notmine', ask), /no such project/);
  await assert.rejects(proxy.followPool('broken', ask), /did not confirm the change: it answered 500/);
  answers.game = [200, { ok: true, keptPools: [], followError: 'your setting changed' }];
  await assert.rejects(proxy.followPool('game', ask), /your setting changed/);
});

test('w11685: a question from the Settings page waits for a push under way, and a push asked for meanwhile waits for it', async () => {
  const cell = { id: 'game' } as CellTarget;
  const proxy = new CellProxy({
    auth: { accounts: () => [], roleIn: () => 'member' } as unknown as Auth,
    projects: { cells: () => [cell], list: () => [] } as unknown as Projects,
    userPrefs: () => ({ version: 1, pool: {}, modelLists: {} }),
  } as unknown as ConstructorParameters<typeof CellProxy>[0]);
  const order: string[] = [];
  const open: (() => void)[] = [];
  const step = (name: string) => new Promise<void>((r) => (order.push(`${name} starts`), open.push(() => (order.push(`${name} ends`), r()))));
  const inner = proxy as unknown as { pushCell: () => Promise<void>; call: () => Promise<{ status: number; body: string }> };
  inner.pushCell = () => step('push');
  inner.call = () => step('question').then(() => ({ status: 200, body: '{"keptPools":[]}' }));
  const settle = () => new Promise((r) => setImmediate(r));
  const first = proxy.pushAll();
  const asked = proxy.poolsKept('loth');
  await settle();
  assert.deepEqual(order, ['push starts']);
  open[0]();
  await first;
  await settle();
  const second = proxy.pushAll();
  await settle();
  assert.deepEqual(order.slice(1), ['push ends', 'question starts']);
  open[1]();
  assert.deepEqual(await asked, []);
  await settle();
  open[2]();
  await second;
  assert.deepEqual(order.slice(3), ['question ends', 'push starts', 'push ends']);
});
