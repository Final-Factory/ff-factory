import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { startLinkBeat } from './linkBeat.ts';

test('w8416: a held main loop gets a side beat out to the portal, with the token and how long it is held', async () => {
  const got: { auth?: string; body: string; path?: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push({ auth: req.headers.authorization, body, path: req.url });
      res.end('{"linked":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const lb = startLinkBeat({ url: `http://127.0.0.1:${port}/`, token: 'tok', lateMs: 300, everyMs: 200, beatMs: 50, fd: 2 });
  try {
    // Nothing is sent while the loop is free.
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(got.length, 0);
    // Hold this thread 1.5 s as one long native call would; the beat thread sends meanwhile, the server reads it after.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    const until = Date.now() + 5000;
    while (got.length === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    assert.ok(got.length >= 1, 'a side beat arrived');
    assert.equal(got[0].auth, 'Bearer tok');
    assert.equal(got[0].path, '/machine/beat');
    assert.ok(JSON.parse(got[0].body).mainAgeMs >= 300);
  } finally {
    lb.stop();
    server.close();
  }
});
