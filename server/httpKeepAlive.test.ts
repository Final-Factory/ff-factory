import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { KEEP_ALIVE_MS, PROXY_IDLE_MS, keepIdleConnections } from './httpKeepAlive.ts';

/**
 * w7098: a wrong password on the login page answered 502. Tailscale's proxy sent the POST on a pooled connection the
 * portal closed under it (Node's default keep-alive, closed at 6 s idle), the portal reset it, and the proxy answered 502.
 */

const LOGIN = (body: string) => `POST /api/login HTTP/1.1\r\nHost: portal\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

/** A stand-in for the portal's login answer to a wrong password: 401 with its error. */
function loginServer(): http.Server {
  return http.createServer(async (req, res) => {
    for await (const _ of req);
    const body = JSON.stringify({ error: 'Wrong username or password.' });
    res.writeHead(401, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  });
}

/** Read one whole HTTP response off the socket: its status line, or what ended the socket first. */
function nextResponse(sock: net.Socket): Promise<string> {
  return new Promise((resolve) => {
    // Closed by the server already (its FIN came while the socket sat idle): no event is left to come.
    if (sock.destroyed || !sock.readable) return resolve('closed');
    let buf = '';
    const done = (what: string) => {
      sock.off('data', onData);
      sock.off('error', onError);
      sock.off('close', onClose);
      resolve(what);
    };
    const onData = (c: Buffer) => {
      buf += c.toString('latin1');
      const head = buf.indexOf('\r\n\r\n');
      const len = /content-length: (\d+)/i.exec(buf);
      if (head >= 0 && len && buf.length >= head + 4 + Number(len[1])) done(buf.slice(0, buf.indexOf('\r\n')));
    };
    const onError = (e: NodeJS.ErrnoException) => done(`error ${e.code}`);
    const onClose = () => done('closed');
    sock.on('data', onData);
    sock.on('error', onError);
    sock.on('close', onClose);
  });
}

test('the portal keeps an idle connection open longer than the proxy in front of it', () => {
  assert.ok(KEEP_ALIVE_MS > PROXY_IDLE_MS, `keep-alive ${KEEP_ALIVE_MS} ms must outlast the proxy's ${PROXY_IDLE_MS} ms`);
  const server = http.createServer();
  keepIdleConnections(server);
  assert.equal(server.keepAliveTimeout, KEEP_ALIVE_MS);
});

test('server/index.ts applies it to the portal server', () => {
  const src = fs.readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('keepIdleConnections(server)'), 'server/index.ts must call keepIdleConnections(server)');
});

test("a wrong-password POST on a pooled connection idle past Node's default close gets its 401", { timeout: 20_000 }, async () => {
  const server = loginServer();
  keepIdleConnections(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const sock = net.connect((server.address() as AddressInfo).port, '127.0.0.1');
  try {
    await new Promise<void>((r) => sock.once('connect', r));
    // The first request, as a page's earlier one on the proxy's pooled connection.
    sock.write(LOGIN('{"username":"dummy","password":"wrong-1"}'));
    assert.match(await nextResponse(sock), /^HTTP\/1\.1 401/);
    // Idle past Node's default close (keepAliveTimeout 5 s + keepAliveTimeoutBuffer 1 s): tailscaled keeps its idle
    // connections 90 s, so it may send the next POST on this one at any point. A POST written as the server closes is
    // reset (measured: 3 of 60 connections reused at 5950-6009 ms idle got ECONNRESET with Node's default, 0 of 60 with
    // KEEP_ALIVE_MS), and the proxy answers 502.
    await new Promise((r) => setTimeout(r, 6_500));
    const answer = nextResponse(sock);
    sock.write(LOGIN('{"username":"dummy","password":"wrong-2"}'));
    assert.match(await answer, /^HTTP\/1\.1 401/, 'the connection was closed under the proxy: it would answer 502');
  } finally {
    sock.destroy();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
