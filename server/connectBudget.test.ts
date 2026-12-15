import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkEntryBundleBudget } from './connectBudget.ts';
import { CONNECT_BUDGET_MS, PageSockets } from './pageSockets.ts';

// w9264: deterministic connect-time regression guard for functional CI (zero wall-time assertions; wall-time connect
// benchmarks live in web/perf/connect.ts, out of functional CI per w1173).

test('w9264: initial-load entry bundle budget catches oversized JS/CSS/HTML deterministically', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fff-bundle-budget-'));
  try {
    fs.mkdirSync(path.join(tmp, 'assets'));
    fs.writeFileSync(
      path.join(tmp, 'index.html'),
      '<!doctype html><script type="module" src="/assets/app.js"></script><link rel="stylesheet" href="/assets/app.css">',
    );
    // Small bundle passes.
    fs.writeFileSync(path.join(tmp, 'assets/app.js'), 'console.log("ok");');
    fs.writeFileSync(path.join(tmp, 'assets/app.css'), 'body{margin:0}');
    assert.deepEqual(checkEntryBundleBudget(tmp), []);
    // Oversized incompressible JS (> 450 KB gzip) fails the budget.
    fs.writeFileSync(path.join(tmp, 'assets/app.js'), crypto.randomBytes(470 * 1024));
    const errs = checkEntryBundleBudget(tmp);
    assert.equal(errs.length, 1);
    assert.match(errs[0], /entry JS gzip .* exceeds .* budget/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('w9264: built web/dist entry bundle stays within initial-load budget (when web/dist is present)', (t) => {
  const distDir = path.resolve(import.meta.dirname, '../web/dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    t.skip('web/dist not built in this test run');
    return;
  }
  const errs = checkEntryBundleBudget(distDir);
  assert.deepEqual(errs, [], errs.join('; '));
});

test('w9264: live connect probe catches slow connect (> CONNECT_BUDGET_MS) and exposes overBudget in /api/health', () => {
  const lines: string[] = [];
  const p = new PageSockets<object>((l) => lines.push(l), () => 10_000);
  const ws = {};
  p.opened(ws, 'lothsahn', { socket: { remoteAddress: '127.0.0.1' }, headers: {}, url: '/ws?why=first' } as never, { ms: 200, bytes: 100 * 1024 });
  p.ready(ws, JSON.stringify({ type: 'ready', open: CONNECT_BUDGET_MS + 500, state: 200, parse: 5, render: 20 }));
  assert.equal(p.health(false).connect?.overBudget, 1);
  assert.ok(lines.some((l) => l.startsWith('page socket slow connect:')));
});
