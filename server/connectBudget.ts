import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// w9264: deterministic initial-load entry bundle budget (shared by server/connectBudget.test.ts and web/perf/connect.ts).

export interface EntryBundleBudget {
  maxHtmlBytes: number;
  maxJsGzipBytes: number;
  maxCssGzipBytes: number;
}

/**
 * Initial-load asset budgets (measured 2026-12-15 on main: index.html 1.4 KB, entry JS 336 KB gzip, entry CSS 27 KB gzip).
 * Headroom (~35%) avoids churn on normal feature work while catching accidental unsplit dependencies on the critical path.
 */
export const ENTRY_BUNDLE_BUDGET: EntryBundleBudget = {
  maxHtmlBytes: 5 * 1024,
  maxJsGzipBytes: 450 * 1024,
  maxCssGzipBytes: 50 * 1024,
};

export function measureEntryBundle(distDir: string): { htmlBytes: number; jsGzipBytes: number; cssGzipBytes: number; files: string[] } {
  const htmlPath = path.join(distDir, 'index.html');
  const html = fs.readFileSync(htmlPath);
  const text = html.toString('utf8');
  const assets = [...text.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  let jsGzipBytes = 0;
  let cssGzipBytes = 0;
  for (const rel of assets) {
    const raw = fs.readFileSync(path.join(distDir, rel.replace(/^\//, '')));
    const gz = zlib.gzipSync(raw).length;
    if (rel.endsWith('.js')) jsGzipBytes += gz;
    else if (rel.endsWith('.css')) cssGzipBytes += gz;
  }
  return { htmlBytes: html.length, jsGzipBytes, cssGzipBytes, files: assets };
}

export function checkEntryBundleBudget(distDir: string, budget: EntryBundleBudget = ENTRY_BUNDLE_BUDGET): string[] {
  const m = measureEntryBundle(distDir);
  const errs: string[] = [];
  if (m.htmlBytes > budget.maxHtmlBytes) errs.push(`index.html ${m.htmlBytes}B exceeds ${budget.maxHtmlBytes}B budget`);
  if (m.jsGzipBytes > budget.maxJsGzipBytes) errs.push(`entry JS gzip ${m.jsGzipBytes}B exceeds ${budget.maxJsGzipBytes}B budget`);
  if (m.cssGzipBytes > budget.maxCssGzipBytes) errs.push(`entry CSS gzip ${m.cssGzipBytes}B exceeds ${budget.maxCssGzipBytes}B budget`);
  return errs;
}
