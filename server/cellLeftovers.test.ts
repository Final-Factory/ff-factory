// w8913 S2a review leftovers (docs/multi-project.md §4.2): the client address the hub signs for a cell (L3), the sweep of
// expired sessions and running MCP calls (L4), and the reads the hub no longer repeats for every request (L7).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Auth } from './auth.ts';
import { CellIdentity, signHeaders } from './cellIdentity.ts';
import { CellProxy } from './cellProxy.ts';
import { clientAddress, useSignedPeer } from './clientAddress.ts';
import { readJsonCached } from './durable.ts';
import type { Projects } from './projects.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'w8913-l-'));
const PW = 'correct horse battery staple';

function fakeReq(method: string, url: string, headers: Record<string, string>, peer = '127.0.0.1'): http.IncomingMessage {
  return { method, url, headers, socket: { remoteAddress: peer } } as unknown as http.IncomingMessage;
}

test("the hub signs the client's address, and a cell's clientAddress is that one, not the hub's (L3)", () => {
  const dir = tmp();
  const secretFile = path.join(dir, 'secret');
  const key = randomBytes(32).toString('hex');
  fs.writeFileSync(secretFile, `${key}\n`);
  const now = 1_800_000_000_000;
  const cell = new CellIdentity({ project: 'wingman', hubPeer: 'loopback', secretFile }, () => true, () => now);
  const h = signHeaders(key, 'wingman', '', 'tailnet', 'POST', '/machine/join', now, '100.70.1.2');
  assert.equal(h['x-ff-peer'], '100.70.1.2');
  const req = fakeReq('POST', '/machine/join', h);
  assert.equal(cell.verify(req, '/machine/join').ok, true);
  assert.equal(cell.peer(req), '100.70.1.2');

  const why = (r: http.IncomingMessage) => {
    const v = cell.verify(r, '/machine/join');
    return v.ok ? 'ok' : `${v.status} ${v.why}`;
  };
  const fresh = () => signHeaders(key, 'wingman', '', 'tailnet', 'POST', '/machine/join', now, '100.70.1.2');
  assert.equal(why(fakeReq('POST', '/machine/join', { ...fresh(), 'x-ff-peer': '100.70.1.3' })), '401 a bad signature', 'a changed address');
  const { 'x-ff-peer': _gone, ...without } = fresh();
  assert.equal(why(fakeReq('POST', '/machine/join', without)), '401 a bad signature', 'an address taken off');
  assert.equal(why(fakeReq('POST', '/machine/join', { ...fresh(), 'x-ff-peer': 'evil host' })), '401 a malformed signature');
  // An older hub sends none: it still verifies, with no address.
  const old = fakeReq('POST', '/machine/join', signHeaders(key, 'wingman', '', 'tailnet', 'POST', '/machine/join', now));
  assert.equal(why(old), 'ok');
  assert.equal(cell.peer(old), undefined);
  // What is not an address is not signed at all.
  assert.equal(signHeaders(key, 'wingman', '', 'tailnet', 'GET', '/x', now, 'a\nb')['x-ff-peer'], undefined);
  assert.equal(signHeaders(key, 'wingman', '', 'tailnet', 'GET', '/x', now, '::ffff:100.70.1.2')['x-ff-peer'], '::ffff:100.70.1.2');

  useSignedPeer((r) => cell.peer(r));
  try {
    assert.equal(clientAddress(req), '100.70.1.2', 'the signed address');
    assert.equal(clientAddress(fakeReq('GET', '/api/health', {}, '127.0.0.1')), '127.0.0.1', 'an unsigned request: its socket');
  } finally {
    useSignedPeer(undefined);
  }
  assert.equal(clientAddress(req), '127.0.0.1', 'on the hub: the socket');
});

test('a session that expired or whose login went is no longer live (L4)', async () => {
  const dir = tmp();
  const auth = new Auth(dir, { trustProxy: false });
  await auth.setUser('scott', PW, { role: 'member' });
  const r = await auth.login(fakeReq('POST', '/api/login', {}), 'scott', PW);
  assert.ok(r.ok);
  const cookie = /ffsb_session=[a-f0-9]{64}/.exec(r.cookie)![0];
  const key = auth.sessionKey(fakeReq('GET', '/', { cookie }))!;
  assert.ok(key);
  assert.equal(auth.sessionLive(key), true);
  assert.equal(auth.sessionLive('0'.repeat(64)), false);
  auth.deleteUser('scott');
  assert.equal(auth.sessionLive(key), false);
});

test('the sweep ends an MCP call in flight whose grant went (L4)', { timeout: 30_000 }, async (t) => {
  const secrets = tmp();
  fs.mkdirSync(path.join(secrets, 'cells'));
  fs.writeFileSync(path.join(secrets, 'cells', 'wingman'), `${randomBytes(32).toString('hex')}\n`);
  // A cell that takes the call and never answers (a long tool call).
  let reached: (() => void) | undefined;
  const arrived = new Promise<void>((r) => (reached = r));
  const seenPeer: string[] = [];
  const cellServer = http.createServer((req) => {
    seenPeer.push(String(req.headers['x-ff-peer']));
    reached?.();
  });
  await new Promise<void>((r) => cellServer.listen(0, '127.0.0.1', r));
  const cell = { id: 'wingman', protocol: 'http:' as const, host: '127.0.0.1', port: (cellServer.address() as { port: number }).port, remote: false };
  let granted = true;
  const lines: string[] = [];
  const proxy = new CellProxy({
    auth: {
      bearer: () => ({ ok: true, user: 'scott' }),
      account: () => ({ username: 'scott' }),
      roleIn: () => (granted ? 'member' : undefined),
    } as unknown as Auth,
    projects: { cells: () => [cell], cellOf: (id: string) => (id === 'wingman' ? cell : undefined), list: () => [{ id: 'wingman', name: 'Wingman' }] } as unknown as Projects,
    secretsDir: secrets,
    machineLinkMode: () => 'tailnet' as never,
    publicUrl: () => undefined,
    send: (res, status, body) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)),
    log: (l) => void lines.push(l),
  });
  const hub = http.createServer((req, res) => void proxy.handle(req, res, new URL(req.url ?? '/', 'http://hub')));
  await new Promise<void>((r) => hub.listen(0, '127.0.0.1', r));
  t.after(() => {
    hub.closeAllConnections();
    hub.close();
    cellServer.closeAllConnections();
    cellServer.close();
  });

  const ended = new Promise<string>((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: (hub.address() as { port: number }).port, method: 'POST', path: '/p/wingman/mcp', headers: { 'content-type': 'application/json' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(`answered ${res.statusCode}`));
      res.on('error', () => resolve('cut off'));
    });
    r.on('error', () => resolve('cut off'));
    r.end('{"jsonrpc":"2.0","id":1,"method":"tools/call"}');
  });
  await arrived;
  assert.deepEqual(seenPeer, ['127.0.0.1'], 'the cell is told who called');
  proxy.sweep();
  assert.equal(lines.length, 0, 'a call that keeps its grant runs on');
  granted = false;
  proxy.sweep();
  assert.equal(await ended, 'cut off');
  assert.ok(lines.some((l) => /ended an MCP call of scott: no grant to the project/.test(l)));
});

test('a cached read gives each caller its own copy and reads a changed file again (L7)', () => {
  const file = path.join(tmp(), 'projects.json');
  fs.writeFileSync(file, JSON.stringify({ projects: [{ id: 'a' }] }));
  const a = readJsonCached<{ projects: { id: string }[] }>(file)!;
  a.projects.push({ id: 'mutated' });
  assert.deepEqual(readJsonCached(file), { projects: [{ id: 'a' }] }, 'a caller that changes its copy changes nobody else\'s');
  fs.writeFileSync(file, JSON.stringify({ projects: [{ id: 'a' }, { id: 'b' }] }));
  assert.deepEqual(readJsonCached(file), { projects: [{ id: 'a' }, { id: 'b' }] });
  fs.rmSync(file);
  assert.equal(readJsonCached(file), undefined);
});
