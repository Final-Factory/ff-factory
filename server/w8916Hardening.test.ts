// w8916 (security audit): the web folder's files only, and a small record of refused connector connections.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { noteProviderFailure } from './providers.ts';
import { insideDir, serveStatic } from './webStatic.ts';

test('a folder beside the web folder whose name starts the same is not served', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8916-static-'));
  const dir = path.join(root, 'dist');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head></head><body>app</body></html>');
  fs.mkdirSync(path.join(root, 'dist-old'));
  fs.writeFileSync(path.join(root, 'dist-old', 'notes.txt'), 'beside the web folder');
  const server = http.createServer((req, res) => {
    serveStatic(dir, req, new URL(req.url ?? '/', 'http://x'), res).catch((e: Error) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(e));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address() as { port: number };
    const r = await fetch(`http://127.0.0.1:${port}/..%2Fdist-old/notes.txt`);
    const body = await r.text();
    assert.equal(r.status, 403, body.slice(0, 80));
    assert.ok(!body.includes('beside the web folder'));
    assert.equal((await fetch(`http://127.0.0.1:${port}/index.html`)).status, 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
  const d = path.join(root, 'dist');
  assert.ok(insideDir(d, d) && insideDir(d, path.join(d, 'a', 'b.js')) && insideDir(d + path.sep, path.join(d, 'b.js')));
  assert.ok(!insideDir(d, `${d}-old${path.sep}x`) && !insideDir(d, root));
});

test('the record of refused connector connections stays small', () => {
  const failures = new Map<string, number[]>();
  const t0 = 1_000_000;
  // One address knocking 500 times: the count goes on, the kept list does not grow with it.
  let n = 0;
  for (let i = 0; i < 500; i++) n = noteProviderFailure(failures, '203.0.113.9', t0 + i);
  assert.ok(n > 10, 'still locked out');
  assert.ok(failures.get('203.0.113.9')!.length <= 12, `${failures.get('203.0.113.9')!.length} kept`);
  // Many addresses, one knock each: never more than the limit, and the newest stay.
  for (let i = 0; i < 300; i++) noteProviderFailure(failures, `198.51.100.${i}`, t0 + 1000 + i, 100);
  assert.ok(failures.size <= 100, `${failures.size} addresses`);
  assert.ok(failures.has('198.51.100.299') && !failures.has('198.51.100.0'));
  // An address whose failures are older than the window starts again at one.
  assert.equal(noteProviderFailure(failures, '198.51.100.299', t0 + 60 * 60_000, 100), 1);
  // And the old ones go when the record is over its limit.
  const many = new Map<string, number[]>();
  for (let i = 0; i < 100; i++) noteProviderFailure(many, `a${i}`, t0, 100);
  noteProviderFailure(many, 'new', t0 + 16 * 60_000, 100);
  assert.deepEqual([...many.keys()], ['new']);
});
