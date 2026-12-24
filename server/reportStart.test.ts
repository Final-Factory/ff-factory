import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.join(import.meta.dirname, '..');

test('w10982: the portal takes its one Node report before any module that can start a Claude SDK query', () => {
  const index = fs.readFileSync(path.join(ROOT, 'server', 'index.ts'), 'utf8');
  const imports = [...index.matchAll(/^import .*?'([^']+)';/gm)].map((m) => m[1]);
  assert.deepEqual(imports.slice(0, 2), ['./journalRedactStart.ts', './reportStart.ts']);
});

test('w10982: the report is built once, at the start; later calls get its header, with the glibc version the SDK reads', () => {
  // A process of its own, so this one's getReport stays as it was. The real one is counted from before the import.
  const child = `
    const real = process.report.getReport;
    let built = 0;
    process.report.getReport = function (...a) { built++; return real.apply(this, a); };
    await import('./server/reportStart.ts');
    const atStart = built;
    const reports = [1, 2, 3].map(() => process.report.getReport());
    console.log(JSON.stringify({ on: process.report.excludeNetwork, atStart, built, reports }));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', child], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, `child failed: ${r.stderr.slice(-400)}`);
  const out = JSON.parse(r.stdout) as { on: boolean; atStart: number; built: number; reports: { header: Record<string, unknown> }[] };
  assert.equal(out.on, true, 'no reverse DNS lookups in the one that is built');
  assert.equal(out.atStart, 1);
  assert.equal(out.built, 1, 'no later call builds a report');
  assert.equal(out.reports.length, 3);
  for (const rep of out.reports) {
    assert.deepEqual(Object.keys(rep), ['header'], 'nothing out of date, and no environment');
    assert.equal(rep.header.nodejsVersion, process.version);
    assert.equal(rep.header.networkInterfaces, undefined);
    if (process.platform === 'linux' && fs.readdirSync('/lib').every((f) => !f.startsWith('ld-musl-'))) {
      assert.equal(typeof rep.header.glibcVersionRuntime, 'string', 'the SDK would take this for musl without it');
    }
  }
});
