import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.join(import.meta.dirname, '..');

test('w10982: the portal sets excludeNetwork before any module that can start a Claude SDK query', () => {
  const index = fs.readFileSync(path.join(ROOT, 'server', 'index.ts'), 'utf8');
  const imports = [...index.matchAll(/^import .*?'([^']+)';/gm)].map((m) => m[1]);
  assert.deepEqual(imports.slice(0, 2), ['./journalRedactStart.ts', './reportStart.ts']);
});

test('w10982: after the start a report names no socket by reverse DNS and still has the glibc version the SDK reads', () => {
  // A process of its own, with an open connection as the portal has, so this one's setting stays as it was.
  const child = `
    import './server/reportStart.ts';
    import net from 'node:net';
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const c = net.connect(server.address().port, '127.0.0.1', () => {
        const r = process.report.getReport();
        const tcp = r.libuv.filter((h) => h.type === 'tcp');
        const hosts = tcp.flatMap((h) => [h.localEndpoint, h.remoteEndpoint]).filter(Boolean).map((e) => e.host);
        console.log(JSON.stringify({ on: process.report.excludeNetwork, hosts, header: r.header }));
        process.exit(0);
      });
    });
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', child], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, `child failed: ${r.stderr.slice(-400)}`);
  const out = JSON.parse(r.stdout) as { on: boolean; hosts: string[]; header: Record<string, unknown> };
  assert.equal(out.on, true);
  assert.ok(out.hosts.length > 0, 'the report lists the open connection');
  assert.deepEqual([...new Set(out.hosts)], ['127.0.0.1'], 'addresses, never looked-up names');
  assert.equal(out.header.networkInterfaces, undefined);
  if (process.platform === 'linux' && fs.readdirSync('/lib').every((f) => !f.startsWith('ld-musl-'))) {
    assert.equal(typeof out.header.glibcVersionRuntime, 'string', 'the SDK would take this for musl without it');
  }
});
