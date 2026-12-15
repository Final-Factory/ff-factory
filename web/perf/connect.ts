// w9264: wall-time local connect benchmark (kept out of functional CI per w1173 timing-test rule).
// Measures a fresh page load through to WebSocket open and first state snapshot against web/mock/server.ts serving web/dist.
// Usage: npm run perf:connect
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { checkEntryBundleBudget, measureEntryBundle } from '../../server/connectBudget.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const DIST = path.join(ROOT, 'web/dist');
const PORT = Number(process.env.CONNECT_PERF_PORT ?? 18792);
const RUNS = Number(process.env.CONNECT_PERF_RUNS ?? 5);
const LOCAL_CONNECT_BUDGET_MS = 1_000;

if (!fs.existsSync(path.join(DIST, 'index.html'))) {
  console.error('web/dist not found; run `npm --prefix web run build` first');
  process.exit(1);
}

const bundleErrs = checkEntryBundleBudget(DIST);
const bundle = measureEntryBundle(DIST);
console.log(`measured: local, entry bundle: html=${bundle.htmlBytes}B js_gzip=${bundle.jsGzipBytes}B css_gzip=${bundle.cssGzipBytes}B`);
if (bundleErrs.length) {
  console.error('FAIL:', bundleErrs.join('; '));
  process.exit(1);
}

const child = spawn(process.execPath, ['web/mock/server.ts'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), MOCK_NOAUTH: '1', MOCK_FROZEN: '1' },
  stdio: ['ignore', 'ignore', 'inherit'],
});

async function waitUp() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/`);
      if (r.ok) return;
    } catch {
      // starting
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('mock server did not start');
}

function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

try {
  await waitUp();
  const totals: number[] = [];
  const wsOpens: number[] = [];
  const firstStates: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    const htmlRes = await fetch(`http://127.0.0.1:${PORT}/`);
    const html = await htmlRes.text();
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
    await Promise.all(assets.map((a) => fetch(`http://127.0.0.1:${PORT}${a}`).then((r) => r.arrayBuffer())));
    const wsStart = performance.now();
    const { openMs, stateMs } = await new Promise<{ openMs: number; stateMs: number }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?why=first`);
      let openMs = 0;
      ws.addEventListener('open', () => {
        openMs = performance.now() - wsStart;
      });
      ws.addEventListener('message', (m) => {
        const ev = JSON.parse(String(m.data));
        if (ev.type === 'state') {
          const stateMs = performance.now() - wsStart - openMs;
          ws.close();
          resolve({ openMs, stateMs });
        }
      });
      ws.addEventListener('error', reject);
    });
    wsOpens.push(openMs);
    firstStates.push(stateMs);
    totals.push(performance.now() - t0);
  }
  const med = Math.round(median(totals));
  const worst = Math.round(Math.max(...totals));
  console.log(`measured: local, fresh load + WS open + first state: median ${med} ms, worst ${worst} ms (n=${RUNS}; wsOpen=${Math.round(median(wsOpens))}ms firstState=${Math.round(median(firstStates))}ms)`);
  if (med > LOCAL_CONNECT_BUDGET_MS) {
    console.error(`FAIL: median local connect ${med}ms exceeded ${LOCAL_CONNECT_BUDGET_MS}ms budget`);
    process.exit(1);
  }
} finally {
  child.kill('SIGTERM');
}
